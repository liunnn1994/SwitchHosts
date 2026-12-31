use nsh_core::prelude::*;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;
#[cfg(all(windows, not(embedded_windows)))]
use nsh_windows_app as app;
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use tokio::{runtime::Handle, sync::Mutex};
#[cfg(target_os = "linux")]
use {nsh_linux_app as app, nsh_platform_linux as platform};
#[cfg(target_os = "macos")]
use {nsh_macos_app as app, nsh_platform_macos as platform};

use super::{Server, Service, prepare_listener};
use crate::model::{OpenMode, Result as HostResult, Store};
use std::{
    fs,
    path::{Path, PathBuf},
};
static RECOVERY: OnceLock<String> = OnceLock::new();
fn home() -> HostResult<PathBuf> {
    Ok(std::env::home_dir()
        .ok_or("找不到用户目录")?
        .join(".switchhosts-nsh"))
}
pub fn command_file() -> HostResult<PathBuf> {
    Ok(home()?.join("after-apply.txt"))
}
fn save_local(path: &Path, bytes: &[u8]) -> HostResult<()> {
    fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(tmp, path)?;
    Ok(())
}
pub fn location(default: PathBuf, target: PathBuf, enabled: bool) -> HostResult<(Store, String)> {
    let pointer = default.with_file_name("location.json");
    let mut recovery = String::new();
    if enabled
        && std::env::var_os("SWH_DATA").is_none()
        && !matches!(pointer.try_exists(), Ok(false))
    {
        let load = || -> HostResult<Store> {
            let dir: PathBuf = serde_json::from_slice(&fs::read(pointer)?)?;
            if !dir.is_absolute() {
                return Err("invalid_directory".into());
            }
            Store::open(dir.join("data.json"), target.clone(), OpenMode::Existing)
        };
        match load() {
            Ok(store) => return Ok((store, recovery)),
            Err(e) if e.is::<crate::model::DirectoryLocked>() => return Err(e),
            Err(e) => recovery = e.to_string(),
        }
    }
    Ok((Store::open(default, target, OpenMode::Startup)?, recovery))
}
fn v5_metadata(path: &Path) -> HostResult<Option<fs::Metadata>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if metadata.is_symlink() || path.canonicalize()? != path {
        return Err("invalid_directory".into());
    }
    Ok(Some(metadata))
}

fn v5_file(path: &Path) -> HostResult<Option<Vec<u8>>> {
    let Some(metadata) = v5_metadata(path)? else {
        return Ok(None);
    };
    if !metadata.is_file() {
        return Err("invalid_directory".into());
    }
    Ok(Some(fs::read(path)?))
}

fn legacy_backup(dir: &Path) -> HostResult<Value> {
    let dir = dir.canonicalize()?;
    let manifest: Value =
        serde_json::from_slice(&v5_file(&dir.join("manifest.json"))?.ok_or("invalid_backup")?)?;
    let trashcan = v5_file(&dir.join("trashcan.json"))?
        .map(|bytes| serde_json::from_slice(&bytes))
        .transpose()?;
    let base = dir.join("entries");
    if v5_metadata(&base)?.is_some_and(|m| !m.is_dir()) {
        return Err("invalid_directory".into());
    }
    let mut entries = json!({});
    fn load(root: &[Value], base: &Path, entries: &mut Value) -> HostResult<()> {
        for n in root {
            if let Some(c) = n["children"].as_array() {
                load(c, base, entries)?
            }
            if matches!(crate::import::kind(n), "local" | "remote") {
                let id = crate::import::string_id(&n["id"])?;
                if id.contains(['/', '\\', ':']) {
                    return Err("invalid_backup".into());
                }
                let file = base.join(format!("{id}.hosts"));
                entries[id] = json!(String::from_utf8(v5_file(&file)?.unwrap_or_default())?);
            }
        }
        Ok(())
    }
    let root = manifest["root"].as_array().ok_or("invalid_backup")?;
    load(root, &base, &mut entries)?;
    Ok(crate::import::backup(manifest, entries, trashcan))
}
async fn handle(service: Arc<Service>, p: Value) -> HostResult<Value> {
    match p["action"].as_str() {
        #[cfg(target_os = "macos")]
        Some("setDockHidden") => {
            use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy as Policy};
            let hidden = p["hidden"].as_bool().ok_or("invalid_request")?;
            let (tx, rx) = tokio::sync::oneshot::channel();
            dispatch2::DispatchQueue::main().exec_async(move || {
                let ok = objc2::MainThreadMarker::new().is_some_and(|mtm| {
                    NSApplication::sharedApplication(mtm).setActivationPolicy(if hidden {
                        Policy::Accessory
                    } else {
                        Policy::Regular
                    })
                });
                let _ = tx.send(ok);
            });
            if !rx.await? {
                return Err("unavailable".into());
            }
            Ok(Value::Null)
        }
        Some("checkUpdate") => update().await,
        Some("webControl") => control(service, p).await,
        Some("localSettings") => {
            let store = service.store.lock().await;
            let sandbox = store.file.ends_with("sandbox.json");
            let fixed = sandbox || std::env::var_os("SWH_DATA").is_some();
            Ok(
                json!({"path":store.file.parent(),"command":service.hook.lock().await.clone(),"fixed":fixed,"sandbox":sandbox,"recovery":RECOVERY.get()}),
            )
        }
        Some("saveCommand") => {
            if service.store.lock().await.file.ends_with("sandbox.json") {
                return Err("unavailable".into());
            }
            let cmd = p["command"].as_str().ok_or("invalid_request: command")?;
            save_local(&command_file()?, cmd.as_bytes())?;
            *service.hook.lock().await = cmd.into();
            Ok(json!(true))
        }
        Some("legacyBackup") => {
            legacy_backup(Path::new(p["path"].as_str().ok_or("invalid_directory")?))
        }
        Some("switchDirectory") => {
            let web = WEB.lock().await;
            let mut store = service.store.lock().await;
            if store.file.ends_with("sandbox.json") || std::env::var_os("SWH_DATA").is_some() {
                return Err("unavailable".into());
            }
            if web.is_some() {
                return Err("web_stop_edit".into());
            }
            if p["rev"] != store.data.rev || store.has_pending()? {
                return Err("conflict".into());
            }
            let dir =
                PathBuf::from(p["path"].as_str().ok_or("invalid_directory")?).canonicalize()?;
            switch_directory(
                &mut store,
                &dir,
                p["copy"] == true,
                &home()?.join("location.json"),
            )
        }
        _ => service.dispatch(p, true).await,
    }
}
fn switch_directory(
    store: &mut Store,
    dir: &Path,
    copy: bool,
    pointer: &Path,
) -> HostResult<Value> {
    let file = dir.join("data.json");
    let mode = if copy {
        OpenMode::Copy(&store.data)
    } else {
        OpenMode::Existing
    };
    let mut next = Store::open(file, store.target.clone(), mode)?;
    // A copy has no committed destination revision to compare with an orphan journal.
    let pending = if copy {
        next.file.with_extension("pending").try_exists()?
    } else {
        next.has_pending()?
    };
    if pending {
        return Err("pending_write".into());
    }
    next.data.rev = store
        .data
        .rev
        .max(next.data.rev)
        .checked_add(1)
        .ok_or("invalid_version")?;
    let snapshot = next.snapshot()?;
    let location = serde_json::to_vec(&dir)?;
    if copy {
        next.persist(&next.data)?;
    }
    if let Err(e) = save_local(pointer, &location) {
        if copy {
            return Err(format!("copy_switch_failed: {e}").into());
        }
        return Err(e);
    }
    *store = next;
    Ok(snapshot)
}
async fn update() -> HostResult<Value> {
    let res = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()?
        .get("https://api.github.com/repos/liunnn1994/SwitchHosts/releases/latest")
        .header("User-Agent", "SwitchHosts-NSH")
        .send()
        .await?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Value::Null);
    }
    let release: Value = serde_json::from_slice(&res.error_for_status()?.bytes().await?)?;
    release_for_platform(&release)
}
fn release_for_platform(release: &Value) -> HostResult<Value> {
    let tag = release["tag_name"].as_str().ok_or("unavailable")?;
    let version = |v: &str| {
        v.trim_start_matches('v')
            .split('.')
            .map(str::parse::<u32>)
            .collect::<std::result::Result<Vec<_>, _>>()
    };
    let parts = version(tag)?;
    if parts <= version(env!("CARGO_PKG_VERSION"))? {
        return Ok(Value::Null);
    }
    let [major, minor, patch] = parts[..] else {
        return Ok(Value::Null);
    };
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let ext = if cfg!(windows) { "zip" } else { "tar.gz" };
    let name = format!("SwitchHosts-{major}.{minor}.{patch}-{os}-{arch}.{ext}");
    if !release["assets"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v["name"] == name))
    {
        return Ok(Value::Null);
    }
    Ok(
        json!({"tag":tag,"url":format!("https://github.com/liunnn1994/SwitchHosts/releases/download/{tag}/{name}")}),
    )
}
static HOSTS: OnceLock<(Handle, Arc<Service>)> = OnceLock::new();
static WEB: Mutex<Option<(Server, crate::web::Settings)>> = Mutex::const_new(None);

async fn web_settings(
    path: &Path,
    active: Option<&crate::web::Settings>,
    params: &Value,
) -> HostResult<crate::web::Settings> {
    use crate::web;
    let mut settings: web::Settings = if let Some(active) = active {
        active.clone()
    } else if path.try_exists()? {
        serde_json::from_slice(&fs::read(path)?)?
    } else {
        Default::default()
    };
    if let Some(fields) = params["settings"].as_object() {
        let input = &params["settings"];
        let port: u16 = serde_json::from_value(input["port"].clone())?;
        if port == 0 {
            return Err("invalid_port".into());
        }
        if active.is_some() {
            if params["enabled"] != true
                || settings.port.unwrap_or(web::PORT) == port
                || fields.len() != 1
            {
                return Err("web_stop_edit".into());
            }
        } else {
            settings.hosts = web::names(
                input["hosts"].as_str().ok_or("invalid_request: host")?,
                "web_hosts",
            )?;
            settings.allow = web::names(
                input["allow"].as_str().ok_or("invalid_request: allow")?,
                "web_allow",
            )?;
            if !input["passwords"].is_null() {
                let passwords = serde_json::from_value(input["passwords"].clone())?;
                settings.hashes =
                    tokio::task::spawn_blocking(move || web::hash(passwords)).await??;
            }
        }
        settings.port = Some(port);
    }
    Ok(settings)
}

async fn control(service: Arc<Service>, params: Value) -> crate::model::Result<Value> {
    use crate::web;
    let mut server = WEB.lock().await;
    let path = {
        let store = service.store.lock().await;
        if params
            .get("draftScope")
            .is_some_and(|scope| scope != &store.draft_scope())
        {
            return Err("conflict".into());
        }
        store.file.with_extension("web.json")
    };
    if params["enabled"] == false {
        if let Some((running, _)) = server.take() {
            running.stop().await?
        }
        return Ok(json!({"urls":[]}));
    }
    let save = params["settings"].is_object();
    let settings = web_settings(&path, server.as_ref().map(|(_, active)| active), &params).await?;
    let mut reply = json!({"port":settings.port.unwrap_or(web::PORT),"hosts":settings.hosts.join(", "),"allow":settings.allow.join(", "),"custom":!settings.hashes.is_empty(),"urls":[]});
    let bytes = serde_json::to_vec(&settings)?;
    let replacement = if params["enabled"] == true && (save || server.is_none()) {
        Some(
            prepare_listener(
                service,
                settings.clone(),
                server.as_ref().map(|(running, _)| running.access.clone()),
            )
            .await?,
        )
    } else {
        None
    };
    if save {
        save_local(&path, &bytes)?;
    }
    if let Some(start) = replacement {
        if let Some((old, _)) = server.take() {
            old.revoke();
        }
        *server = Some((start(), settings));
    }
    if let Some((running, _)) = server.as_ref() {
        reply["urls"] = json!(running.urls);
        reply["code"] = json!(running.code);
    }
    Ok(reply)
}

#[module]
pub struct Hosts;
#[module]
impl Hosts {
    pub async fn request(input: String) -> String {
        let (runtime, service) = HOSTS.get().unwrap();
        let service = service.clone();
        let reply = runtime
            .spawn(async move {
                let params: Value = serde_json::from_str(&input)?;
                handle(service, params).await
            })
            .await;
        match reply {
            Ok(Ok(value)) => json!({"data":value}),
            Ok(Err(e)) => json!({"error":e.to_string()}),
            Err(e) => json!({"error":e.to_string()}),
        }
        .to_string()
    }
}
pub fn run(
    service: Arc<Service>,
    recovery: String,
) -> crate::model::Result<std::process::ExitCode> {
    let _ = RECOVERY.set(recovery);
    assert!(HOSTS.set((Handle::current(), service)).is_ok());
    use nsh_base::parts;
    let base = nsh_base::registry_of(vec![
        parts::core as parts::Part,
        parts::menu,
        parts::overlays,
        parts::editor,
        parts::diff,
    ]);
    let mut hosts = Registry::ui_set("host/switchhosts");
    hosts.module::<Hosts>();
    platform::set_ui_sets(vec![base, hosts]);
    #[cfg(embedded_windows)]
    return crate::embedded::run();
    #[cfg(not(embedded_windows))]
    Ok(app::main())
}

#[cfg(windows)]
pub fn console() {
    use windows_sys::Win32::System::Console::*;
    unsafe {
        if AttachConsole(ATTACH_PARENT_PROCESS) == 0 {
            AllocConsole();
        }
    }
}
#[cfg(windows)]
pub fn alert(message: &str) {
    use windows_sys::{Win32::UI::WindowsAndMessaging::*, core::w};
    let text: Vec<_> = message.encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            w!("SwitchHosts"),
            MB_ICONERROR,
        );
    }
}
#[cfg(windows)]
pub fn relaunch_admin() -> std::io::Result<bool> {
    use std::{
        os::windows::ffi::OsStrExt,
        ptr::{null, null_mut},
    };
    use windows_sys::{
        Win32::UI::{Shell::*, WindowsAndMessaging::SW_SHOWNORMAL},
        core::w,
    };
    if unsafe { IsUserAnAdmin() } != 0 {
        return Ok(false);
    }
    let exe: Vec<_> = std::env::current_exe()?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let status = unsafe {
        ShellExecuteW(
            null_mut(),
            w!("runas"),
            exe.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if status as usize <= 32 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn copied_directory_can_be_opened_after_pointer_failure() {
        let dir = std::env::temp_dir().join(crate::model::nonce());
        let dest = dir.join("copy");
        fs::create_dir_all(&dest).unwrap();
        let pointer = dir.join("location.json");
        fs::create_dir(&pointer).unwrap();
        let target = dir.join("hosts");
        fs::write(&target, "127.0.0.1 localhost").unwrap();
        let mut store = Store::open(dir.join("data.json"), target, OpenMode::Startup).unwrap();
        store.data.rev = 4;
        let original = store.file.clone();
        let err = switch_directory(&mut store, &dest, true, &pointer).unwrap_err();
        assert!(err.to_string().starts_with("copy_switch_failed:"));
        assert_eq!(store.file, original);
        let bytes = fs::read(dest.join("data.json")).unwrap();
        fs::remove_dir(&pointer).unwrap();
        let pending = dest.join("data.pending");
        let journal = |rev| {
            fs::write(
                &pending,
                json!({"rev":rev,"previous":[1],"expected":"::1 test"}).to_string(),
            )
            .unwrap()
        };
        journal(5);
        assert_eq!(
            switch_directory(&mut store, &dest, false, &pointer)
                .unwrap_err()
                .to_string(),
            "pending_write"
        );
        assert!(pending.exists());
        journal(4);
        switch_directory(&mut store, &dest, false, &pointer).unwrap();
        assert_eq!(store.file, dest.canonicalize().unwrap().join("data.json"));
        assert!(!pending.exists());
        assert_eq!(fs::read(&store.file).unwrap(), bytes);
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn release_requires_a_newer_platform_asset() {
        let mut release = json!({"tag_name":"v99.0.0","assets":[]});
        assert!(release_for_platform(&release).unwrap().is_null());
        let os = std::env::consts::OS;
        let arch = std::env::consts::ARCH;
        let other = if arch == "x86_64" { "aarch64" } else { "x86_64" };
        let ext = if cfg!(windows) { "zip" } else { "tar.gz" };
        release["assets"] = json!([{"name":format!("SwitchHosts-99.0.0-{os}-{other}.{ext}")}]);
        assert!(release_for_platform(&release).unwrap().is_null());
        release["assets"][0]["name"] = json!(format!("SwitchHosts-99.0.0-{os}-{arch}.{ext}"));
        assert_eq!(release_for_platform(&release).unwrap()["tag"], "v99.0.0");
        release["tag_name"] = json!(env!("CARGO_PKG_VERSION"));
        assert!(release_for_platform(&release).unwrap().is_null());
    }
    #[tokio::test]
    async fn running_web_control_changes_only_the_port() {
        let active = crate::web::Settings {
            port: Some(1),
            hosts: vec!["127.0.0.1".into()],
            allow: vec!["127.0.0.2".into()],
            hashes: vec!["saved-hash".into()],
        };
        let path = std::env::temp_dir().join(crate::model::nonce());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let mut params = json!({"enabled":true,"settings":{"port":port}});
        let settings = web_settings(&path, Some(&active), &params).await.unwrap();
        let (access, sockets) = crate::web::Access::prepare(settings.clone(), None)
            .await
            .unwrap();
        assert_eq!(access.hosts, [format!("127.0.0.1:{port}")]);
        assert_eq!(access.clients, ["127.0.0.2".parse().unwrap()].into());
        assert_eq!(access.hashes, active.hashes);
        drop(sockets);
        let mut named = settings;
        named.hosts = vec!["listener.invalid".into()];
        named.allow = vec!["client.invalid".into()];
        let (rebound, sockets) = crate::web::Access::prepare(named, Some(&access))
            .await
            .unwrap();
        assert_eq!(rebound.hosts, [format!("listener.invalid:{port}")]);
        assert_eq!(
            sockets[0].local_addr().unwrap().ip().to_string(),
            "127.0.0.1"
        );
        assert_eq!(rebound.clients, access.clients);
        params["settings"]["passwords"] = json!([]);
        assert!(web_settings(&path, Some(&active), &params).await.is_err());
    }

    fn link_created(result: std::io::Result<()>) -> std::io::Result<bool> {
        #[cfg(windows)]
        if let Err(error) = &result
            && error.raw_os_error()
                == Some(windows_sys::Win32::Foundation::ERROR_PRIVILEGE_NOT_HELD as i32)
        {
            eprintln!("Skipping symlink checks: {error}");
            return Ok(false);
        }
        result.map(|()| true)
    }

    #[cfg(windows)]
    #[test]
    fn only_missing_symlink_privilege_skips_link_checks() {
        use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_PRIVILEGE_NOT_HELD};
        let failure = |code| Err(std::io::Error::from_raw_os_error(code as i32));
        assert!(!link_created(failure(ERROR_PRIVILEGE_NOT_HELD)).unwrap());
        assert!(link_created(failure(ERROR_ALREADY_EXISTS)).is_err());
    }

    #[test]
    fn v5_directory_rejects_redirected_files() -> std::io::Result<()> {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as symlink_dir, symlink as symlink_file};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let base = std::env::temp_dir().join(crate::model::nonce());
        let dir = base.join("selected");
        let entries = dir.join("entries");
        fs::create_dir_all(&entries)?;
        let other = base.join("manifest.json");
        fs::write(
            &other,
            r#"{"format":"switchhosts-data","schemaVersion":1,"root":[{"type":"local","id":"one"}]}"#,
        )?;
        for file in ["manifest.json", "trashcan.json", "entries/one.hosts"] {
            let link = dir.join(file);
            if !link_created(symlink_file(&other, &link))? {
                return fs::remove_dir_all(base);
            }
            assert_eq!(
                legacy_backup(&dir).unwrap_err().to_string(),
                "invalid_directory"
            );
            fs::remove_file(&link)?;
            if file == "manifest.json" {
                fs::copy(&other, &link)?;
            }
        }
        fs::remove_dir(&entries)?;
        let target = base.join("other");
        fs::create_dir(&target)?;
        if !link_created(symlink_dir(&target, &entries))? {
            return fs::remove_dir_all(base);
        }
        let redirected = legacy_backup(&dir);
        fs::remove_dir(&target)?;
        let dangling = legacy_backup(&dir);
        fs::remove_dir_all(base)?;
        assert_eq!(redirected.unwrap_err().to_string(), "invalid_directory");
        assert_eq!(dangling.unwrap_err().to_string(), "invalid_directory");
        Ok(())
    }

    #[test]
    fn v5_directory_is_previewed_without_changing_the_source() {
        let dir = std::env::temp_dir().join(crate::model::nonce());
        fs::create_dir_all(dir.join("entries")).unwrap();
        let manifest = json!({"format":"switchhosts-data","schemaVersion":1,"root":[
            {"id":"one","type":"local","title":""},
            {"id":"g","type":"group","group":{"include":["trashed","one"]}}
        ]});
        fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
        fs::write(dir.join("entries/one.hosts"), "::1 dev").unwrap();
        for node in [
            json!({"id":"one"}),
            json!({"id":1,"type":"local"}),
            json!({"id":1,"extras":{"id":"1"}}),
            json!({"extras":{"id":"1"}}),
        ] {
            let mut implicit = manifest.clone();
            implicit["root"] = json!([node]);
            fs::write(dir.join("manifest.json"), implicit.to_string()).unwrap();
            let backup = json!({"format":"switchhosts-backup","version":[5,0,0,0],"schemaVersion":1,
                "manifest":implicit,"entries":{"one":"::1 dev","1":"::1 dev"}});
            let direct = crate::import::preview(&serde_json::to_vec(&backup).unwrap());
            if node["id"].is_string() {
                let loaded = legacy_backup(&dir).unwrap();
                let parsed = crate::import::preview(&serde_json::to_vec(&loaded).unwrap()).unwrap();
                assert_eq!(parsed.contents["one"], "::1 dev");
                assert_eq!(parsed.contents, direct.unwrap().contents);
            } else {
                assert!(legacy_backup(&dir).is_err());
                assert!(direct.is_err());
            }
        }
        fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
        let trash = dir.join("trashcan.json");
        for empty in [false, true] {
            if empty {
                fs::write(
                    &trash,
                    r#"{"format":"switchhosts-trashcan","schemaVersion":1,"items":[]}"#,
                )
                .unwrap();
            }
            let raw = serde_json::to_vec(&legacy_backup(&dir).unwrap()).unwrap();
            let preview = crate::import::preview(&raw).unwrap();
            assert_eq!(json!(preview.missing), json!([["g", "trashed"]]));
            assert_eq!(preview.root[1]["include"], json!(["one"]));
            assert!(crate::import::parse(&raw).is_err());
        }
        fs::write(&trash, "{").unwrap();
        assert!(legacy_backup(&dir).is_err());
        let items = json!({"format":"switchhosts-trashcan","schemaVersion":1,"items":[{"data":{"id":"trashed","type":"local"}}]});
        fs::write(&trash, items.to_string()).unwrap();
        let backup = legacy_backup(&dir).unwrap();
        assert_eq!(fs::read_to_string(&trash).unwrap(), items.to_string());
        let parsed = crate::import::parse(&serde_json::to_vec(&backup).unwrap()).unwrap();
        assert_eq!(parsed.contents["one"], "::1 dev");
        assert_eq!(parsed.root[1]["include"], json!(["one"]));
        assert_eq!(
            fs::read_to_string(dir.join("manifest.json")).unwrap(),
            manifest.to_string()
        );
        for invalid in [json!(null), json!("g")] {
            let mut damaged = manifest.clone();
            damaged["root"][1]["group"]["include"] = json!([invalid]);
            fs::write(dir.join("manifest.json"), damaged.to_string()).unwrap();
            let raw = serde_json::to_vec(&legacy_backup(&dir).unwrap()).unwrap();
            assert!(crate::import::parse(&raw).is_err());
        }
        fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
        fs::remove_file(dir.join("entries/one.hosts")).unwrap();
        assert_eq!(legacy_backup(&dir).unwrap()["entries"]["one"], "");
        fs::remove_dir(dir.join("entries")).unwrap();
        assert_eq!(legacy_backup(&dir).unwrap()["entries"]["one"], "");
        fs::create_dir_all(dir.join("entries/one.hosts")).unwrap();
        assert!(legacy_backup(&dir).is_err());
        assert!(!dir.join("data.json").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
