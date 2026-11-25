# Opens Mission Control. Starts the Agents Hub in the background first if it isn't running.
# Used by the "Agents Hub" desktop shortcut (scripts\install-shortcut.ps1). -NoBrowser: start only.
param([switch]$NoBrowser)
$root = Split-Path -Parent $PSScriptRoot
$url = "http://localhost:8787"   # opened in the browser
# Health check on 127.0.0.1, where the hub listens: Windows PowerShell tries IPv6 (::1) first for "localhost"
# and only falls back to 127.0.0.1 after ~2 s, which made the check time out and the icon wait minutes.
$health = "http://127.0.0.1:8787/healthz"

function Test-Hub {
  try { return (Invoke-WebRequest $health -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { return $false }
}

if (-not (Test-Hub)) {
  New-Item -ItemType Directory -Force (Join-Path $root "data") | Out-Null
  # Hidden background process; output goes to data\hub.log.
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "npm start >> data\hub.log 2>&1" -WorkingDirectory $root -WindowStyle Hidden
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Hub) { break }
  }
}
if (-not $NoBrowser) { Start-Process $url }
