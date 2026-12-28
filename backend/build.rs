use std::{env, fs, path::Path};

fn collect(root: &Path, dir: &Path, files: &mut String) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect(root, &path, files);
        } else if !matches!(path.extension().and_then(|s| s.to_str()), Some("br" | "gz")) {
            let name = path
                .strip_prefix(root)
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/");
            files.push_str(&format!("({name:?}, include_bytes!({path:?})),\n"));
        }
    }
}

fn main() {
    println!("cargo::rustc-check-cfg=cfg(embedded_windows)");
    println!("cargo::rerun-if-env-changed=SWH_PACKAGE");
    let Some(package) = env::var_os("SWH_PACKAGE") else {
        return;
    };
    assert!(env::var_os("CARGO_CFG_WINDOWS").is_some());
    assert!(env::var_os("CARGO_FEATURE_DESKTOP").is_some());
    println!("cargo::rustc-cfg=embedded_windows");
    let out = env::var_os("OUT_DIR").unwrap();
    for (name, dir) in [("icons", "nsh/assets"), ("web", "web/SwitchHosts")] {
        let root = Path::new(&package).join(dir);
        println!("cargo::rerun-if-changed={}", root.display());
        let mut files = String::from("&[\n");
        collect(&root, &root, &mut files);
        files.push(']');
        fs::write(Path::new(&out).join(name), files).unwrap();
    }
}
