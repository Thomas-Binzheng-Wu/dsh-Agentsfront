# AgentsFront · camera —— 给 Agent 用的截屏（只读画面；不弹框、不抢焦点、不激活窗口、不还原最小化窗口）。
# 由 cli.mjs 调用：-Mode screen|region|window|hwnd|active|list -Out <png> -ResultFile <json>
param(
  [Parameter(Mandatory=$true)][string]$Mode,
  [string]$Out = '',
  [string]$Region = '',
  [string]$Title = '',
  [long]$Hwnd = 0,
  [Parameter(Mandatory=$true)][string]$ResultFile
)
$ErrorActionPreference = 'Stop'
$result = @{ ok = $false }
function Finish([bool]$success, [int]$code) {
  try {
    $json = $result | ConvertTo-Json -Depth 6 -Compress
    [System.IO.File]::WriteAllText($ResultFile, $json, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
  exit $code
}
try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
  $camSrc = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public class WcuCamNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT r, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int v, int size);
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static void EnableDpi() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
    try { SetProcessDPIAware(); } catch { }
  }
  public static int[] Bounds(IntPtr h) {
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0 && r.Right > r.Left && r.Bottom > r.Top) return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
    if (GetWindowRect(h, out r) && r.Right > r.Left && r.Bottom > r.Top) return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
    return new int[] { 0, 0, 0, 0 };
  }
  public static string TitleOf(IntPtr h) {
    int n = GetWindowTextLength(h);
    if (n <= 0) return "";
    var sb = new StringBuilder(n + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  public static bool IsTool(IntPtr h) { return (GetWindowLong(h, -20) & 0x80) != 0; }
  public static bool IsCloaked(IntPtr h) {
    int v;
    try { return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; } catch { return false; }
  }
  static List<IntPtr> acc;
  static bool Proc(IntPtr h, IntPtr l) { acc.Add(h); return true; }
  public static IntPtr[] Top() { acc = new List<IntPtr>(); EnumWindows(Proc, IntPtr.Zero); return acc.ToArray(); }
  public static int PidOf(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return (int)p; }
  public static string ProcName(int pid) { try { return Process.GetProcessById(pid).ProcessName; } catch { return ""; } }
  public static bool Print(IntPtr h, IntPtr hdc, uint flags) { return PrintWindow(h, hdc, flags); }
  public static IntPtr Fg() { return GetForegroundWindow(); }
  public static bool Alive(IntPtr h) { return IsWindow(h); }
}
'@
  Add-Type -TypeDefinition $camSrc
  [void][WcuCamNative]::EnableDpi()
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $screen = @{ x = $vs.X; y = $vs.Y; w = $vs.Width; h = $vs.Height }
  function Get-Windows {
    $list = New-Object System.Collections.ArrayList
    foreach ($h in [WcuCamNative]::Top()) {
      if (-not [WcuCamNative]::IsWindowVisible($h)) { continue }
      if ([WcuCamNative]::IsTool($h)) { continue }
      if ([WcuCamNative]::IsCloaked($h)) { continue }
      if ([WcuCamNative]::IsIconic($h)) { continue }
      $t = [WcuCamNative]::TitleOf($h)
      if ([string]::IsNullOrWhiteSpace($t)) { continue }
      $b = [WcuCamNative]::Bounds($h)
      if ($b[2] -le 0 -or $b[3] -le 0) { continue }
      $wpid = [WcuCamNative]::PidOf($h)
      [void]$list.Add(@{ hwnd = $h.ToInt64(); title = $t; pid = $wpid; process = [WcuCamNative]::ProcName($wpid); x = $b[0]; y = $b[1]; w = $b[2]; h = $b[3] })
    }
    return $list
  }
  if ($Mode -eq 'list') {
    $result.ok = $true
    $result.screen = $screen
    $result.windows = @(Get-Windows)
    Finish $true 0
  }
  $kind = $Mode
  $targetWindow = $null
  if ($Mode -eq 'screen') {
    $rx = $screen.x; $ry = $screen.y; $rw = $screen.w; $rh = $screen.h
  } elseif ($Mode -eq 'region') {
    $parts = $Region -split ','
    if ($parts.Count -ne 4) { throw 'region 需要 x,y,w,h 四个整数' }
    $rx = [int]$parts[0]; $ry = [int]$parts[1]; $rw = [int]$parts[2]; $rh = [int]$parts[3]
    if ($rw -le 0 -or $rh -le 0) { throw 'region 的宽高必须 > 0' }
    if ($rx -lt $screen.x -or $ry -lt $screen.y -or ($rx + $rw) -gt ($screen.x + $screen.w) -or ($ry + $rh) -gt ($screen.y + $screen.h)) {
      throw ('region 超出虚拟桌面范围（当前虚拟桌面 x=' + $screen.x + ' y=' + $screen.y + ' w=' + $screen.w + ' h=' + $screen.h + '）')
    }
  } elseif ($Mode -eq 'window' -or $Mode -eq 'hwnd' -or $Mode -eq 'active') {
    if ($Mode -eq 'window') {
      $needle = $Title
      if ([string]::IsNullOrWhiteSpace($needle)) { throw 'window 需要标题关键字' }
      $hits = @(Get-Windows | Where-Object { $_.title.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
      if ($hits.Count -eq 0) { throw ('没找到标题包含 "' + $needle + '" 的可见窗口（不截最小化的窗口）') }
      if ($hits.Count -gt 1) {
        $result.candidates = @($hits | ForEach-Object { @{ hwnd = $_.hwnd; title = $_.title; pid = $_.pid; process = $_.process } })
        throw ('匹配到 ' + $hits.Count + ' 个窗口，请用 --hwnd 指定一个')
      }
      $targetWindow = $hits[0]
      $hnd = [IntPtr]$targetWindow.hwnd
    } elseif ($Mode -eq 'hwnd') {
      $hnd = [IntPtr]$Hwnd
      if ($Hwnd -le 0 -or -not [WcuCamNative]::Alive($hnd)) { throw ('窗口句柄无效：' + $Hwnd) }
      $wt = [WcuCamNative]::TitleOf($hnd)
      $wpid = [WcuCamNative]::PidOf($hnd)
      $targetWindow = @{ hwnd = $hnd.ToInt64(); title = $wt; pid = $wpid; process = [WcuCamNative]::ProcName($wpid) }
    } else {
      $hnd = [WcuCamNative]::Fg()
      if ($hnd -eq [IntPtr]::Zero) { throw '没有前台窗口' }
      $wt = [WcuCamNative]::TitleOf($hnd)
      $wpid = [WcuCamNative]::PidOf($hnd)
      $targetWindow = @{ hwnd = $hnd.ToInt64(); title = $wt; pid = $wpid; process = [WcuCamNative]::ProcName($wpid) }
    }
    if ([WcuCamNative]::IsIconic($hnd)) { throw ('窗口已最小化，无法后台截图（不会自动还原它）：' + $targetWindow.title) }
    $b = [WcuCamNative]::Bounds($hnd)
    if ($b[2] -le 0 -or $b[3] -le 0) { throw '窗口尺寸无效' }
    $rx = $b[0]; $ry = $b[1]; $rw = $b[2]; $rh = $b[3]
    if ([string]::IsNullOrWhiteSpace($Out)) { throw '窗口截图需要 Out' }
    $bmp = New-Object System.Drawing.Bitmap($rw, $rh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    $ok = $false
    try {
      $ok = [WcuCamNative]::Print($hnd, $hdc, 2)
      if (-not $ok) { $ok = [WcuCamNative]::Print($hnd, $hdc, 0) }
    } finally { $g.ReleaseHdc($hdc); $g.Dispose() }
    if (-not $ok) { $bmp.Dispose(); throw '这个窗口不支持后台截图（PrintWindow 失败）；可改用 --region 截取屏幕上可见的区域' }
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $result.ok = $true
    $result.kind = $kind
    $result.path = $Out
    $result.width = $rw
    $result.height = $rh
    $result.region = @{ x = $rx; y = $ry; w = $rw; h = $rh }
    if ($targetWindow) { $result.window = $targetWindow }
    Finish $true 0
  } else {
    throw ('未知 Mode: ' + $Mode)
  }

  if ([string]::IsNullOrWhiteSpace($Out)) { throw '截图需要 Out' }
  $bmp = New-Object System.Drawing.Bitmap($rw, $rh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($rx, $ry, 0, 0, (New-Object System.Drawing.Size($rw, $rh)), [System.Drawing.CopyPixelOperation]::SourceCopy)
  } finally { $g.Dispose() }
  $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $result.ok = $true
  $result.kind = $kind
  $result.path = $Out
  $result.width = $rw
  $result.height = $rh
  $result.region = @{ x = $rx; y = $ry; w = $rw; h = $rh }
  if ($targetWindow) { $result.window = $targetWindow }
  Finish $true 0
} catch {
  $result.ok = $false
  $result.error = [string]$_.Exception.Message
  Finish $false 1
}
