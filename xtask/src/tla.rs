use crate::{Result, run};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{self, Command},
};

const SHA: &str = "649f217632db06cd5ae2f6e4fc82a0ea0872e6471f7b6b59fe19a3e02db5abdf";

fn valid(path: &Path) -> Result<bool> {
    Ok(path.try_exists()?
        && Sha256::digest(fs::read(path)?)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            == SHA)
}

fn transition(line: &str) -> Option<&str> {
    let data = line.strip_prefix('"')?.strip_suffix('"')?;
    (data.starts_with('[') && data.ends_with(']')).then_some(data)
}

fn resolve_models(mut models: Vec<String>) -> Result<Vec<String>> {
    if models.is_empty() {
        for entry in fs::read_dir("tla")? {
            let path = entry?.path();
            if path.is_file() && path.extension().is_some_and(|ext| ext == "tla") {
                models.push(path.file_stem().unwrap().to_string_lossy().into_owned());
            }
        }
        models.sort();
        if models.is_empty() {
            return Err("No TLA+ models".into());
        }
    }
    for name in &models {
        if !name.starts_with(|c: char| c.is_ascii_alphabetic())
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || !Path::new(&format!("tla/{name}.cfg")).is_file()
            || !Path::new(&format!("tla/{name}.tla")).is_file()
        {
            return Err(format!("Missing model or configuration for {name}").into());
        }
    }
    Ok(models)
}

fn ensure_tlc(cache: &Path) -> Result<PathBuf> {
    fs::create_dir_all(cache)?;
    let jar = cache.join("tla2tools.jar");
    let pid = process::id();
    if !valid(&jar)? {
        let tmp = cache.join(format!("tla2tools.{pid}.tmp"));
        run(Command::new("curl")
            .args([
                "-fsSL",
                "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar",
                "-o",
            ])
            .arg(&tmp))?;
        if !valid(&tmp)? {
            return Err("Unexpected TLC 1.8.0 checksum".into());
        }
        fs::rename(tmp, &jar)?;
    }
    Ok(jar)
}

fn check_model(name: &str, cache: &Path, jar: &Path) -> Result {
    let pid = process::id();
    println!("=== {name} ===");
    let mut cmd = Command::new("java");
    cmd.current_dir("tla")
        .args(["-Xmx1g", "-XX:+UseParallelGC", "-cp"])
        .arg(jar)
        .args(["tlc2.TLC", "-workers", "1", "-noGenerateSpecTE", "-metadir"])
        .arg(cache.join(format!("{name}-{pid}")))
        .args(["-config", &format!("{name}.cfg"), &format!("{name}.tla")]);
    if name != "Selection" {
        return run(&mut cmd);
    }
    let output = cmd.stderr(process::Stdio::inherit()).output()?;
    let mut trace = String::new();
    for line in String::from_utf8(output.stdout)?.lines() {
        if let Some(data) = transition(line) {
            trace.push_str(data);
            trace.push('\n');
        } else {
            println!("{line}");
        }
    }
    if !output.status.success() || trace.is_empty() {
        return Err("TLC failed or produced no selection transitions".into());
    }
    fs::write(cache.join("selection.jsonl"), trace)?;
    Ok(())
}

pub fn check(models: Vec<String>) -> Result {
    let models = resolve_models(models)?;
    let cache = std::env::current_dir()?.join("backend/target/tla");
    let jar = ensure_tlc(&cache)?;
    for name in models {
        check_model(&name, &cache, &jar)?;
    }
    Ok(())
}

#[test]
fn only_quoted_arrays_are_transitions() {
    assert_eq!(transition("\"[1,[2]]\""), Some("[1,[2]]"));
    assert_eq!(transition("[info]"), None);
    assert_eq!(transition("\"message\""), None);
}
