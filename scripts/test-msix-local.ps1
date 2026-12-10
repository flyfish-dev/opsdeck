[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$PackagePath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:OS -ne 'Windows_NT') {
  throw 'Local MSIX verification must run on Windows.'
}
$PackagePath = (Resolve-Path $PackagePath).Path

function Find-WindowsSdkTool([string]$Name) {
  $sdkRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $versions = Get-ChildItem $sdkRoot -Directory |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
    Sort-Object { [version]$_.Name } -Descending
  foreach ($version in $versions) {
    $candidate = Join-Path $version.FullName "x64\$Name"
    if (Test-Path $candidate -PathType Leaf) { return $candidate }
  }
  throw "$Name was not found in the installed Windows SDK."
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($PackagePath)
try {
  $entry = $archive.GetEntry('AppxManifest.xml')
  if (!$entry) { throw 'AppxManifest.xml is missing from the package.' }
  $reader = New-Object IO.StreamReader($entry.Open())
  try {
    [xml]$manifest = $reader.ReadToEnd()
  } finally {
    $reader.Dispose()
  }
} finally {
  $archive.Dispose()
}

$identity = $manifest.Package.Identity.Name
$publisher = $manifest.Package.Identity.Publisher
$architecture = $manifest.Package.Identity.ProcessorArchitecture.ToString().ToLowerInvariant()
if ($identity -ne 'OpsDeck.Preview' -or $publisher -ne 'CN=OpsDeck Preview') {
  throw 'This script only installs the dedicated OpsDeck.Preview development package. It must not be used for Store or customer packages.'
}

$certificate = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
  Where-Object { $_.Subject -eq $publisher -and $_.HasPrivateKey } |
  Sort-Object NotAfter -Descending |
  Select-Object -First 1
if (!$certificate) {
  $certificate = New-SelfSignedCertificate `
    -Subject $publisher `
    -Type CodeSigningCert `
    -CertStoreLocation Cert:\CurrentUser\My `
    -FriendlyName 'OpsDeck local MSIX preview only' `
    -KeyExportPolicy NonExportable `
    -NotAfter (Get-Date).AddDays(7)
}

$publicCertificate = Join-Path $env:TEMP "opsdeck-preview-$($certificate.Thumbprint).cer"
try {
  [IO.File]::WriteAllBytes($publicCertificate, $certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  # This Windows build requires the development root in CurrentUser\Root for
  # both Get-AuthenticodeSignature and Add-AppxPackage. This affects only the
  # current test user and must never be used as a customer trust instruction.
  Import-Certificate -FilePath $publicCertificate -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
  $machineCertificate = "Cert:\LocalMachine\TrustedPeople\$($certificate.Thumbprint)"
  if (!(Test-Path $machineCertificate)) {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      throw 'First-time preview trust setup requires an elevated PowerShell. The deployment service reads LocalMachine\TrustedPeople. Run this preview-only script as administrator once, then rerun it in the test user session.'
    }
    Import-Certificate -FilePath $publicCertificate -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
  }
} finally {
  Remove-Item $publicCertificate -Force -ErrorAction SilentlyContinue
}

$signTool = Find-WindowsSdkTool 'signtool.exe'
& $signTool sign /fd SHA256 /sha1 $certificate.Thumbprint /d 'OpsDeck Preview' $PackagePath 2>&1 | Write-Output
if ($LASTEXITCODE -ne 0) {
  throw "signtool failed with exit code $LASTEXITCODE."
}
& $signTool verify /pa $PackagePath 2>&1 | Write-Output
if ($LASTEXITCODE -ne 0) {
  throw "MSIX signature verification failed with exit code $LASTEXITCODE."
}

Add-AppxPackage -Path $PackagePath -ForceUpdateFromAnyVersion -ErrorAction Stop
$package = Get-AppxPackage -Name $identity
$expectedPackageArchitecture = if ($architecture -eq 'arm64') { 'Arm64' } else { 'X64' }
if (!$package -or $package.Architecture -ne $expectedPackageArchitecture) {
  throw "The installed preview package was not found or is not $expectedPackageArchitecture."
}
$family = $package.PackageFamilyName
Start-Process explorer.exe "shell:AppsFolder\$family!OpsDeck"
Start-Sleep -Seconds 15

$process = Get-Process indiebiz-manager -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -like '*\WindowsApps\*' } |
  Select-Object -First 1
if (!$process) {
  throw 'The packaged OpsDeck process did not start.'
}
if ($process.MainWindowHandle -eq 0 -or !$process.Responding) {
  throw 'The packaged OpsDeck main window is missing or not responding.'
}

$result = [ordered]@{
  PackageFamilyName = $family
  InstallLocation = $package.InstallLocation
  Architecture = $package.Architecture.ToString()
  ProcessId = $process.Id
  ProcessPath = $process.Path
  MainWindowTitle = $process.MainWindowTitle
  Responding = $process.Responding
  DevelopmentCertificateThumbprint = $certificate.Thumbprint
  DevelopmentCertificateExpires = $certificate.NotAfter.ToString('o')
  VerifiedAtUtc = [DateTime]::UtcNow.ToString('o')
}
$result | ConvertTo-Json | Set-Content "$PackagePath.install-test.json" -Encoding UTF8
$result | ConvertTo-Json | Write-Output
Write-Output 'LOCAL_MSIX_VERIFICATION_COMPLETE'
