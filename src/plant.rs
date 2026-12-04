use super::{change_point, now, Error, Point, Role, Shared};
use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    time::Instant,
};

const CALCULATED: [(&str, f64); 3] = [
    ("T101.Niveau", 71.0),
    ("T102.Niveau", 36.0),
    ("F101.Debit", 0.0),
];
const TRENDS: [&str; 10] = [
    "T101.Niveau", "T102.Niveau", "F101.Debit", "XV101.Ouverte", "P101.Pression",
    "P102.Pression", "P101.Vitesse", "P102.Vitesse", "P101.Consigne", "P102.Consigne",
];
const FRAMES: usize = 8640;
const MAX_LOG: u64 = 4 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Sample {
    at: u64,
    value: Value,
    quality: String,
}

#[derive(Serialize, Deserialize)]
struct Frame {
    at: u64,
    values: BTreeMap<String, (Value, String)>,
}

pub(super) struct Historian {
    path: PathBuf,
    length: u64,
    frames: VecDeque<Frame>,
}

impl Historian {
    pub fn load(path: PathBuf) -> Self {
        let length = path.metadata().map_or(0, |metadata| metadata.len());
        let mut store = Self { path, length, frames: VecDeque::new() };
        for file in [store.path.with_extension("previous"), store.path.clone()] {
            match Self::read(&file) {
                Ok(frames) => frames.into_iter().for_each(|frame| store.push(frame)),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => eprintln!("{}", json!({"event":"history_read_failed","error":error.to_string()})),
            }
        }
        store
    }

    fn read(path: &Path) -> io::Result<VecDeque<Frame>> {
        if path.metadata()?.len() > MAX_LOG + 8192 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Historian log exceeds size limit"));
        }
        let mut history = VecDeque::new();
        for line in BufReader::new(File::open(path)?).lines() {
            let line = line?;
            if let Ok(frame) = serde_json::from_str(&line) {
                if history.len() == FRAMES { history.pop_front(); }
                history.push_back(frame);
            }
        }
        Ok(history)
    }

    fn push(&mut self, frame: Frame) {
        if self.frames.len() == FRAMES { self.frames.pop_front(); }
        self.frames.push_back(frame);
    }

    fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        if self.length + bytes.len() as u64 > MAX_LOG {
            let previous = self.path.with_extension("previous");
            match fs::remove_file(&previous) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            fs::rename(&self.path, previous)?;
            self.length = 0;
        }
        if let Some(parent) = self.path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(&self.path)?;
        file.write_all(bytes)?;
        self.length += bytes.len() as u64;
        Ok(())
    }

    fn samples(&self, name: &str, limit: usize) -> Vec<Sample> {
        self.frames.iter().rev().filter_map(|frame| {
            let (value, quality) = frame.values.get(name)?;
            Some(Sample { at: frame.at, value: value.clone(), quality: quality.clone() })
        }).take(limit).collect::<Vec<_>>().into_iter().rev().collect()
    }
}

pub(super) fn install(points: &mut BTreeMap<String, Point>) {
    for (name, start) in CALCULATED {
        points.entry(name.into()).or_insert(Point {
            value: json!(start), revision: 0, quality: "good".into(), writable: false, source: None,
        });
    }
    points.entry("XV101.Ouverte".into()).or_insert(Point {
        value: json!(true), revision: 0, quality: "good".into(), writable: true, source: None,
    });
}

pub(super) fn advance(points: &mut BTreeMap<String, Point>) -> bool {
    let number = |name: &str| points.get(name).and_then(|point| point.value.as_f64()).unwrap_or_default();
    let old_flow = number("F101.Debit");
    let old_feed_level = number("T101.Niveau");
    let old_buffer_level = number("T102.Niveau");
    let open = points.get("XV101.Ouverte").is_some_and(|point| point.value == true);
    let target = if open { (number("P101.Pression") + number("P102.Pression")) * 2.15 } else { 0.0 };
    let flow = old_flow + (target - old_flow).clamp(-1.8, 1.8);
    let moved = (flow / 3600.0) * 1.7;
    let feed_level = (old_feed_level + 0.006 - moved).clamp(5.0, 99.0);
    let buffer_level = (old_buffer_level + moved - 0.004).clamp(4.0, 98.0);
    let mut changed = false;
    for (name, value) in [("F101.Debit", flow), ("T101.Niveau", feed_level), ("T102.Niveau", buffer_level)] {
        let point = points.get_mut(name).expect("installed simulated point");
        let value = json!((value * 10000.0).round() / 10000.0);
        changed |= point.value != value;
        change_point(point, value);
    }
    changed
}

pub(super) async fn record(app: &Shared) {
    let frame = {
        let state = app.current.lock().await;
        Frame {
            at: now(),
            values: TRENDS.iter().filter_map(|name| {
                let point = state.points.get(*name)?;
                Some(((*name).to_owned(), (point.value.clone(), point.quality.clone())))
            }).collect(),
        }
    };
    let app = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut history = app.history.lock().unwrap_or_else(|error| error.into_inner());
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        history.push(frame);
        history.append(&bytes)
    }).await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => eprintln!("{}", json!({"event":"history_write_failed","error":error.to_string()})),
        Err(error) => eprintln!("{}", json!({"event":"history_worker_failed","error":error.to_string()})),
    }
}

#[derive(Deserialize)]
pub(super) struct HistoryQuery { name: String, limit: Option<usize> }

pub(super) async fn history(
    State(app): State<Shared>, headers: HeaderMap, Query(query): Query<HistoryQuery>,
) -> Result<impl IntoResponse, Error> {
    app.authorize(&headers, Role::Viewer).await?;
    if !TRENDS.contains(&query.name.as_str()) {
        return Err(Error(StatusCode::NOT_FOUND, "Variable non historisée".into()));
    }
    let limit = query.limit.unwrap_or(120).clamp(1, FRAMES);
    let samples = app.history.lock().unwrap_or_else(|error| error.into_inner()).samples(&query.name, limit);
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(json!({"name":query.name,"samples":samples}))))
}

pub(super) async fn gateway(
    State(app): State<Shared>, headers: HeaderMap,
) -> Result<impl IntoResponse, Error> {
    app.authorize(&headers, Role::Engineer).await?;
    let state = app.current.lock().await;
    let uptime = app.started.elapsed();
    let field_devices: Vec<_> = app.devices.lock().unwrap_or_else(|error| error.into_inner()).values().cloned().collect();
    let mode = if field_devices.is_empty() { "simulation" } else { "supervision Modbus et simulation" };
    let mut devices = vec![json!({
        "id": "SIM-01", "name": "Station de transfert",
        "protocol": "Simulateur", "status": "online", "points": 14, "updated_at": now()
    })];
    devices.extend(field_devices.iter().map(|device| json!(device)));
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(json!({
        "service": "Gaia SCADA",
        "release": env!("CARGO_PKG_VERSION"),
        "started_at": now().saturating_sub(uptime.as_millis() as u64),
        "uptime_s": uptime.as_secs(),
        "storage": "JSON + historique circulaire",
        "mode": mode,
        "points": state.points.len(),
        "active_alarms": state.alarms.iter().filter(|alarm| alarm.active).count(),
        "devices": devices,
        "active_version": state.active_version,
        "pending_version": state.pending_version,
    }))))
}

pub(super) fn clock() -> Instant { Instant::now() }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_valve_reduces_simulated_flow() {
        let mut points = BTreeMap::new();
        install(&mut points);
        points.get_mut("F101.Debit").unwrap().value = json!(6.0);
        points.get_mut("XV101.Ouverte").unwrap().value = json!(false);
        assert!(advance(&mut points));
        assert_eq!(points["F101.Debit"].value, json!(4.2));
    }

    #[test]
    fn historian_reloads_samples_in_chronological_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut history = Historian::load(path.clone());
        for at in [1, 2, 3] {
            let frame = Frame { at, values: BTreeMap::from([("F101.Debit".into(), (json!(at), "good".into()))]) };
            let mut bytes = serde_json::to_vec(&frame).unwrap();
            bytes.push(b'\n');
            history.append(&bytes).unwrap();
        }
        let history = Historian::load(path);
        let samples = history.samples("F101.Debit", 2);
        assert_eq!(samples.iter().map(|sample| sample.at).collect::<Vec<_>>(), [2, 3]);
    }
}
