[CmdletBinding()]
param([Parameter(Mandatory)][int]$ProcessId, [Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Window evidence capture is restricted to disposable GitHub-hosted CI runners.'
}
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class OpsDeckWindowEvidence {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; public Point(int x, int y) { X=x; Y=y; } }
  [StructLayout(LayoutKind.Sequential)] public struct MonitorInfo { public int Size; public Rect Bounds, Work; public int Flags; }
  [StructLayout(LayoutKind.Sequential)] public struct MouseInput { public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra; }
  [StructLayout(LayoutKind.Sequential)] public struct Input { public uint Type; public MouseInput Mouse; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int metric);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, Input[] inputs, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int count);

  public static List<string> DismissObservedRunnerWindows(Rect rect) {
    // Exact blockers recorded in runs 48738845681 and 48743890204. Hide only
    // the observed transient shell panels and system WSL update console; do
    // not kill their processes, change preferences, or accept OS prompts.
    var dismissed=new List<string>();
    int session;
    using(var current=Process.GetCurrentProcess()) session=current.SessionId;
    // EnumWindows only guarantees desktop-app windows on Windows 8+. These
    // modern shell views were absent from that enumeration in run 12, while
    // foreground/hit-test handles identified them. Operate on those live,
    // directly observed handles, still requiring the exact whitelist below.
    var candidates=new HashSet<IntPtr>{GetForegroundWindow()};
    foreach(Point point in ContentPoints(rect)) candidates.Add(GetAncestor(WindowFromPoint(point),2));
    foreach(IntPtr window in candidates) {
      if (window==IntPtr.Zero || !IsWindowVisible(window)) continue;
      var details=DescribeWindow(window);
      string name=(string)details["processName"], title=(string)details["title"], className=(string)details["className"];
      bool shellPanel=className=="Windows.UI.Core.CoreWindow" && ((name=="StartMenuExperienceHost" && title=="Start") ||
        (name=="SearchHost" && title=="Search") ||
        (name=="ShellExperienceHost" && title=="New notification"));
      string systemWsl=System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),"System32","wsl.exe");
      bool wslConsole=name=="wsl" && className=="ConsoleWindowClass" && String.Equals(title,systemWsl,StringComparison.OrdinalIgnoreCase);
      if (!shellPanel && !wslConsole) continue;
      try {
        using(var owner=Process.GetProcessById((int)(uint)details["processId"])) {
          if(owner.SessionId!=session) continue;
          // The observed title alone must never authorize hiding another
          // executable that happens to name itself wsl or imitate this prompt.
          if(wslConsole && (owner.MainModule==null || !String.Equals(owner.MainModule.FileName,systemWsl,StringComparison.OrdinalIgnoreCase))) continue;
        }
      } catch(ArgumentException) { continue; } catch(InvalidOperationException) { continue; }
      catch(System.ComponentModel.Win32Exception) { continue; }
      ShowWindow(window, 0); // SW_HIDE affects this specific transient view only.
      dismissed.Add("Requested dismissal of observed CI "+(wslConsole ? "system WSL update console" : "shell panel")+": "+name+" / "+title+" ("+details["processId"]+").");
    }
    return dismissed;
  }
  public static Rect FitInsideWorkArea(IntPtr window) {
    ShowWindow(window, 9);
    var monitor = new MonitorInfo { Size=Marshal.SizeOf(typeof(MonitorInfo)) };
    if (!GetMonitorInfo(MonitorFromWindow(window, 2), ref monitor)) throw new Exception("Cannot read monitor work area.");
    Rect work=monitor.Work;
    int width=Math.Min(1360, work.Right-work.Left-16), height=Math.Min(860, work.Bottom-work.Top-16);
    if (width<760 || height<600) throw new Exception("CI display is too small for the application window.");
    if (!SetWindowPos(window, IntPtr.Zero, work.Left+8, work.Top+8, width, height, 0x0040)) throw new Exception("Cannot position the application window.");
    return work;
  }
  public static bool Focus(IntPtr window) {
    uint owner;
    uint current=GetCurrentThreadId(), foreground=GetWindowThreadProcessId(GetForegroundWindow(), out owner);
    bool attached=foreground!=0 && foreground!=current && AttachThreadInput(current, foreground, true);
    try { BringWindowToTop(window); SetForegroundWindow(window); }
    finally { if (attached) AttachThreadInput(current, foreground, false); }
    return GetForegroundWindow()==window;
  }
  public static bool ActivateByVerifiedCaptionClick(IntPtr window, Rect rect) {
    // A hidden shell Search window can retain foreground ownership even after
    // all app content is exposed. Use one ordinary user-style activation, only
    // at a verified point on this app's blank caption, never a business control.
    foreach(Point point in ContentPoints(rect)) if(GetAncestor(WindowFromPoint(point),2)!=window) return false;
    var caption=new Point(rect.Left+120,rect.Top+16);
    if(GetAncestor(WindowFromPoint(caption),2)!=window) return false;
    UIntPtr hit;
    IntPtr coordinates=new IntPtr(unchecked((caption.Y<<16) | (caption.X&0xFFFF)));
    // WM_NCHITTEST must explicitly report HTCAPTION, not a client control.
    if(SendMessageTimeout(window,0x0084,IntPtr.Zero,coordinates,0x0003,250,out hit)==IntPtr.Zero || hit.ToUInt64()!=2) return false;
    Point previous;
    if(!GetCursorPos(out previous)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    int left=GetSystemMetrics(76), top=GetSystemMetrics(77), width=GetSystemMetrics(78), height=GetSystemMetrics(79);
    if(width<1 || height<1) throw new Exception("Cannot read virtual screen dimensions for caption activation.");
    int x=(int)(((long)(caption.X-left)*2+1)*65536/(2*width));
    int y=(int)(((long)(caption.Y-top)*2+1)*65536/(2*height));
    var down=new Input { Type=0, Mouse=new MouseInput { X=x, Y=y, Flags=0xC003 } };
    var up=new Input { Type=0, Mouse=new MouseInput { X=x, Y=y, Flags=0xC005 } };
    int size=Marshal.SizeOf(typeof(Input));
    if(size!=(IntPtr.Size==8 ? 40 : 28)) throw new Exception("Unexpected native INPUT layout.");
    uint sent=0;
    try {
      sent=SendInput(2,new Input[]{down,up},size);
      if(sent!=2) throw new Exception("Verified caption activation did not deliver both input events: "+sent+", Win32 error "+Marshal.GetLastWin32Error()+".");
      System.Threading.Thread.Sleep(250);
    } finally {
      if(sent==1) SendInput(1,new Input[]{up},size); // Never leave a button held after partial delivery.
      if(!SetCursorPos(previous.X,previous.Y)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    return true;
  }
  static Point[] ContentPoints(Rect rect) {
    return new Point[]{new Point(rect.Left+24,rect.Top+48), new Point(rect.Right-24,rect.Top+48),
      new Point((rect.Left+rect.Right)/2,(rect.Top+rect.Bottom)/2), new Point(rect.Left+24,rect.Bottom-24),
      new Point(rect.Right-24,rect.Bottom-24)};
  }
  static Dictionary<string,object> DescribeWindow(IntPtr window) {
    uint owner;
    GetWindowThreadProcessId(window, out owner);
    var title=new StringBuilder(256); var className=new StringBuilder(256);
    GetWindowText(window, title, title.Capacity); GetClassName(window, className, className.Capacity);
    string name="(exited)"; int session=-1;
    try { using(var process=Process.GetProcessById((int)owner)) { name=process.ProcessName; session=process.SessionId; } }
    catch(ArgumentException) {} catch(InvalidOperationException) {} catch(System.ComponentModel.Win32Exception) {}
    return new Dictionary<string,object>{{"handle",window.ToInt64()},{"processId",owner},
      {"processName",name},{"sessionId",session},{"className",className.ToString()},{"title",title.ToString()}};
  }
  public static Dictionary<string,object> Diagnose(IntPtr window, Rect rect) {
    var hits=new List<object>();
    foreach(Point point in ContentPoints(rect)) {
      IntPtr root=GetAncestor(WindowFromPoint(point),2);
      hits.Add(new Dictionary<string,object>{{"x",point.X},{"y",point.Y},{"matchesApplication",root==window},{"rootWindow",DescribeWindow(root)}});
    }
    var caption=new Point(rect.Left+120,rect.Top+16);
    IntPtr captionRoot=GetAncestor(WindowFromPoint(caption),2);
    UIntPtr captionHit;
    IntPtr coordinates=new IntPtr(unchecked((caption.Y<<16) | (caption.X&0xFFFF)));
    bool captionCompleted=SendMessageTimeout(window,0x0084,IntPtr.Zero,coordinates,0x0003,250,out captionHit)!=IntPtr.Zero;
    var captionDetails=new Dictionary<string,object>{{"x",caption.X},{"y",caption.Y},
      {"matchesApplication",captionRoot==window},{"rootWindow",DescribeWindow(captionRoot)},
      {"nonClientHitTestCompleted",captionCompleted},{"nonClientHitTestResult",captionHit.ToUInt64()},
      {"isNativeCaption",captionCompleted && captionHit.ToUInt64()==2}};
    return new Dictionary<string,object>{{"passed",false},{"expectedWindow",DescribeWindow(window)},
      {"foregroundWindow",DescribeWindow(GetForegroundWindow())},{"contentHitTests",hits},{"captionHitTest",captionDetails}};
  }
  public static bool Unobscured(IntPtr window, uint processId, Rect rect) {
    uint owner;
    IntPtr foreground=GetForegroundWindow();
    GetWindowThreadProcessId(foreground, out owner);
    if (foreground!=window || owner!=processId) return false;
    foreach (Point point in ContentPoints(rect)) if (GetAncestor(WindowFromPoint(point), 2)!=window) return false;
    return true;
  }
}
'@
function Save-FailedWindowEvidence([IntPtr]$Window, [OpsDeckWindowEvidence+Rect]$Bounds) {
  # Explicit failure evidence never substitutes for the successful .png/.window.json.
  [OpsDeckWindowEvidence]::Diagnose($Window, $Bounds) | ConvertTo-Json -Depth 8 |
    Set-Content -Encoding utf8 ([IO.Path]::ChangeExtension($OutputPath, '.failure.json'))
  $failureWidth, $failureHeight = ($Bounds.Right - $Bounds.Left), ($Bounds.Bottom - $Bounds.Top)
  if ($failureWidth -lt 1 -or $failureHeight -lt 1 -or $failureWidth -gt 4096 -or $failureHeight -gt 4096) { return }
  $failureBitmap = [Drawing.Bitmap]::new($failureWidth, $failureHeight)
  $failureGraphics = [Drawing.Graphics]::FromImage($failureBitmap)
  try {
    $failureGraphics.CopyFromScreen($Bounds.Left, $Bounds.Top, 0, 0, [Drawing.Size]::new($failureWidth, $failureHeight))
    $failureBitmap.Save([IO.Path]::ChangeExtension($OutputPath, '.failure.png'), [Drawing.Imaging.ImageFormat]::Png)
  } finally { $failureGraphics.Dispose(); $failureBitmap.Dispose() }
}
# The hosted Windows 11 ARM image can still display its first-sign-in privacy
# screen over every app. This documented policy only prevents it relaunching;
# close the two known OOBE processes in this disposable session separately.
# https://learn.microsoft.com/windows/client-management/mdm/policy-csp-privacy#disableprivacyexperience
# https://github.com/actions/runner-images/issues/14069
$policy = 'HKCU:\Software\Policies\Microsoft\Windows\OOBE'
$valueName = 'DisablePrivacyExperience'
$policyKey = Get-Item $policy -ErrorAction SilentlyContinue
$hadValue = $policyKey -and ($policyKey.GetValueNames() -contains $valueName)
$priorValue = if ($hadValue) { $policyKey.GetValue($valueName) } else { $null }
$priorKind = if ($hadValue) { $policyKey.GetValueKind($valueName) } else { $null }
$policyChanged = $false
$priorDpi = [OpsDeckWindowEvidence]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
try {
  if ($priorDpi -eq [IntPtr]::Zero) { throw 'Cannot establish consistent DPI coordinates for capture.' }
  if (!$policyKey) { New-Item $policy -Force | Out-Null }
  New-ItemProperty $policy -Name $valueName -Value 1 -PropertyType DWord -Force | Out-Null
  $policyChanged = $true
  $session = (Get-Process -Id $PID).SessionId
  foreach ($name in 'UserOOBEBroker', 'WWAHost') {
    Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } | ForEach-Object {
      if (!$_.Path -or !$_.Path.StartsWith("$env:WINDIR\", [StringComparison]::OrdinalIgnoreCase)) {
        throw "Unexpected executable path for CI first-sign-in process $name."
      }
      Write-Output "Closing CI first-sign-in process $name ($($_.Id))."
      Stop-Process -InputObject $_ -Force
      if (!$_.WaitForExit(5000)) { throw "CI first-sign-in process $name did not exit." }
    }
  }
  $process = Get-Process -Id $ProcessId
  $window = $process.MainWindowHandle
  if ($window -eq [IntPtr]::Zero -or ![OpsDeckWindowEvidence]::IsWindowVisible($window)) {
    throw 'The application has no visible top-level window.'
  }
  $work = [OpsDeckWindowEvidence]::FitInsideWorkArea($window)
  $rect = [OpsDeckWindowEvidence+Rect]::new()
  $unobscured = $false
  $activationClickUsed = $false
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    if (![OpsDeckWindowEvidence]::GetWindowRect($window, [ref]$rect)) { throw 'Cannot read application bounds.' }
    [OpsDeckWindowEvidence]::DismissObservedRunnerWindows($rect) | Write-Output
    [OpsDeckWindowEvidence]::Focus($window) | Out-Null
    Start-Sleep -Milliseconds 300
    if (![OpsDeckWindowEvidence]::GetWindowRect($window, [ref]$rect)) { throw 'Cannot read application bounds.' }
    $unobscured = [OpsDeckWindowEvidence]::Unobscured($window, $ProcessId, $rect)
    if (!$unobscured -and !$activationClickUsed) {
      $activationClickUsed = [OpsDeckWindowEvidence]::ActivateByVerifiedCaptionClick($window, $rect)
      if ($activationClickUsed) {
        Write-Output 'Activated the verified application caption with one input click; rechecking real foreground ownership.'
        [OpsDeckWindowEvidence]::Focus($window) | Out-Null
        Start-Sleep -Milliseconds 300
        $unobscured = [OpsDeckWindowEvidence]::Unobscured($window, $ProcessId, $rect)
      }
    }
    if ($unobscured) { break }
  }
  if (!$unobscured) {
    Save-FailedWindowEvidence $window $rect
    throw 'Application is not the foreground window or another window covers its content. See .failure.json/.failure.png.'
  }
  if ($rect.Left -lt $work.Left -or $rect.Top -lt $work.Top -or $rect.Right -gt $work.Right -or $rect.Bottom -gt $work.Bottom) {
    throw 'Application window extends outside the taskbar-free monitor work area.'
  }
  $width, $height = ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)
  if ($width -lt 760 -or $height -lt 600 -or $width -gt 4096 -or $height -gt 4096) { throw 'Unexpected application window dimensions.' }
  $bitmap = [Drawing.Bitmap]::new($width, $height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, [Drawing.Size]::new($width, $height))
    if (![OpsDeckWindowEvidence]::Unobscured($window, $ProcessId, $rect)) {
      Save-FailedWindowEvidence $window $rect
      throw 'Application lost foreground ownership during capture. See .failure.json/.failure.png.'
    }
    $bitmap.Save($OutputPath, [Drawing.Imaging.ImageFormat]::Png)
  } finally { $graphics.Dispose(); $bitmap.Dispose() }
  @{
    processId=$ProcessId; foregroundProcessId=$ProcessId; foregroundVerified=$true; fiveContentHitTestsPassed=$true;
    width=$width; height=$height; windowInsideWorkArea=$true; titleBarActivationClick=$activationClickUsed
  } | ConvertTo-Json | Set-Content -Encoding utf8 ([IO.Path]::ChangeExtension($OutputPath, '.window.json'))
  Write-Output "Saved unobscured current-process window evidence: $([IO.Path]::GetFileName($OutputPath))"
} finally {
  if ($priorDpi -ne [IntPtr]::Zero) { [OpsDeckWindowEvidence]::SetThreadDpiAwarenessContext($priorDpi) | Out-Null }
  if ($policyChanged) {
    if ($hadValue) { New-ItemProperty $policy -Name $valueName -Value $priorValue -PropertyType $priorKind -Force | Out-Null }
    else { Remove-ItemProperty $policy -Name $valueName }
  }
}
