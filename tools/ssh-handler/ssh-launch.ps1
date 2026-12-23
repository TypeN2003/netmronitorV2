# Opens an ssh:// link in PuTTY. Registered as the Windows handler for ssh:// by install.ps1.
#   ssh://10.10.0.1            -> putty -ssh 10.10.0.1            (if TCP 22 answers with an SSH banner)
#                              -> putty -telnet 10.10.0.1         (if 22 is closed and TCP 23 answers, after a warning)
#   ssh://admin@10.10.0.1:2222 -> putty -ssh admin@10.10.0.1 -P 2222   (explicit port: SSH only, no fallback)
# The link comes from a web page, so it is validated strictly and only ever passed to PuTTY as
# arguments, never run as code. The port check runs on this PC, against the one device that was clicked.
param(
    [Parameter(Mandatory = $true)][string]$Url,
    [switch]$DryRun,
    [int]$SshPort = 22,
    [int]$TelnetPort = 23,
    [int]$ProbeMs = 2000
)

function Show-Message($text) {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show($text, 'NetMonitor SSH') | Out-Null
}

function Test-TcpPort($hostName, $port, $ms, [switch]$ExpectSshBanner) {
    # SSH: TCP must connect AND the device must send an "SSH-" banner. Some devices accept
    # the TCP connection on 22 without speaking SSH, which a plain connect test would miss.
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync($hostName, $port)
        if (-not ($task.Wait($ms) -and $client.Connected)) { return $false }
        if (-not $ExpectSshBanner) { return $true }
        $stream = $client.GetStream()
        $buf = New-Object byte[] 4
        $read = $stream.ReadAsync($buf, 0, 4)
        if (-not $read.Wait($ms)) { return $false }
        return ($read.Result -eq 4 -and [System.Text.Encoding]::ASCII.GetString($buf) -eq "SSH-")
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

$m = [regex]::Match($Url, '^ssh://(?:([A-Za-z0-9._-]{1,64})@)?([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?/?$')
if (-not $m.Success -or ($m.Groups[3].Value -and ([int]$m.Groups[3].Value -lt 1 -or [int]$m.Groups[3].Value -gt 65535))) {
    Show-Message "Not a valid SSH link:`n$Url"
    exit 1
}

$user = $m.Groups[1].Value
$sshHost = $m.Groups[2].Value
$port = $m.Groups[3].Value

$mode = 'ssh'
if (-not $port) {
    if (Test-TcpPort $sshHost $SshPort $ProbeMs -ExpectSshBanner) {
        $mode = 'ssh'
    } elseif (Test-TcpPort $sshHost $TelnetPort $ProbeMs) {
        $mode = 'telnet'
    } else {
        Show-Message "Cannot reach $sshHost on SSH (TCP $SshPort) or Telnet (TCP $TelnetPort)."
        exit 1
    }
}

if ($mode -eq 'telnet') {
    $puttyArgs = @('-telnet', $sshHost)
} else {
    $target = if ($user) { "$user@$sshHost" } else { $sshHost }
    $puttyArgs = @('-ssh', $target)
    if ($port) { $puttyArgs += @('-P', $port) }
}

try { Add-Content -Path (Join-Path $PSScriptRoot "launch.log") -Value ("{0} {1} {2}" -f (Get-Date -Format s), $mode, $sshHost) } catch {}

if ($DryRun) {
    Write-Output ($puttyArgs -join ' ')
    exit 0
}

if ($mode -eq 'telnet') {
    Add-Type -AssemblyName PresentationFramework
    $answer = [System.Windows.MessageBox]::Show(
        "$sshHost does not accept SSH, only Telnet.`nTelnet does not encrypt: the password is sent as plain text.`n`nConnect with Telnet anyway?",
        'NetMonitor SSH', 'YesNo', 'Warning')
    if ($answer -ne 'Yes') { exit 0 }
}

$putty = @(
    "$env:ProgramFiles\PuTTY\putty.exe",
    "${env:ProgramFiles(x86)}\PuTTY\putty.exe",
    (Get-Command putty.exe -ErrorAction SilentlyContinue).Source
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if (-not $putty) {
    Show-Message 'PuTTY was not found. Install it from https://www.putty.org'
    exit 1
}

Start-Process -FilePath $putty -ArgumentList $puttyArgs
