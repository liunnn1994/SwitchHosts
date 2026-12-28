# PowerShell 7, Java and TLC. Generated states stay under the ignored Cargo target.
param([string[]]$Model)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$cache = New-Item -ItemType Directory -Force "$root/backend/target/tla"
$jar = Join-Path $cache 'tla2tools.jar'
$sha = '660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8'
if (!(Test-Path $jar) -or (Get-FileHash $jar).Hash -ne $sha) {
    $download = "$jar.$PID.tmp"
    Invoke-WebRequest 'https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar' -OutFile $download
    if ((Get-FileHash $download).Hash -ne $sha) { throw 'Unexpected TLC 1.8.0 checksum' }
    Move-Item -LiteralPath $download -Destination $jar -Force
}
Push-Location "$root/tla"
try {
    if (!$Model) { $Model = (Get-ChildItem *.tla -File).BaseName }
    if (!$Model) { throw 'No TLA+ models' }
    foreach ($name in $Model) {
        if ($name -notmatch '^[A-Za-z][A-Za-z0-9_]*$' -or !(Test-Path "$name.cfg")) {
            throw "Missing model configuration for $name"
        }
        Write-Host "=== $name ==="
        $trace = [Collections.Generic.List[string]]::new()
        java -Xmx1g -XX:+UseParallelGC -cp $jar tlc2.TLC -workers 1 -noGenerateSpecTE -metadir "$cache/$name-$PID" -config "$name.cfg" "$name.tla" |
            ForEach-Object {
                if ($name -eq 'Selection' -and $_ -match '^"(\[.*\])"$') {
                    $trace.Add($Matches[1])
                } else { $_ }
            }
        if ($LASTEXITCODE -ne 0) { throw "TLC failed for $name ($LASTEXITCODE)" }
        if ($name -eq 'Selection') {
            if (!$trace.Count) { throw 'Missing TLC selection transitions' }
            $trace | Set-Content "$cache/selection.jsonl" -Encoding utf8NoBOM
        }
    }
} finally {
    Pop-Location
}
