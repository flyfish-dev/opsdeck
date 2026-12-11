[CmdletBinding()]
param([Parameter(Mandatory)][int]$ProcessId, [Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Window evidence capture is restricted to disposable CI runners.' }
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OpsDeckWindowEvidence {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
}
'@
$process = Get-Process -Id $ProcessId
$window = $process.MainWindowHandle
$rect = [OpsDeckWindowEvidence+Rect]::new()
if ($window -eq [IntPtr]::Zero -or ![OpsDeckWindowEvidence]::IsWindowVisible($window) -or ![OpsDeckWindowEvidence]::GetWindowRect($window, [ref]$rect)) {
  throw 'The application has no visible top-level window.'
}
$width, $height = ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)
if ($width -lt 400 -or $height -lt 300 -or $width -gt 4096 -or $height -gt 4096) { throw 'Unexpected application window dimensions.' }
[OpsDeckWindowEvidence]::SetForegroundWindow($window) | Out-Null
Start-Sleep -Milliseconds 300
$bitmap = [Drawing.Bitmap]::new($width, $height)
$graphics = [Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, [Drawing.Size]::new($width, $height))
  $bitmap.Save($OutputPath, [Drawing.Imaging.ImageFormat]::Png)
} finally { $graphics.Dispose(); $bitmap.Dispose() }
Write-Output "Saved current-process window evidence: $([IO.Path]::GetFileName($OutputPath))"
