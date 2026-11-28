# Makes the scheduler start automatically (hidden) when you log in to Windows,
# so scheduled posts go out without you having to remember to open it.
# Run:      powershell -ExecutionPolicy Bypass -File .\install-startup.ps1
# Undo:     powershell -ExecutionPolicy Bypass -File .\install-startup.ps1 -Remove
param([switch]$Remove)

$startup = [Environment]::GetFolderPath('Startup')
$shortcut = Join-Path $startup 'Social Media Scheduler.lnk'

if ($Remove) {
  Remove-Item $shortcut -ErrorAction SilentlyContinue
  Write-Host 'Removed from startup.'
  return
}

$node = (Get-Command node -ErrorAction Stop).Source
$dir = $PSScriptRoot
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($shortcut)
$lnk.TargetPath = $node
$lnk.Arguments = '--disable-warning=ExperimentalWarning server.js'
$lnk.WorkingDirectory = $dir
$lnk.WindowStyle = 7  # minimized
$lnk.Description = 'Social Media Scheduler (http://localhost:3123)'
$lnk.Save()
Write-Host "Added to startup: $shortcut"
Write-Host 'It will start next time you log in. Open http://localhost:3123 to use it.'
