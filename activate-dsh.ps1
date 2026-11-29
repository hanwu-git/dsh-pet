# activate-dsh.ps1 — bring the DeepSeek Harness main window to the foreground.
#
# Why this is not just SetForegroundWindow(): Windows "foreground lock" refuses a call from
# a process that does not own the current foreground window, and the caller here is a detached
# helper spawned by the DSH plugin. The reliable workaround is to attach our thread's input
# queue to the foreground thread's queue for the duration of the call — with the queues shared,
# the window is considered ours and the activation is permitted. A plain Alt-key poke (the old
# approach) only works intermittently.
#
# Exit codes: 0 = activated, 1 = window not found, 2 = found but activation refused.
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class DshWin {
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attachTo, uint attachFrom, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

    public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);

    // Prefer the window the user actually talks to: the DSH main window whose title ends with
    // the product name. Skip our own helper's hidden console windows.
    public static IntPtr Find() {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) => {
            if (IsWindowVisible(h) && GetWindowTextLength(h) > 0) {
                var sb = new StringBuilder(GetWindowTextLength(h) + 1);
                GetWindowText(h, sb, sb.Capacity);
                if (sb.ToString().EndsWith("DeepSeek Harness")) { found = h; return false; }
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static bool Activate(IntPtr target) {
        if (target == IntPtr.Zero) return false;

        if (IsIconic(target)) ShowWindow(target, 9);   // SW_RESTORE
        ShowWindow(target, 5);                         // SW_SHOW
        BringWindowToTop(target);
        SetWindowPos(target, new IntPtr(-1), 0, 0, 0, 0,
            0x0001 | 0x0002 | 0x0040);                 // SWP_NOSIZE|SWP_NOMOVE|SWP_SHOWWINDOW

        if (SetForegroundWindow(target) && GetForegroundWindow() == target) return true;

        // Foreground lock workaround: share the foreground thread's input queue with ours so
        // this process is treated as an allowed activator.
        IntPtr fg = GetForegroundWindow();
        uint fgPid;
        uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
        uint myThread = GetCurrentThreadId();
        bool attached = false;
        try {
            if (fgThread != 0 && fgThread != myThread) {
                attached = AttachThreadInput(myThread, fgThread, true);
            }
            SetForegroundWindow(target);
            BringWindowToTop(target);
            return GetForegroundWindow() == target;
        } finally {
            if (attached) AttachThreadInput(myThread, fgThread, false);
        }
    }
}
"@
$h = [DshWin]::Find()
if ($h -eq [IntPtr]::Zero) { exit 1 }
if ([DshWin]::Activate($h)) { exit 0 }
# One retry: the very first activation after a long idle frequently loses the race with the
# shell's own focus handling, and succeeds immediately afterwards.
Start-Sleep -Milliseconds 120
if ([DshWin]::Activate($h)) { exit 0 }
exit 2
