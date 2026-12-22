// FlowHelper: the native half of Kettani Flow.
//
// Talks to Electron over stdin/stdout, one JSON object per line.
//   out: {"type":"ready"} | {"type":"button","name":"XButton2"} | {"id":n,...reply}
//   out: {"type":"captured","mouse":3} | {"type":"captured","vk":120,"mods":1} | {"type":"captured","cancel":true}
//   in : {"cmd":"buttons","dictate":{"mouse":1},"enter":{"vk":120,"mods":0}}   (null = off)
//        mouse: 1 = back side button, 2 = forward side button, 3 = middle
//        mods: 1 Ctrl, 2 Alt, 4 Shift, 8 Win
//        {"cmd":"capture","on":true}  -> the next side/middle button or key press is reported
//                                        as "captured" (and kept from other apps) instead
//        {"id":n,"cmd":"paste"}       -> {"ok":true} once Windows accepted the keystrokes
//        {"cmd":"enter"}
//        {"id":n,"cmd":"context"}     -> foreground app + text around the caret
//        {"id":n,"cmd":"micUsers"}    -> apps currently holding the microphone
//        {"id":n,"cmd":"windows"}     -> visible top-level window titles
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using Microsoft.Win32;

namespace FlowHelper;

internal static class Program
{
    static readonly object OutLock = new();
    static readonly JsonSerializerOptions Json = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    // A bind: a mouse button (Mouse 1-3) or a key with modifiers (Vk, Mods). Swapped whole, never edited.
    sealed record Bind(int Mouse, int Vk, int Mods);
    static volatile Bind? dictate = new(1, 0, 0);
    static volatile Bind? enter = new(2, 0, 0);
    static volatile bool capturing;

    // Only touched on the hook thread.
    static int swallowMouseUp; // button whose release we still keep from other apps
    static readonly HashSet<int> swallowKeyUp = new(); // keys whose release (and auto-repeat) we keep

    // Tests send synthetic key presses; normally those are ignored so our own Ctrl+V never loops back.
    static readonly bool acceptInjected = Environment.GetEnvironmentVariable("FLOWHELPER_TEST_INJECTED") == "1";

    static IntPtr mouseHook, keyHook;
    static Native.HookProc? mouseProc, keyProc; // kept referenced so the GC never collects the delegates

    [STAThread]
    static void Main()
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        var hookThread = new Thread(RunHookLoop) { IsBackground = true, Name = "input-hooks", Priority = ThreadPriority.Highest };
        hookThread.Start();

        Send(new { type = "ready" });

        string? line;
        while ((line = Console.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            var raw = line;
            // Commands run off the reading thread so a slow UI Automation call never blocks input.
            ThreadPool.QueueUserWorkItem(_ => Handle(raw));
        }
        // Electron closed our stdin: exit.
        Environment.Exit(0);
    }

    static void Handle(string line)
    {
        int? id = null;
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.TryGetProperty("id", out var idEl)) id = idEl.GetInt32();
            var cmd = root.GetProperty("cmd").GetString();
            switch (cmd)
            {
                case "buttons":
                    dictate = ParseBind(root, "dictate", dictate);
                    enter = ParseBind(root, "enter", enter);
                    break;
                case "capture":
                    capturing = root.TryGetProperty("on", out var on) && on.GetBoolean();
                    break;
                case "paste": Reply(id, new { ok = Native.SendCtrlV() }); break;
                case "enter": Native.SendKey(Native.VK_RETURN); break;
                case "context": Reply(id, ReadContext()); break;
                case "micUsers": Reply(id, new { apps = MicUsers() }); break;
                case "windows": Reply(id, new { windows = VisibleWindows() }); break;
                default: Reply(id, new { error = "unknown command " + cmd }); break;
            }
        }
        catch (Exception e)
        {
            Reply(id, new { error = e.Message });
        }
    }

    static Bind? ParseBind(JsonElement root, string key, Bind? current)
    {
        if (!root.TryGetProperty(key, out var v)) return current;
        if (v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind == JsonValueKind.String) // older form: "XButton1", "XButton2", "none"
        {
            var s = (v.GetString() ?? "").Trim().ToLowerInvariant();
            return s switch { "xbutton1" or "back" => new(1, 0, 0), "xbutton2" or "forward" => new(2, 0, 0), "middle" => new(3, 0, 0), "none" or "" => null, _ => current };
        }
        int Get(string name) => v.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number ? p.GetInt32() : 0;
        var bind = new Bind(Get("mouse"), Get("vk"), Get("mods"));
        return bind.Mouse is >= 1 and <= 3 || bind.Vk is > 0 and < 256 ? bind : current;
    }

    static void Reply(int? id, object payload)
    {
        if (id is null) return;
        var json = JsonSerializer.SerializeToNode(payload, Json)!.AsObject();
        json["id"] = id.Value;
        Write(json.ToJsonString(Json));
    }

    static void Send(object payload) => Write(JsonSerializer.Serialize(payload, Json));

    static void Write(string s)
    {
        lock (OutLock) { Console.Out.WriteLine(s); Console.Out.Flush(); }
    }

    // ---------------------------------------------------------------- mouse and keyboard hooks

    static void RunHookLoop()
    {
        mouseProc = MouseCallback;
        keyProc = KeyCallback;
        InstallHooks();
        // Windows silently removes a hook it once found too slow (a busy PC, waking from sleep),
        // and nothing reports it: the buttons just stop working. So put fresh ones in regularly.
        Native.SetTimer(IntPtr.Zero, IntPtr.Zero, 20000, IntPtr.Zero);
        // A low-level hook only fires while its thread pumps messages.
        while (Native.GetMessage(out var msg, IntPtr.Zero, 0, 0) > 0)
        {
            if (msg.message == Native.WM_TIMER) { InstallHooks(); continue; }
            Native.TranslateMessage(ref msg);
            Native.DispatchMessage(ref msg);
        }
    }

    static void InstallHooks()
    {
        mouseHook = Reinstall(mouseHook, Native.WH_MOUSE_LL, mouseProc!);
        keyHook = Reinstall(keyHook, Native.WH_KEYBOARD_LL, keyProc!);
    }

    static IntPtr Reinstall(IntPtr old, int kind, Native.HookProc proc)
    {
        var fresh = Native.SetWindowsHookEx(kind, proc, Native.GetModuleHandle(null), 0);
        if (fresh == IntPtr.Zero)
        {
            Send(new { type = "error", message = "SetWindowsHookEx failed: " + Marshal.GetLastWin32Error() });
            return old; // keep the one we have
        }
        if (old != IntPtr.Zero) Native.UnhookWindowsHookEx(old);
        return fresh;
    }

    // Hook callbacks must return fast: messages go out from the thread pool.
    static void Report(object payload) => ThreadPool.QueueUserWorkItem(_ => Send(payload));

    static IntPtr MouseCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            int msg = wParam.ToInt32();
            bool down = msg is Native.WM_XBUTTONDOWN or Native.WM_MBUTTONDOWN;
            bool up = msg is Native.WM_XBUTTONUP or Native.WM_MBUTTONUP;
            if (down || up)
            {
                var data = Marshal.PtrToStructure<Native.MSLLHOOKSTRUCT>(lParam);
                if ((data.flags & Native.LLMHF_INJECTED) == 0 || acceptInjected)
                {
                    int button = msg is Native.WM_MBUTTONDOWN or Native.WM_MBUTTONUP ? 3 : (int)((data.mouseData >> 16) & 0xFFFF);
                    if (up && swallowMouseUp == button) { swallowMouseUp = 0; return (IntPtr)1; }
                    if (down && capturing)
                    {
                        capturing = false;
                        swallowMouseUp = button;
                        Report(new { type = "captured", mouse = button });
                        return (IntPtr)1;
                    }
                    var d = dictate;
                    var e = enter;
                    bool isDictate = d != null && d.Mouse == button;
                    if (isDictate || (e != null && e.Mouse == button))
                    {
                        if (down) Report(new { type = "button", name = isDictate ? "dictate" : "enter" });
                        // Swallow both down and up so the browser never sees Back/Forward.
                        return (IntPtr)1;
                    }
                }
            }
        }
        return Native.CallNextHookEx(mouseHook, nCode, wParam, lParam);
    }

    static IntPtr KeyCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            int msg = wParam.ToInt32();
            var k = Marshal.PtrToStructure<Native.KBDLLHOOKSTRUCT>(lParam);
            if ((k.flags & Native.LLKHF_INJECTED) == 0 || acceptInjected)
            {
                int vk = (int)k.vkCode;
                bool down = msg is Native.WM_KEYDOWN or Native.WM_SYSKEYDOWN;
                if (!down) { if (swallowKeyUp.Remove(vk)) return (IntPtr)1; }
                else if (swallowKeyUp.Contains(vk)) return (IntPtr)1; // held down: auto-repeat of a key we took
                else if (!IsModifier(vk))
                {
                    if (capturing)
                    {
                        capturing = false;
                        swallowKeyUp.Add(vk);
                        int mods = Mods();
                        if (vk == Native.VK_ESCAPE && mods == 0) Report(new { type = "captured", cancel = true });
                        else Report(new { type = "captured", vk, mods });
                        MaskIfNeeded(mods);
                        return (IntPtr)1;
                    }
                    var d = dictate;
                    var e = enter;
                    if ((d != null && d.Vk == vk) || (e != null && e.Vk == vk))
                    {
                        int mods = Mods();
                        bool isDictate = d != null && d.Vk == vk && d.Mods == mods;
                        if (isDictate || (e != null && e.Vk == vk && e.Mods == mods))
                        {
                            swallowKeyUp.Add(vk);
                            Report(new { type = "button", name = isDictate ? "dictate" : "enter" });
                            MaskIfNeeded(mods);
                            return (IntPtr)1;
                        }
                    }
                }
            }
        }
        return Native.CallNextHookEx(keyHook, nCode, wParam, lParam);
    }

    static bool IsModifier(int vk) => vk is 0x10 or 0x11 or 0x12 or (>= 0xA0 and <= 0xA5) or 0x5B or 0x5C;

    static int Mods()
    {
        static bool Held(int vk) => (Native.GetAsyncKeyState(vk) & 0x8000) != 0;
        return (Held(0x11) ? 1 : 0) | (Held(0x12) ? 2 : 0) | (Held(0x10) ? 4 : 0) | (Held(0x5B) || Held(0x5C) ? 8 : 0);
    }

    // Alt or Win pressed and released with nothing else in between opens the menu bar or the Start
    // menu. We kept the key between them from other apps, so slip in an unused key (0xE8) instead.
    static void MaskIfNeeded(int mods)
    {
        if ((mods & (2 | 8)) != 0) ThreadPool.QueueUserWorkItem(_ => Native.SendKey(0xE8));
    }

    // ---------------------------------------------------------------- focused text context

    static object ReadContext()
    {
        var hwnd = Native.GetForegroundWindow();
        Native.GetWindowThreadProcessId(hwnd, out uint pid);
        string process = "";
        try { process = Process.GetProcessById((int)pid).ProcessName; } catch { }
        var title = Native.WindowTitle(hwnd);

        string before = "", selected = "", after = "";
        bool isPassword = false, editable = false;

        // UI Automation can hang on misbehaving apps; give it a hard deadline.
        var task = Task.Run(() =>
        {
            var el = AutomationElement.FocusedElement;
            if (el == null) return;
            isPassword = el.Current.IsPassword;
            if (isPassword) return; // never read password fields
            if (el.TryGetCurrentPattern(TextPattern.Pattern, out var tpObj))
            {
                editable = true;
                var tp = (TextPattern)tpObj;
                var sel = tp.GetSelection();
                if (sel.Length > 0)
                {
                    var caret = sel[0];
                    selected = Tail(caret.GetText(2000), 2000);
                    var b = tp.DocumentRange.Clone();
                    b.MoveEndpointByRange(TextPatternRangeEndpoint.End, caret, TextPatternRangeEndpoint.Start);
                    before = Tail(b.GetText(20000), 1500);
                    var a = tp.DocumentRange.Clone();
                    a.MoveEndpointByRange(TextPatternRangeEndpoint.Start, caret, TextPatternRangeEndpoint.End);
                    after = Head(a.GetText(600), 300);
                }
            }
            else if (el.TryGetCurrentPattern(ValuePattern.Pattern, out var vpObj))
            {
                editable = !((ValuePattern)vpObj).Current.IsReadOnly;
                before = Tail(((ValuePattern)vpObj).Current.Value ?? "", 1500); // no caret info: assume end
            }
        });
        task.Wait(TimeSpan.FromMilliseconds(450));

        return new { process, title, before, selected, after, editable, isPassword };
    }

    static string Tail(string s, int n) => s.Length <= n ? s : s[^n..];
    static string Head(string s, int n) => s.Length <= n ? s : s[..n];

    // ---------------------------------------------------------------- microphone holders

    // Windows records microphone use per app under the privacy ConsentStore.
    // An app is using the mic right now when LastUsedTimeStart is set and LastUsedTimeStop is 0.
    static List<string> MicUsers()
    {
        var users = new List<string>();
        const string basePath = @"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
        using var root = Registry.CurrentUser.OpenSubKey(basePath);
        if (root == null) return users;
        foreach (var name in root.GetSubKeyNames())
        {
            if (name == "NonPackaged")
            {
                using var np = root.OpenSubKey(name);
                if (np == null) continue;
                foreach (var exe in np.GetSubKeyNames())
                {
                    using var k = np.OpenSubKey(exe);
                    if (InUse(k)) users.Add(exe.Replace('#', '\\'));
                }
            }
            else
            {
                using var k = root.OpenSubKey(name);
                if (InUse(k)) users.Add(name); // packaged app, e.g. MSTeams_8wekyb3d8bbwe
            }
        }
        return users;
    }

    static bool InUse(RegistryKey? k)
    {
        if (k == null) return false;
        var start = k.GetValue("LastUsedTimeStart");
        var stop = k.GetValue("LastUsedTimeStop");
        return start is long s && s != 0 && stop is long t && t == 0;
    }

    // ---------------------------------------------------------------- window titles

    static List<object> VisibleWindows()
    {
        var list = new List<object>();
        Native.EnumWindows((h, _) =>
        {
            if (!Native.IsWindowVisible(h)) return true;
            var t = Native.WindowTitle(h);
            if (t.Length == 0) return true;
            Native.GetWindowThreadProcessId(h, out uint pid);
            string p = "";
            try { p = Process.GetProcessById((int)pid).ProcessName; } catch { }
            list.Add(new { process = p, title = t });
            return true;
        }, IntPtr.Zero);
        return list;
    }
}

internal static class Native
{
    public const int WH_MOUSE_LL = 14;
    public const int WH_KEYBOARD_LL = 13;
    public const int WM_XBUTTONDOWN = 0x020B;
    public const int WM_XBUTTONUP = 0x020C;
    public const int WM_MBUTTONDOWN = 0x0207;
    public const int WM_MBUTTONUP = 0x0208;
    public const int WM_KEYDOWN = 0x0100;
    public const int WM_SYSKEYDOWN = 0x0104;
    public const uint LLMHF_INJECTED = 0x01;
    public const uint LLKHF_INJECTED = 0x10;
    public const int VK_ESCAPE = 0x1B;
    public const uint WM_TIMER = 0x0113;
    public const ushort VK_RETURN = 0x0D;
    const ushort VK_CONTROL = 0x11;
    const ushort VK_V = 0x56;
    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;

    public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSLLHOOKSTRUCT { public int x, y; public uint mouseData, flags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int ptX, ptY; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public InputUnion U; }

    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }

    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int idHook, HookProc fn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] public static extern IntPtr SetTimer(IntPtr hWnd, IntPtr id, uint ms, IntPtr fn);
    [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string? name);
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
    [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc fn, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);

    public static string WindowTitle(IntPtr h)
    {
        int len = GetWindowTextLength(h);
        if (len <= 0) return "";
        var sb = new StringBuilder(len + 1);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString();
    }

    static INPUT Key(ushort vk, bool up) => new()
    {
        type = INPUT_KEYBOARD,
        U = new InputUnion { ki = new KEYBDINPUT { wVk = vk, dwFlags = up ? KEYEVENTF_KEYUP : 0 } }
    };

    // Returns false when Windows did not accept the keystrokes.
    public static bool SendCtrlV()
    {
        var seq = new List<INPUT>();
        // A held Shift, Alt or Windows key would turn Ctrl+V into a different shortcut.
        foreach (ushort vk in new ushort[] { 0xA0, 0xA1, 0xA4, 0xA5, 0x5B, 0x5C })
            if ((GetAsyncKeyState(vk) & 0x8000) != 0) seq.Add(Key(vk, true));
        seq.AddRange(new[] { Key(VK_CONTROL, false), Key(VK_V, false), Key(VK_V, true), Key(VK_CONTROL, true) });
        return SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf<INPUT>()) == seq.Count;
    }

    public static void SendKey(ushort vk)
    {
        var seq = new[] { Key(vk, false), Key(vk, true) };
        SendInput((uint)seq.Length, seq, Marshal.SizeOf<INPUT>());
    }
}
