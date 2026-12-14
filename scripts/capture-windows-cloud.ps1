[CmdletBinding()]
param([Parameter(Mandatory)][int]$ProcessId, [Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Cloud-panel evidence is restricted to disposable GitHub-hosted CI runners.'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OpsDeckCloudPanelProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
}
'@
function Get-VerifiedCloudWindow {
  $handle = [OpsDeckCloudPanelProbe]::GetForegroundWindow()
  [uint32]$owner = 0
  [OpsDeckCloudPanelProbe]::GetWindowThreadProcessId($handle, [ref]$owner) | Out-Null
  if ($handle -eq [IntPtr]::Zero -or $owner -ne $ProcessId) {
    throw 'The installed MSI window is not foreground; no cloud shortcut was sent.'
  }
  return $handle
}
$receipt = [ordered]@{
  processId = $ProcessId
  shortcut = 'Escape then Ctrl+Shift+K'
  foregroundVerifiedBeforeInput = $false
  updatePanelCloseRequested = $false
  cloudShortcutSent = $false
  panelHeadingObserved = $false
  unconfiguredStateObserved = $false
  invitationInputObserved = $false
  generateButtonObserved = $false
  generateButtonDisabledObserved = $false
  panelTextVerified = $false
  credentialsEntered = $false
  enrollmentAttempted = $false
  screenshotSaved = $false
  verification = 'visual-review-required'
}
try {
  $window = Get-VerifiedCloudWindow
  $receipt.foregroundVerifiedBeforeInput = $true
  # Close the update drawer from the preceding capture, then open cloud status.
  # No credentials are typed and no enrollment/synchronization action is invoked.
  [Windows.Forms.SendKeys]::SendWait('{ESC}')
  $receipt.updatePanelCloseRequested = $true
  Start-Sleep -Milliseconds 250
  $window = Get-VerifiedCloudWindow
  [Windows.Forms.SendKeys]::SendWait('^+k')
  $receipt.cloudShortcutSent = $true
  Start-Sleep -Milliseconds 1000
  try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
    if ($null -ne $root) {
      $heading = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '云端同步与恢复'))
      $state = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '尚未启用云同步'))
      $inputCondition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '开通邀请码'),
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit))
      $invitationInput = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $inputCondition)
      $buttonCondition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '生成恢复密钥'),
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
      $button = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
      $receipt.panelHeadingObserved = $null -ne $heading -and !$heading.Current.IsOffscreen
      $receipt.unconfiguredStateObserved = $null -ne $state -and !$state.Current.IsOffscreen
      $receipt.invitationInputObserved = $null -ne $invitationInput -and !$invitationInput.Current.IsOffscreen
      $receipt.generateButtonObserved = $null -ne $button -and !$button.Current.IsOffscreen
      $receipt.generateButtonDisabledObserved = $receipt.generateButtonObserved -and !$button.Current.IsEnabled
      $receipt.panelTextVerified = $receipt.panelHeadingObserved -and $receipt.unconfiguredStateObserved -and $receipt.invitationInputObserved -and $receipt.generateButtonDisabledObserved
      if ($receipt.panelTextVerified) { $receipt.verification = 'UIAutomation-name-and-disabled-state-observation' }
    }
  } catch {
    # Accessibility support can vary by WebView runner. Retain the actual image
    # for inspection; delivered keystrokes never stand in for observed UI state.
    $receipt['uiAutomationError'] = $_.Exception.GetType().Name
  }
  & (Join-Path $PSScriptRoot 'capture-windows-window.ps1') -ProcessId $ProcessId -OutputPath $OutputPath
  $receipt.screenshotSaved = Test-Path -LiteralPath $OutputPath -PathType Leaf
  if (!$receipt.screenshotSaved) { throw 'The native cloud-panel screenshot was not saved.' }
} finally {
  $receipt['recordedAt'] = [DateTimeOffset]::UtcNow.ToString('o')
  $receipt | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 ([IO.Path]::ChangeExtension($OutputPath, '.panel.json'))
}
