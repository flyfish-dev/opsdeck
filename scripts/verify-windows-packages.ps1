[CmdletBinding()]
param([ValidateSet('x64', 'arm64')][string]$Architecture)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Version = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version
$Target = if ($Architecture -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
$Release = Join-Path $Root "src-tauri/target/$Target/release"
$Binary = Join-Path $Release 'indiebiz-manager.exe'
function One([string]$Pattern) {
  $items = @(Get-ChildItem -Path $Pattern -File)
  if ($items.Count -ne 1) { throw "Expected one package: $Pattern" }
  return $items[0].FullName
}
$stream = [IO.File]::OpenRead($Binary)
try {
  $reader = [IO.BinaryReader]::new($stream)
  if ($reader.ReadUInt16() -ne 0x5A4D) { throw 'Invalid PE DOS header' }
  $stream.Position = 0x3c; $offset = $reader.ReadInt32()
  $stream.Position = $offset
  if ($reader.ReadUInt32() -ne 0x00004550) { throw 'Invalid PE signature' }
  $machine = $reader.ReadUInt16()
  $expected = if ($Architecture -eq 'arm64') { 0xAA64 } else { 0x8664 }
  if ($machine -ne $expected) { throw "Unexpected executable architecture: $machine" }
  $stream.Position = $offset + 24 + 68
  if ($reader.ReadUInt16() -ne 2) { throw 'Executable must use Windows GUI subsystem' }
} finally { $stream.Dispose() }
$msi = One (Join-Path $Release 'bundle/msi/*.msi')
$setup = One (Join-Path $Release 'bundle/nsis/*-setup.exe')
$msix = One (Join-Path $Root 'artifacts/msix/*.msix')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$package = [IO.Compression.ZipFile]::OpenRead($msix)
try {
  $entry = $package.GetEntry('AppxManifest.xml')
  if (!$entry) { throw 'MSIX manifest is missing' }
  $reader = [IO.StreamReader]::new($entry.Open())
  try { [xml]$manifest = $reader.ReadToEnd() } finally { $reader.Dispose() }
  if ($manifest.Package.Identity.Version -ne "$Version.0" -or $manifest.Package.Identity.ProcessorArchitecture -ne $Architecture) {
    throw 'MSIX version or architecture does not match this release'
  }
  $binaryEntry = $package.GetEntry('indiebiz-manager.exe')
  if (!$binaryEntry) { throw 'MSIX executable is missing' }
  $stream = $binaryEntry.Open()
  try {
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $embeddedHash = [Convert]::ToHexString($hasher.ComputeHash($stream)) } finally { $hasher.Dispose() }
  } finally { $stream.Dispose() }
  if ($embeddedHash -ne (Get-FileHash $Binary -Algorithm SHA256).Hash) { throw 'MSIX payload does not match standalone EXE' }
} finally { $package.Dispose() }
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase($msi, 0)
$view = $database.OpenView('SELECT `Value` FROM `Property` WHERE `Property`=''ProductVersion''')
$view.Execute()
$record = $view.Fetch()
if (!$record -or $record.StringData(1) -ne $Version) { throw 'MSI version differs from the release' }
$view.Close()
$template = $database.SummaryInformation(0).Property(7)
$expectedTemplate = if ($Architecture -eq 'arm64') { 'Arm64' } else { 'x64' }
if (!$template.StartsWith($expectedTemplate, [StringComparison]::OrdinalIgnoreCase)) { throw "MSI architecture differs: $template" }
$signatures = @($Binary, $msi, $setup, $msix) | ForEach-Object {
  $signature = Get-AuthenticodeSignature $_
  [ordered]@{ file = [IO.Path]::GetFileName($_); status = [string]$signature.Status }
}
$allSigned = @($signatures | Where-Object { $_.status -ne 'Valid' }).Count -eq 0
$result = @{
  checks = @{
    'windows-structure' = @{ status = 'passed'; detail = 'PE architecture/GUI subsystem; MSI database version/architecture; MSIX identity and exact executable payload inspected' }
    'windows-installers-runtime' = @{ status = 'not-run'; detail = 'Unsigned MSIX trusted customer installation and clean Windows 10/11 x64 hardware acceptance remain unverified. MSI and NSIS actual installation/startup are separate mandatory checks; runner OS is recorded, never inferred from package architecture.' }
  }
  distribution = @{
    ready = $false
    signing = $(if ($allSigned) { 'publisher-signed' } else { 'unsigned' })
    notarization = 'not-applicable'
    notes = @(
      "Authenticode: $(($signatures | ForEach-Object { "$($_.file)=$($_.status)" }) -join '; ')"
      'Microsoft Store certification and trusted clean-machine installer acceptance have not been performed. Unsigned MSIX is an engineering/Store-validation artifact, not a customer sideload package.'
    )
  }
}
$directory = Join-Path $Root 'artifacts/verification'
New-Item -ItemType Directory -Force -Path $directory | Out-Null
$result | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $directory "windows-signing-$Architecture.json") -Encoding UTF8
