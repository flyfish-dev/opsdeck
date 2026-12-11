[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Architecture)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or $env:GITHUB_ACTIONS -ne 'true') {
  throw 'Installer acceptance is restricted to disposable Windows CI runners.'
}
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Target = if ($Architecture -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
$Release = Join-Path $Root "src-tauri/target/$Target/release"
$Binary = Join-Path $Release 'indiebiz-manager.exe'
$Evidence = Join-Path $Root 'artifacts/verification/windows-client'
New-Item -ItemType Directory -Force -Path $Evidence | Out-Null
$Temporary = Join-Path ([IO.Path]::GetTempPath()) ("opsdeck-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Temporary | Out-Null
function One([string]$Pattern) {
  $items = @(Get-ChildItem -Path $Pattern -File)
  if ($items.Count -ne 1) { throw "Expected one installer: $Pattern" }
  return $items[0].FullName
}
function Run-Installer([string]$File, [string]$Arguments) {
  $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru
  try {
    if (!$process.WaitForExit(180000)) { throw 'Installer did not finish within three minutes.' }
    if ($process.ExitCode -notin @(0, 3010)) { throw "Installer exited with code $($process.ExitCode)." }
    return $process.ExitCode
  } finally {
    if (!$process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    $process.Dispose()
  }
}
function Test-Payload([string]$Directory, [string]$Label, [string]$BundleType) {
  $payload = Join-Path $Directory 'indiebiz-manager.exe'
  if (!(Test-Path -LiteralPath $payload -PathType Leaf)) { throw "$Label did not install the application executable." }
  & python (Join-Path $Root 'scripts/windows_pe.py') --reference $Binary --installed $payload --architecture $Architecture --bundle-type $BundleType --report (Join-Path $Evidence "$BundleType-payload.json")
  if ($LASTEXITCODE -ne 0) { throw "$Label installed executable differs beyond the one documented Tauri package marker." }
  & python (Join-Path $Root 'scripts/verify-native-packages.py') windows $Architecture --smoke-binary $payload --smoke-label $Label
  if ($LASTEXITCODE -ne 0) { throw "$Label installed application did not reach rendered workspace readiness." }
}
$Msi = One (Join-Path $Release 'bundle/msi/*.msi')
$Setup = One (Join-Path $Release 'bundle/nsis/*-setup.exe')
$MsiDirectory = Join-Path $Temporary 'MSI installed app'
$NsisDirectory = Join-Path $Temporary 'NSIS installed app'
$checks = [ordered]@{}
try {
  try {
    Run-Installer 'msiexec.exe' "/i `"$Msi`" /qn /norestart INSTALLDIR=`"$MsiDirectory`" /L*V `"$(Join-Path $Evidence 'msi-install.log')`"" | Out-Null
    Test-Payload $MsiDirectory 'Installed MSI' 'msi'
    $checks['msi-install-startup'] = @{ status = 'passed'; detail = 'Actual quiet MSI installation into a new directory; every installed executable byte matches this build except the single documented UNK->MSI Tauri marker. Actual/expected installed SHA-256 and marker offset are recorded. Current-process frontend-ready handshake, visible window, screenshot and SQLite integrity verified; actual hosted runner OS is recorded.' }
  } finally {
    if (Test-Path -LiteralPath (Join-Path $MsiDirectory 'indiebiz-manager.exe')) {
      Run-Installer 'msiexec.exe' "/x `"$Msi`" /qn /norestart /L*V `"$(Join-Path $Evidence 'msi-uninstall.log')`"" | Out-Null
    }
  }
  try {
    # NSIS requires /D= to be the final argument; spaces are part of its value.
    Run-Installer $Setup "/S /D=$NsisDirectory" | Out-Null
    Test-Payload $NsisDirectory 'Installed NSIS' 'nsis'
    $checks['nsis-install-startup'] = @{ status = 'passed'; detail = 'Actual silent NSIS setup execution into a new directory; every installed executable byte matches this build except the single documented UNK->NSS Tauri marker. Actual/expected installed SHA-256 and marker offset are recorded. Current-process frontend-ready handshake, visible window, screenshot and SQLite integrity verified; x86 bootstrapper is distinct from application architecture.' }
  } finally {
    $uninstaller = Join-Path $NsisDirectory 'uninstall.exe'
    if (Test-Path -LiteralPath $uninstaller) {
      Run-Installer $uninstaller "/S _?=$NsisDirectory" | Out-Null
    }
  }
  @{ checks = $checks } | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $Root "artifacts/verification/windows-installers-$Architecture.json") -Encoding utf8
} finally {
  # This is a newly created, disposable test path, never a user's installation.
  Remove-Item -LiteralPath $Temporary -Recurse -Force -ErrorAction SilentlyContinue
}
