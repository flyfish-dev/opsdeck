[CmdletBinding()]
param([switch]$ProbeWindow)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Desktop preflight is restricted to disposable GitHub-hosted CI runners.'
}
if ($ProbeWindow) {
  function Write-DesktopProbePhase([string]$Phase, [IntPtr]$WindowHandle = [IntPtr]::Zero) {
    $current = [Diagnostics.Process]::GetCurrentProcess()
    try {
      $record = [ordered]@{
        phase = $Phase; recordedAt = [DateTime]::UtcNow.ToString('o'); processId = $PID
        processPath = $current.MainModule.FileName; sessionId = $current.SessionId
        processArchitecture = $env:PROCESSOR_ARCHITECTURE; processBitness = [IntPtr]::Size * 8
        apartmentState = [Threading.Thread]::CurrentThread.GetApartmentState().ToString()
        windowHandle = $WindowHandle.ToInt64()
      }
      [Console]::Out.WriteLine('OPSDECK_PROBE_PHASE ' + ($record | ConvertTo-Json -Compress))
    } finally { $current.Dispose() }
  }
  Write-DesktopProbePhase 'script-entered'
  Add-Type -AssemblyName System.Windows.Forms
  Write-DesktopProbePhase 'forms-loaded'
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
  Write-DesktopProbePhase 'form-created'
  $form.add_Shown({ param($probeForm, $eventArgs) Write-DesktopProbePhase 'form-shown' $probeForm.Handle })
  Write-DesktopProbePhase 'show-dialog-entered'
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
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
foreach ($argument in @('-NoProfile', '-NonInteractive', '-STA', '-File', $PSCommandPath, '-ProbeWindow')) { $start.ArgumentList.Add($argument) }
$probe = $null
$stdoutTask = $null
$stderrTask = $null
$stdout = ''
$stderr = ''
$window = [IntPtr]::Zero
$diagnostic = [ordered]@{
  schemaVersion = 1; startedAt = [DateTime]::UtcNow.ToString('o'); executable = $start.FileName
  parentArchitecture = $env:PROCESSOR_ARCHITECTURE; parentBitness = [IntPtr]::Size * 8
  windowTimeoutSeconds = 60; processId = $null; firstWindowSeconds = $null; elapsedSeconds = $null
  windowHandleBeforeCleanup = 0; windowTitleBeforeCleanup = $null
  exitedBeforeCleanup = $null; exitCodeBeforeCleanup = $null; exitCodeAfterCleanup = $null
  captureExitCode = $null; processExitConfirmed = $false
  stdoutComplete = $false; stderrComplete = $false; failure = $null; cleanupFailure = $null
  phaseLog = 'desktop-probe.stdout.log'
}
$watch = [Diagnostics.Stopwatch]::StartNew()
try {
  $probe = [Diagnostics.Process]::Start($start)
  $diagnostic.processId = $probe.Id
  # Drain both pipes concurrently; a child that writes diagnostics must not block
  # before it can create its real window.
  $stdoutTask = $probe.StandardOutput.ReadToEndAsync()
  $stderrTask = $probe.StandardError.ReadToEndAsync()
  while ($watch.Elapsed.TotalSeconds -lt $diagnostic.windowTimeoutSeconds) {
    $probe.Refresh()
    if ($probe.HasExited) { throw "CI desktop probe exited before showing a window: $($probe.ExitCode)." }
    $window = $probe.MainWindowHandle
    if ($window -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 250
  }
  $probe.Refresh()
  if ($probe.HasExited) { throw "CI desktop probe exited before showing a window: $($probe.ExitCode)." }
  $window = $probe.MainWindowHandle
  if ($window -eq [IntPtr]::Zero) { throw 'CI desktop probe did not show a top-level window within 60 seconds; inspect desktop-probe-startup.json and child logs.' }
  $diagnostic.firstWindowSeconds = [Math]::Round($watch.Elapsed.TotalSeconds, 3)
  & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'capture-windows-window.ps1') -ProcessId $probe.Id -OutputPath (Join-Path $evidence 'desktop-probe.png') 2>&1 |
    Tee-Object -FilePath (Join-Path $evidence 'desktop-probe-capture.log')
  $diagnostic.captureExitCode = $LASTEXITCODE
  if ($LASTEXITCODE -ne 0) { throw 'Hosted desktop is obstructed; inspect desktop-probe.failure.json/.png before building the application.' }
  Write-Output 'Hosted desktop preflight passed. This probe does not certify an OpsDeck application package.'
} catch {
  $diagnostic.failure = $_.Exception.Message
  throw
} finally {
  $diagnostic.elapsedSeconds = [Math]::Round($watch.Elapsed.TotalSeconds, 3)
  $cleanupErrors = [Collections.Generic.List[string]]::new()
  if ($null -ne $probe) {
    try {
      $probe.Refresh()
      $diagnostic.exitedBeforeCleanup = $probe.HasExited
      if ($probe.HasExited) { $diagnostic.exitCodeBeforeCleanup = $probe.ExitCode }
      else {
        $diagnostic.windowHandleBeforeCleanup = $probe.MainWindowHandle.ToInt64()
        $diagnostic.windowTitleBeforeCleanup = $probe.MainWindowTitle
      }
    } catch { $cleanupErrors.Add('Pre-cleanup state: ' + $_.Exception.Message) }
    try {
      if (!$probe.HasExited) { $probe.Kill($true) }
      $diagnostic.processExitConfirmed = $probe.WaitForExit(5000)
      if ($diagnostic.processExitConfirmed) { $diagnostic.exitCodeAfterCleanup = $probe.ExitCode }
    } catch { $cleanupErrors.Add('Process termination: ' + $_.Exception.Message) }
  } else { $diagnostic.processExitConfirmed = $true }
  # Keep each bounded drain independent so one failure cannot discard the other
  # stream's diagnostics. Termination is attempted before either drain.
  try {
    if ($null -ne $stdoutTask -and $stdoutTask.Wait(5000)) {
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $diagnostic.stdoutComplete = $true
    }
  } catch { $cleanupErrors.Add('Standard output: ' + $_.Exception.Message) }
  try {
    if ($null -ne $stderrTask -and $stderrTask.Wait(5000)) {
      $stderr = $stderrTask.GetAwaiter().GetResult()
      $diagnostic.stderrComplete = $true
    }
  } catch { $cleanupErrors.Add('Standard error: ' + $_.Exception.Message) }
  $watch.Stop()
  try { if ($null -ne $probe) { $probe.Dispose() } }
  catch { $cleanupErrors.Add('Process disposal: ' + $_.Exception.Message) }
  $encoding = [Text.UTF8Encoding]::new($false)
  try { [IO.File]::WriteAllText((Join-Path $evidence 'desktop-probe.stdout.log'), $stdout, $encoding) }
  catch { $cleanupErrors.Add('Persist standard output: ' + $_.Exception.Message) }
  try { [IO.File]::WriteAllText((Join-Path $evidence 'desktop-probe.stderr.log'), $stderr, $encoding) }
  catch { $cleanupErrors.Add('Persist standard error: ' + $_.Exception.Message) }
  if ($cleanupErrors.Count) { $diagnostic.cleanupFailure = $cleanupErrors -join '; ' }
  try {
    [IO.File]::WriteAllText((Join-Path $evidence 'desktop-probe-startup.json'), ($diagnostic | ConvertTo-Json -Depth 4), $encoding)
  } catch {
    $cleanupErrors.Add('Persist startup metadata: ' + $_.Exception.Message)
    $diagnostic.cleanupFailure = $cleanupErrors -join '; '
  }
  if ($diagnostic.cleanupFailure -or !$diagnostic.processExitConfirmed -or ($null -ne $probe -and (!$diagnostic.stdoutComplete -or !$diagnostic.stderrComplete))) {
    $cleanupMessage = 'Hosted desktop probe cleanup or log capture failed; inspect desktop-probe-startup.json. ' + $diagnostic.cleanupFailure
    if ($diagnostic.failure) { Write-Warning $cleanupMessage }
    else { throw $cleanupMessage }
  }
}
