mod package;
mod tla;

use std::{env, path::Path, process::Command};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn run(cmd: &mut Command) -> Result {
    let status = cmd.status().map_err(|e| format!("{cmd:?}: {e}"))?;
    if !status.success() {
        return Err(format!("{cmd:?} failed with {status}").into());
    }
    Ok(())
}

fn cargo(action: &str) -> Command {
    let mut cmd = Command::new(env!("CARGO"));
    cmd.args([action, "--locked", "--manifest-path", "backend/Cargo.toml"]);
    cmd
}

fn bundle(target: &str, output: &Path) -> Result {
    run(Command::new("nsh")
        .args(["package", "frontend", "--target", target, "-o"])
        .arg(output))
}

fn main() -> Result {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("dev") if args.len() <= 1 => {
            let port = args.next().unwrap_or_else(|| "4173".into());
            bundle("web", Path::new("web"))?;
            run(cargo("run")
                .env("SWH_WEB", env::current_dir()?.join("web/SwitchHosts"))
                .args(["--", "--web", "--sandbox", "--web-port", &port]))
        }
        Some("package") if args.len() == 0 => package::package(),
        Some("tla") => tla::check(args.collect()),
        _ => Err("usage: cargo xtask dev [PORT] | tla [MODEL ...] | package".into()),
    }
}
