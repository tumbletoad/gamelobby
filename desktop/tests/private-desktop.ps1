# Runs a command on its own Win32 desktop. Nothing it opens can appear on, or take focus from, the user's desktop.
# With -Capture it also saves what a visible window there looks like when a file named <Capture>.go appears,
# and posts that window the messages in a file named <Capture>.post, one `message wparam` per line.
param([Parameter(Mandatory)] [string] $CommandLine, [string] $Capture = '')
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing.Common, System.Drawing.Primitives, System.Private.Windows.Core, System.Private.Windows.GdiPlus, Microsoft.Win32.Primitives, System.Runtime.InteropServices, System.Console -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class PrivateDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup { public int cb; public string r, desktop, title; public int x, y, w, h, cw, ch, fill, flags; public short show, cb2; public IntPtr r2, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct Info { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct Box { public int l, t, r, b; }
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktopW(string name, IntPtr a, IntPtr b, int flags, uint access, IntPtr c);
  [DllImport("user32", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32")] static extern bool EnumDesktopWindows(IntPtr desktop, Visit visit, IntPtr data);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder name, int size);
  [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Box box);
  [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, int flags);
  [DllImport("user32")] static extern bool PostMessageW(IntPtr window, int message, IntPtr w, IntPtr l);
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder line, IntPtr a, IntPtr b, bool inherit, int flags, IntPtr env, string dir, ref Startup s, out Info i);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
  [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  static void Each(IntPtr desktop, bool visible, Action<IntPtr> act) {
    EnumDesktopWindows(desktop, (w, _) => {
      var name = new StringBuilder(64);
      GetClassNameW(w, name, 64);
      if (name.ToString() == "Chrome_WidgetWin_1" && GetWindowRect(w, out Box b) && b.r - b.l > 300 && (!visible || IsWindowVisible(w))) act(w);
      return true;
    }, IntPtr.Zero);
  }
  public static int Run(string command, string capture) {
    SetProcessDpiAwarenessContext((IntPtr)(-4));
    string name = "GameLobbyTest-" + Guid.NewGuid().ToString("N");
    IntPtr desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desktop == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    var s = new Startup { desktop = name }; s.cb = Marshal.SizeOf(s);
    if (!CreateProcessW(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref s, out Info i)) throw new System.ComponentModel.Win32Exception();
    Console.WriteLine("pid " + i.pid);
    while (WaitForSingleObject(i.process, 100) != 0) {
      if (capture == "") continue;
      if (File.Exists(capture + ".post")) {
        foreach (string line in File.ReadAllLines(capture + ".post")) {
          string[] m = line.Split(' ');
          Each(desktop, false, w => PostMessageW(w, int.Parse(m[0]), (IntPtr)int.Parse(m[1]), IntPtr.Zero));
        }
        File.Delete(capture + ".post");
      }
      if (File.Exists(capture + ".go")) {
        Each(desktop, true, w => {
          GetWindowRect(w, out Box b);
          using var image = new Bitmap(b.r - b.l, b.b - b.t);
          using (var g = Graphics.FromImage(image)) { IntPtr dc = g.GetHdc(); PrintWindow(w, dc, 2); g.ReleaseHdc(dc); }
          image.Save(capture + ".png", ImageFormat.Png);
        });
        File.Delete(capture + ".go");
      }
    }
    GetExitCodeProcess(i.process, out int code);
    return code;
  }
}
'@
exit [PrivateDesktop]::Run($CommandLine, $Capture)
