# Profile `dev`: Git for Windows and Node.js LTS on the PATH, for templates that build or test code
# in Windows. Leave it out for a template that must look like a non-developer's PC (Brigade.app's
# installer brings its own Node and Git, and must be tested without them).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-Checked($url, $sha256, $file) {
  curl.exe -fsSL --retry 3 -o $file $url
  if ($LASTEXITCODE -ne 0) { throw "download failed: $url" }
  $hash = (Get-FileHash -Algorithm SHA256 $file).Hash.ToLower()
  if ($hash -ne $sha256) { throw "checksum mismatch for $url" }
}

$git = Join-Path $env:TEMP 'git.exe'
Get-Checked 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/Git-2.56.1.2-64-bit.exe' `
  '4666c08263a3d9e2b2631cc27a4b4b4fac67ce9815470b8fe10219dc09bd8b1f' $git
$p = Start-Process $git -ArgumentList '/VERYSILENT', '/NORESTART', '/NOCANCEL', '/SP-', '/SUPPRESSMSGBOXES' -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "Git installer exited $($p.ExitCode)" }

$node = Join-Path $env:TEMP 'node.msi'
Get-Checked 'https://nodejs.org/dist/v24.23.0/node-v24.23.0-x64.msi' '5e6c7258bab9ddd24238a9382baefc29367aa08ed95667e5221a0436f30489ad' $node
$p = Start-Process msiexec.exe -ArgumentList "/i `"$node`" /qn /norestart" -Wait -PassThru
if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "Node.js MSI exited $($p.ExitCode)" }

Remove-Item $git, $node -Force
Write-Output 'dev profile: Git and Node.js installed'
