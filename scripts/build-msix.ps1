[CmdletBinding()]
param(
  [ValidateSet('preview', 'store')]
  [string]$Mode = 'preview',
  [ValidateSet('x64', 'arm64')]
  [string]$Architecture = 'x64',
  [string]$Version,
  [string]$BinaryPath,
  [string]$OutputDirectory,
  [string]$IdentityName = $env:OPSDECK_MSIX_IDENTITY_NAME,
  [string]$Publisher = $env:OPSDECK_MSIX_PUBLISHER,
  [string]$PublisherDisplayName = $env:OPSDECK_MSIX_PUBLISHER_DISPLAY_NAME
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (!$Version) { $Version = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version + '.0' }
$Mode = $Mode.ToLowerInvariant()
$Architecture = $Architecture.ToLowerInvariant()

if ($env:OS -ne 'Windows_NT') {
  throw 'build-msix.ps1 must run on Windows with the Windows SDK installed.'
}
if (!$BinaryPath) {
  $target = if ($Architecture -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
  $BinaryPath = Join-Path $Root "src-tauri\target\$target\release\indiebiz-manager.exe"
}
if (!$OutputDirectory) {
  $OutputDirectory = Join-Path $Root 'artifacts\msix'
}
if (!(Test-Path $BinaryPath -PathType Leaf)) {
  throw "Windows x64 application not found: $BinaryPath. Run npm run tauri -- build --target x86_64-pc-windows-msvc first."
}
if ($Version -notmatch '^\d{1,5}\.\d{1,5}\.\d{1,5}\.0$') {
  throw 'MSIX version must contain four numeric parts and end in .0, for example 0.10.0.0.'
}
$parts = $Version.Split('.') | ForEach-Object { [int]$_ }
if (($parts | Where-Object { $_ -gt 65535 }).Count -gt 0) {
  throw 'Each MSIX version part must be between 0 and 65535.'
}

if ($Mode -eq 'preview') {
  if (!$IdentityName) { $IdentityName = 'OpsDeck.Preview' }
  if (!$Publisher) { $Publisher = 'CN=OpsDeck Preview' }
  if (!$PublisherDisplayName) { $PublisherDisplayName = 'OpsDeck Preview' }
  $DisplayName = 'OpsDeck Preview'
} else {
  if (!$IdentityName -or !$Publisher -or !$PublisherDisplayName) {
    throw 'Store mode requires OPSDECK_MSIX_IDENTITY_NAME, OPSDECK_MSIX_PUBLISHER and OPSDECK_MSIX_PUBLISHER_DISPLAY_NAME from Partner Center > App identity.'
  }
  if ($IdentityName -eq 'OpsDeck.Preview' -or $Publisher -eq 'CN=OpsDeck Preview') {
    throw 'Preview identity cannot be used for a Store submission.'
  }
  $DisplayName = 'OpsDeck'
}
if ($Publisher -notmatch '^CN=.+') {
  throw 'Publisher must be the exact distinguished name shown in Partner Center, for example CN=00000000-0000-0000-0000-000000000000.'
}

function Get-PeMachine([string]$Path) {
  $stream = [IO.File]::OpenRead($Path)
  try {
    $reader = New-Object IO.BinaryReader($stream)
    $stream.Position = 0x3c
    $pe = $reader.ReadInt32()
    $stream.Position = $pe + 4
    return $reader.ReadUInt16()
  } finally {
    $stream.Dispose()
  }
}

function Find-WindowsSdkTool([string]$Name) {
  $sdkRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  if (!(Test-Path $sdkRoot)) {
    throw "Windows SDK not found: $sdkRoot"
  }
  $versions = Get-ChildItem $sdkRoot -Directory |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
    Sort-Object { [version]$_.Name } -Descending
  foreach ($version in $versions) {
    $candidate = Join-Path $version.FullName "x64\$Name"
    if (Test-Path $candidate -PathType Leaf) { return $candidate }
  }
  throw "$Name was not found in the installed Windows SDK."
}

function Escape-Xml([string]$Value) {
  return [Security.SecurityElement]::Escape($Value)
}

$machine = Get-PeMachine $BinaryPath
$expectedMachine = if ($Architecture -eq 'arm64') { 0xAA64 } else { 0x8664 }
if ($machine -ne $expectedMachine) {
  throw ('Architecture mismatch. Expected machine 0x{0:X4} for {1}, got 0x{2:X4}.' -f $expectedMachine, $Architecture, $machine)
}

$assets = @{
  'StoreLogo.png' = @(50, 50)
  'Square44x44Logo.png' = @(44, 44)
  'Square150x150Logo.png' = @(150, 150)
  'Square310x310Logo.png' = @(310, 310)
}
$assetSource = Join-Path $Root 'packaging\windows\Assets'
Add-Type -AssemblyName System.Drawing
foreach ($name in $assets.Keys) {
  $path = Join-Path $assetSource $name
  if (!(Test-Path $path -PathType Leaf)) { throw "Missing MSIX asset: $path" }
  $image = [Drawing.Image]::FromFile($path)
  try {
    $expected = $assets[$name]
    if ($image.Width -ne $expected[0] -or $image.Height -ne $expected[1]) {
      throw "$name must be $($expected[0])x$($expected[1]) pixels."
    }
  } finally {
    $image.Dispose()
  }
}

$work = Join-Path $OutputDirectory "$Mode-work"
$layout = Join-Path $work 'layout'
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
New-Item -ItemType Directory -Force -Path $layout | Out-Null
Copy-Item $assetSource (Join-Path $layout 'Assets') -Recurse -Force
Copy-Item $BinaryPath (Join-Path $layout 'indiebiz-manager.exe') -Force

$template = Get-Content (Join-Path $Root 'packaging\windows\AppxManifest.xml') -Raw -Encoding UTF8
$manifest = $template.
  Replace('{{IDENTITY_NAME}}', (Escape-Xml $IdentityName)).
  Replace('{{PUBLISHER}}', (Escape-Xml $Publisher)).
  Replace('{{VERSION}}', $Version).
  Replace('{{ARCHITECTURE}}', $Architecture).
  Replace('{{DISPLAY_NAME}}', (Escape-Xml $DisplayName)).
  Replace('{{PUBLISHER_DISPLAY_NAME}}', (Escape-Xml $PublisherDisplayName))
$manifestPath = Join-Path $layout 'AppxManifest.xml'
[IO.File]::WriteAllText($manifestPath, $manifest, (New-Object Text.UTF8Encoding($true)))
[xml]$parsedManifest = $manifest
if ($parsedManifest.Package.Identity.ProcessorArchitecture -ne $Architecture) {
  throw "Generated manifest architecture is not $Architecture."
}

New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$packageName = "OpsDeck_${Version}_${Architecture}_${Mode}.msix"
$packagePath = Join-Path $OutputDirectory $packageName
$makeAppx = Find-WindowsSdkTool 'makeappx.exe'
& $makeAppx pack /o /d $layout /p $packagePath 2>&1 | Write-Output
if ($LASTEXITCODE -ne 0) {
  throw "makeappx failed with exit code $LASTEXITCODE."
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($packagePath)
try {
  $entries = @($archive.Entries | ForEach-Object { $_.FullName.Replace('\', '/') })
  foreach ($required in @('AppxManifest.xml', 'indiebiz-manager.exe', 'Assets/Square44x44Logo.png', 'Assets/Square150x150Logo.png', 'Assets/StoreLogo.png')) {
    if ($entries -notcontains $required) { throw "MSIX is missing required entry: $required" }
  }
} finally {
  $archive.Dispose()
}

$item = Get-Item $packagePath
$result = [ordered]@{
  Package = $item.FullName
  Mode = $Mode
  IdentityName = $IdentityName
  Publisher = $Publisher
  PublisherDisplayName = $PublisherDisplayName
  Version = $Version
  Architecture = $Architecture
  MinimumWindowsVersion = '10.0.22000.0 (Windows 11)'
  Size = $item.Length
  Sha256 = (Get-FileHash $packagePath -Algorithm SHA256).Hash
  RequiresStoreSigning = ($Mode -eq 'store')
  TestSigningRequired = ($Mode -eq 'preview')
  SourceCommit = $env:GITHUB_SHA
  RunId = $env:GITHUB_RUN_ID
  BuiltAtUtc = [DateTime]::UtcNow.ToString('o')
}
$resultPath = "$packagePath.json"
$result | ConvertTo-Json | Set-Content $resultPath -Encoding UTF8
$result | ConvertTo-Json | Write-Output
if ($Mode -eq 'store') {
  Write-Output 'STORE_CANDIDATE_READY: submit this unsigned MSIX to Partner Center. Microsoft signs it after certification; do not distribute it for direct sideloading.'
} else {
  Write-Output 'PREVIEW_PACKAGE_READY: sign and install only on a development machine with scripts/test-msix-local.ps1.'
}
