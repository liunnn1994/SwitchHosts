#![cfg_attr(all(windows, feature = "desktop"), windows_subsystem = "windows")]
mod aggregate;
#[cfg(feature = "desktop")]
mod desktop;
mod dns;
#[cfg(embedded_windows)]
mod embedded;
mod hook;
mod hosts_text;
mod import;
mod model;
mod remote;
mod tree;
mod tree_format;
mod web;
mod hosts_apply {
    pub mod elevation;
    pub mod error;
    pub mod write;
}
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use model::*;
use serde_json::{Value, json};
#[cfg(any(windows, test))]
use std::path::Path;
use std::{fs, path::PathBuf, sync::Arc};
use tokio::sync::Mutex;
#[cfg(not(embedded_windows))]
use tower_http::services::ServeDir;
include!("helper.rs");

struct Service {
    store: Mutex<Store>,
    hook: Mutex<String>,
}
impl Service {
    async fn run(&self, a: Value) -> Result<Value> {
        self.dispatch(a, false).await
    }
    async fn dispatch(&self, mut a: Value, desktop: bool) -> Result<Value> {
        if a["action"] == "refresh" {
            let (snapshot, _) = self.refresh_one(a, desktop, None).await?;
            return Ok(snapshot);
        }
        if a["action"] == "fetchBackup" {
            let download = remote::Download::new(&*self.store.lock().await, a.clone());
            download.fetch(&mut a, desktop).await?;
            return Ok(serde_json::from_str(
                a["text"].as_str().ok_or("invalid_backup")?,
            )?);
        }
        let mut store = self.store.lock().await;
        let s = &mut *store;
        if a["action"] == "state"
            && a["rev"] == s.data.rev
            && a["pendingId"].is_null()
            && !s.file.with_extension("pending").try_exists()?
        {
            let system = hosts_apply::write::read_system_hosts(&s.target)?;
            return Ok(json!({"rev":s.data.rev,"system":system}));
        }
        if a["action"] == "preview" {
            let d = import::preview(&serde_json::to_vec(&a["backup"])?)?;
            return Ok(
                json!({"root":d.root,"entries":d.contents,"missing":d.missing,"rev":s.data.rev}),
            );
        }
        if a["action"] == "export" {
            return Ok(s.data.backup());
        }
        if a["action"] != "state" {
            self.commit(s, &a, desktop).await?;
        }
        s.snapshot()
    }
    async fn commit(&self, s: &mut Store, a: &Value, desktop: bool) -> Result<()> {
        if s.change(a, desktop)?
            && let Some(result) = hook::run(&*self.hook.lock().await).await
        {
            s.data.commands.insert(0, json!(result));
            s.data.commands.truncate(200);
            if let Err(error) = s.persist(&s.data) {
                eprintln!("保存命令历史失败 {error}")
            }
        }
        Ok(())
    }
}
async fn legacy(
    State(s): State<Arc<Service>>,
    axum::Extension(session): axum::Extension<Session>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> std::result::Result<axum::response::Response, (StatusCode, String)> {
    use axum::response::IntoResponse;
    authorize(&session, &headers)?;
    let store = s.store.lock().await;
    if uri.path() == "/api/list" {
        fn flatten(nodes: &[Value], out: &mut Vec<Value>) {
            for n in nodes {
                let mut row = n.clone();
                row.as_object_mut().unwrap().remove("children");
                out.push(row);
                if let Some(c) = n["children"].as_array() {
                    flatten(c, out)
                }
            }
        }
        let mut data = vec![];
        flatten(&store.data.root, &mut data);
        return Ok(Json(json!({"success":true,"data":data})).into_response());
    }
    let refresh = uri.path() == "/api/refresh";
    let Some(id) = q.get("id").filter(|id| !id.is_empty()) else {
        if refresh {
            return Ok(refresh_error("bad_id", "Missing query parameter: id"));
        }
        return Err((StatusCode::BAD_REQUEST, "bad id".into()));
    };
    let Some(n) = tree::find_node(&store.data.root, id) else {
        if refresh {
            return Ok(refresh_error("invalid_id", "Profile not found"));
        }
        return Err((StatusCode::NOT_FOUND, "not found".into()));
    };
    let rev = store.data.rev;
    drop(store);
    if !refresh {
        s.run(json!({"action":"toggle","id":id,"rev":rev,"on":n["on"]!=true}))
            .await
            .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
        return Ok("ok".into_response());
    }
    if n["type"] != "remote" {
        return Ok(refresh_error("not_remote", "Profile is not remote"));
    }
    if n["source"] != "domain" && n["url"].as_str().is_none_or(|s| s.trim().is_empty()) {
        return Ok(refresh_error("no_url", "Missing subscription URL"));
    }
    let action = json!({"action":"refresh","id":id,"rev":rev});
    let (v, changed) = match s.refresh_one(action, false, None).await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            use remote::RefreshError::*;
            let message = error.to_string();
            let (code, changed, data, rollback) = match error {
                Changed => return Ok(refresh_error("source_changed", &message)),
                InvalidUrl => return Ok(refresh_error("invalid_url", &message)),
                Fetch(_) => return Ok(refresh_error("fetch_failed", &message)),
                Storage(_) => return Ok(refresh_error("storage_failed", &message)),
                Snapshot { data, changed, .. } => ("snapshot_failed", changed, data, None),
                Apply(_) => ("apply_failed", false, n, None),
                RolledBack(_) => ("storage_failed", false, n, Some(true)),
                RollbackFailed(_) => ("rollback_failed", false, n, Some(false)),
            };
            let mut reply = json!({"success":false,"code":code,"message":message,"changed":changed,"data":data});
            if let Some(rolled_back) = rollback {
                reply["rolledBack"] = json!(rolled_back);
            }
            return Ok(Json(reply).into_response());
        }
    };
    let Some(data) = tree::find_node(v["root"].as_array().unwrap(), id) else {
        return Ok(refresh_error("invalid_id", "Profile not found"));
    };
    Ok(Json(refresh_reply(data, changed)).into_response())
}
fn refresh_error(code: &str, message: &str) -> axum::response::Response {
    use axum::response::IntoResponse;
    Json(json!({"success":false,"code":code,"message":message})).into_response()
}
fn refresh_reply(data: Value, changed: bool) -> Value {
    let mut reply = json!({"success":true,"changed":changed,"data":data});
    let (code, message) = match data["domain_refresh_status"].as_str() {
        Some("partial") => ("domain_partial", "Some domains failed to resolve"),
        Some("failed") => ("domain_failed", "All domains failed to resolve"),
        _ => return reply,
    };
    reply["success"] = json!(false);
    reply["code"] = json!(code);
    reply["message"] = json!(message);
    reply
}
async fn api(
    State(s): State<Arc<Service>>,
    axum::Extension(session): axum::Extension<Session>,
    headers: HeaderMap,
    Json(a): Json<Value>,
) -> std::result::Result<Json<Value>, (StatusCode, String)> {
    authorize(&session, &headers)?;
    s.run(a)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}
type Session = Arc<std::sync::RwLock<Option<String>>>;
fn authorize(
    session: &Session,
    headers: &HeaderMap,
) -> std::result::Result<(), (StatusCode, String)> {
    if headers
        .get("x-switchhosts")
        .is_none_or(|h| session.read().unwrap().as_deref().map(str::as_bytes) != Some(h.as_bytes()))
    {
        return Err((StatusCode::UNAUTHORIZED, "invalid_password".into()));
    }
    Ok(())
}
fn main() -> std::process::ExitCode {
    if maybe_run_as_elevation_helper() {
        return std::process::ExitCode::SUCCESS;
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|v| v == "--repair-groups")
    {
        #[cfg(all(windows, feature = "desktop"))]
        desktop::console();
        let args = std::env::args_os()
            .skip(2)
            .map(PathBuf::from)
            .collect::<Vec<_>>();
        let [source, destination] = args.as_slice() else {
            eprintln!("--repair-groups <原数据目录> <新目录>");
            return std::process::ExitCode::FAILURE;
        };
        return match repair_groups(source, destination) {
            Ok(()) => std::process::ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                std::process::ExitCode::FAILURE
            }
        };
    }
    #[cfg(all(windows, feature = "desktop"))]
    let web = std::env::args_os().any(|a| a == "--web");
    #[cfg(all(windows, feature = "desktop"))]
    if web {
        desktop::console()
    }
    match web::parse(std::env::args().skip(1))
        .and_then(|(sandbox, settings)| start(settings, sandbox))
    {
        Ok(code) => code,
        Err(e) => {
            #[cfg(all(windows, feature = "desktop"))]
            if !web {
                desktop::alert(&e.to_string())
            }
            eprintln!("{e}");
            std::process::ExitCode::FAILURE
        }
    }
}
#[tokio::main]
async fn start(settings: Option<web::Settings>, sandbox: bool) -> Result<std::process::ExitCode> {
    #[cfg(all(windows, feature = "desktop"))]
    if settings.is_none() && !sandbox && desktop::relaunch_admin()? {
        return Ok(std::process::ExitCode::SUCCESS);
    }
    let dir = std::env::var_os("SWH_DATA").map(PathBuf::from).unwrap_or(
        std::env::home_dir()
            .ok_or("找不到用户目录")?
            .join(".switchhosts-nsh"),
    );
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir)?;
    let file = dir.join(if sandbox { "sandbox.json" } else { "data.json" });
    let target = if sandbox {
        let path = dir.join("sandbox.hosts");
        if !path.try_exists()? {
            fs::write(&path, "127.0.0.1 localhost\n")?
        }
        path
    } else {
        hosts_apply::write::system_hosts_path()?
    };
    #[cfg(feature = "desktop")]
    let (store, recovery) = desktop::location(file, target, settings.is_none() && !sandbox)?;
    #[cfg(not(feature = "desktop"))]
    let store = Store::open(file, target, OpenMode::Startup)?;
    let mut store = store;
    store.standalone_web = settings.is_some();
    let s = Arc::new(Service {
        store: Mutex::new(store),
        hook: Mutex::new(if sandbox {
            String::new()
        } else {
            #[allow(unused_mut)]
            let mut command = std::env::var("SWH_AFTER_APPLY").unwrap_or_default();
            #[cfg(feature = "desktop")]
            if settings.is_none() && desktop::command_file()?.try_exists()? {
                command = fs::read_to_string(desktop::command_file()?)?;
            }
            command
        }),
    });
    let server = if let Some(settings) = settings {
        Some(prepare_listener(s.clone(), settings, None).await?())
    } else {
        None
    };
    let worker = s.clone();
    tokio::spawn(async move { worker.refresh().await });
    if let Some(server) = server {
        let message = server
            .code
            .as_ref()
            .map(|code| format!("访问码 {code}"))
            .unwrap_or_else(|| "请使用配置的 Web 密码".into());
        println!("{}   {message}", server.urls.join("\n"));
        tokio::signal::ctrl_c().await?;
        server.stop().await?;
        return Ok(std::process::ExitCode::SUCCESS);
    }
    #[cfg(feature = "desktop")]
    return desktop::run(s, recovery);
    #[cfg(not(feature = "desktop"))]
    Err("此构建只支持 --web".into())
}

struct Server {
    #[cfg(feature = "desktop")]
    access: Arc<web::Access>,
    session: Session,
    code: Option<String>,
    urls: Vec<String>,
    close: tokio::sync::watch::Sender<()>,
    tasks: tokio::task::JoinSet<std::io::Result<()>>,
}
impl Server {
    fn revoke(&self) {
        self.session.write().unwrap().take();
        let _ = self.close.send(());
    }
    async fn stop(mut self) -> Result<()> {
        self.revoke();
        while let Some(task) = self.tasks.join_next().await {
            task??;
        }
        Ok(())
    }
}
async fn prepare_listener(
    s: Arc<Service>,
    settings: web::Settings,
    active: Option<Arc<web::Access>>,
) -> Result<impl FnOnce() -> Server> {
    #[cfg(embedded_windows)]
    let web = embedded::web();
    #[cfg(not(embedded_windows))]
    let web = web_files()?;
    let (access, sockets) = web::Access::prepare(settings, active.as_deref()).await?;
    Ok(move || serve(s, web, sockets, access))
}
#[cfg(not(embedded_windows))]
fn web_files() -> Result<Router<Arc<Service>>> {
    let base = std::env::current_exe()?.parent().unwrap().to_path_buf();
    #[cfg(target_os = "macos")]
    let base = base.join("../Resources");
    let web = std::env::var_os("SWH_WEB")
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("web/SwitchHosts"));
    if !web.join("index.html").is_file() {
        return Err(format!("missing_web_assets: {}", web.display()).into());
    }
    Ok(Router::new().fallback_service(ServeDir::new(web)))
}
fn serve(
    s: Arc<Service>,
    web: Router<Arc<Service>>,
    sockets: Vec<tokio::net::TcpListener>,
    access: web::Access,
) -> Server {
    let urls = access
        .hosts
        .iter()
        .map(|host| format!("http://{host}/"))
        .collect();
    let token = nonce();
    let code = access.hashes.is_empty().then(|| token.clone());
    let session: Session = Arc::new(Some(token).into());
    let access = Arc::new(access);
    let app = web
        .route(
            "/api/login",
            post(web::login).layer(DefaultBodyLimit::max(8192)),
        )
        .route("/api", post(api))
        .route("/api/list", get(legacy))
        .route("/api/toggle", get(legacy))
        .route("/api/refresh", get(legacy))
        .layer(axum::Extension(session.clone()))
        .layer(axum::Extension(access.clone()))
        .layer(axum::middleware::from_fn_with_state(
            access.clone(),
            |State(access): State<Arc<web::Access>>,
             axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
             req: axum::extract::Request,
             next: axum::middleware::Next| async move {
                if !access.permits(peer.ip(), req.headers()) {
                    return axum::response::IntoResponse::into_response(StatusCode::FORBIDDEN);
                }
                let mut response = next.run(req).await;
                let headers = response.headers_mut();
                headers.insert(
                    "x-frame-options",
                    axum::http::HeaderValue::from_static("DENY"),
                );
                headers.insert(
                    "x-content-type-options",
                    axum::http::HeaderValue::from_static("nosniff"),
                );
                headers.insert(
                    "cache-control",
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(s.clone());
    let (close, _) = tokio::sync::watch::channel(());
    let mut tasks = tokio::task::JoinSet::new();
    for listener in sockets {
        let mut closed = close.subscribe();
        let app = app
            .clone()
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        tasks.spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = closed.changed().await;
                })
                .await
        });
    }
    Server {
        #[cfg(feature = "desktop")]
        access,
        session,
        code,
        urls,
        close,
        tasks,
    }
}
#[cfg(test)]
mod tests;
