param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [int]$DelayMs = 1100
)

$ErrorActionPreference = 'Stop'

# v8host arms a one-shot Integer::New detour. A window state transition makes the
# Electron browser process run JavaScript without touching the Gemini page.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class DabGeminiWindowPulse
{
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINDOWPLACEMENT
    {
        public int length;
        public int flags;
        public int showCmd;
        public POINT ptMinPosition;
        public POINT ptMaxPosition;
        public RECT rcNormalPosition;
    }

    [DllImport("user32.dll")]
    private static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr hWnd, int command);

    public static bool Pulse(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return false;
        var placement = new WINDOWPLACEMENT();
        placement.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
        if (!GetWindowPlacement(hWnd, ref placement)) return false;

        bool minimized = placement.showCmd == 2 || placement.showCmd == 6 || placement.showCmd == 7;
        if (minimized)
        {
            ShowWindowAsync(hWnd, 9); // restore so the browser handles a JS event
            Thread.Sleep(400);
            ShowWindowAsync(hWnd, 6); // return to the user's minimized state
        }
        else
        {
            ShowWindowAsync(hWnd, 6);
            Thread.Sleep(350);
            ShowWindowAsync(hWnd, placement.showCmd == 3 ? 3 : 9);
        }
        return true;
    }
}
'@

Start-Sleep -Milliseconds $DelayMs
$target = Get-Process -Id $ProcessId -ErrorAction Stop
if ($target.MainWindowHandle -eq [IntPtr]::Zero) { exit 2 }
if (-not [DabGeminiWindowPulse]::Pulse($target.MainWindowHandle)) { exit 3 }
exit 0
