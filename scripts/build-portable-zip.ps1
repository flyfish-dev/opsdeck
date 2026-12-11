[CmdletBinding()]
param(
  [ValidateSet('x64', 'arm64')]
  [string]$Architecture = 'x64',
  [string]$Version,
  [string]$BinaryPath,
  [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (!$Version) { $Version = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version }
$Architecture = $Architecture.ToLowerInvariant()
if ($env:OS -ne 'Windows_NT') {
  throw 'build-portable-zip.ps1 must run on Windows.'
}
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
  throw 'Portable ZIP version must look like 0.10.0.'
}
if (!$BinaryPath) {
  $target = if ($Architecture -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
  $BinaryPath = Join-Path $Root "src-tauri\target\$target\release\indiebiz-manager.exe"
}
if (!$OutputDirectory) {
  $OutputDirectory = Join-Path $Root 'artifacts\portable'
}
if (![IO.Path]::IsPathRooted($OutputDirectory)) {
  $OutputDirectory = Join-Path $Root $OutputDirectory
}
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if (!(Test-Path $BinaryPath -PathType Leaf)) {
  throw "Windows $Architecture application not found: $BinaryPath"
}

$stream = [IO.File]::OpenRead($BinaryPath)
try {
  $reader = New-Object IO.BinaryReader($stream)
  $stream.Position = 0x3c
  $pe = $reader.ReadInt32()
  $stream.Position = $pe + 4
  $machine = $reader.ReadUInt16()
  $stream.Position = $pe + 24 + 68
  $subsystem = $reader.ReadUInt16()
} finally {
  $stream.Dispose()
}
$expectedMachine = if ($Architecture -eq 'arm64') { 0xAA64 } else { 0x8664 }
if ($machine -ne $expectedMachine) {
  throw ('Architecture mismatch. Expected machine 0x{0:X4} for {1}, got 0x{2:X4}.' -f $expectedMachine, $Architecture, $machine)
}
if ($subsystem -ne 2) {
  throw ('Expected a Windows GUI executable (subsystem 2), got subsystem {0}. Refusing to ship a console-window portable build.' -f $subsystem)
}

$work = Join-Path $OutputDirectory '_portable-work'
if (Test-Path $work) {
  Remove-Item $work -Recurse -Force
}
$payload = Join-Path $work 'OpsDeck'
New-Item -ItemType Directory -Force -Path $payload | Out-Null
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$zipPath = Join-Path $OutputDirectory "OpsDeck_${Version}_${Architecture}_portable.zip"

try {
  Copy-Item $BinaryPath (Join-Path $payload 'indiebiz-manager.exe') -Force
  Copy-Item (Join-Path $Root 'LICENSE') (Join-Path $payload 'LICENSE') -Force
  Copy-Item (Join-Path $Root 'PRIVACY.md') (Join-Path $payload 'PRIVACY.md') -Force
  $readme = Get-Content (Join-Path $Root 'packaging\windows\PORTABLE_README.txt') -Raw -Encoding UTF8
  $readme = $readme.Replace('{{VERSION}}', $Version)
  $readme = $readme.Replace('{{ARCHITECTURE}}', $Architecture)
  [IO.File]::WriteAllText((Join-Path $payload 'PORTABLE_README.txt'), $readme, (New-Object Text.UTF8Encoding($true)))
  Copy-Item (Join-Path $Root 'packaging/windows/Check-OpsDeck.ps1') (Join-Path $payload 'Check-OpsDeck.ps1')
  @{ version = $Version; architecture = $Architecture; executableSha256 = (Get-FileHash $BinaryPath -Algorithm SHA256).Hash.ToLowerInvariant() } |
    ConvertTo-Json | Set-Content (Join-Path $payload 'portable-manifest.json') -Encoding UTF8
  $launcher = @'
@echo off
setlocal
set "OPSDECK_NATIVE_ARCH=%PROCESSOR_ARCHITEW6432%"
if not defined OPSDECK_NATIVE_ARCH set "OPSDECK_NATIVE_ARCH=%PROCESSOR_ARCHITECTURE%"
if /I "{{ARCHITECTURE}}"=="arm64" if /I not "%OPSDECK_NATIVE_ARCH%"=="ARM64" goto wrong_arch
if /I "{{ARCHITECTURE}}"=="x64" if /I "%OPSDECK_NATIVE_ARCH%"=="x86" goto wrong_arch
start "OpsDeck" "%~dp0indiebiz-manager.exe"
exit /b
:wrong_arch
echo This OpsDeck package is for {{ARCHITECTURE}} Windows. Your Windows architecture is %OPSDECK_NATIVE_ARCH%.
echo Use x64 for Intel/AMD 64-bit Windows and ARM64 for Windows on Arm.
echo Download the matching setup at https://opsdeck.flyfish.group/download?platform=windows
echo No 32-bit Windows application is currently published. Do not disable Windows security.
pause
exit /b 1
'@
  $launcher = $launcher.Replace('{{ARCHITECTURE}}', $Architecture).Replace("`r`n", "`n").Replace("`n", "`r`n")
  [IO.File]::WriteAllText((Join-Path $payload 'Start-OpsDeck.cmd'), $launcher, [Text.Encoding]::ASCII)

  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.File]::Delete($zipPath)
  $archive = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($file in Get-ChildItem $payload -Recurse -File) {
      $relative = $file.FullName.Substring($work.Length + 1) -replace '\\', '/'
      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.FullName, $relative, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
    }
  } finally {
    $archive.Dispose()
  }
  $archive = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $entries = @($archive.Entries | ForEach-Object { $_.FullName -replace '\\', '/' })
    foreach ($required in @('OpsDeck/indiebiz-manager.exe', 'OpsDeck/Start-OpsDeck.cmd', 'OpsDeck/PORTABLE_README.txt', 'OpsDeck/Check-OpsDeck.ps1', 'OpsDeck/portable-manifest.json', 'OpsDeck/LICENSE', 'OpsDeck/PRIVACY.md')) {
      if ($entries -notcontains $required) { throw "Portable ZIP is missing required entry: $required. Entries: $($entries -join ', ')" }
    }
  } finally {
    $archive.Dispose()
  }
} finally {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}

$item = Get-Item $zipPath
$result = [ordered]@{
  Package = $item.FullName
  Kind = 'portable-zip'
  Version = $Version
  Architecture = $Architecture
  ExecutableSubsystem = 'Windows GUI'
  MinimumWindowsVersion = "Windows 11 $Architecture with WebView2 Runtime"
  DataLocation = 'Current Windows user application data directory; not the ZIP folder'
  DistributionStatus = 'Unsigned engineering artifact; not a substitute for Microsoft Store signing'
  Size = $item.Length
  Sha256 = (Get-FileHash $zipPath -Algorithm SHA256).Hash
  SourceCommit = $env:GITHUB_SHA
  RunId = $env:GITHUB_RUN_ID
  BuiltAtUtc = [DateTime]::UtcNow.ToString('o')
}
$result | ConvertTo-Json | Set-Content "$zipPath.json" -Encoding UTF8
$result | ConvertTo-Json | Write-Output
Write-Output 'PORTABLE_ZIP_READY'
