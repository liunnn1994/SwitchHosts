use crate::{Result, bundle, cargo, run};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{self, Command},
    time::SystemTime,
};

fn notices(dir: &Path) -> Result {
    fs::create_dir_all(dir)?;
    for file in [
        "LICENSE",
        "backend/LICENSE-SwitchHosts",
        "frontend/icons/THIRD-PARTY-NOTICES.txt",
    ] {
        fs::copy(file, dir.join(Path::new(file).file_name().unwrap()))?;
    }
    fs::copy("frontend/icons/LICENSE", dir.join("LICENSE-Kubai"))?;
    Ok(())
}

fn windows_resource(stage: &Path, build: &mut Command) -> Result {
    let kits = PathBuf::from(env::var_os("ProgramFiles(x86)").ok_or("Missing Windows SDK")?)
        .join("Windows Kits/10/bin");
    let rc = fs::read_dir(kits)?
        .filter_map(|e| e.ok())
        .map(|e| e.path().join("x64/rc.exe"))
        .filter(|path| path.is_file())
        .max()
        .ok_or("Missing Windows SDK rc.exe")?;
    fs::write(stage.join("icon.rc"), "1 ICON \"portable/nsh/icon.ico\"\n")?;
    run(Command::new(rc)
        .current_dir(stage)
        .args(["/nologo", "/foicon.res", "icon.rc"]))?;
    build
        .env("SWH_PACKAGE", stage.join("portable"))
        .args(["--", "-C"])
        .arg(format!("link-arg={}", stage.join("icon.res").display()));
    Ok(())
}

fn installer(dir: &Path, version: &str) -> Result {
    let nsis = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join("makensis.exe"))
        .chain(env::var_os("ProgramFiles(x86)").map(|p| PathBuf::from(p).join("NSIS/makensis.exe")))
        .chain(
            env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("tauri/NSIS/makensis.exe")),
        )
        .find(|path| path.is_file())
        .ok_or("Install NSIS 3 or add makensis.exe to PATH")?;
    run(Command::new(nsis)
        .arg("/V2")
        .arg(format!("/DVERSION={version}"))
        .arg(format!("/DAPPICON={}", dir.join("nsh/icon.ico").display()))
        .arg("scripts/windows.nsi"))?;
    println!("Portable dist/SwitchHosts.exe / Installer dist/SwitchHosts-Setup.exe");
    Ok(())
}

pub fn package() -> Result {
    let os = env::consts::OS;
    let config: serde_json::Value = serde_json::from_slice(&fs::read("frontend/nsh.json")?)?;
    let version = config["version"].as_str().ok_or("Missing NSH version")?;
    let release = format!("SwitchHosts-{version}-{os}-{}", env::consts::ARCH);
    if !matches!(os, "windows" | "linux" | "macos") {
        return Err(format!("Unsupported platform: {os}").into());
    }
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)?
        .as_nanos();
    let root = env::current_dir()?;
    let target = root.join("backend/target");
    fs::create_dir_all(&target)?;
    fs::create_dir_all("dist")?;
    let stage = target.join(format!("package-{}-{stamp}", process::id()));
    fs::create_dir(&stage)?;
    let dir = stage.join("portable");
    let client = stage.join("client");
    bundle(os, &client)?;
    let mut build = cargo("rustc");
    build
        .args(["--release", "--features", "desktop"])
        .env("CARGO_TARGET_DIR", &target);
    let compile = |build: &mut Command, binary: PathBuf| -> Result {
        run(build)?;
        fs::copy(
            target.join(format!(
                "release/switchhosts-service{}",
                env::consts::EXE_SUFFIX
            )),
            binary,
        )?;
        Ok(())
    };
    match os {
        "windows" => {
            fs::create_dir(&dir)?;
            fs::rename(client.join("SwitchHosts/nsh"), dir.join("nsh"))?;
            windows_resource(&stage, &mut build)?;
            bundle("web", &dir.join("web"))?;
            notices(&dir.join("web/SwitchHosts/licenses"))?;
            compile(&mut build, root.join("dist/SwitchHosts.exe"))?;
            installer(&dir, version)?;
            let tar = PathBuf::from(env::var_os("SystemRoot").ok_or("Missing SystemRoot")?)
                .join("System32/tar.exe");
            run(Command::new(tar).current_dir("dist").args([
                "-acf",
                &format!("{release}.zip"),
                "SwitchHosts.exe",
            ]))
        }
        "macos" => {
            let app = dir.join("SwitchHosts.app");
            fs::create_dir(&dir)?;
            fs::rename(client.join("SwitchHosts.app"), &app)?;
            bundle("web", &app.join("Contents/Resources/web"))?;
            compile(&mut build, app.join("Contents/MacOS/SwitchHosts"))?;
            run(Command::new("codesign")
                .args(["--force", "--deep", "--sign", "-"])
                .arg(app))?;
            archive(&dir, &release)
        }
        "linux" => {
            fs::rename(client.join("SwitchHosts"), &dir)?;
            bundle("web", &dir.join("web"))?;
            compile(&mut build, dir.join("SwitchHosts"))?;
            archive(&dir, &release)
        }
        _ => unreachable!(),
    }
}

fn archive(dir: &Path, release: &str) -> Result {
    fs::copy("README.md", dir.join("README.md"))?;
    notices(dir)?;
    let archive = format!("dist/{release}.tar.gz");
    run(Command::new("tar")
        .args(["-czf", &archive, "-C"])
        .arg(dir)
        .arg("."))?;
    println!("Portable {} / Archive {archive}", dir.display());
    Ok(())
}
