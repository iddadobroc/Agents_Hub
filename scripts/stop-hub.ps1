# Stops the Agents Hub cleanly: asks it to back up and close its database, then waits for it to exit.
# Forces the process to stop only if it doesn't exit within 30 seconds.
$port = 8787
$conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $conn) { Write-Output "Agents Hub is not running."; exit 0 }
$procId = $conn.OwningProcess
try {
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/shutdown" -Headers @{ "x-agents-hub" = "cli" } -TimeoutSec 5 | Out-Null
} catch { Write-Output "Clean shutdown request failed: $($_.Exception.Message)" }
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { Write-Output "Agents Hub stopped cleanly."; exit 0 }
}
Stop-Process -Id $procId -Force
Write-Output "Agents Hub did not stop within 30 s: forced. Its database may need a restore from data\backups."
