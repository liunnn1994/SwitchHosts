# Run in PowerShell 7 on the target OS.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Split-Path $PSScriptRoot)
$platform = if ($IsWindows) { 'windows' } elseif ($IsMacOS) { 'macos' } elseif ($IsLinux) { 'linux' } else { throw 'Unsupported platform' }
$ext = if ($IsWindows) { '.exe' } else { '' }
$client = if ($IsMacOS) { 'SwitchHosts.app' } else { 'SwitchHosts' }
$stage = "backend/target/package-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Force -Path dist | Out-Null
$package = "$stage/portable"
New-Item -ItemType Directory -Path $package | Out-Null
nsh check frontend
nsh test frontend
cargo test --manifest-path backend/Cargo.toml --locked
nsh package frontend --target $platform -o "$stage/client"
$assets = $package
$binary = "$package/SwitchHosts$ext"
$link = @()
if ($IsMacOS) {
    Copy-Item -Recurse "$stage/client/$client" $package
    $assets = "$package/$client/Contents/Resources"
    $binary = "$package/$client/Contents/MacOS/SwitchHosts"
} elseif ($IsWindows) {
    Copy-Item -Recurse "$stage/client/$client/nsh" $package
    $binary = "dist/SwitchHosts.exe"
} else {
    Copy-Item -Recurse "$stage/client/$client/*" $package
}
if ($IsWindows) {
    $rc = Get-ChildItem "${env:ProgramFiles(x86)}/Windows Kits/10/bin/*/x64/rc.exe" | Sort-Object FullName | Select-Object -Last 1
    '1 ICON "' + "$package/nsh/icon.ico" + '"' | Set-Content "$stage/icon.rc" -Encoding ascii
    & $rc.FullName /nologo "/fo$stage/icon.res" "$stage/icon.rc"
    $link = @('--','-C',"link-arg=$((Resolve-Path "$stage/icon.res").Path)")
}
nsh package frontend --target web -o "$assets/web"
if ($IsWindows) {
    $licenses = New-Item -ItemType Directory "$assets/web/SwitchHosts/licenses"
    Copy-Item LICENSE, backend/LICENSE-SwitchHosts, frontend/icons/THIRD-PARTY-NOTICES.txt $licenses
    Copy-Item frontend/icons/LICENSE "$licenses/LICENSE-Kubai"
}
$previousPackage = $env:SWH_PACKAGE
try {
    if ($IsWindows) { $env:SWH_PACKAGE = (Resolve-Path $package).Path }
    cargo rustc --manifest-path backend/Cargo.toml --release --locked --features desktop @link
} finally {
    $env:SWH_PACKAGE = $previousPackage
}
Copy-Item "backend/target/release/switchhosts-service$ext" $binary -Force
if ($IsWindows) {
    $nsis = (Get-Command makensis.exe -ErrorAction SilentlyContinue).Source
    if (!$nsis) { $nsis = "${env:ProgramFiles(x86)}/NSIS/makensis.exe" }
    if (!(Test-Path $nsis)) { $nsis = "$env:LOCALAPPDATA/tauri/NSIS/makensis.exe" }
    if (!(Test-Path $nsis)) { throw 'Install NSIS 3 or add makensis.exe to PATH' }
    $version = (Get-Content frontend/nsh.json -Raw | ConvertFrom-Json).version
    & $nsis /V2 "/DVERSION=$version" "/DAPPICON=$((Resolve-Path "$package/nsh/icon.ico").Path)" scripts/windows.nsi
    Write-Output "Portable $binary / Installer dist/SwitchHosts-Setup.exe"
    return
}
if ($IsMacOS) { codesign --force --deep --sign - "$package/$client" }
Copy-Item README.md, LICENSE, backend/LICENSE-SwitchHosts, frontend/icons/THIRD-PARTY-NOTICES.txt $package
Copy-Item frontend/icons/LICENSE "$package/LICENSE-Kubai"
tar -czf "dist/SwitchHosts-$platform-portable.tar.gz" -C $package .
Write-Output "Portable directory $package"
