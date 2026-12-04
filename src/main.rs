use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Write},
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use tower_http::services::ServeDir;

#[derive(Clone, Serialize, Deserialize)]
struct Point {
    value: Value,
    revision: u64,
    quality: String,
    writable: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Alarm {
    id: String,
    name: String,
    message: String,
    active: bool,
    acknowledged: bool,
    at: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Project {
    shapes: Vec<Value>,
    instances: Vec<Value>,
    variables: Vec<Value>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Version {
    id: u64,
    mode: String,
    created_at: u64,
    project: Project,
}

#[derive(Clone, Serialize, Deserialize)]
struct Snapshot {
    #[serde(default)]
    revision: u64,
    points: BTreeMap<String, Point>,
    alarms: Vec<Alarm>,
    project: Project,
    versions: Vec<Version>,
    active_version: Option<u64>,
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
                ("Consigne", json!(5.0), true),
            ] {
                points.insert(
                    format!("{id}.{suffix}"),
                    Point { value, revision: 0, quality: "good".into(), writable },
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
            project: Project { shapes: vec![], instances, variables: vec![] },
            versions: vec![],
            active_version: None,
        }
    }
}

type Shared = Arc<App>;

struct App {
    current: Mutex<Snapshot>,
    file: PathBuf,
    credential: Option<Vec<u8>>,
}

struct Error(StatusCode, String);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut response = (self.0, Json(json!({ "error": self.1 }))).into_response();
        if self.0 == StatusCode::UNAUTHORIZED {
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                header::HeaderValue::from_static("Basic realm=\"SCADA simulator\", charset=\"UTF-8\""),
            );
        }
        response
    }
}

impl App {
    fn authorize(&self, headers: &HeaderMap) -> Result<(), Error> {
        if let Some(expected) = &self.credential {
            let received = headers
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split_once(' '))
                .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("basic"))
                .and_then(|(_, value)| STANDARD.decode(value).ok());
            if !received.is_some_and(|value| value.as_slice().ct_eq(expected).into()) {
                return Err(Error(StatusCode::UNAUTHORIZED, "Authentification requise".into()));
            }
        }
        if headers.get("sec-fetch-site").is_some_and(|site| site == "cross-site") {
            return Err(Error(StatusCode::FORBIDDEN, "Origine non autorisée".into()));
        }
        Ok(())
    }

    async fn update(
        &self,
        headers: &HeaderMap,
        change: impl FnOnce(&mut Snapshot) -> Result<(), Error>,
    ) -> Result<Json<Snapshot>, Error> {
        self.authorize(headers)?;
        let mut current = self.current.lock().await;
        let mut candidate = current.clone();
        change(&mut candidate)?;
        candidate.revision += 1;
        if let Err(error) = save(&self.file, &candidate) {
            eprintln!("State save failed: {error}");
            return Err(Error(StatusCode::INTERNAL_SERVER_ERROR, "Échec de la sauvegarde".into()));
        }
        *current = candidate;
        Ok(Json(current.clone()))
    }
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

async fn read_state(State(app): State<Shared>) -> Json<Snapshot> {
    Json(app.current.lock().await.clone())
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
) -> Result<Json<Snapshot>, Error> {
    app.update(&headers, |state| {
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
) -> Result<Json<Snapshot>, Error> {
    app.update(&headers, |state| {
        let unit = input.name.split('.').next().unwrap_or_default();
        let name = format!("{unit}.Defaut");
        let point = state.points.get_mut(&name).ok_or_else(|| missing("Équipement inconnu"))?;
        let active = point.value != true;
        change_point(point, json!(active));
        if active {
            let run = state.points.get_mut(&format!("{unit}.Marche")).expect("simulated pump run point");
            change_point(run, json!(false));
            state.alarms.push(Alarm {
                id: format!("{unit}-{}-{}", now(), state.alarms.len()),
                name,
                message: format!("Défaut simulé de la pompe {unit}"),
                active: true,
                acknowledged: false,
                at: now(),
            });
        } else if let Some(alarm) = state.alarms.iter_mut().rev().find(|alarm| alarm.name == name && alarm.active) {
            alarm.active = false;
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
) -> Result<Json<Snapshot>, Error> {
    app.update(&headers, |state| {
        let alarm = state.alarms.iter_mut().find(|alarm| alarm.id == input.id)
            .ok_or_else(|| missing("Alarme inconnue"))?;
        alarm.acknowledged = true;
        Ok(())
    }).await
}

async fn project(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<Project>,
) -> Result<Json<Snapshot>, Error> {
    app.update(&headers, |state| {
        state.project = input;
        Ok(())
    }).await
}

#[derive(Deserialize)]
struct Mode {
    mode: String,
}

async fn version(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<Mode>,
) -> Result<Json<Snapshot>, Error> {
    app.update(&headers, |state| {
        let deploy = match input.mode.as_str() {
            "draft" | "save" => false,
            "deploy" | "publish" | "hot" => true,
            _ => return Err(invalid("Mode de version invalide")),
        };
        let id = state.versions.last().map_or(1, |version| version.id + 1);
        state.versions.push(Version {
            id,
            mode: if deploy { "deploy" } else { "draft" }.into(),
            created_at: now(),
            project: state.project.clone(),
        });
        if deploy {
            state.active_version = Some(id);
        }
        Ok(())
    }).await
}

async fn restore(
    State(app): State<Shared>,
    Path(id): Path<u64>,
    headers: HeaderMap,
) -> Result<Json<Snapshot>, Error> {
    app.update(&headers, |state| {
        let version = state.versions.iter().find(|version| version.id == id)
            .ok_or_else(|| missing("Version inconnue"))?;
        state.project = version.project.clone();
        Ok(())
    }).await
}

async fn simulate(app: Shared) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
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
        if changed {
            state.revision += 1;
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let file = PathBuf::from(env::var("SCADA_DATA_FILE").unwrap_or_else(|_| "data/state.json".into()));
    let mut state = match fs::read(&file) {
        Ok(data) => serde_json::from_slice(&data)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Snapshot::initial(),
        Err(error) => return Err(error.into()),
    };
    for unit in ["P101", "P102"] {
        let run = state.points.get_mut(&format!("{unit}.Marche")).ok_or("Missing simulator run point")?;
        change_point(run, json!(false));
        state.points.entry(format!("{unit}.Vitesse")).or_insert(Point {
            value: json!(0.0),
            revision: 0,
            quality: "good".into(),
            writable: false,
        });
    }
    let credential = env::var("SCADA_PASSWORD").ok().filter(|password| !password.is_empty()).map(|password| {
        let user = env::var("SCADA_USERNAME").unwrap_or_else(|_| "admin".into());
        format!("{user}:{password}").into_bytes()
    });
    let app = Arc::new(App { current: Mutex::new(state), file, credential });
    tokio::spawn(simulate(app.clone()));
    let web = env::var("SCADA_WEB_DIR").unwrap_or_else(|_| "web".into());
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/api/state", get(read_state))
        .route("/api/command", post(command))
        .route("/api/alarms/ack", post(acknowledge))
        .route("/api/demo/toggle", post(toggle))
        .route("/api/project", put(project))
        .route("/api/versions", post(version))
        .route("/api/versions/{id}/restore", post(restore))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .fallback_service(ServeDir::new(web))
        .with_state(app);
    let address = env::var("SCADA_BIND").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let listener = tokio::net::TcpListener::bind(&address).await?;
    eprintln!("SCADA simulator listening on {}", listener.local_addr()?);
    axum::serve(listener, router).await?;
    Ok(())
}

