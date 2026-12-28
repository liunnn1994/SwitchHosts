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
use std::{fs, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::Mutex;
#[cfg(not(embedded_windows))]
use tower_http::services::ServeDir;
include!("helper.rs");

struct Service {
    store: Mutex<Store>,
    token: std::sync::RwLock<Option<String>>,
    hook: String,
}
impl Service {
    async fn run(&self, mut a: Value) -> Result<Value> {
        if a["action"] == "refresh"
            || a["action"] == "fetchBackup"
            || ((a["action"] == "create" || a["action"] == "update") && a["type"] == "remote")
        {
            self.fetch(&mut a).await?;
            if a["action"] == "fetchBackup" {
                return Ok(serde_json::from_str(a["text"].as_str().ok_or("无效备份")?)?);
            }
        }
        let mut s = self.store.lock().await;
        if a["action"] == "state"
            && a["rev"] == s.data.rev
            && a["pendingId"].is_null()
            && !s.file.with_extension("pending").try_exists()?
        {
            let system = hosts_apply::write::read_system_hosts(&s.target)?;
            return Ok(json!({"rev":s.data.rev,"system":system}));
        }
        if a["action"] == "preview" {
            let d = import::parse(&serde_json::to_vec(&a["backup"])?)?;
            return Ok(json!({"root":d.root,"entries":d.contents,"rev":s.data.rev}));
        }
        if a["action"] == "export" {
            return Ok(s.data.backup());
        }
        if a["action"] != "state"
            && s.change(&a)?
            && let Some(result) = hook::run(&self.hook).await
        {
            s.data.commands.insert(0, json!(result));
            s.data.commands.truncate(200);
            if let Err(error) = s.persist(&s.data) {
                eprintln!("保存命令历史失败 {error}")
            }
        }
        s.snapshot()
    }
    async fn refresh(&self) {
        fn due(list: &[Value], ids: &mut Vec<(String, Value)>, startup: bool) {
            for n in list {
                let sec = n["refresh_interval"].as_i64().unwrap_or(0);
                if n["type"] == "remote"
                    && n["auto"] == true
                    && (startup
                        || (sec > 0
                            && chrono::Utc::now()
                                .timestamp_millis()
                                .saturating_sub(n["last_refresh_ms"].as_i64().unwrap_or(0))
                                >= sec.saturating_mul(1000)))
                {
                    ids.push((n["id"].as_str().unwrap().into(), n["last_refresh"].clone()))
                }
                if let Some(c) = n["children"].as_array() {
                    due(c, ids, startup)
                }
            }
        }
        let mut first = true;
        let mut retry = std::collections::HashMap::new();
        loop {
            if !first {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            let mut ids = vec![];
            {
                let s = self.store.lock().await;
                if !first || s.data.startup {
                    due(&s.data.root, &mut ids, first);
                }
            }
            first = false;
            for (id, stamp) in ids {
                if retry
                    .get(&id)
                    .is_some_and(|time: &std::time::Instant| time.elapsed().as_secs() < 60)
                {
                    continue;
                }
                // A preceding download may have taken long enough for a manual refresh.
                let Some(rev) = self.store.lock().await.data.queued_refresh_rev(&id, &stamp) else {
                    continue;
                };
                if let Err(e) = self
                    .run(json!({"action":"refresh","id":id,"rev":rev}))
                    .await
                {
                    retry.insert(id.clone(), std::time::Instant::now());
                    eprintln!("订阅更新失败 {id} {e}")
                }
            }
        }
    }
}
async fn legacy(
    State(s): State<Arc<Service>>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> std::result::Result<axum::response::Response, (StatusCode, String)> {
    use axum::response::IntoResponse;
    authorize(&s, &headers)?;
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
    let id = q
        .get("id")
        .ok_or((StatusCode::BAD_REQUEST, "bad id".into()))?;
    let n =
        tree::find_node(&store.data.root, id).ok_or((StatusCode::NOT_FOUND, "not found".into()))?;
    let rev = store.data.rev;
    let text = store.data.entries.get(id).cloned();
    drop(store);
    let toggle = uri.path() == "/api/toggle";
    let v=s.run(json!({"action":if toggle{"toggle"}else{"refresh"},"id":id,"rev":rev,"on":n["on"]!=true})).await.map_err(|e|(StatusCode::BAD_REQUEST,e.to_string()))?;
    if toggle {
        return Ok("ok".into_response());
    }
    Ok(Json(json!({"success":true,"changed":text.as_deref()!=v["entries"][id].as_str(),"data":tree::find_node(v["root"].as_array().unwrap(),id)})).into_response())
}
async fn api(
    State(s): State<Arc<Service>>,
    headers: HeaderMap,
    Json(a): Json<Value>,
) -> std::result::Result<Json<Value>, (StatusCode, String)> {
    authorize(&s, &headers)?;
    s.run(a)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}
fn authorize(s: &Service, headers: &HeaderMap) -> std::result::Result<(), (StatusCode, String)> {
    if headers
        .get("x-switchhosts")
        .is_none_or(|h| s.token.read().unwrap().as_deref().map(str::as_bytes) != Some(h.as_bytes()))
    {
        return Err((StatusCode::UNAUTHORIZED, "请检查服务访问码".into()));
    }
    Ok(())
}
fn main() -> std::process::ExitCode {
    if maybe_run_as_elevation_helper() {
        return std::process::ExitCode::SUCCESS;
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
    let lock = fs::File::options()
        .read(true)
        .append(true)
        .create(true)
        .open(file.with_extension("lock"))?;
    lock.try_lock()
        .map_err(|e| format!("无法锁定配置，请检查是否已打开 SwitchHosts ({e})"))?;
    let mut data: Data = if file.try_exists()? {
        serde_json::from_slice(&fs::read(&file)?)?
    } else {
        Data::default()
    };
    data.validate()?;
    let target = if sandbox {
        let path = dir.join("sandbox.hosts");
        if !path.try_exists()? {
            fs::write(&path, "127.0.0.1 localhost\n")?
        }
        path
    } else {
        hosts_apply::write::system_hosts_path()?
    };
    let s = Arc::new(Service {
        token: Default::default(),
        store: Mutex::new(Store { file, data, target }),
        hook: if sandbox {
            String::new()
        } else {
            std::env::var("SWH_AFTER_APPLY").unwrap_or_default()
        },
    });
    let server = if let Some(settings) = settings {
        Some(listen(s.clone(), settings).await?)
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
    return desktop::run(s);
    #[cfg(not(feature = "desktop"))]
    Err("此构建只支持 --web".into())
}

struct Server {
    service: Arc<Service>,
    code: Option<String>,
    urls: Vec<String>,
    close: tokio::sync::watch::Sender<()>,
    tasks: tokio::task::JoinSet<std::io::Result<()>>,
}
impl Server {
    async fn stop(mut self) -> Result<()> {
        self.service.token.write().unwrap().take();
        let _ = self.close.send(());
        while let Some(task) = self.tasks.join_next().await {
            task??;
        }
        Ok(())
    }
}
async fn listen(s: Arc<Service>, settings: web::Settings) -> Result<Server> {
    #[cfg(embedded_windows)]
    let web = embedded::web();
    #[cfg(not(embedded_windows))]
    let web = web_files()?;
    let (access, sockets) = web::Access::prepare(settings).await?;
    Ok(serve(s, web, sockets, access))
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
        return Err(format!("找不到 Web 资源 {}", web.display()).into());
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
    *s.token.write().unwrap() = Some(token);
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
        .layer(axum::Extension(access.clone()))
        .layer(axum::middleware::from_fn_with_state(
            access,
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
        service: s,
        code,
        urls,
        close,
        tasks,
    }
}
#[cfg(test)]
mod tests;
