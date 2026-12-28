#[cfg(any(target_os = "windows", test))]
#[derive(Debug, PartialEq, Eq)]
enum ElevationHelperInvocation {
    NotHelper,
    InvalidArgs,
    Copy { src: PathBuf },
}

#[cfg(any(target_os = "windows", test))]
fn parse_elevation_helper_args<I, S>(args: I) -> ElevationHelperInvocation
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let args: Vec<String> = args.into_iter().map(Into::into).collect();
    if args.get(1).map(String::as_str) != Some(hosts_apply::elevation::ELEVATION_HELPER_ARG) {
        return ElevationHelperInvocation::NotHelper;
    }
    if args.len() != 3 {
        return ElevationHelperInvocation::InvalidArgs;
    }
    ElevationHelperInvocation::Copy {
        src: PathBuf::from(&args[2]),
    }
}

#[cfg(any(target_os = "windows", test))]
fn overwrite_file_contents(src: &Path, dst: &Path) -> std::io::Result<u64> {
    let mut input = std::fs::File::open(src)?;
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(dst)?;

    std::io::copy(&mut input, &mut output)
}

/// Early argv check for the Windows elevation helper. On macOS / Linux
/// this always returns false. On Windows, if the binary was spawned by
/// [`hosts_apply::elevation::elevate_copy`] with
/// `--swh-elevated-apply-hosts <src>`, we overwrite the resolved
/// Windows hosts file contents from that staged file and exit before
/// any Tauri / storage code runs. The parent waits for our exit code.
fn maybe_run_as_elevation_helper() -> bool {
    #[cfg(not(target_os = "windows"))]
    {
        false
    }

    #[cfg(target_os = "windows")]
    {
        match parse_elevation_helper_args(std::env::args()) {
            ElevationHelperInvocation::NotHelper => false,
            ElevationHelperInvocation::InvalidArgs => {
                eprintln!("[v5 elevation-helper] invalid arguments");
                std::process::exit(1);
            }
            ElevationHelperInvocation::Copy { src } => {
                let dst = match hosts_apply::write::system_hosts_path() {
                    Ok(path) => path,
                    Err(e) => {
                        eprintln!("[v5 elevation-helper] failed to resolve hosts path: {e}");
                        std::process::exit(1);
                    }
                };
                let exit_code = match overwrite_file_contents(&src, &dst) {
                    Ok(_) => 0,
                    Err(e) => {
                        eprintln!(
                            "[v5 elevation-helper] write {} -> {} failed: {e}",
                            src.display(),
                            dst.display()
                        );
                        1
                    }
                };
                std::process::exit(exit_code);
            }
        }
    }
}
