[CmdletBinding()]
param([string]$ExecutablePath = (Join-Path $PSScriptRoot 'indiebiz-manager.exe'), [string]$ExpectedSha256 = '')
# Read-only support information: no ledger, taxpayer, username or credentials.
$ErrorActionPreference = 'Stop'
try {
  $nativeArchitecture = $env:PROCESSOR_ARCHITEW6432
  if (!$nativeArchitecture) { $nativeArchitecture = $env:PROCESSOR_ARCHITECTURE }
  $system = Get-CimInstance Win32_OperatingSystem
  $file = Get-Item -LiteralPath $ExecutablePath
  if ($file.Length -lt 64 -or $file.Length -gt 536870912) { throw 'The selected file is empty, incomplete, or not an OpsDeck executable.' }
  $stream = [IO.File]::OpenRead($file.FullName)
  try {
    $reader = [IO.BinaryReader]::new($stream)
    if ($reader.ReadUInt16() -ne 0x5A4D) { throw 'Not an EXE: this may be an HTML error page saved as a download.' }
    $stream.Position = 0x3c
    $offset = $reader.ReadUInt32()
    if ($offset -lt 64 -or $offset -gt $stream.Length - 24) { throw 'Invalid or incomplete EXE header.' }
    $stream.Position = $offset
    if ($reader.ReadUInt32() -ne 0x4550) { throw 'Invalid Windows PE executable.' }
    $machine = $reader.ReadUInt16()
  } finally { $stream.Dispose() }
  $architecture = switch ($machine) { 0x8664 { 'x64' } 0xaa64 { 'arm64' } 0x14c { 'x86 installer bootstrapper' } default { 'unsupported' } }
  $manifestPath = Join-Path $PSScriptRoot 'portable-manifest.json'
  $packageArchitecture = ''
  if (!$ExpectedSha256 -and (Test-Path -LiteralPath $manifestPath)) {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $ExpectedSha256 = $manifest.executableSha256
    $packageArchitecture = $manifest.architecture
  }
  $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ExpectedSha256 -and $ExpectedSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Expected SHA-256 must contain exactly 64 hexadecimal characters.' }
  $keys = @(
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  )
  $runtime = @($keys | ForEach-Object { (Get-ItemProperty -LiteralPath $_ -Name pv -ErrorAction SilentlyContinue).pv } | Where-Object { $_ -and $_ -ne '0.0.0.0' } | Select-Object -Unique)
  $issues = @()
  if ($architecture -eq 'arm64' -and $nativeArchitecture -ne 'ARM64') { $issues += 'ARM64 application on a non-ARM64 Windows PC. Download the x64 setup for Intel/AMD 64-bit Windows.' }
  if ($architecture -eq 'x64' -and ![Environment]::Is64BitOperatingSystem) { $issues += 'The x64 application cannot run on 32-bit Windows. No 32-bit OpsDeck package is currently published.' }
  if ($packageArchitecture -and $packageArchitecture -ne $architecture) { $issues += 'Executable architecture differs from its portable package manifest.' }
  if ($ExpectedSha256 -and $hash -ne $ExpectedSha256.ToLowerInvariant()) { $issues += 'Checksum mismatch. Download the correct version again from the official download page before opening it.' }
  if ($runtime.Count -eq 0) { $issues += 'WebView2 Evergreen Runtime was not detected. Use the official OpsDeck setup or Microsoft WebView2 Runtime installer.' }
  [ordered]@{
    windows = $system.Caption
    windowsVersion = $system.Version
    operatingSystemArchitecture = $nativeArchitecture
    executableName = $file.Name
    executableArchitecture = $architecture
    executableBytes = $file.Length
    sha256 = $hash
    checksumMatches = $(if ($ExpectedSha256) { $hash -eq $ExpectedSha256.ToLowerInvariant() } else { 'Compare with SHA-256 on the official download page' })
    authenticode = [string](Get-AuthenticodeSignature -LiteralPath $file.FullName).Status
    webView2 = $runtime
    issues = $issues
    downloadPage = 'https://opsdeck.flyfish.group/download?platform=windows'
    privacy = 'No financial data, username, full local file paths, credentials or network requests are included.'
    trust = 'Checksum consistency does not replace trusted publisher signing. Do not disable Windows security controls.'
  } | ConvertTo-Json -Depth 4
  if ($issues.Count -gt 0) { exit 1 }
} catch { Write-Error $_.Exception.Message; exit 1 }
