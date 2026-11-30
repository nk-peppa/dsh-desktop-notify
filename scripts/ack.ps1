param(
  [Parameter(Mandatory = $true)][string]$Uri,
  [Parameter(Mandatory = $true)][string]$SpoolDir
)
# Protocol handler for a clicked toast action: dshnotify://ack?r=<request>&a=<action>.
# Writes one JSON ack file for the Host and brings the desktop window forward.
$ErrorActionPreference = 'Stop'
try {
  $parsed = [System.Uri]::new($Uri)
  $query = @{}
  $rawQuery = $parsed.Query
  if ($rawQuery.StartsWith('?')) { $rawQuery = $rawQuery.Substring(1) }
  foreach ($pair in $rawQuery.Split('&')) {
    if ($pair -eq '') { continue }
    $kv = $pair.Split('=', 2)
    if ($kv.Count -eq 2) {
      $query[[System.Uri]::UnescapeDataString($kv[0])] = [System.Uri]::UnescapeDataString($kv[1])
    }
  }
  $requestId = [string]$query['r']
  $actionId = [string]$query['a']
  if ($requestId -eq '' -or $actionId -eq '') { exit 1 }
  New-Item -ItemType Directory -Force -Path $SpoolDir | Out-Null
  $ack = [ordered]@{
    requestId = $requestId
    actionId = $actionId
    at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    uri = $Uri
  }
  $fileName = 'ack-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json'
  $ackFile = Join-Path $SpoolDir $fileName
  [System.IO.File]::WriteAllText($ackFile, ($ack | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))

  # Only the "view" action brings the desktop application forward (and only
  # undoes minimization so the window keeps its size and maximized state);
  # answer buttons resolve in place without moving focus.
  try {
    if ($actionId -eq 'view') {
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class DshNotifyFocus {
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  public static void FocusDesktopWindow(string processName) {
    IntPtr window = FindDesktopWindow(processName);
    if (window == IntPtr.Zero) return;
    if (IsIconic(window)) ShowWindow(window, 9);
    SetForegroundWindow(window);
  }
  public static IntPtr FindDesktopWindow(string processName) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid == 0 || !IsWindowVisible(hWnd)) return true;
      string name;
      try { name = Process.GetProcessById((int)pid).ProcessName; } catch { return true; }
      if (!string.Equals(name, processName, StringComparison.OrdinalIgnoreCase)) return true;
      if (GetWindowTextLength(hWnd) <= 0) return true;
      found = hWnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
'@
    [DshNotifyFocus]::FocusDesktopWindow('DeepSeek Harness')
    }
  } catch {
    # Focus is a convenience; the ack file is what matters.
  }
  exit 0
} catch {
  exit 1
}
