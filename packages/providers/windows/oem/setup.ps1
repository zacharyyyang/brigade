# The base every Windows template gets, run once at the end of the unattended install (install.bat):
# an SSH server the Linux host reaches with its key, and a Windows that stays still while tests run
# (no sleep, no updates). Anything more is a profile (../profiles), run over
# SSH once this is done, so the base stays a plain Windows like the one people have.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Start-Transcript -Path C:\OEM\setup.log -Append | Out-Null

function Step($name, [scriptblock]$block, [switch]$optional) {
  Write-Output "== $name"
  try { & $block }
  catch {
    if (-not $optional) { throw }
    Write-Output "   skipped: $($_.Exception.Message)"
  }
}

# Win32-OpenSSH from its MSI, pinned and checked: Windows' own optional feature downloads from
# Windows Update and took about 40 minutes in a nested VM; the MSI installs in seconds.
$OpenSsh = @{
  Url    = 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64-v10.4.0.0.msi'
  Sha256 = '788d8643464a01eb63640a2fd746f9ed23d106b5a901a35f88dc8cd40e446ac9'
}

Step 'OpenSSH server' {
  $msi = Join-Path $env:TEMP 'openssh.msi'
  for ($i = 1; $i -le 5; $i++) {
    curl.exe -fsSL --retry 3 -o $msi $OpenSsh.Url
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds (10 * $i)
  }
  $hash = (Get-FileHash -Algorithm SHA256 $msi).Hash.ToLower()
  if ($hash -ne $OpenSsh.Sha256) { throw "OpenSSH MSI checksum mismatch: $hash" }
  $p = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait -PassThru
  if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "OpenSSH MSI exited $($p.ExitCode)" }
  Remove-Item $msi -Force

  # PowerShell as the shell commands run in, rather than cmd.
  New-Item -Path HKLM:\SOFTWARE\OpenSSH -Force | Out-Null
  New-ItemProperty -Path HKLM:\SOFTWARE\OpenSSH -Name DefaultShell -PropertyType String -Force `
    -Value "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" | Out-Null

  # The host's key, for the administrator this install made (sshd reads administrators'
  # keys from this file only, and only when its ACL is Administrators and SYSTEM).
  $keys = "$env:ProgramData\ssh\administrators_authorized_keys"
  New-Item -ItemType Directory -Force -Path (Split-Path $keys) | Out-Null
  Copy-Item C:\OEM\authorized_keys $keys -Force
  icacls.exe $keys /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null

  if (-not (Get-NetFirewallRule -Name winvm-sshd -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name winvm-sshd -DisplayName 'OpenSSH (winvm)' -Direction Inbound `
      -Protocol TCP -LocalPort 22 -Action Allow -Profile Any | Out-Null
  }
  Set-Service sshd -StartupType Automatic
  Start-Service sshd
}

Step 'Never sleep' {
  powercfg.exe /change standby-timeout-ac 0
  powercfg.exe /change monitor-timeout-ac 0
  powercfg.exe /change hibernate-timeout-ac 0
  # No hiberfil.sys: gigabytes on the template's disk for nothing.
  powercfg.exe /hibernate off
} -optional

Step 'No automatic updates' {
  # A test VM must not install updates or restart in the middle of a test: the policy holds (the
  # service itself is put back by Windows' own repair service). Rebuild the template to move to
  # a newer Windows.
  $au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
  New-Item -Path $au -Force | Out-Null
  New-ItemProperty -Path $au -Name NoAutoUpdate -PropertyType DWord -Value 1 -Force | Out-Null
} -optional

# Defender stays on, as on the PCs people have: tamper protection ignores turning real-time
# scanning off, and Windows blocks excluding C:\ as malicious (both tried, December 2026).

Step 'Long paths' {
  New-ItemProperty -Path HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem -Name LongPathsEnabled `
    -PropertyType DWord -Value 1 -Force | Out-Null
} -optional

Step 'No reserved storage' {
  # Windows keeps about 7 GB aside for updates, which this template never installs.
  DISM.exe /Online /Set-ReservedStorageState /State:Disabled /Quiet /NoRestart | Out-Null
} -optional

Set-Content -Path C:\OEM\setup.done -Value (Get-Date -Format o)
Write-Output '== done'
Stop-Transcript | Out-Null
