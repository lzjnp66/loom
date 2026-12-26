using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Interop;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// On-demand FPS Raw Input (WM_INPUT) + WH_MOUSE_LL capture for rhythm wallpapers declaring input="fps-mouse".
    /// Never modifies system cursors via SetSystemCursor. Always releases cursor on pause, stop, exit, or foreground switch.
    /// </summary>
    internal sealed class RhythmMouseCapture : IDisposable
    {
        private const int WM_INPUT = 0x00FF;
        private const uint RID_INPUT = 0x10000003;
        private const uint RIM_TYPEMOUSE = 0;
        private const uint RIDEV_INPUTSINK = 0x00000100;
        private const uint RIDEV_REMOVE = 0x00000001;
        private const ushort MOUSE_MOVE_ABSOLUTE = 0x0001;

        private const ushort RI_MOUSE_LEFT_BUTTON_DOWN = 0x0001;
        private const ushort RI_MOUSE_LEFT_BUTTON_UP = 0x0002;
        private const ushort RI_MOUSE_RIGHT_BUTTON_DOWN = 0x0004;
        private const ushort RI_MOUSE_RIGHT_BUTTON_UP = 0x0008;

        private const int WM_MOUSEMOVE = 0x0200;
        private const int WM_LBUTTONDOWN = 0x0201;
        private const int WM_LBUTTONUP = 0x0202;
        private const int WM_RBUTTONDOWN = 0x0204;
        private const int WM_RBUTTONUP = 0x0205;
        private const int WM_MBUTTONDOWN = 0x0207;
        private const int WM_MBUTTONUP = 0x0208;
        private const int WM_MOUSEWHEEL = 0x020A;
        private const int WM_MOUSEHWHEEL = 0x020E;

        private const double CoalesceIntervalMs = 3.5;

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWINPUTDEVICE
        {
            public ushort usUsagePage;
            public ushort usUsage;
            public uint dwFlags;
            public IntPtr hwndTarget;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWINPUTHEADER
        {
            public uint dwType;
            public uint dwSize;
            public IntPtr hDevice;
            public IntPtr wParam;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct RAWMOUSE
        {
            [FieldOffset(0)] public ushort usFlags;
            [FieldOffset(4)] public ushort usButtonFlags;
            [FieldOffset(6)] public ushort usButtonData;
            [FieldOffset(8)] public uint ulRawButtons;
            [FieldOffset(12)] public int lLastX;
            [FieldOffset(16)] public int lLastY;
            [FieldOffset(20)] public uint ulExtraInformation;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] pRawInputDevices, uint uiNumDevices, uint cbSize);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint GetRawInputData(IntPtr hRawInput, uint uiCommand, IntPtr pData, ref uint pcbSize, uint cbSizeHeader);

        [DllImport("user32.dll")]
        private static extern bool SetCursorPos(int x, int y);

        [DllImport("user32.dll")]
        private static extern bool ClipCursor(ref RECT lpRect);

        [DllImport("user32.dll")]
        private static extern bool ClipCursor(IntPtr lpRect);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        private readonly Dispatcher _dispatcher;
        private readonly Native.LowLevelMouseProc _mouseProc;
        private readonly Native.WinEventDelegate _fgProc;
        private readonly DispatcherTimer _flushTimer;

        private HwndSource _msgSource;
        private IntPtr _mouseHook = IntPtr.Zero;
        private IntPtr _fgHook = IntPtr.Zero;
        private IntPtr _rawBuf = IntPtr.Zero;
        private int _rawBufSize;
        private bool _rawRegistered;

        private bool _active;
        private bool _paused;
        private bool _fullscreenStage;
        private IntPtr _stageHwnd = IntPtr.Zero;
        private System.Drawing.Rectangle _bounds;
        private POINT _savedCursor;
        private bool _hasSavedCursor;
        private bool _hooksSubscribed;
        private bool _disposed;

        private int _pendingDx;
        private int _pendingDy;
        private int _buttonMask;
        private double _lastFlushMonoMs;

        public event Action<int, int, int, int, double> MouseFrame;
        public event Action<string> EmergencyReleased;

        public RhythmMouseCapture(Dispatcher dispatcher)
        {
            _dispatcher = dispatcher;
            _mouseProc = MouseHookCallback;
            _fgProc = OnForegroundWinEvent;

            _flushTimer = new DispatcherTimer(DispatcherPriority.Send, dispatcher);
            _flushTimer.Interval = TimeSpan.FromMilliseconds(8);
            _flushTimer.Tick += delegate
            {
                if (_active && !_paused && (_pendingDx != 0 || _pendingDy != 0))
                {
                    FlushPending(0, Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency);
                }
            };
        }

        public bool IsActive
        {
            get { return _active; }
        }

        public bool IsPaused
        {
            get { return _paused; }
        }

        public bool Start(bool fullscreenStage, IntPtr stageHwnd, System.Drawing.Rectangle primaryBounds)
        {
            if (_disposed) return false;
            Stop();

            _fullscreenStage = fullscreenStage;
            _stageHwnd = stageHwnd;
            _bounds = primaryBounds;
            if (_bounds.Width <= 0 || _bounds.Height <= 0)
            {
                _bounds = new System.Drawing.Rectangle(0, 0, 1920, 1080);
            }

            _hasSavedCursor = Native.GetCursorPos(out _savedCursor);
            _pendingDx = 0;
            _pendingDy = 0;
            _buttonMask = 0;
            _paused = false;
            _lastFlushMonoMs = 0;

            SubscribeSafetyEvents();

            if (!CreateMessageWindow())
            {
                Log.Write("rhythm-mouse: failed to create raw input message window");
                Stop();
                return false;
            }

            if (!RegisterRawInput())
            {
                Log.Write("rhythm-mouse: RegisterRawInputDevices failed err=" + Marshal.GetLastWin32Error());
                Stop();
                return false;
            }

            _active = true;
            ParkCursorForCapture();

            if (!InstallMouseHook())
            {
                Log.Write("rhythm-mouse: warning - WH_MOUSE_LL install failed err=" + Marshal.GetLastWin32Error());
            }

            InstallForegroundWatch();
            _flushTimer.Start();
            Log.Write("rhythm-mouse: started (fullscreen=" + (_fullscreenStage ? "1" : "0") + ")");
            return true;
        }

        public void SetPaused(bool paused)
        {
            if (!_active || _paused == paused) return;
            _paused = paused;
            _pendingDx = 0;
            _pendingDy = 0;
            _buttonMask = 0;

            if (paused)
            {
                UninstallMouseHook();
                ReleaseClipCursor();
                int cx = _bounds.Left + (_bounds.Width / 2);
                int cy = _bounds.Top + (_bounds.Height / 2);
                SetCursorPos(cx, cy);
                Log.Write("rhythm-mouse: paused (cursor released to center)");
            }
            else
            {
                ParkCursorForCapture();
                InstallMouseHook();
                Log.Write("rhythm-mouse: resumed (cursor locked)");
            }
        }

        public void Stop()
        {
            bool wasActive = _active || _rawRegistered || _mouseHook != IntPtr.Zero || _fgHook != IntPtr.Zero || _msgSource != null;
            _active = false;
            _paused = false;
            _pendingDx = 0;
            _pendingDy = 0;
            _buttonMask = 0;

            try { _flushTimer.Stop(); }
            catch (Exception) { }

            UninstallMouseHook();
            UninstallForegroundWatch();
            UnregisterRawInput();
            ReleaseClipCursor();
            DestroyMessageWindow();

            if (_hasSavedCursor)
            {
                try { SetCursorPos(_savedCursor.X, _savedCursor.Y); }
                catch (Exception) { }
                _hasSavedCursor = false;
            }

            if (wasActive)
            {
                Log.Write("rhythm-mouse: stopped");
            }
        }

        private void SubscribeSafetyEvents()
        {
            if (_hooksSubscribed) return;
            _hooksSubscribed = true;
            AppDomain.CurrentDomain.ProcessExit += OnProcessExit;
            AppDomain.CurrentDomain.UnhandledException += OnUnhandledException;
        }

        private void UnsubscribeSafetyEvents()
        {
            if (!_hooksSubscribed) return;
            _hooksSubscribed = false;
            AppDomain.CurrentDomain.ProcessExit -= OnProcessExit;
            AppDomain.CurrentDomain.UnhandledException -= OnUnhandledException;
        }

        private void OnProcessExit(object sender, EventArgs e)
        {
            Stop();
        }

        private void OnUnhandledException(object sender, UnhandledExceptionEventArgs e)
        {
            Stop();
        }

        private bool CreateMessageWindow()
        {
            try
            {
                HwndSourceParameters p = new HwndSourceParameters("LoomRhythmRawInput");
                p.WindowStyle = Native.WS_POPUP;
                p.ExtendedWindowStyle = Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE;
                p.PositionX = 0;
                p.PositionY = 0;
                p.Width = 0;
                p.Height = 0;
                _msgSource = new HwndSource(p);
                _msgSource.AddHook(WndProc);
                return _msgSource.Handle != IntPtr.Zero;
            }
            catch (Exception ex)
            {
                Log.Write("rhythm-mouse: HwndSource error " + ex.Message);
                return false;
            }
        }

        private void DestroyMessageWindow()
        {
            if (_msgSource == null) return;
            try
            {
                _msgSource.RemoveHook(WndProc);
                _msgSource.Dispose();
            }
            catch (Exception) { }
            _msgSource = null;
        }

        private bool RegisterRawInput()
        {
            if (_msgSource == null || _msgSource.Handle == IntPtr.Zero) return false;
            RAWINPUTDEVICE[] devices = new RAWINPUTDEVICE[1];
            devices[0].usUsagePage = 0x01;
            devices[0].usUsage = 0x02;
            devices[0].dwFlags = RIDEV_INPUTSINK;
            devices[0].hwndTarget = _msgSource.Handle;
            _rawRegistered = RegisterRawInputDevices(devices, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
            return _rawRegistered;
        }

        private void UnregisterRawInput()
        {
            if (!_rawRegistered) return;
            _rawRegistered = false;
            try
            {
                RAWINPUTDEVICE[] devices = new RAWINPUTDEVICE[1];
                devices[0].usUsagePage = 0x01;
                devices[0].usUsage = 0x02;
                devices[0].dwFlags = RIDEV_REMOVE;
                devices[0].hwndTarget = IntPtr.Zero;
                RegisterRawInputDevices(devices, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
            }
            catch (Exception) { }
        }

        private bool InstallMouseHook()
        {
            UninstallMouseHook();
            IntPtr hMod = Native.GetModuleHandle(null);
            _mouseHook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, _mouseProc, hMod, 0);
            return _mouseHook != IntPtr.Zero;
        }

        private void UninstallMouseHook()
        {
            if (_mouseHook == IntPtr.Zero) return;
            try { Native.UnhookWindowsHookEx(_mouseHook); }
            catch (Exception) { }
            _mouseHook = IntPtr.Zero;
        }

        private void InstallForegroundWatch()
        {
            UninstallForegroundWatch();
            try
            {
                _fgHook = Native.SetWinEventHook(
                    Native.EVENT_SYSTEM_FOREGROUND,
                    Native.EVENT_SYSTEM_FOREGROUND,
                    IntPtr.Zero,
                    _fgProc,
                    0,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
            }
            catch (Exception ex)
            {
                Log.Write("rhythm-mouse: SetWinEventHook error " + ex.Message);
            }
        }

        private void UninstallForegroundWatch()
        {
            if (_fgHook == IntPtr.Zero) return;
            try { Native.UnhookWinEvent(_fgHook); }
            catch (Exception) { }
            _fgHook = IntPtr.Zero;
        }

        private void ParkCursorForCapture()
        {
            try
            {
                if (_fullscreenStage)
                {
                    RECT clip = new RECT();
                    clip.Left = _bounds.Left;
                    clip.Top = _bounds.Top;
                    clip.Right = _bounds.Right;
                    clip.Bottom = _bounds.Bottom;
                    ClipCursor(ref clip);
                    SetCursorPos(_bounds.Left + (_bounds.Width / 2), _bounds.Top + (_bounds.Height / 2));
                }
                else
                {
                    ReleaseClipCursor();
                    SetCursorPos(_bounds.Right - 1, _bounds.Bottom - 1);
                }
            }
            catch (Exception) { }
        }

        private static void ReleaseClipCursor()
        {
            try { ClipCursor(IntPtr.Zero); }
            catch (Exception) { }
        }

        private IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && _active && !_paused)
            {
                int msg = wParam.ToInt32();
                if (msg == WM_MOUSEMOVE
                    || msg == WM_LBUTTONDOWN
                    || msg == WM_LBUTTONUP
                    || msg == WM_RBUTTONDOWN
                    || msg == WM_RBUTTONUP
                    || msg == WM_MBUTTONDOWN
                    || msg == WM_MBUTTONUP
                    || msg == WM_MOUSEWHEEL
                    || msg == WM_MOUSEHWHEEL)
                {
                    return (IntPtr)1;
                }
            }
            return Native.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
        }

        private void OnForegroundWinEvent(IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
            int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            if (!_active || _paused || hwnd == IntPtr.Zero) return;
            if (hwnd == _stageHwnd) return;

            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            if (pid == Native.GetCurrentProcessId()) return;

            string cls = GetWindowClass(hwnd);
            if (cls == "Progman" || cls == "WorkerW") return;

            TriggerEmergencyRelease("foreground-changed");
        }

        private static string GetWindowClass(IntPtr hwnd)
        {
            try
            {
                StringBuilder sb = new StringBuilder(128);
                int len = GetClassNameW(hwnd, sb, sb.Capacity);
                return len > 0 ? sb.ToString() : "";
            }
            catch (Exception)
            {
                return "";
            }
        }

        private void TriggerEmergencyRelease(string reason)
        {
            if (_dispatcher != null)
            {
                _dispatcher.BeginInvoke(DispatcherPriority.Send, (Action)delegate
                {
                    if (!_active) return;
                    Action<string> handler = EmergencyReleased;
                    if (handler != null) handler(reason);
                });
            }
        }

        private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == WM_INPUT && _active && !_paused)
            {
                HandleRawInput(lParam);
            }
            return IntPtr.Zero;
        }

        private void HandleRawInput(IntPtr hRawInput)
        {
            uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
            uint size = 0;
            if (GetRawInputData(hRawInput, RID_INPUT, IntPtr.Zero, ref size, headerSize) != 0 || size < headerSize + 24)
            {
                return;
            }

            if (_rawBuf == IntPtr.Zero || _rawBufSize < (int)size)
            {
                if (_rawBuf != IntPtr.Zero) Marshal.FreeHGlobal(_rawBuf);
                int allocSize = (int)Math.Max(size, 128u);
                _rawBuf = Marshal.AllocHGlobal(allocSize);
                _rawBufSize = allocSize;
            }

            uint copied = GetRawInputData(hRawInput, RID_INPUT, _rawBuf, ref size, headerSize);
            if (copied == uint.MaxValue || copied < headerSize + 24) return;

            RAWINPUTHEADER header = (RAWINPUTHEADER)Marshal.PtrToStructure(_rawBuf, typeof(RAWINPUTHEADER));
            if (header.dwType != RIM_TYPEMOUSE) return;

            IntPtr mousePtr = new IntPtr(_rawBuf.ToInt64() + headerSize);
            RAWMOUSE mouse = (RAWMOUSE)Marshal.PtrToStructure(mousePtr, typeof(RAWMOUSE));
            if ((mouse.usFlags & MOUSE_MOVE_ABSOLUTE) != 0) return;

            _pendingDx += mouse.lLastX;
            _pendingDy += mouse.lLastY;

            int edge = 0;
            ushort bf = mouse.usButtonFlags;
            if ((bf & RI_MOUSE_LEFT_BUTTON_DOWN) != 0)
            {
                _buttonMask |= 1;
                edge |= 1;
            }
            if ((bf & RI_MOUSE_LEFT_BUTTON_UP) != 0)
            {
                _buttonMask &= ~1;
                edge |= 2;
            }
            if ((bf & RI_MOUSE_RIGHT_BUTTON_DOWN) != 0)
            {
                _buttonMask |= 2;
                edge |= 4;
            }
            if ((bf & RI_MOUSE_RIGHT_BUTTON_UP) != 0)
            {
                _buttonMask &= ~2;
                edge |= 8;
            }

            double nowMonoMs = Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;
            if (edge != 0)
            {
                // Flush accumulated movement immediately on click edges for zero-latency shot registration.
                FlushPending(edge, nowMonoMs);
                return;
            }

            if ((_pendingDx != 0 || _pendingDy != 0) && (nowMonoMs - _lastFlushMonoMs >= CoalesceIntervalMs))
            {
                FlushPending(0, nowMonoMs);
            }
        }

        private void FlushPending(int edge, double nowMonoMs)
        {
            int dx = _pendingDx;
            int dy = _pendingDy;
            _pendingDx = 0;
            _pendingDy = 0;
            _lastFlushMonoMs = nowMonoMs;

            Action<int, int, int, int, double> handler = MouseFrame;
            if (handler != null)
            {
                handler(dx, dy, _buttonMask, edge, nowMonoMs);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            Stop();
            UnsubscribeSafetyEvents();
            if (_rawBuf != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(_rawBuf);
                _rawBuf = IntPtr.Zero;
                _rawBufSize = 0;
            }
        }
    }
}
