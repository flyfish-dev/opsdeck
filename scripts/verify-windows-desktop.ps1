[CmdletBinding()]
param([switch]$ProbeWindow)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Desktop preflight is restricted to disposable GitHub-hosted CI runners.'
}
if ($ProbeWindow) {
  Add-Type -AssemblyName System.Windows.Forms
  $form = [Windows.Forms.Form]::new()
  $form.Text = 'OpsDeck CI desktop probe - not application acceptance'
  $form.Width = 900
  $form.Height = 650
  $form.StartPosition = [Windows.Forms.FormStartPosition]::CenterScreen
  $label = [Windows.Forms.Label]::new()
  $label.Text = 'Checking the hosted desktop before compiling. Actual OpsDeck installer and startup checks are still required.'
  $label.Dock = [Windows.Forms.DockStyle]::Fill
  $label.TextAlign = [Drawing.ContentAlignment]::MiddleCenter
  $form.Controls.Add($label)
  try { $form.ShowDialog() | Out-Null } finally { $form.Dispose() }
  exit 0
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$evidence = Join-Path $root 'artifacts/verification/windows-client'
New-Item -ItemType Directory -Force -Path $evidence | Out-Null
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Get-Command powershell.exe).Source
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
foreach ($argument in @('-NoProfile', '-File', $PSCommandPath, '-ProbeWindow')) { $start.ArgumentList.Add($argument) }
$probe = [Diagnostics.Process]::Start($start)
try {
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    if ($probe.HasExited) { throw "CI desktop probe exited before showing a window: $($probe.ExitCode)." }
    $probe.Refresh()
    if ($probe.MainWindowHandle -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($probe.MainWindowHandle -eq [IntPtr]::Zero) { throw 'CI desktop probe did not show a top-level window.' }
  & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'capture-windows-window.ps1') -ProcessId $probe.Id -OutputPath (Join-Path $evidence 'desktop-probe.png') 2>&1 |
    Tee-Object -FilePath (Join-Path $evidence 'desktop-probe-capture.log')
  if ($LASTEXITCODE -ne 0) { throw 'Hosted desktop is obstructed; inspect desktop-probe.failure.json/.png before building the application.' }
  Write-Output 'Hosted desktop preflight passed. This probe does not certify an OpsDeck application package.'
} finally {
  if (!$probe.HasExited) { $probe.Kill() }
  if (!$probe.WaitForExit(5000)) { throw 'CI desktop probe did not terminate.' }
  $probe.Dispose()
}
