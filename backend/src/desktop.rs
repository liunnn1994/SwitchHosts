use super::{Server, Service, listen};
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

static HOSTS: OnceLock<(Handle, Arc<Service>)> = OnceLock::new();
static WEB: Mutex<Option<Server>> = Mutex::const_new(None);

async fn control(service: Arc<Service>, params: Value) -> crate::model::Result<Value> {
    use crate::web;
    use std::fs;
    let mut server = WEB.lock().await;
    if params["enabled"] == false {
        if let Some(running) = server.take() {
            running.stop().await?
        }
        return Ok(json!({"urls":[]}));
    }
    let path = service.store.lock().await.file.with_extension("web.json");
    let mut settings: web::Settings = if path.try_exists()? {
        serde_json::from_slice(&fs::read(&path)?)?
    } else {
        Default::default()
    };
    let save = params["settings"].is_object();
    if save {
        if server.is_some() {
            return Err("请先关闭 Web 控制".into());
        }
        let input = &params["settings"];
        settings.hosts = web::names(input["hosts"].as_str().ok_or("缺少监听地址")?)?;
        settings.allow = web::names(input["allow"].as_str().ok_or("缺少客户端白名单")?)?;
        if !input["passwords"].is_null() {
            let passwords = serde_json::from_value(input["passwords"].clone())?;
            settings.hashes = tokio::task::spawn_blocking(move || web::hash(passwords)).await??;
        }
    }
    let mut reply = json!({"hosts":settings.hosts.join(", "),"allow":settings.allow.join(", "),"custom":!settings.hashes.is_empty(),"urls":[]});
    let bytes = serde_json::to_vec(&settings)?;
    if params["enabled"] == true && server.is_none() {
        *server = Some(listen(service, settings).await?);
    }
    if save {
        let tmp = path.with_extension("tmp");
        if let Err(e) = fs::write(&tmp, bytes).and_then(|_| fs::rename(&tmp, &path)) {
            if let Some(running) = server.take() {
                running.stop().await?
            }
            return Err(e.into());
        }
    }
    if let Some(running) = server.as_ref() {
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
                if params["action"] != "webControl" {
                    return service.run(params).await;
                }
                control(service, params).await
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
pub fn run(service: Arc<Service>) -> crate::model::Result<std::process::ExitCode> {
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
