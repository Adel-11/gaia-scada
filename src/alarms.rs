use super::{invalid, valid_name, Alarm, Error, Point, Snapshot, MAX_ALARMS};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rule {
    id: String,
    name: String,
    message: String,
    priority: Priority,
    mode: Mode,
    threshold: f64,
    #[serde(default)]
    deadband: f64,
    #[serde(default)]
    delay_ms: u64,
    #[serde(default = "enabled")]
    enabled: bool,
}

fn enabled() -> bool { true }

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Mode { High, Low, BoolOn, BoolOff }

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Priority { Low, Medium, High, Critical }

impl Priority {
    fn caption(self) -> &'static str {
        match self { Self::Low=>"Basse", Self::Medium=>"Moyenne", Self::High=>"Haute", Self::Critical=>"Critique" }
    }
}

pub(super) fn validate(
    rules: &[Rule], points: &BTreeMap<String, Point>, project_names: &BTreeSet<&str>,
) -> Result<(), Error> {
    if rules.len() > 128 { return Err(invalid("Trop de règles d’alarme")); }
    let mut ids = BTreeSet::new();
    for rule in rules {
        let compatible_type = points.get(&rule.name).is_none_or(|point| {
            point.value.is_null() || match rule.mode {
                Mode::BoolOn | Mode::BoolOff => point.value.is_boolean(),
                Mode::High | Mode::Low => point.value.is_number(),
            }
        });
        if !valid_name(&rule.id) || !valid_name(&rule.name)
            || rule.message.trim().is_empty() || rule.message.len() > 500
            || !ids.insert(&rule.id) || !compatible_type
            || !(points.contains_key(&rule.name) || project_names.contains(rule.name.as_str()))
            || !rule.threshold.is_finite() || !rule.deadband.is_finite() || rule.deadband < 0.0
            || rule.delay_ms > 300_000 {
            return Err(invalid("Règle d’alarme invalide"));
        }
    }
    Ok(())
}

impl Rule {
    fn is_violated(&self, point: &Point, active: bool) -> Option<bool> {
        if point.quality != "good" { return None; }
        let deadband = if active { self.deadband } else { 0.0 };
        match self.mode {
            Mode::High => point.value.as_f64().map(|value| value >= self.threshold - deadband),
            Mode::Low => point.value.as_f64().map(|value| value <= self.threshold + deadband),
            Mode::BoolOn => point.value.as_bool(),
            Mode::BoolOff => point.value.as_bool().map(|set| !set),
        }
    }
}

#[derive(Default)]
pub(super) struct Evaluator {
    since: BTreeMap<String, u64>,
    configured: Vec<Rule>,
}

impl Evaluator {
    pub fn evaluate(&mut self, state: &Snapshot, at: u64) -> Option<Snapshot> {
        let rules = state.active_version
            .and_then(|id| state.versions.iter().find(|version| version.id == id))
            .map_or(&[][..], |version| &version.project.alarm_rules);
        if self.configured != rules {
            self.configured = rules.to_vec();
            self.since.clear();
        }
        let mut changes = None;
        let active = |id: &str| state.alarms.iter().any(|event| event.active && event.rule_id.as_deref() == Some(id));
        for (index, event) in state.alarms.iter().enumerate() {
            let Some(rule_id) = event.rule_id.as_deref() else { continue; };
            if event.active && !rules.iter().any(|rule| rule.enabled && rule.id == rule_id) {
                let candidate = changes.get_or_insert_with(|| state.clone());
                close(&mut candidate.alarms[index], at);
            }
        }
        for rule in rules.iter().filter(|rule| rule.enabled) {
            let open = active(&rule.id);
            match state.points.get(&rule.name).and_then(|point| rule.is_violated(point, open)) {
                Some(true) if !open => {
                    let since = self.since.entry(rule.id.clone()).or_insert(at);
                    if at.saturating_sub(*since) < rule.delay_ms { continue; }
                    let existing = changes.as_ref().map_or(&state.alarms, |candidate| &candidate.alarms);
                    if existing.len() >= MAX_ALARMS && !existing.iter().any(|event| !event.active && event.acknowledged) { continue; }
                    let candidate = changes.get_or_insert_with(|| state.clone());
                    if candidate.alarms.len() >= MAX_ALARMS {
                        let Some(index) = candidate.alarms.iter().position(|event| !event.active && event.acknowledged) else { continue };
                        candidate.alarms.remove(index);
                    }
                    candidate.alarms.push(Alarm {
                        id: format!("rule-{}-{}-{}", rule.id, at, state.revision),
                        rule_id: Some(rule.id.clone()), name: rule.name.clone(), message: rule.message.clone(),
                        priority: rule.priority.caption().into(), active: true, acknowledged: false,
                        at, cleared_at: None, ack_at: None, ack_by: None,
                    });
                }
                Some(false) if open => {
                    let candidate = changes.get_or_insert_with(|| state.clone());
                    for event in &mut candidate.alarms {
                        if event.active && event.rule_id.as_deref() == Some(rule.id.as_str()) { close(event, at); }
                    }
                    self.since.remove(&rule.id);
                }
                _ => { self.since.remove(&rule.id); }
            }
        }
        changes
    }
}

pub(super) fn close(event: &mut Alarm, at: u64) {
    event.active = false;
    event.cleared_at = Some(at);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::create_version;
    use serde_json::json;

    #[test]
    fn combines_delay_and_hysteresis() {
        let mut state = Snapshot::initial();
        state.project.alarm_rules = serde_json::from_value(json!([{
            "id":"test", "name":"P101.Pression", "message":"Pression supérieure",
            "priority":"high", "mode":"high", "threshold":5.0, "deadband":0.5, "delay_ms":1000
        }])).unwrap();
        assert!(create_version(&mut state, "hot").is_ok());
        state.points.get_mut("P101.Pression").unwrap().value = json!(5.1);
        let mut eval = Evaluator::default();
        assert!(eval.evaluate(&state, 10).is_none());
        let mut active = eval.evaluate(&state, 1010).unwrap();
        active.points.get_mut("P101.Pression").unwrap().value = json!(4.8);
        assert!(eval.evaluate(&active, 2010).is_none());
        active.points.get_mut("P101.Pression").unwrap().value = json!(4.4);
        let closed = eval.evaluate(&active, 3010).unwrap();
        assert!(!closed.alarms[0].active);
        assert_eq!(closed.alarms[0].cleared_at, Some(3010));
    }
}
