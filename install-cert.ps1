# Optional: trust the scheduler's own localhost certificate so your browser stops showing
# "Your connection isn't private" on https://localhost:3443 (used for the Facebook login).
# Windows asks you to confirm before adding it. It only applies to your Windows user.
# Run:   powershell -ExecutionPolicy Bypass -File .\install-cert.ps1
# Undo:  powershell -ExecutionPolicy Bypass -File .\install-cert.ps1 -Remove
param([switch]$Remove)

$dataDir = if ($env:SMS_DATA_DIR) { $env:SMS_DATA_DIR } else { Join-Path $PSScriptRoot 'data' }
$cer = Join-Path $dataDir 'localhost.cer'

if ($Remove) {
  Get-ChildItem Cert:\CurrentUser\Root | Where-Object { $_.Subject -eq 'CN=localhost' -and $_.FriendlyName -like 'Social Media Scheduler*' } | Remove-Item
  Write-Host 'Removed the scheduler certificate from your trusted certificates.'
  return
}

if (-not (Test-Path $cer)) {
  Write-Host "No certificate found at $cer. Start the app once (start.bat) so it can create one, then run this again."
  exit 1
}
Import-Certificate -FilePath $cer -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
Write-Host 'Trusted. Restart your browser, then https://localhost:3443 opens without a warning.'
