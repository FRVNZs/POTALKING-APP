$cs = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public class Hook {
  [DllImport("user32.dll")] static extern bool SetWindowRgn(IntPtr h, IntPtr rgn, bool redraw);
  [DllImport("gdi32.dll")] static extern IntPtr CreateRoundRectRgn(int x1, int y1, int x2, int y2, int w, int h);
  public static void Shape(long hwnd, int w, int h, int r) {
    IntPtr rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, r * 2, r * 2);
    SetWindowRgn(new IntPtr(hwnd), rgn, false);
  }
  delegate IntPtr Proc(int code, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, Proc proc, IntPtr hMod, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool GetMessage(out MSG msg, IntPtr h, uint a, uint b);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG m);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG m);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint vk, uint type);
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr h; public uint m; public IntPtr w; public IntPtr l; public uint t; public int x; public int y; }
  [StructLayout(LayoutKind.Sequential)] struct KBD { public uint vk; public uint scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MS { public int x; public int y; public uint data; public uint flags; public uint time; public IntPtr extra; }
  static Proc kp, mp; static IntPtr kh, mh;
  static void Out(string s) { Console.WriteLine(s); Console.Out.Flush(); }
  static string Esc(string s) { return s.Replace("\\", "\\\\").Replace("\"", "\\\""); }
  static IntPtr KC(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      KBD k = (KBD)Marshal.PtrToStructure(l, typeof(KBD));
      bool up = (k.flags & 0x80) != 0;
      uint ch = MapVirtualKey(k.vk, 2);
      string c = (ch > 0 && ch <= 0xFFFF) ? ((char)ch).ToString() : "";
      Out("{\"t\":\"k\",\"vk\":" + k.vk + ",\"ch\":\"" + Esc(c) + "\",\"down\":" + (!up ? "true" : "false") + "}");
    }
    return CallNextHookEx(kh, code, w, l);
  }
  static IntPtr MC(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      int msg = w.ToInt32();
      int b = 0; bool down = false; bool ev = true;
      if (msg == 0x201) { b = 1; down = true; }
      else if (msg == 0x202) { b = 1; down = false; }
      else if (msg == 0x203) { b = 2; down = true; }
      else if (msg == 0x204) { b = 2; down = false; }
      else if (msg == 0x207) { b = 3; down = true; }
      else if (msg == 0x208) { b = 3; down = false; }
      else if (msg == 0x20B) { MS m = (MS)Marshal.PtrToStructure(l, typeof(MS)); b = 3 + (int)((m.data >> 16) & 0xFFFF); down = true; }
      else if (msg == 0x20C) { MS m = (MS)Marshal.PtrToStructure(l, typeof(MS)); b = 3 + (int)((m.data >> 16) & 0xFFFF); down = false; }
      else ev = false;
      if (ev) Out("{\"t\":\"m\",\"b\":" + b + ",\"down\":" + (down ? "true" : "false") + "}");
    }
    return CallNextHookEx(mh, code, w, l);
  }
  public static void Run() {
    kp = KC; mp = MC;
    kh = SetWindowsHookEx(13, kp, GetModuleHandle(null), 0);
    mh = SetWindowsHookEx(14, mp, GetModuleHandle(null), 0);
    if (kh == IntPtr.Zero || mh == IntPtr.Zero) { Out("{\"t\":\"err\"}"); return; }
    var t = new Thread(() => {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        var p = line.Split(' ');
        if (p.Length == 5 && p[0] == "shape") {
          long h; int w, hh, r;
          if (long.TryParse(p[1], out h) && int.TryParse(p[2], out w) && int.TryParse(p[3], out hh) && int.TryParse(p[4], out r)) Shape(h, w, hh, r);
        }
      }
    });
    t.IsBackground = true;
    t.Start();
    MSG m;
    while (GetMessage(out m, IntPtr.Zero, 0, 0)) { TranslateMessage(ref m); DispatchMessage(ref m); }
  }
}
'@
Add-Type -TypeDefinition $cs -Language CSharp
[Hook]::Run()