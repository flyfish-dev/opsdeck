[CmdletBinding()]
param([Parameter(Mandatory)][int]$ProcessId, [Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Update-panel evidence is restricted to disposable GitHub-hosted CI runners.'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OpsDeckUpdatePanelProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
}
'@
$receipt = [ordered]@{
  processId = $ProcessId
  shortcut = 'Ctrl+Shift+U'
  shortcutSent = $false
  foregroundVerifiedBeforeInput = $false
  panelHeadingObserved = $false
  checkButtonObserved = $false
  panelTextVerified = $false
  screenshotSaved = $false
  verification = 'visual-review-required'
}
try {
  # The preceding native screenshot already focused this exact installed MSI
  # window. Refuse to send keys if focus moved to another application meanwhile.
  $window = [OpsDeckUpdatePanelProbe]::GetForegroundWindow()
  [uint32]$owner = 0
  [OpsDeckUpdatePanelProbe]::GetWindowThreadProcessId($window, [ref]$owner) | Out-Null
  if ($window -eq [IntPtr]::Zero -or $owner -ne $ProcessId) {
    throw 'The installed MSI window lost focus before the update-panel shortcut.'
  }
  $receipt.foregroundVerifiedBeforeInput = $true
  # Exactly one navigation shortcut. No download or installation control is clicked.
  [Windows.Forms.SendKeys]::SendWait('^+u')
  $receipt.shortcutSent = $true
  Start-Sleep -Milliseconds 1000
  try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
    if ($null -ne $root) {
      $heading = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, '应用与更新')
      $button = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, '检查更新')
      $headingElement = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $heading)
      $buttonElement = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $button)
      $receipt.panelHeadingObserved = $null -ne $headingElement -and !$headingElement.Current.IsOffscreen
      $receipt.checkButtonObserved = $null -ne $buttonElement -and !$buttonElement.Current.IsOffscreen
      $receipt.panelTextVerified = $receipt.panelHeadingObserved -and $receipt.checkButtonObserved
      if ($receipt.panelTextVerified) { $receipt.verification = 'UIAutomation-name-observation' }
    }
  } catch {
    # WebView accessibility can be unavailable on hosted images. Preserve the
    # actual screenshot for review; key delivery alone is not a successful panel check.
    $receipt['uiAutomationError'] = $_.Exception.GetType().Name
  }
  & (Join-Path $PSScriptRoot 'capture-windows-window.ps1') -ProcessId $ProcessId -OutputPath $OutputPath
  $receipt.screenshotSaved = Test-Path -LiteralPath $OutputPath -PathType Leaf
  if (!$receipt.screenshotSaved) { throw 'The native update-panel screenshot was not saved.' }
} finally {
  $receipt['recordedAt'] = [DateTimeOffset]::UtcNow.ToString('o')
  $receipt | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 ([IO.Path]::ChangeExtension($OutputPath, '.panel.json'))
}
# The installed MSI process is still alive here. A fresh PowerShell process
# keeps native Add-Type definitions isolated while reusing that exact window.
$cloudOutput = Join-Path ([IO.Path]::GetDirectoryName($OutputPath)) 'installed-msi-cloud.png'
& pwsh -NoProfile -File (Join-Path $PSScriptRoot 'capture-windows-cloud.ps1') -ProcessId $ProcessId -OutputPath $cloudOutput
if ($LASTEXITCODE -ne 0) { throw 'Native cloud-panel capture did not complete.' }
