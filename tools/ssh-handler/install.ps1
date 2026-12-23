# Registers ssh:// links to open in PuTTY for the current Windows user (no admin rights needed).
# Copies ssh-launch.ps1 to %LOCALAPPDATA%\NetMonitor, points HKCU\Software\Classes\ssh at it, and also
# registers "NetMonitor SSH (PuTTY)" as an app that can be picked in Windows Settings > Default apps
# (needed when another app, e.g. WinSCP, is registered machine-wide for ssh:// and Chrome asks for it).

$ErrorActionPreference = 'Stop'

$installDir = Join-Path $env:LOCALAPPDATA 'NetMonitor'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$launcher = Join-Path $installDir 'ssh-launch.ps1'
Copy-Item -Path (Join-Path $PSScriptRoot 'ssh-launch.ps1') -Destination $launcher -Force
$command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`" `"%1`""

# 1) Plain protocol handler
$root = 'HKCU:\Software\Classes\ssh'
New-Item -Path "$root\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $root -Name '(default)' -Value 'URL:SSH Protocol'
Set-ItemProperty -Path $root -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path "$root\shell\open\command" -Name '(default)' -Value $command

# 2) Selectable app (ProgId + Capabilities + RegisteredApplications)
$prog = 'HKCU:\Software\Classes\NetMonitor.SSH'
New-Item -Path "$prog\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $prog -Name '(default)' -Value 'NetMonitor SSH (PuTTY)'
Set-ItemProperty -Path "$prog\shell\open\command" -Name '(default)' -Value $command

$cap = 'HKCU:\Software\NetMonitor\SshHandler\Capabilities'
New-Item -Path "$cap\UrlAssociations" -Force | Out-Null
Set-ItemProperty -Path $cap -Name 'ApplicationName' -Value 'NetMonitor SSH (PuTTY)'
Set-ItemProperty -Path $cap -Name 'ApplicationDescription' -Value 'Opens ssh:// links from NetMonitor in PuTTY (falls back to Telnet if the device has no SSH).'
Set-ItemProperty -Path "$cap\UrlAssociations" -Name 'ssh' -Value 'NetMonitor.SSH'
New-Item -Path 'HKCU:\Software\RegisteredApplications' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\RegisteredApplications' -Name 'NetMonitorSshHandler' -Value 'Software\NetMonitor\SshHandler\Capabilities'

Write-Host 'ssh:// links will now open in PuTTY.' -ForegroundColor Green
Write-Host "Launcher: $launcher"
Write-Host ''
Write-Host 'If Chrome still asks to open another app (e.g. WinSCP) for ssh:// links:' -ForegroundColor Yellow
Write-Host '  Windows Settings > Apps > Default apps > type "ssh" in the search box > choose "NetMonitor SSH (PuTTY)".'
