using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// §3.7 按需低级键盘钩子（WH_KEYBOARD_LL）。
    /// 仅在进入音游游玩态时挂载，退出游玩态 / 全屏暂停 / 进程退出时立即卸载。
    /// </summary>
    internal sealed class RhythmInputHook : IDisposable
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;

        private const int VK_TAB = 0x09;
        private const int VK_ESCAPE = 0x1B;
        private const int VK_CONTROL = 0x11;
        private const int VK_MENU = 0x12;
        private const int VK_LWIN = 0x5B;
        private const int VK_RWIN = 0x5C;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        private readonly Dispatcher _dispatcher;
        private readonly LowLevelKeyboardProc _proc;
        private IntPtr _hook = IntPtr.Zero;
        private uint[] _laneVks = new uint[0];
        private string[] _laneKeys = new string[0];
        private bool[] _pressed = new bool[0];
        private bool _fpsMode;
        private bool _tabDown;
        private bool _disposed;

        public event Action<int, uint, string, bool, double> KeyEdge;
        public event Action EscapePressed;
        public event Action TabPressed;

        public RhythmInputHook(Dispatcher dispatcher)
        {
            _dispatcher = dispatcher;
            _proc = HookCallback;
            AppDomain.CurrentDomain.ProcessExit += OnProcessExit;
        }

        public bool IsInstalled
        {
            get { return _hook != IntPtr.Zero; }
        }

        private void OnProcessExit(object sender, EventArgs e)
        {
            Uninstall();
        }

        public bool Install(uint[] laneVks, string[] laneKeys)
        {
            if (_disposed) return false;
            Uninstall();
            if (laneVks == null || laneVks.Length == 0) return false;

            _fpsMode = false;
            _tabDown = false;
            _laneVks = (uint[])laneVks.Clone();
            _laneKeys = laneKeys != null && laneKeys.Length == _laneVks.Length
                ? (string[])laneKeys.Clone()
                : new string[_laneVks.Length];
            for (int i = 0; i < _laneKeys.Length; i++)
            {
                if (string.IsNullOrEmpty(_laneKeys[i]))
                    _laneKeys[i] = ((char)_laneVks[i]).ToString();
            }
            _pressed = new bool[_laneVks.Length];

            IntPtr hMod = Native.GetModuleHandle(null);
            _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _proc, hMod, 0);
            if (_hook == IntPtr.Zero)
            {
                Log.Write("rhythm: SetWindowsHookEx(WH_KEYBOARD_LL) failed err=" + Marshal.GetLastWin32Error());
                return false;
            }
            Log.Write("rhythm: WH_KEYBOARD_LL installed (" + string.Join(",", _laneKeys) + ")");
            return true;
        }

        public bool InstallFpsMode()
        {
            if (_disposed) return false;
            Uninstall();
            _fpsMode = true;
            _tabDown = false;
            _laneVks = new uint[0];
            _laneKeys = new string[0];
            _pressed = new bool[0];

            IntPtr hMod = Native.GetModuleHandle(null);
            _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _proc, hMod, 0);
            if (_hook == IntPtr.Zero)
            {
                Log.Write("rhythm: SetWindowsHookEx(WH_KEYBOARD_LL fps) failed err=" + Marshal.GetLastWin32Error());
                return false;
            }
            Log.Write("rhythm: WH_KEYBOARD_LL installed (fps-mouse)");
            return true;
        }

        public void Uninstall()
        {
            if (_hook != IntPtr.Zero)
            {
                try { UnhookWindowsHookEx(_hook); }
                catch (Exception) { }
                _hook = IntPtr.Zero;
                Log.Write("rhythm: WH_KEYBOARD_LL uninstalled");
            }
            _fpsMode = false;
            _tabDown = false;
            if (_pressed != null)
            {
                for (int i = 0; i < _pressed.Length; i++) _pressed[i] = false;
            }
        }

        private static bool IsModifierDown()
        {
            return (Native.GetAsyncKeyState(VK_MENU) & 0x8000) != 0
                || (Native.GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0
                || (Native.GetAsyncKeyState(VK_LWIN) & 0x8000) != 0
                || (Native.GetAsyncKeyState(VK_RWIN) & 0x8000) != 0;
        }

        private IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode < 0 || _hook == IntPtr.Zero)
                return CallNextHookEx(_hook, nCode, wParam, lParam);

            int msg = wParam.ToInt32();
            bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
            bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);
            if (!isDown && !isUp)
                return CallNextHookEx(_hook, nCode, wParam, lParam);

            KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            uint vk = info.vkCode;

            if (_fpsMode)
            {
                if (vk == VK_LWIN || vk == VK_RWIN)
                {
                    if (isDown && _dispatcher != null)
                    {
                        Action escWin = EscapePressed;
                        if (escWin != null) _dispatcher.BeginInvoke(DispatcherPriority.Send, escWin);
                    }
                    return CallNextHookEx(_hook, nCode, wParam, lParam);
                }
                if (vk == VK_TAB)
                {
                    bool altDown = (Native.GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
                    if (altDown)
                    {
                        if (isDown && _dispatcher != null)
                        {
                            Action escAlt = EscapePressed;
                            if (escAlt != null) _dispatcher.BeginInvoke(DispatcherPriority.Send, escAlt);
                        }
                        return CallNextHookEx(_hook, nCode, wParam, lParam);
                    }
                    if (!IsModifierDown())
                    {
                        if (isDown)
                        {
                            if (!_tabDown)
                            {
                                _tabDown = true;
                                if (_dispatcher != null)
                                {
                                    Action tab = TabPressed;
                                    if (tab != null) _dispatcher.BeginInvoke(DispatcherPriority.Send, tab);
                                }
                            }
                            return (IntPtr)1;
                        }
                        _tabDown = false;
                        return (IntPtr)1;
                    }
                    return CallNextHookEx(_hook, nCode, wParam, lParam);
                }
                if (vk == VK_ESCAPE)
                {
                    if (isDown && _dispatcher != null)
                    {
                        Action escFps = EscapePressed;
                        if (escFps != null) _dispatcher.BeginInvoke(DispatcherPriority.Send, escFps);
                    }
                    return (IntPtr)1;
                }
                return CallNextHookEx(_hook, nCode, wParam, lParam);
            }

            if (IsModifierDown())
                return CallNextHookEx(_hook, nCode, wParam, lParam);

            if (vk == VK_ESCAPE)
            {
                if (isDown && _dispatcher != null)
                {
                    Action esc = EscapePressed;
                    if (esc != null) _dispatcher.BeginInvoke(DispatcherPriority.Send, esc);
                }
                return (IntPtr)1;
            }

            uint[] vks = _laneVks;
            for (int i = 0; i < vks.Length; i++)
            {
                if (vks[i] != vk) continue;
                if (isDown)
                {
                    if (_pressed[i]) return (IntPtr)1; // 过滤长按系统连发
                    _pressed[i] = true;
                }
                else
                {
                    if (!_pressed[i]) return (IntPtr)1;
                    _pressed[i] = false;
                }

                double monoMs = Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;
                int lane = i;
                string keyLabel = _laneKeys[i];
                bool down = isDown;
                if (_dispatcher != null)
                {
                    _dispatcher.BeginInvoke(DispatcherPriority.Send, (Action)delegate
                    {
                        Action<int, uint, string, bool, double> handler = KeyEdge;
                        if (handler != null) handler(lane, vk, keyLabel, down, monoMs);
                    });
                }
                return (IntPtr)1;
            }

            return CallNextHookEx(_hook, nCode, wParam, lParam);
        }

        public static void ParseKeyBindings(string spec, int lanes, out uint[] vks, out string[] labels)
        {
            if (lanes < 1) lanes = 1;
            if (lanes > 8) lanes = 8;

            string[] defaults = new string[] { "D", "F", "J", "K", "A", "S", "L", ";" };
            List<uint> vkList = new List<uint>();
            List<string> labelList = new List<string>();

            if (!string.IsNullOrEmpty(spec))
            {
                string[] parts = spec.Split(new char[] { ',', ' ', '|' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < parts.Length && vkList.Count < lanes; i++)
                {
                    uint vk;
                    string lbl;
                    if (TryParseKey(parts[i], out vk, out lbl) && !vkList.Contains(vk))
                    {
                        vkList.Add(vk);
                        labelList.Add(lbl);
                    }
                }
            }

            for (int i = 0; vkList.Count < lanes && i < defaults.Length; i++)
            {
                uint vk;
                string lbl;
                if (TryParseKey(defaults[i], out vk, out lbl) && !vkList.Contains(vk))
                {
                    vkList.Add(vk);
                    labelList.Add(lbl);
                }
            }

            vks = vkList.ToArray();
            labels = labelList.ToArray();
        }

        private static bool TryParseKey(string token, out uint vk, out string label)
        {
            vk = 0;
            label = "";
            string t = (token ?? "").Trim().ToUpperInvariant();
            if (t.Length == 0) return false;
            if (t.Length == 1)
            {
                char ch = t[0];
                if (ch >= 'A' && ch <= 'Z') { vk = (uint)ch; label = t; return true; }
                if (ch >= '0' && ch <= '9') { vk = (uint)ch; label = t; return true; }
                if (ch == ';') { vk = 0xBA; label = ";"; return true; }
            }
            if (t == "SPACE") { vk = 0x20; label = "SPACE"; return true; }
            if (t == "LEFT") { vk = 0x25; label = "LEFT"; return true; }
            if (t == "UP") { vk = 0x26; label = "UP"; return true; }
            if (t == "RIGHT") { vk = 0x27; label = "RIGHT"; return true; }
            if (t == "DOWN") { vk = 0x28; label = "DOWN"; return true; }
            return false;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            AppDomain.CurrentDomain.ProcessExit -= OnProcessExit;
            Uninstall();
        }
    }
}
