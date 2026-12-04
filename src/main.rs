mod alarms;
mod identity;
mod modbus;
mod plant;

use identity::{Identity, IdentityError, Principal, Role};

use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    env, fs,
    io::{self, Write},
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use tower_http::services::ServeDir;

#[derive(Clone, Serialize, Deserialize)]
struct Point {
    value: Value,
    revision: u64,
    quality: String,
    writable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<modbus::PointSource>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Alarm {
    id: String,
    name: String,
    message: String,
    #[serde(default)]
    priority: String,
    active: bool,
    acknowledged: bool,
    at: u64,
    #[serde(default)]
    rule_id: Option<String>,
    #[serde(default)]
    cleared_at: Option<u64>,
    #[serde(default)]
    ack_at: Option<u64>,
    #[serde(default)]
    ack_by: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Project {
    shapes: Vec<Value>,
    instances: Vec<Value>,
    variables: Vec<Value>,
    #[serde(default)]
    views: Vec<ProjectView>,
    #[serde(default)]
    alarm_rules: Vec<alarms::Rule>,
}

#[derive(Clone, Serialize, Deserialize)]
struct ProjectView {
    id: String,
    name: String,
    shapes: Vec<Value>,
}

const STARTUP_SETPOINT: f64 = 5.0;
const MAX_ALARMS: usize = 256;
const MAX_JOURNAL: usize = 512;
const MAX_VERSIONS: usize = 32;
const MAX_PROJECT_BYTES: usize = 128 * 1024;
const MAX_PROJECT_ITEMS: usize = 256;
const MAX_INSTANCE_BINDINGS: usize = 32;
const MAX_PROJECT_VIEWS: usize = 16;

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128 && name.trim() == name
        && !name.chars().any(char::is_control)
}

impl Project {
    fn validate(&self, points: &BTreeMap<String, Point>) -> Result<(), Error> {
        if [self.shapes.len(), self.instances.len(), self.variables.len()]
            .into_iter().any(|count| count > MAX_PROJECT_ITEMS)
            || self.views.len() > MAX_PROJECT_VIEWS
            || serde_json::to_vec(self).map_or(true, |data| data.len() > MAX_PROJECT_BYTES)
        {
            return Err(invalid("Projet trop volumineux"));
        }

        let mut names = BTreeSet::new();
        for variable in &self.variables {
            let name = variable.as_str()
                .or_else(|| variable.get("name").or_else(|| variable.get("id")).and_then(Value::as_str))
                .filter(|name| valid_name(name))
                .ok_or_else(|| invalid("Nom de variable invalide"))?;
            if !names.insert(name) {
                return Err(invalid("Variable en double"));
            }
        }
        let valid_binding = |reference: &Value| reference.as_str().is_some_and(|name| {
            name.is_empty() || names.contains(name) || points.contains_key(name)
        });

        alarms::validate(&self.alarm_rules, points, &names)?;
        Self::validate_shapes(&self.shapes, &valid_binding)?;
        let mut view_ids = BTreeSet::new();
        for view in &self.views {
            if !valid_name(&view.id) || !valid_name(&view.name) || !view_ids.insert(&view.id) {
                return Err(invalid("Identifiant ou libellé de vue invalide"));
            }
            Self::validate_shapes(&view.shapes, &valid_binding)?;
        }

        let mut instance_ids = BTreeSet::new();
        for instance in &self.instances {
            let id = instance.get("id").and_then(Value::as_str)
                .filter(|name| valid_name(name))
                .ok_or_else(|| invalid("Identifiant d’instance invalide"))?;
            let bindings = instance.get("bindings").and_then(Value::as_object)
                .ok_or_else(|| invalid("Liaisons d’instance invalides"))?;
            if !instance_ids.insert(id)
                || !instance.get("type").and_then(Value::as_str).is_some_and(valid_name)
                || bindings.len() > MAX_INSTANCE_BINDINGS
                || bindings.iter().any(|(name, binding)| !valid_name(name) || !valid_binding(binding))
            {
                return Err(invalid("Instance ou liaison invalide"));
            }
        }
        Ok(())
    }
    fn validate_shapes(
        shapes: &[Value],
        valid_binding: &impl Fn(&Value) -> bool,
    ) -> Result<(), Error> {
        if shapes.len() > MAX_PROJECT_ITEMS {
            return Err(invalid("Vue trop volumineuse"));
        }
        let mut shape_ids = BTreeSet::new();
        for shape in shapes {
            let id = shape.get("id").and_then(Value::as_str)
                .filter(|name| valid_name(name))
                .ok_or_else(|| invalid("Identifiant de forme invalide"))?;
            let kind = shape.get("type").and_then(Value::as_str);
            if !shape_ids.insert(id)
                || !matches!(kind, Some("rect" | "ellipse" | "line" | "text" | "path"))
                || shape.get("binding").is_some_and(|binding| !valid_binding(binding))
            {
                return Err(invalid("Forme ou liaison invalide"));
            }
            if kind == Some("path") && !shape.get("d").and_then(Value::as_str).is_some_and(|path| {
                path.len() <= 2000 && path.chars().all(|ch| {
                    ch.is_ascii_digit() || ch.is_whitespace() || ".,+-EeMmZzLlHhVvCcSsQqTtAa".contains(ch)
                })
            }) {
                return Err(invalid("Chemin SVG invalide"));
            }
        }

        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Version {
    id: u64,
    mode: String,
    created_at: u64,
    project: Project,
}

#[derive(Clone, Serialize, Deserialize)]
struct JournalEntry {
    at: u64,
    actor: String,
    action: String,
    target: String,
    revision: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Snapshot {
    #[serde(default)]
    revision: u64,
    points: BTreeMap<String, Point>,
    alarms: Vec<Alarm>,
    project: Project,
    #[serde(default)]
    project_revision: u64,
    versions: Vec<Version>,
    active_version: Option<u64>,
    #[serde(default)]
    pending_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next_version_id: Option<u64>,
    #[serde(default)]
    journal: VecDeque<JournalEntry>,
}

impl Snapshot {
    fn initial() -> Self {
        let mut points = BTreeMap::new();
        let mut instances = Vec::new();
        for id in ["P101", "P102"] {
            for (suffix, value, writable) in [
                ("Marche", json!(false), true),
                ("Defaut", json!(false), false),
                ("Pression", json!(0.0), false),
                ("Vitesse", json!(0.0), false),
                ("Consigne", json!(STARTUP_SETPOINT), true),
            ] {
                points.insert(
                    format!("{id}.{suffix}"),
                    Point { value, revision: 0, quality: "good".into(), writable, source: None },
                );
            }
            instances.push(json!({
                "id": id,
                "type": "pump",
                "bindings": {
                    "run": format!("{id}.Marche"),
                    "fault": format!("{id}.Defaut"),
                    "pressure": format!("{id}.Pression"),
                    "speed": format!("{id}.Vitesse"),
                    "setpoint": format!("{id}.Consigne"),
                }
            }));
        }
        Self {
            revision: 0,
            points,
            alarms: vec![],
            project: Project { shapes: vec![], instances, variables: vec![], views: vec![], alarm_rules: vec![] },
            project_revision: 0,
            versions: vec![],
            active_version: None,
            pending_version: None,
            next_version_id: None,
            journal: VecDeque::new(),
        }
    }
}

type Shared = Arc<App>;

struct App {
    current: Mutex<Snapshot>,
    file: PathBuf,
    identity: Identity,
    history: std::sync::Mutex<plant::Historian>,
    started: std::time::Instant,
    devices: std::sync::Mutex<BTreeMap<String, modbus::Status>>,
}

struct Error(StatusCode, String);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        ([(header::CACHE_CONTROL, "no-store")], (self.0, Json(json!({ "error": self.1 })))).into_response()
    }
}

impl From<IdentityError> for Error {
    fn from(error: IdentityError) -> Self { Self(error.0, error.1.into()) }
}

impl App {
    async fn authorize(&self, headers: &HeaderMap, role: Role) -> Result<Principal, Error> {
        if headers.get("sec-fetch-site").is_some_and(|site| site == "cross-site") {
            return Err(Error(StatusCode::FORBIDDEN, "Origine non autorisée".into()));
        }
        Ok(self.identity.require(headers, role).await?)
    }

    async fn update(
        &self,
        headers: &HeaderMap,
        role: Role,
        action: &str,
        target: &str,
        change: impl FnOnce(&mut Snapshot) -> Result<(), Error>,
    ) -> Result<Json<Value>, Error> {
        let principal = self.authorize(headers, role).await?;
        let mut current = self.current.lock().await;
        let mut candidate = current.clone();
        change(&mut candidate)?;
        candidate.revision += 1;
        candidate.journal.push_back(JournalEntry {
            at: now(),
            actor: principal.username,
            action: action.into(),
            target: target.into(),
            revision: candidate.revision,
        });
        if candidate.journal.len() > MAX_JOURNAL { candidate.journal.pop_front(); }
        if let Err(error) = save(&self.file, &candidate) {
            eprintln!("{}", json!({"event":"state_save_failed","error":error.to_string()}));
            return Err(Error(StatusCode::INTERNAL_SERVER_ERROR, "Échec de la sauvegarde".into()));
        }
        *current = candidate;
        Ok(Json(public_snapshot(&current, true, principal.role)))
    }
}

fn public_snapshot(current: &Snapshot, compact: bool, role: Role) -> Value {
    let mut snapshot = current.clone();
    snapshot.journal.clear();
    if role < Role::Engineer {
        snapshot.project.alarm_rules.clear();
        snapshot.versions.retain(|version| Some(version.id) == snapshot.active_version);
        if let Some(active) = snapshot.versions.first() {
            snapshot.project = active.project.clone();
        } else {
            snapshot.project = Snapshot::initial().project;
        }
        snapshot.project.alarm_rules.clear();
        for version in &mut snapshot.versions { version.project.alarm_rules.clear(); }
        snapshot.pending_version = None;
    }
    if compact {
        for version in &mut snapshot.versions {
            if Some(version.id) != snapshot.active_version {
                version.project.shapes.clear();
                version.project.instances.clear();
                version.project.variables.clear();
                version.project.views.clear();
                version.project.alarm_rules.clear();
            }
        }
    }
    let mut wire = serde_json::to_value(snapshot).expect("snapshot serializes");
    wire.as_object_mut().expect("snapshot is an object").remove("journal");
    wire
}

fn save(path: &FsPath, state: &Snapshot) -> io::Result<()> {
    let directory = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(FsPath::new("."));
    fs::create_dir_all(directory)?;
    let mut temp = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(temp.as_file_mut(), state)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    #[cfg(unix)]
    if let Err(error) = fs::File::open(directory).and_then(|directory| directory.sync_all()) {
        eprintln!("State directory sync failed: {error}");
    }
    Ok(())
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn missing(message: &str) -> Error {
    Error(StatusCode::NOT_FOUND, message.into())
}

fn invalid(message: &str) -> Error {
    Error(StatusCode::UNPROCESSABLE_ENTITY, message.into())
}

fn change_point(point: &mut Point, value: Value) {
    if point.value != value {
        point.value = value;
        point.revision += 1;
    }
}

#[derive(Deserialize)]
struct StateQuery {
    #[serde(default)]
    compact: bool,
}

async fn read_state(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<StateQuery>,
) -> Result<impl IntoResponse, Error> {
    let principal = app.authorize(&headers, Role::Viewer).await?;
    let state = app.current.lock().await;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(public_snapshot(&state, query.compact, principal.role))))
}

#[derive(Deserialize)]
struct JournalQuery { limit: Option<usize> }

async fn journal(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<JournalQuery>,
) -> Result<impl IntoResponse, Error> {
    app.authorize(&headers, Role::Engineer).await?;
    let state = app.current.lock().await;
    let limit = query.limit.unwrap_or(40).clamp(1, MAX_JOURNAL);
    let events: Vec<_> = state.journal.iter().rev().take(limit).collect();
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(json!({"events": events}))))
}

#[derive(Deserialize)]
struct Command {
    name: String,
    value: Value,
    revision: u64,
}

async fn command(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<Command>,
) -> Result<Json<Value>, Error> {
    app.update(&headers, Role::Operator, "Commande", &input.name.clone(), |state| {
        let (unit, field) = input.name.split_once('.').ok_or_else(|| invalid("Variable invalide"))?;
        let point = state.points.get(&input.name).ok_or_else(|| missing("Variable inconnue"))?;
        if !point.writable {
            return Err(Error(StatusCode::FORBIDDEN, "Variable en lecture seule".into()));
        }
        if point.revision != input.revision {
            return Err(Error(StatusCode::CONFLICT, "Révision obsolète".into()));
        }
        match field {
            "Marche" if input.value.is_boolean() => {
                if input.value == true && state.points[&format!("{unit}.Defaut")].value == true {
                    return Err(Error(StatusCode::CONFLICT, "Démarrage bloqué par le défaut simulé".into()));
                }
            }
            "Ouverte" if unit == "XV101" && input.value.is_boolean() => {}
            "Consigne" if input.value.as_f64().is_some_and(|v| (0.0..=10.0).contains(&v)) => {}
            _ => return Err(invalid("Valeur de commande invalide")),
        }
        change_point(state.points.get_mut(&input.name).expect("point checked"), input.value);
        Ok(())
    }).await
}

#[derive(Deserialize)]
struct Named {
    name: String,
}

async fn toggle(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<Named>,
) -> Result<Json<Value>, Error> {
    app.update(&headers, Role::Engineer, "Simulation de défaut", &input.name, |state| {
        let unit = input.name.split('.').next().unwrap_or_default();
        let name = format!("{unit}.Defaut");
        let point = state.points.get_mut(&name).ok_or_else(|| missing("Équipement inconnu"))?;
        let active = point.value != true;
        change_point(point, json!(active));
        if active {
            while state.alarms.len() >= MAX_ALARMS {
                let index = state.alarms.iter().position(|alarm| !alarm.active && alarm.acknowledged)
                    .ok_or_else(|| Error(StatusCode::CONFLICT, "Historique des alarmes plein".into()))?;
                state.alarms.remove(index);
            }
            let run = state.points.get_mut(&format!("{unit}.Marche")).expect("simulated pump run point");
            change_point(run, json!(false));
            state.alarms.push(Alarm {
                id: format!("{unit}-{}-{}", now(), state.revision),
                name,
                message: format!("Défaut simulé de la pompe {unit}"),
                priority: if unit == "P101" { "Haute" } else { "Moyenne" }.into(),
                active: true,
                acknowledged: false,
                at: now(), rule_id: None, cleared_at: None, ack_at: None, ack_by: None,
            });
        } else if let Some(alarm) = state.alarms.iter_mut().rev().find(|alarm| alarm.name == name && alarm.active && alarm.rule_id.is_none()) {
            alarms::close(alarm, now());
        }
        Ok(())
    }).await
}

#[derive(Deserialize)]
struct AlarmId {
    id: String,
}

async fn acknowledge(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<AlarmId>,
) -> Result<Json<Value>, Error> {
    let operator = app.authorize(&headers, Role::Operator).await?.username;
    app.update(&headers, Role::Operator, "Acquittement", &input.id, |state| {
        let alarm = state.alarms.iter_mut().find(|alarm| alarm.id == input.id)
            .ok_or_else(|| missing("Alarme inconnue"))?;
        if !alarm.acknowledged {
            alarm.acknowledged = true;
            alarm.ack_at = Some(now());
            alarm.ack_by = Some(operator);
        }
        Ok(())
    }).await
}

#[derive(Deserialize)]
#[serde(untagged)]
enum DraftUpdate {
    Revisioned { project: Project, expected_revision: u64 },
    Legacy(Project),
}

fn check_project_revision(state: &Snapshot, expected: Option<u64>) -> Result<(), Error> {
    if expected.is_some_and(|revision| revision != state.project_revision) {
        return Err(Error(StatusCode::CONFLICT, "Le brouillon a été modifié. Rechargez le projet avant de réessayer.".into()));
    }
    Ok(())
}

async fn project(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<DraftUpdate>,
) -> Result<Json<Value>, Error> {
    app.update(&headers, Role::Engineer, "Enregistrement du brouillon", "Projet", |state| {
        let (input, expected) = match input {
            DraftUpdate::Revisioned { project, expected_revision } => (project, Some(expected_revision)),
            DraftUpdate::Legacy(project) => (project, None),
        };
        check_project_revision(state, expected)?;
        input.validate(&state.points)?;
        state.project = input;
        state.project_revision += 1;
        Ok(())
    }).await
}

#[derive(Deserialize)]
struct Mode {
    mode: String,
    expected_revision: Option<u64>,
}

fn next_version_id(state: &Snapshot) -> Result<u64, Error> {
    match state.next_version_id {
        Some(id) => Ok(id),
        None => state.versions.iter().map(|version| version.id).max().unwrap_or_default()
            .checked_add(1).ok_or_else(|| invalid("Identifiants de version épuisés")),
    }
}

fn create_version(state: &mut Snapshot, mode: &str) -> Result<(), Error> {
    let mode = match mode {
        "draft" | "save" => "draft",
        "deploy" | "publish" | "hot" => "deploy",
        "cold" => "cold",
        _ => return Err(invalid("Mode de version invalide")),
    };
    if state.versions.len() >= MAX_VERSIONS {
        return Err(Error(StatusCode::CONFLICT, "Limite des versions atteinte".into()));
    }
    state.project.validate(&state.points)?;
    let id = next_version_id(state)?;
    state.next_version_id = Some(id.checked_add(1)
        .ok_or_else(|| invalid("Identifiants de version épuisés"))?);
    state.versions.push(Version { id, mode: mode.into(), created_at: now(), project: state.project.clone() });
    match mode {
        "deploy" => {
            state.active_version = Some(id);
            state.pending_version = None;
        }
        "cold" => state.pending_version = Some(id),
        _ => {}
    }
    Ok(())
}

fn prune_version(state: &mut Snapshot, id: u64) -> Result<(), Error> {
    if state.active_version == Some(id) || state.pending_version == Some(id) {
        return Err(Error(StatusCode::CONFLICT, "Version active ou en attente".into()));
    }
    let index = state.versions.iter().position(|version| version.id == id)
        .ok_or_else(|| missing("Version inconnue"))?;
    state.next_version_id = Some(next_version_id(state)?);
    state.versions.remove(index);
    Ok(())
}

fn activate_pending(state: &mut Snapshot) -> io::Result<bool> {
    let Some(id) = state.pending_version else { return Ok(false); };
    let pending = state.versions.iter().find(|version| version.id == id && version.mode == "cold")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Missing pending simulator version"))?;
    pending.project.validate(&state.points)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.1))?;
    state.active_version = Some(id);
    state.pending_version = None;
    state.revision += 1;
    Ok(true)
}

async fn version(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<Mode>,
) -> Result<Json<Value>, Error> {
    app.update(&headers, Role::Engineer, "Création de version", &input.mode, |state| {
        check_project_revision(state, input.expected_revision)?;
        create_version(state, &input.mode)
    }).await
}

async fn remove_version(
    State(app): State<Shared>,
    Path(id): Path<u64>,
    headers: HeaderMap,
) -> Result<Json<Value>, Error> {
    app.update(&headers, Role::Engineer, "Suppression de version", &id.to_string(), |state| prune_version(state, id)).await
}

async fn restore(
    State(app): State<Shared>,
    Path(id): Path<u64>,
    headers: HeaderMap,
) -> Result<Json<Value>, Error> {
    app.update(&headers, Role::Engineer, "Restauration au brouillon", &id.to_string(), |state| {
        let version = state.versions.iter().find(|version| version.id == id)
            .ok_or_else(|| missing("Version inconnue"))?;
        state.project = version.project.clone();
        state.project_revision += 1;
        Ok(())
    }).await
}

async fn simulate(app: Shared) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut sample_countdown = 0;
    let mut alarms = alarms::Evaluator::default();
    loop {
        tick.tick().await;
        let mut state = app.current.lock().await;
        let mut changed = false;
        for unit in ["P101", "P102"] {
            let target = if state.points[&format!("{unit}.Marche")].value == true {
                state.points[&format!("{unit}.Consigne")].value.as_f64().unwrap_or_default()
            } else {
                0.0
            };
            let point = state.points.get_mut(&format!("{unit}.Pression")).expect("simulated pressure point");
            let current = point.value.as_f64().unwrap_or_default();
            let delta = (target - current).clamp(-0.5, 0.5);
            let next = ((current + delta) * 100.0).round() / 100.0;
            changed |= point.value != json!(next);
            change_point(point, json!(next));
            let point = state.points.get_mut(&format!("{unit}.Vitesse")).expect("simulated speed point");
            change_point(point, json!((next * 10.0).round()));
        }
        changed |= plant::advance(&mut state.points);
        if changed {
            state.revision += 1;
        }
        if let Some(mut updated) = alarms.evaluate(&state, now()) {
            updated.revision += 1;
            match save(&app.file, &updated) {
                Ok(()) => *state = updated,
                Err(error) => eprintln!("{}", json!({"event":"alarm_save_failed","error":error.to_string()})),
            }
        }
        drop(state);
        if sample_countdown == 0 {
            plant::record(&app).await;
            sample_countdown = 4;
        } else {
            sample_countdown -= 1;
        }
    }
}

fn reset_simulator_on_startup(state: &mut Snapshot) -> io::Result<()> {
    let transient: BTreeSet<_> = state.active_version
        .and_then(|id| state.versions.iter().find(|version| version.id == id))
        .into_iter()
        .flat_map(|version| &version.project.variables)
        .filter(|variable| variable.get("persist") == Some(&Value::Bool(false)))
        .filter_map(|variable| variable.get("name").or_else(|| variable.get("id")))
        .filter_map(Value::as_str)
        .collect();
    let mut changed = false;
    for unit in ["P101", "P102"] {
        let run = state.points.get_mut(&format!("{unit}.Marche"))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Missing simulator run point"))?;
        changed |= run.value != false;
        change_point(run, json!(false));
        let name = format!("{unit}.Consigne");
        if transient.contains(name.as_str()) {
            let point = state.points.get_mut(&name)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Missing simulator setpoint"))?;
            changed |= point.value != json!(STARTUP_SETPOINT);
            change_point(point, json!(STARTUP_SETPOINT));
        }
        state.points.entry(format!("{unit}.Vitesse")).or_insert(Point {
            value: json!(0.0),
            revision: 0,
            quality: "good".into(),
            writable: false,
            source: None,
        });
    }
    if changed {
        state.revision += 1;
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let file = PathBuf::from(env::var("SCADA_DATA_FILE").unwrap_or_else(|_| "data/state.json".into()));
    let mut state = match fs::read(&file) {
        Ok(data) => serde_json::from_slice(&data)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Snapshot::initial(),
        Err(error) => return Err(error.into()),
    };
    let address = env::var("SCADA_BIND").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let listener = tokio::net::TcpListener::bind(&address).await?;
    plant::install(&mut state.points);
    let identity = Identity::load(file.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(FsPath::new(".")))?;
    let modbus_devices = modbus::configure(&mut state.points, identity.protected())?;
    let promoted = activate_pending(&mut state)?;
    reset_simulator_on_startup(&mut state)?;
    if promoted {
        save(&file, &state)?;
    }
    let history = std::sync::Mutex::new(plant::Historian::load(file.with_file_name("history.jsonl")));
    let app = Arc::new(App {
        current: Mutex::new(state), file, identity: identity.clone(), history, started: plant::clock(), devices: Default::default(),
    });
    tokio::spawn(simulate(app.clone()));
    modbus::start(&app, modbus_devices);
    let web = env::var("SCADA_WEB_DIR").unwrap_or_else(|_| "web".into());
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/api/state", get(read_state))
        .route("/api/history", get(plant::history))
        .route("/api/gateway", get(plant::gateway))
        .route("/api/journal", get(journal))
        .route("/api/command", post(command))
        .route("/api/alarms/ack", post(acknowledge))
        .route("/api/demo/toggle", post(toggle))
        .route("/api/project", put(project))
        .route("/api/versions", post(version))
        .route("/api/versions/{id}", delete(remove_version))
        .route("/api/versions/{id}/restore", post(restore))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .fallback_service(ServeDir::new(web))
        .with_state(app)
        .merge(identity::router().with_state(identity));
    eprintln!("SCADA simulator listening on {}", listener.local_addr()?);
    axum::serve(listener, router).await?;
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_activation_and_version_prune() {
        let mut state = Snapshot::initial();
        assert!(create_version(&mut state, "hot").is_ok());
        assert!(create_version(&mut state, "cold").is_ok());
        assert_eq!(state.active_version, Some(1));
        assert_eq!(state.pending_version, Some(2));
        assert!(matches!(prune_version(&mut state, 1), Err(Error(StatusCode::CONFLICT, _))));
        assert!(matches!(prune_version(&mut state, 2), Err(Error(StatusCode::CONFLICT, _))));
        assert!(activate_pending(&mut state).unwrap());
        assert_eq!(state.active_version, Some(2));
        assert_eq!(state.pending_version, None);
        assert!(create_version(&mut state, "cold").is_ok());
        assert!(create_version(&mut state, "hot").is_ok());
        assert!(!activate_pending(&mut state).unwrap());
        assert!(prune_version(&mut state, 3).is_ok());
        assert!(create_version(&mut state, "draft").is_ok());
        assert!(prune_version(&mut state, 5).is_ok());
        assert!(create_version(&mut state, "draft").is_ok());
        assert_eq!(state.versions.last().map(|version| version.id), Some(6));
    }


    #[test]
    fn startup_uses_published_setpoint_persistence() {
        let mut state = Snapshot::initial();
        state.project.variables.push(json!({"name": "P102.Consigne", "persist": false}));
        let mut published = state.project.clone();
        published.variables = vec![json!({"name": "P101.Consigne", "persist": false})];
        state.versions.push(Version { id: 1, mode: "deploy".into(), created_at: 0, project: published });
        state.active_version = Some(1);
        change_point(state.points.get_mut("P101.Consigne").unwrap(), json!(8.0));
        change_point(state.points.get_mut("P102.Consigne").unwrap(), json!(7.0));
        change_point(state.points.get_mut("P101.Marche").unwrap(), json!(true));

        reset_simulator_on_startup(&mut state).unwrap();

        assert_eq!(state.points["P101.Consigne"].value, json!(STARTUP_SETPOINT));
        assert_eq!(state.points["P102.Consigne"].value, json!(7.0));
        assert_eq!(state.points["P101.Marche"].value, json!(false));
    }

    #[test]
    fn accepts_builtin_and_project_binding_targets() {
        let mut state = Snapshot::initial();
        state.project.variables.push(json!({"name": "Niveau cuve"}));
        state.project.shapes.push(json!({"id":"shape-1", "type":"text", "binding":"Niveau cuve"}));
        assert!(state.project.validate(&state.points).is_ok());
    }

    #[test]
    fn rejects_unknown_binding_and_duplicate_shape() {
        let mut state = Snapshot::initial();
        let shape = json!({"id":"shape-1", "type":"text", "binding":"P102.Pression"});
        state.project.shapes.push(json!({"id":"shape-1", "type":"text", "binding":"absent"}));
        assert!(matches!(state.project.validate(&state.points), Err(Error(StatusCode::UNPROCESSABLE_ENTITY, _))));
        state.project.shapes = vec![shape.clone(), shape];
        assert!(state.project.validate(&state.points).is_err());
    }
}