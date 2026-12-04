use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    env, fs,
    io::{self, Write},
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Semaphore};

const COOKIE: &str = "scada_session";
const SESSION_TTL: Duration = Duration::from_secs(8 * 60 * 60);
const ATTEMPT_WINDOW: Duration = Duration::from_secs(60);
const MAX_USER_ATTEMPTS: usize = 8;
const MAX_TOTAL_ATTEMPTS: usize = 60;
const MAX_ACCOUNTS: usize = 128;
const MAX_SESSIONS: usize = 256;
const MAX_PASSWORD_BYTES: usize = 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    Viewer,
    Operator,
    Engineer,
    Admin,
}

#[derive(Clone, Debug)]
pub(crate) struct Principal {
    pub(crate) username: String,
    pub(crate) role: Role,
    pub(crate) authenticated: bool,
}

#[derive(Clone)]
pub(crate) struct Identity(Arc<IdentityInner>);

struct IdentityInner {
    account_file: PathBuf,
    protected: bool,
    secure_cookie: bool,
    dummy_hash: Option<String>,
    kdf_slots: Arc<Semaphore>,
    state: Mutex<IdentityState>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Account {
    hash: String,
    role: Role,
    enabled: bool,
}

#[derive(Serialize)]
struct AccountSummary {
    username: String,
    role: Role,
    enabled: bool,
}

struct Session {
    username: String,
    expires_at: Instant,
}

struct IdentityState {
    accounts: BTreeMap<String, Account>,
    sessions: HashMap<String, Session>,
    attempts: Vec<(Instant, String)>,
}

#[derive(Debug)]
pub(crate) struct IdentityError(pub(crate) StatusCode, pub(crate) &'static str);

impl IntoResponse for IdentityError {
    fn into_response(self) -> Response {
        let mut response = (self.0, Json(json!({"error": self.1}))).into_response();
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }
}

fn invalid(message: &'static str) -> IdentityError {
    IdentityError(StatusCode::BAD_REQUEST, message)
}

fn unauthorized() -> IdentityError {
    IdentityError(StatusCode::UNAUTHORIZED, "Identifiants ou session invalides")
}

fn forbidden() -> IdentityError {
    IdentityError(StatusCode::FORBIDDEN, "Droits insuffisants")
}

fn too_many() -> IdentityError {
    IdentityError(StatusCode::TOO_MANY_REQUESTS, "Trop de tentatives, réessayez plus tard")
}

fn internal() -> IdentityError {
    IdentityError(StatusCode::INTERNAL_SERVER_ERROR, "Service d’identité indisponible")
}

fn valid_username(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')
    })
}

fn validate_credentials(username: &str, password: &str) -> Result<(), IdentityError> {
    if !valid_username(username) {
        return Err(invalid("Nom d’utilisateur invalide"));
    }
    if password.len() < 12 || password.len() > MAX_PASSWORD_BYTES {
        return Err(invalid("Le mot de passe doit contenir de 12 à 1024 octets"));
    }
    Ok(())
}

fn hash_password(password: &str) -> io::Result<String> {
    let mut salt_bytes = [0u8; 16];
    OsRng.try_fill_bytes(&mut salt_bytes).map_err(io::Error::other)?;
    let salt = SaltString::encode_b64(&salt_bytes).map_err(io::Error::other)?;
    Argon2::default().hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string()).map_err(io::Error::other)
}

fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|hash| {
        Argon2::default().verify_password(password.as_bytes(), &hash).is_ok()
    })
}

fn write_accounts(path: &FsPath, accounts: &BTreeMap<String, Account>) -> io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| FsPath::new("."));
    fs::create_dir_all(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(temp.as_file_mut(), accounts)?;
    temp.as_file_mut().write_all(b"\n")?;
    temp.as_file_mut().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

fn configured(name: &str) -> io::Result<Option<String>> {
    match env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(env::VarError::NotPresent) => Ok(None),
        Err(env::VarError::NotUnicode(_)) => Err(io::Error::new(
            io::ErrorKind::InvalidInput, format!("{name} must be valid UTF-8"),
        )),
    }
}

fn has_admin(accounts: &BTreeMap<String, Account>) -> bool {
    accounts.values().any(|account| account.enabled && account.role == Role::Admin)
}

impl Identity {
    pub(crate) fn load(dir: &FsPath) -> io::Result<Self> {
        let account_file = dir.join("accounts.json");
        let password = configured("SCADA_PASSWORD")?;
        let secure_cookie = match configured("SCADA_COOKIE_SECURE")?.as_deref() {
            None | Some("true" | "1") => true,
            Some("false" | "0") => false,
            Some(_) => return Err(io::Error::new(
                io::ErrorKind::InvalidInput, "SCADA_COOKIE_SECURE must be true or false",
            )),
        };
        let accounts = match fs::read(&account_file) {
            Ok(bytes) => {
                let accounts: BTreeMap<String, Account> = serde_json::from_slice(&bytes)?;
                if !has_admin(&accounts) || accounts.len() > MAX_ACCOUNTS
                    || accounts.iter().any(|(name, account)| {
                        !valid_username(name)
                            || !PasswordHash::new(&account.hash).is_ok_and(|hash| {
                                hash.algorithm.as_str() == "argon2id"
                            })
                    })
                {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid account store"));
                }
                accounts
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => match password {
                Some(password) => {
                    let username = configured("SCADA_USERNAME")?.unwrap_or_else(|| "admin".into());
                    // Existing deployments can keep their configured bootstrap credential.
                    if !valid_username(&username) || password.is_empty()
                        || password.len() > MAX_PASSWORD_BYTES
                    {
                        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid SCADA bootstrap credential"));
                    }
                    let accounts = BTreeMap::from([(username, Account {
                        role: Role::Admin,
                        enabled: true,
                        hash: hash_password(&password)?,
                    })]);
                    write_accounts(&account_file, &accounts)?;
                    accounts
                }
                None => BTreeMap::new(),
            },
            Err(err) => return Err(err),
        };
        let protected = !accounts.is_empty();
        let dummy_hash = if protected {
            let mut bytes = [0u8; 32];
            OsRng.try_fill_bytes(&mut bytes).map_err(io::Error::other)?;
            Some(hash_password(&URL_SAFE_NO_PAD.encode(bytes))?)
        } else {
            None
        };
        Ok(Self(Arc::new(IdentityInner {
            account_file,
            protected,
            secure_cookie,
            dummy_hash,
            kdf_slots: Arc::new(Semaphore::new(2)),
            state: Mutex::new(IdentityState {
                accounts, sessions: HashMap::new(), attempts: Vec::new(),
            }),
        })))
    }

    pub(crate) fn protected(&self) -> bool {
        self.0.protected
    }

    pub(crate) async fn require(&self, headers: &HeaderMap, role: Role) -> Result<Principal, IdentityError> {
        let state = self.0.state.lock().await;
        let principal = self.principal(&state, headers).ok_or_else(unauthorized)?;
        if principal.role < role {
            return Err(forbidden());
        }
        Ok(principal)
    }

    fn principal(&self, state: &IdentityState, headers: &HeaderMap) -> Option<Principal> {
        if !self.protected() {
            return Some(Principal {
                username: "simulateur".into(), role: Role::Engineer, authenticated: false,
            });
        }
        let session = state.sessions.get(session_token(headers)?)?;
        let account = state.accounts.get(&session.username)?;
        (session.expires_at > Instant::now() && account.enabled).then(|| Principal {
            username: session.username.clone(), role: account.role, authenticated: true,
        })
    }

    fn persist(&self, state: &mut IdentityState, next: BTreeMap<String, Account>) -> Result<(), IdentityError> {
        write_accounts(&self.0.account_file, &next).map_err(|err| {
            eprintln!("SCADA account store write failed: {err}");
            internal()
        })?;
        state.accounts = next;
        Ok(())
    }

    async fn with_kdf<T: Send + 'static>(
        &self, work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, IdentityError> {
        let permit = self.0.kdf_slots.clone().try_acquire_owned().map_err(|_| too_many())?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            work()
        }).await.map_err(|_| internal())
    }

    fn cookie(&self, value: &str, ttl: u64) -> Result<HeaderValue, IdentityError> {
        let secure = if self.0.secure_cookie { "; Secure" } else { "" };
        HeaderValue::from_str(&format!(
            "{COOKIE}={value}; Path=/; Max-Age={ttl}; HttpOnly; SameSite=Strict{secure}",
        )).map_err(|_| internal())
    }

    fn session_response(&self, principal: Option<&Principal>) -> Response {
        let mode = if self.protected() { "protected" } else { "demo" };
        let mut response = Json(json!({
            "mode": mode,
            "authenticated": principal.is_some_and(|user| user.authenticated),
            "username": principal.map(|user| &user.username),
            "role": principal.map(|user| user.role),
        })).into_response();
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }
}

fn session_token(headers: &HeaderMap) -> Option<&str> {
    let mut matches = headers.get_all(header::COOKIE).iter()
        .filter_map(|header| header.to_str().ok())
        .flat_map(|header| header.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .filter_map(|(name, value)| (name == COOKIE).then_some(value));
    let value = matches.next()?;
    if value.len() != 43 || matches.next().is_some() {
        return None;
    }
    Some(value)
}

fn current_admin(identity: &Identity, state: &IdentityState, headers: &HeaderMap) -> Result<Principal, IdentityError> {
    let principal = identity.principal(state, headers).ok_or_else(unauthorized)?;
    if principal.role != Role::Admin {
        return Err(forbidden());
    }
    Ok(principal)
}

fn revoke_sessions(state: &mut IdentityState, username: &str) {
    state.sessions.retain(|_, session| session.username != username);
}

fn purge_sessions(state: &mut IdentityState, now: Instant) {
    state.sessions.retain(|_, session| session.expires_at > now);
}

fn account_view(username: String, account: &Account) -> AccountSummary {
    AccountSummary { username, role: account.role, enabled: account.enabled }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    username: String,
    password: String,
}

async fn login(State(identity): State<Identity>, headers: HeaderMap, Json(login): Json<Login>) -> Result<Response, IdentityError> {
    let Some(dummy_hash) = &identity.0.dummy_hash else {
        return Ok(identity.session_response(Some(&identity.require(&headers, Role::Viewer).await?)));
    };
    if !valid_username(&login.username) || login.password.is_empty() || login.password.len() > MAX_PASSWORD_BYTES {
        return Err(unauthorized());
    }
    let candidate = {
        let mut state = identity.0.state.lock().await;
        let now = Instant::now();
        state.attempts.retain(|(at, _)| now.duration_since(*at) < ATTEMPT_WINDOW);
        if state.attempts.len() >= MAX_TOTAL_ATTEMPTS
            || state.attempts.iter().filter(|(_, name)| name == &login.username).count() >= MAX_USER_ATTEMPTS
        {
            return Err(too_many());
        }
        state.attempts.push((now, login.username.clone()));
        state.accounts.get(&login.username).filter(|account| account.enabled).map(|account| account.hash.clone())
    };
    let supplied_hash = candidate.clone().unwrap_or_else(|| dummy_hash.clone());
    let verified = identity.with_kdf(move || verify_password(&login.password, &supplied_hash)).await?;
    let mut state = identity.0.state.lock().await;
    let account = state.accounts.get(&login.username).filter(|account| {
        account.enabled && verified && candidate.as_ref() == Some(&account.hash)
    }).ok_or_else(unauthorized)?;
    let principal = Principal { username: login.username, role: account.role, authenticated: true };
    let now = Instant::now();
    purge_sessions(&mut state, now);
    if let Some(token) = session_token(&headers) {
        state.sessions.remove(token);
    }
    if state.sessions.len() >= MAX_SESSIONS {
        return Err(IdentityError(StatusCode::SERVICE_UNAVAILABLE, "Trop de sessions ouvertes"));
    }
    let mut random = [0u8; 32];
    OsRng.try_fill_bytes(&mut random).map_err(|_| internal())?;
    let token = URL_SAFE_NO_PAD.encode(random);
    let cookie = identity.cookie(&token, SESSION_TTL.as_secs())?;
    state.sessions.insert(token, Session {
        username: principal.username.clone(), expires_at: now + SESSION_TTL,
    });
    let mut response = identity.session_response(Some(&principal));
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(response)
}

async fn me(State(identity): State<Identity>, headers: HeaderMap) -> Response {
    let state = identity.0.state.lock().await;
    let principal = identity.principal(&state, &headers);
    identity.session_response(principal.as_ref())
}

async fn logout(State(identity): State<Identity>, headers: HeaderMap) -> Result<Response, IdentityError> {
    let mut state = identity.0.state.lock().await;
    if let Some(token) = session_token(&headers) {
        state.sessions.remove(token);
    }
    let mut response = (StatusCode::NO_CONTENT, [(header::CACHE_CONTROL, "no-store")]).into_response();
    response.headers_mut().insert(header::SET_COOKIE, identity.cookie("", 0)?);
    Ok(response)
}

async fn users(State(identity): State<Identity>, headers: HeaderMap) -> Result<Response, IdentityError> {
    let state = identity.0.state.lock().await;
    current_admin(&identity, &state, &headers)?;
    let accounts: Vec<_> = state.accounts.iter().map(|(name, account)| account_view(name.clone(), account)).collect();
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(accounts)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewAccount {
    username: String,
    password: String,
    role: Role,
}

async fn create_user(
    State(identity): State<Identity>, headers: HeaderMap, Json(input): Json<NewAccount>,
) -> Result<Response, IdentityError> {
    identity.require(&headers, Role::Admin).await?;
    validate_credentials(&input.username, &input.password)?;
    let hash = identity.with_kdf(move || hash_password(&input.password)).await?.map_err(|_| internal())?;
    let mut state = identity.0.state.lock().await;
    let actor = current_admin(&identity, &state, &headers)?;
    if state.accounts.contains_key(&input.username) {
        return Err(IdentityError(StatusCode::CONFLICT, "Ce compte existe déjà"));
    }
    if state.accounts.len() >= MAX_ACCOUNTS {
        return Err(IdentityError(StatusCode::CONFLICT, "Nombre maximal de comptes atteint"));
    }
    let account = Account { hash, role: input.role, enabled: true };
    let summary = account_view(input.username.clone(), &account);
    let mut next = state.accounts.clone();
    next.insert(input.username, account);
    identity.persist(&mut state, next)?;
    eprintln!("SCADA audit: {} created user {} with role {:?}", actor.username, summary.username, summary.role);
    Ok((StatusCode::CREATED, [(header::CACHE_CONTROL, "no-store")], Json(summary)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountUpdate {
    password: Option<String>,
    role: Option<Role>,
    enabled: Option<bool>,
}

async fn update_user(
    State(identity): State<Identity>, headers: HeaderMap, Path(username): Path<String>,
    Json(update): Json<AccountUpdate>,
) -> Result<Response, IdentityError> {
    identity.require(&headers, Role::Admin).await?;
    if !valid_username(&username) || (update.password.is_none() && update.role.is_none() && update.enabled.is_none()) {
        return Err(invalid("Modification de compte invalide"));
    }
    let hash = match update.password {
        Some(password) => {
            validate_credentials(&username, &password)?;
            Some(identity.with_kdf(move || hash_password(&password)).await?.map_err(|_| internal())?)
        }
        None => None,
    };
    let mut state = identity.0.state.lock().await;
    let actor = current_admin(&identity, &state, &headers)?;
    let mut next = state.accounts.clone();
    let account = next.get_mut(&username).ok_or(IdentityError(StatusCode::NOT_FOUND, "Compte introuvable"))?;
    let changed_password = hash.is_some();
    if let Some(hash) = hash {
        account.hash = hash;
    }
    if let Some(role) = update.role {
        account.role = role;
    }
    if let Some(enabled) = update.enabled {
        account.enabled = enabled;
    }
    let summary = account_view(username.clone(), account);
    if !has_admin(&next) {
        return Err(IdentityError(StatusCode::CONFLICT, "Un administrateur actif est requis"));
    }
    identity.persist(&mut state, next)?;
    revoke_sessions(&mut state, &username);
    eprintln!(
        "SCADA audit: {} updated user {} (role={:?}, enabled={}, password_changed={changed_password})",
        actor.username, summary.username, summary.role, summary.enabled,
    );
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(summary)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PasswordUpdate {
    current_password: String,
    new_password: String,
}

async fn change_password(
    State(identity): State<Identity>, headers: HeaderMap, Json(input): Json<PasswordUpdate>,
) -> Result<Response, IdentityError> {
    let (username, current_hash) = {
        let state = identity.0.state.lock().await;
        let user = identity.principal(&state, &headers).ok_or_else(unauthorized)?;
        if !user.authenticated {
            return Err(forbidden());
        }
        validate_credentials(&user.username, &input.new_password)?;
        let account = state.accounts.get(&user.username).ok_or_else(unauthorized)?;
        (user.username, account.hash.clone())
    };
    if input.current_password.is_empty() || input.current_password.len() > MAX_PASSWORD_BYTES {
        return Err(unauthorized());
    }
    let previous_hash = current_hash.clone();
    let hash = identity.with_kdf(move || {
        verify_password(&input.current_password, &previous_hash).then(|| hash_password(&input.new_password))
    }).await?.ok_or_else(unauthorized)?.map_err(|_| internal())?;
    let mut state = identity.0.state.lock().await;
    let user = identity.principal(&state, &headers).ok_or_else(unauthorized)?;
    let mut next = state.accounts.clone();
    let account = next.get_mut(&username).filter(|account| {
        user.username == username && account.hash == current_hash
    }).ok_or_else(unauthorized)?;
    account.hash = hash;
    identity.persist(&mut state, next)?;
    revoke_sessions(&mut state, &username);
    eprintln!("SCADA audit: {username} changed own password");
    let mut response = (StatusCode::NO_CONTENT, [(header::CACHE_CONTROL, "no-store")]).into_response();
    response.headers_mut().insert(header::SET_COOKIE, identity.cookie("", 0)?);
    Ok(response)
}

pub(crate) fn router() -> Router<Identity> {
    Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/me", get(me))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/users", get(users).post(create_user))
        .route("/api/auth/users/{username}", patch(update_user))
        .route("/api/auth/password", post(change_password))
        .layer(DefaultBodyLimit::max(8192))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[tokio::test]
    async fn viewer_can_log_in_but_cannot_manage_accounts() {
        let folder = tempfile::tempdir().unwrap();
        let accounts = BTreeMap::from([
            ("admin".into(), Account {role:Role::Admin, enabled:true, hash:hash_password("admin-test-only").unwrap()}),
            ("lecteur".into(), Account {role:Role::Viewer, enabled:true, hash:hash_password("lecteur-test-only").unwrap()}),
        ]);
        write_accounts(&folder.path().join("accounts.json"), &accounts).unwrap();
        let identity = Identity::load(folder.path()).unwrap();
        let app = router().with_state(identity.clone());
        let login = Request::post("/api/auth/login").header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"username":"lecteur","password":"lecteur-test-only"}"#)).unwrap();
        let response = app.clone().oneshot(login).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let cookie = response.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap();
        let headers = HeaderMap::from_iter([(header::COOKIE, HeaderValue::from_str(cookie).unwrap())]);
        assert!(identity.require(&headers, Role::Viewer).await.is_ok());
        assert!(identity.require(&headers, Role::Operator).await.is_err());
        let list = Request::get("/api/auth/users").header(header::COOKIE, cookie).body(Body::empty()).unwrap();
        assert_eq!(app.oneshot(list).await.unwrap().status(), StatusCode::FORBIDDEN);
    }
}
