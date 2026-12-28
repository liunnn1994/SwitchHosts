use crate::{Service, model::*};
use axum::{Router, http::header, routing::get};
use nsh_platform_windows::{AppOptions, AppSource, AssetBase, Bundle, Limits, run_app};
use std::{fs, path::PathBuf, sync::Arc};

type Files = &'static [(&'static str, &'static [u8])];
const WEB: Files = include!(concat!(env!("OUT_DIR"), "/web"));
const ICONS: Files = include!(concat!(env!("OUT_DIR"), "/icons"));

pub fn web() -> Router<Arc<Service>> {
    let mut router = Router::new();
    for &(path, bytes) in WEB {
        let mime = mime_guess::from_path(path)
            .first_or_octet_stream()
            .to_string();
        let route = get(move || async move { ([(header::CONTENT_TYPE, mime)], bytes) });
        if path == "index.html" {
            router = router.route("/", route.clone());
        }
        router = router.route(&format!("/{path}"), route);
    }
    router
}

// NSH resolves asset:/ URLs from a directory. Only the SVGs need files.
struct Icons(PathBuf);
impl Drop for Icons {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn run() -> Result<std::process::ExitCode> {
    let dir = std::env::temp_dir().join(format!("SwitchHosts-{}", nonce()));
    fs::create_dir(&dir)?;
    let icons = Icons(dir);
    for &(name, bytes) in ICONS {
        let path = icons.0.join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, bytes)?;
    }
    let info: serde_json::Value =
        serde_json::from_str(include_str!(concat!(env!("SWH_PACKAGE"), "/nsh/app.json")))?;
    let options = AppOptions {
        app_id: info["id"].as_str().ok_or("缺少应用 ID")?.into(),
        title: info["name"].as_str().ok_or("缺少应用名称")?.into(),
        asset_base: Some(AssetBase::Directory(icons.0.clone())),
        limits: Limits::standalone(),
        login_item: true,
        ..Default::default()
    };
    // SAFETY: the bytecode comes from nsh package at compile time, never from disk at launch.
    let bytes = include_bytes!(concat!(env!("SWH_PACKAGE"), "/nsh/bundle.nshc"));
    let bundle = unsafe { Bundle::bytecode(bytes.to_vec()) }
        .with_app_id(Some(&options.app_id))
        .with_capabilities_json(Some(include_str!(concat!(
            env!("SWH_PACKAGE"),
            "/nsh/capabilities.json"
        ))))?;
    Ok(run_app(AppSource::Bundle(bundle), options))
}
