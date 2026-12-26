using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace PenguinWall
{
    /// <summary>
    /// §3.7 P2 紧凑型透明 Topmost 企鹅桌宠悬浮窗：
    /// 动态命中区 WS_EX_TRANSPARENT 穿透 + 拖拽轻抛重力 + 任务栏吸附 + 自由游走。
    /// </summary>
    internal sealed class DesktopPetWindow : Window, IDisposable
    {
        private readonly string _petDir;
        private readonly WidgetWebView2 _view;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly string _hostTag;
        private readonly Random _rng = new Random();

        private PetSkinManifest _skin;
        private int _scale = 100;
        private bool _motion = true;
        private bool _clickThroughLocked;
        private bool _webViewSuspend = true;
        private string _accentHex = "#5CE1E6";

        private bool _initialising;
        private bool _ready;
        private bool _pageReady;
        private bool _hostVisible = true;
        private bool _suspended;
        private bool _disposed;
        private int _suspendGen;

        private IntPtr _chromeHost;
        private DispatcherTimer _hostPatchTimer;
        private int _hostPatchAttempts;

        private DispatcherTimer _hitTestTimer;
        private DispatcherTimer _gazeTimer;
        private DispatcherTimer _physicsTimer;
        private DispatcherTimer _wanderTimer;
        private bool _clickThroughApplied = true;
        private double _dpiScaleX = 1.0;
        private double _dpiScaleY = 1.0;

        private Rect _hitBox = new Rect(46, 98, 148, 168);
        private Rect _bubbleRect = Rect.Empty;
        private bool _bubbleVisible;

        private readonly PetPhysicsState _physics = new PetPhysicsState();
        private DateTime _lastPhysicsUtc = DateTime.MinValue;
        private bool _walking;
        private double _walkTargetX;
        private int _walkFacing = 1;
        private bool _rhythmEdgeActive;
        private string _currentPose = "idle";
        private bool _musicPlaying;

        private bool _dragging;
        private bool _aiChatEnabled = true;
        private bool _gazeEnabled = true;
        private bool _lipSyncEnabled = true;
        private double _lastGazeX = 99.0;
        private double _lastGazeY = 99.0;
        private bool _chatInputOpen;
        private POINT _dragStartCursorPx;
        private POINT _dragPrevCursorPx;
        private DateTime _dragPrevUtc = DateTime.MinValue;
        private double _dragStartLeft;
        private double _dragStartTop;
        private double _dragScaleX = 1.0;
        private double _dragScaleY = 1.0;
        private double _dragVelX;
        private double _dragVelY;

        public event Action<double, double> PositionCommitted;
        public event Action<bool> ClickThroughToggleRequested;
        public event Action ResetPositionRequested;
        public event Action ReloadRequested;
        public event Action OpenPanelRequested;
        public event Action DisablePetRequested;
        public event Action PatRequested;
        public event Action FeedRequested;
        public event Action<string> ChatRequested;

        public DesktopPetWindow(
            string petDir,
            PetSkinManifest skin,
            DesktopPetState savedState,
            int scale,
            bool clickThroughLocked,
            bool motion,
            bool webViewSuspend,
            string accentHex)
        {
            _petDir = petDir;
            _skin = skin;
            _scale = DesktopPetPolicy.ClampScale(scale);
            _clickThroughLocked = clickThroughLocked;
            _motion = motion;
            _webViewSuspend = webViewSuspend;
            _accentHex = string.IsNullOrEmpty(accentHex) ? "#5CE1E6" : accentHex;
            _hostTag = "LoomPetHost-" + Guid.NewGuid().ToString("N").Substring(0, 6);

            Title = "LoomPet";
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = false;
            Topmost = true;
            AllowDrop = false;
            WindowStartupLocation = WindowStartupLocation.Manual;

            ApplyWindowSize();
            ApplyInitialPosition(savedState);

            _view = new WidgetWebView2();
            _view.DefaultBackgroundColor = System.Drawing.Color.Transparent;
            _view.Focusable = false;
            Grid root = new Grid();
            root.Background = Brushes.Transparent;
            root.Children.Add(_view);
            Content = root;
            AiUiTunerBridge.AiUiTunerWpfBridge.Attach(this); // [AI-UI-TUNER-TEMP]

            _hitTestTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _hitTestTimer.Interval = TimeSpan.FromMilliseconds(50);
            _hitTestTimer.Tick += delegate { UpdateDynamicClickThrough(); };

            _gazeTimer = new DispatcherTimer(DispatcherPriority.Render, Dispatcher);
            _gazeTimer.Interval = TimeSpan.FromMilliseconds(16);
            _gazeTimer.Tick += delegate { UpdateGazeTracking(); };

            _physicsTimer = new DispatcherTimer(DispatcherPriority.Render, Dispatcher);
            _physicsTimer.Interval = TimeSpan.FromMilliseconds(16);
            _physicsTimer.Tick += delegate { StepMotionTick(); };

            _wanderTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _wanderTimer.Interval = TimeSpan.FromSeconds(5.5);
            _wanderTimer.Tick += delegate { MaybeStartWander(); };

            SourceInitialized += OnSourceInitialized;
            SizeChanged += delegate
            {
                RefreshDpiScale();
                if (_hostVisible && _ready) ScheduleHostPatch();
            };
            LocationChanged += delegate
            {
                if (!_hostVisible || !_ready) return;
                if (_dragging || _walking || _physics.Active) ScheduleHostPatchDebounced();
                else ScheduleHostPatch();
            };
            Deactivated += delegate { if (_chatInputOpen) SetChatInputMode(false, true); };
            Loaded += delegate { Initialise(); };
        }

        public bool IsClickThroughApplied
        {
            get { return _clickThroughApplied; }
        }

        public bool WebViewSuspend
        {
            get { return _webViewSuspend; }
            set { _webViewSuspend = value; }
        }

        private void ApplyWindowSize()
        {
            double factor = _scale / 100.0;
            Width = Math.Max(DesktopPetPolicy.MinWidth, Math.Round(DesktopPetPolicy.DefaultWidth * factor));
            Height = Math.Max(DesktopPetPolicy.MinHeight, Math.Round(DesktopPetPolicy.DefaultHeight * factor));
            _physics.Width = Width;
            _physics.Height = Height;
            if (_skin != null)
            {
                _hitBox = new Rect(
                    _skin.HitBox.X * factor,
                    _skin.HitBox.Y * factor,
                    _skin.HitBox.Width * factor,
                    _skin.HitBox.Height * factor);
            }
            else
            {
                _hitBox = new Rect(46 * factor, 98 * factor, 148 * factor, 168 * factor);
            }
        }

        private void ApplyInitialPosition(DesktopPetState state)
        {
            Rect wa = SystemParameters.WorkArea;
            Point pt;
            if (state != null && state.HasPosition)
            {
                Rect screenWa = DesktopPetPolicy.ResolveWorkAreaDip(state.X + Width * 0.5, state.Y + Height * 0.5, 1.0, 1.0);
                pt = DesktopPetPolicy.ClampToWorkArea(state.X, state.Y, Width, Height, screenWa);
            }
            else
            {
                pt = DesktopPetPolicy.ComputeDefaultTaskbarPosition(Width, Height, wa);
            }
            Left = pt.X;
            Top = pt.Y;
            _physics.X = pt.X;
            _physics.Y = pt.Y;
            _physics.Grounded = Math.Abs(pt.Y - (wa.Bottom - Height)) <= 8.0;
        }

        public void ResetToTaskbar()
        {
            if (_disposed) return;
            StopAllMotion();
            double sx, sy;
            ReadDpiScale(out sx, out sy);
            Rect wa = DesktopPetPolicy.ResolveWorkAreaDip(Left + Width * 0.5, Top + Height * 0.5, sx, sy);
            Point pt = DesktopPetPolicy.ComputeDefaultTaskbarPosition(Width, Height, wa);
            Left = pt.X;
            Top = pt.Y;
            _physics.X = pt.X;
            _physics.Y = pt.Y;
            _physics.Vx = 0;
            _physics.Vy = 0;
            _physics.Grounded = true;
            if (PositionCommitted != null) PositionCommitted(Left, Top);
        }

        public void SetScale(int scale)
        {
            int next = DesktopPetPolicy.ClampScale(scale);
            if (_scale == next) return;
            double oldBottom = Top + Height;
            _scale = next;
            ApplyWindowSize();
            double sx, sy;
            ReadDpiScale(out sx, out sy);
            Rect wa = DesktopPetPolicy.ResolveWorkAreaDip(Left + Width * 0.5, Top + Height * 0.5, sx, sy);
            Point clamped = DesktopPetPolicy.ClampToWorkArea(Left, oldBottom - Height, Width, Height, wa);
            Left = clamped.X;
            Top = clamped.Y;
            _physics.X = Left;
            _physics.Y = Top;
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void SetSkin(PetSkinManifest skin)
        {
            _skin = skin;
            _lastGazeX = 99.0;
            _lastGazeY = 99.0;
            ApplyWindowSize();
            SyncAuxTimers();
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        private bool ShouldTrackGaze()
        {
            return _gazeEnabled && _motion && _skin != null
                && (string.Equals(_skin.Renderer, "live2d", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(_skin.Renderer, "openrig", StringComparison.OrdinalIgnoreCase));
        }

        public void SetGazeEnabled(bool enabled)
        {
            if (_gazeEnabled == enabled) return;
            _gazeEnabled = enabled;
            _lastGazeX = 99.0;
            _lastGazeY = 99.0;
            SyncAuxTimers();
            if (!enabled && _pageReady && _hostVisible && !_suspended)
            {
                Dictionary<string, object> gMsg = new Dictionary<string, object>();
                gMsg["type"] = "petGaze";
                gMsg["x"] = 0.0;
                gMsg["y"] = 0.0;
                Post(gMsg);
            }
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void SetLipSyncEnabled(bool enabled)
        {
            if (_lipSyncEnabled == enabled) return;
            _lipSyncEnabled = enabled;
            if (!enabled && _pageReady && _hostVisible && !_suspended)
            {
                Dictionary<string, object> lMsg = new Dictionary<string, object>();
                lMsg["type"] = "petLipSync";
                lMsg["level"] = 0.0;
                lMsg["speaking"] = false;
                Post(lMsg);
            }
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void PushLipSync(double level, bool speaking)
        {
            if (!_lipSyncEnabled || !_pageReady || !_hostVisible || _suspended) return;
            double clamped = level;
            if (clamped < 0.0) clamped = 0.0;
            else if (clamped > 1.0) clamped = 1.0;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petLipSync";
            msg["level"] = Math.Round(clamped, 3);
            msg["speaking"] = speaking;
            Post(msg);
        }

        public void SetClickThroughLocked(bool locked)
        {
            if (_clickThroughLocked == locked) return;
            _clickThroughLocked = locked;
            if (locked)
            {
                if (_chatInputOpen) SetChatInputMode(false, true);
                ApplyClickThroughBit(true);
            }
            SyncAuxTimers();
        }

        public void SetAiChatEnabled(bool enabled)
        {
            _aiChatEnabled = enabled;
            if (!enabled && _chatInputOpen) SetChatInputMode(false, true);
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void SetChatInputMode(bool open, bool notifyPage)
        {
            if (_disposed) return;
            if (open && (!_aiChatEnabled || _clickThroughLocked || !_hostVisible || _suspended))
            {
                open = false;
            }
            _chatInputOpen = open;

            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd != IntPtr.Zero)
            {
                int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                int want = open
                    ? (ex & ~Native.WS_EX_NOACTIVATE & ~Native.WS_EX_TRANSPARENT)
                    : (ex | Native.WS_EX_NOACTIVATE);
                if (want != ex) Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, want);
                _clickThroughApplied = (Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) != 0;
            }

            if (_view != null) _view.Focusable = open;
            if (open)
            {
                try
                {
                    Activate();
                    if (_view != null) _view.Focus();
                }
                catch (Exception) { }
            }
            else if (notifyPage && _pageReady && !_suspended)
            {
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "petChatBlur";
                Post(msg);
            }
        }

        public void OpenChatInput()
        {
            if (_disposed || !_aiChatEnabled || _clickThroughLocked || !_pageReady || !_hostVisible || _suspended) return;
            SetChatInputMode(true, false);
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petOpenChat";
            Post(msg);
        }

        public void PushChatReply(bool ok, string reply, bool busy)
        {
            if (!busy && _chatInputOpen) SetChatInputMode(false, false);
            if (!_pageReady || !_hostVisible || _suspended) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petChatReply";
            msg["ok"] = ok;
            msg["reply"] = reply ?? "";
            msg["busy"] = busy;
            Post(msg);
        }

        public void PushTheme(string accentHex, bool motion)
        {
            _accentHex = string.IsNullOrEmpty(accentHex) ? "#5CE1E6" : accentHex;
            _motion = motion;
            if (!motion)
            {
                _walking = false;
                if (!_physics.Active) _physicsTimer.Stop();
            }
            SyncAuxTimers();
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void PushMusicState(bool playing, string title)
        {
            _musicPlaying = playing;
            if (!_rhythmEdgeActive && !_dragging && _currentPose != "happy")
            {
                _currentPose = playing ? "listen" : "idle";
            }
            if (!_pageReady || !_hostVisible || _suspended) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petMusic";
            msg["playing"] = playing;
            msg["title"] = title ?? "";
            Post(msg);
        }

        public void PushMusicTick(bool playing, double energy, double beat)
        {
            _musicPlaying = playing;
            if (!_pageReady || !_hostVisible || _suspended) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petTick";
            msg["playing"] = playing;
            msg["energy"] = Math.Round(energy, 3);
            msg["beat"] = Math.Round(beat, 3);
            Post(msg);
        }

        public void PushRhythmEvent(bool active, string stateName, string bubble, string particle, int holdMs)
        {
            if (stateName != null && stateName.Length > 0) _currentPose = stateName;
            if (!_pageReady || !_hostVisible || _suspended) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petRhythm";
            msg["active"] = active;
            if (!string.IsNullOrEmpty(stateName)) msg["state"] = stateName;
            if (!string.IsNullOrEmpty(bubble)) msg["bubble"] = bubble;
            if (!string.IsNullOrEmpty(particle)) msg["particle"] = particle;
            if (holdMs > 0) msg["holdMs"] = holdMs;
            Post(msg);
        }

        public void PushBubble(string text, string stateName, string particle, int holdMs, int durationMs)
        {
            if (!_pageReady || !_hostVisible || _suspended) return;
            if (!string.IsNullOrEmpty(stateName))
            {
                Dictionary<string, object> stMsg = new Dictionary<string, object>();
                stMsg["type"] = "petState";
                stMsg["state"] = stateName;
                stMsg["holdMs"] = holdMs;
                if (!string.IsNullOrEmpty(particle)) stMsg["particle"] = particle;
                Post(stMsg);
            }
            if (!string.IsNullOrEmpty(text))
            {
                Dictionary<string, object> bMsg = new Dictionary<string, object>();
                bMsg["type"] = "petBubble";
                bMsg["text"] = text;
                bMsg["durationMs"] = durationMs > 0 ? durationMs : 4000;
                if (!string.IsNullOrEmpty(particle) && string.IsNullOrEmpty(stateName)) bMsg["particle"] = particle;
                Post(bMsg);
            }
        }

        public void MoveToRhythmEdge(bool active)
        {
            _rhythmEdgeActive = active;
            if (!active)
            {
                _currentPose = _musicPlaying ? "listen" : "idle";
                SyncAuxTimers();
                return;
            }
            double sx, sy;
            ReadDpiScale(out sx, out sy);
            Rect wa = DesktopPetPolicy.ResolveWorkAreaDip(Left + Width * 0.5, Top + Height * 0.5, sx, sy);
            double midX = wa.Left + wa.Width * 0.5;
            double curMid = Left + Width * 0.5;
            double edgeX = curMid < midX ? (wa.Left + 16.0) : Math.Max(wa.Left + 16.0, wa.Right - Width - 16.0);
            _walkTargetX = edgeX;
            _walkFacing = edgeX >= Left ? 1 : -1;
            _walking = Math.Abs(edgeX - Left) > 6.0;
            if (_walking)
            {
                _lastPhysicsUtc = DateTime.UtcNow;
                _physicsTimer.Start();
            }
        }

        public void Reload()
        {
            if (_disposed) return;
            if (_ready) Navigate();
        }

        public void SetHostVisible(bool visible, string reason)
        {
            if (_disposed || _hostVisible == visible) return;
            _hostVisible = visible;
            _suspendGen++;
            int gen = _suspendGen;

            if (!visible)
            {
                _hitTestTimer.Stop();
                _gazeTimer.Stop();
                _physicsTimer.Stop();
                _wanderTimer.Stop();
                if (_pageReady && !_suspended)
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "petVisibility";
                    msg["visible"] = false;
                    msg["suspended"] = true;
                    msg["reason"] = reason ?? "hidden";
                    Post(msg);
                }
                Hide();
                if (_webViewSuspend && _ready) ScheduleSuspendAsync(gen);
            }
            else
            {
                ResumeIfSuspended();
                Show();
                Topmost = true;
                ScheduleHostPatch();
                SyncAuxTimers();
                if (_pageReady)
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "petVisibility";
                    msg["visible"] = true;
                    msg["suspended"] = false;
                    msg["reason"] = reason ?? "visible";
                    Post(msg);
                    PushInitSnapshot();
                }
            }
        }

        private async void ScheduleSuspendAsync(int gen)
        {
            try
            {
                await Task.Delay(400);
                if (_disposed || _hostVisible || gen != _suspendGen || !_webViewSuspend) return;
                CoreWebView2 core = _view != null ? _view.CoreWebView2 : null;
                if (core == null) return;
                bool ok = false;
                try
                {
                    core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low;
                    ok = await core.TrySuspendAsync();
                }
                catch (Exception ex)
                {
                    Log.Write("pet: suspend failed: " + ex.Message);
                }
                if (_disposed || _hostVisible || gen != _suspendGen)
                {
                    if (ok) ResumeIfSuspended();
                    return;
                }
                _suspended = ok;
                Log.Write("pet: suspended ok=" + ok);
            }
            catch (Exception) { }
        }

        private void ResumeIfSuspended()
        {
            if (_view == null) return;
            CoreWebView2 core = null;
            try { core = _view.CoreWebView2; }
            catch (Exception) { }
            bool wasSuspended = _suspended || (core != null && core.IsSuspended);
            _suspended = false;
            if (core != null && wasSuspended)
            {
                try { core.Resume(); }
                catch (Exception ex) { Log.Write("pet: resume failed: " + ex.Message); }
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                catch (Exception) { }
            }
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            HwndSource source = PresentationSource.FromVisual(this) as HwndSource;
            if (source != null) source.AddHook(WndProc);

            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd != IntPtr.Zero)
            {
                int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                int want = ex | Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE | Native.WS_EX_TRANSPARENT;
                if (want != ex) Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, want);
                Native.SetWindowLongPtr(hwnd, Native.GWL_HWNDPARENT, IntPtr.Zero);
                _clickThroughApplied = true;
            }
            Topmost = true;
            RefreshDpiScale();
            SyncAuxTimers();
        }

        private void RefreshDpiScale()
        {
            double sx, sy;
            ReadDpiScale(out sx, out sy);
            _dpiScaleX = sx;
            _dpiScaleY = sy;
        }

        private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == Native.WM_MOUSEACTIVATE)
            {
                if (_chatInputOpen)
                {
                    handled = false;
                    return IntPtr.Zero;
                }
                handled = true;
                return new IntPtr(Native.MA_NOACTIVATE);
            }
            return IntPtr.Zero;
        }

        public void ApplyClickThroughBit(bool clickThrough)
        {
            if (_disposed) return;
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero)
            {
                _clickThroughApplied = clickThrough;
                return;
            }
            int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            int want = clickThrough
                ? (ex | Native.WS_EX_TRANSPARENT)
                : (ex & ~Native.WS_EX_TRANSPARENT);
            if (want != ex)
            {
                Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, want);
            }
            _clickThroughApplied = (Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) != 0;
        }

        private void UpdateDynamicClickThrough()
        {
            if (_disposed || !_hostVisible || _suspended) return;

            POINT curPx;
            if (!Native.GetCursorPos(out curPx)) return;
            double sx, sy;
            ReadDpiScale(out sx, out sy);
            double curDipX = curPx.X / sx;
            double curDipY = curPx.Y / sy;

            if (_clickThroughLocked)
            {
                if (!_clickThroughApplied) ApplyClickThroughBit(true);
            }
            else if (_dragging)
            {
                if (_clickThroughApplied) ApplyClickThroughBit(false);
            }
            else
            {
                const double pad = 24.0;
                bool nearWindow = curDipX >= Left - pad && curDipX <= Left + Width + pad
                    && curDipY >= Top - pad && curDipY <= Top + Height + pad;

                bool inInteractive = false;
                if (nearWindow)
                {
                    double localX = curDipX - Left;
                    double localY = curDipY - Top;
                    inInteractive = DesktopPetPolicy.IsPointInInteractiveRegion(
                        localX, localY, _hitBox, _bubbleRect, _bubbleVisible);
                }

                bool wantThrough = DesktopPetPolicy.ShouldEnableClickThrough(false, nearWindow, inInteractive);
                if (wantThrough != _clickThroughApplied)
                {
                    ApplyClickThroughBit(wantThrough);
                }
            }
        }

        private void UpdateGazeTracking()
        {
            if (_disposed || !_hostVisible || _suspended || !_pageReady || !ShouldTrackGaze()) return;

            POINT curPx;
            if (!Native.GetCursorPos(out curPx)) return;
            double curDipX = curPx.X / _dpiScaleX;
            double curDipY = curPx.Y / _dpiScaleY;

            double anchorX = Left + Width * 0.5;
            double anchorY = Top + Height * 0.44;
            double gx = (curDipX - anchorX) / 420.0;
            double gy = (anchorY - curDipY) / 420.0;
            if (gx < -1.0) gx = -1.0;
            else if (gx > 1.0) gx = 1.0;
            if (gy < -1.0) gy = -1.0;
            else if (gy > 1.0) gy = 1.0;
            if (Math.Abs(gx - _lastGazeX) > 0.004 || Math.Abs(gy - _lastGazeY) > 0.004)
            {
                _lastGazeX = gx;
                _lastGazeY = gy;
                Dictionary<string, object> gMsg = new Dictionary<string, object>();
                gMsg["type"] = "petGaze";
                gMsg["x"] = Math.Round(gx, 3);
                gMsg["y"] = Math.Round(gy, 3);
                Post(gMsg);
            }
        }

        private void SyncAuxTimers()
        {
            if (_disposed || !_hostVisible || _suspended)
            {
                _hitTestTimer.Stop();
                _gazeTimer.Stop();
                _wanderTimer.Stop();
                return;
            }
            if (!_clickThroughLocked)
            {
                if (!_hitTestTimer.IsEnabled) _hitTestTimer.Start();
            }
            else
            {
                _hitTestTimer.Stop();
            }
            if (ShouldTrackGaze() && _pageReady)
            {
                if (!_gazeTimer.IsEnabled) _gazeTimer.Start();
            }
            else
            {
                _gazeTimer.Stop();
            }
            if (_clickThroughLocked) ApplyClickThroughBit(true);

            if (_motion && !_rhythmEdgeActive)
            {
                if (!_wanderTimer.IsEnabled) _wanderTimer.Start();
            }
            else
            {
                _wanderTimer.Stop();
            }
        }

        private void StopAllMotion()
        {
            _walking = false;
            _physics.Active = false;
            _physicsTimer.Stop();
        }

        private void MaybeStartWander()
        {
            if (_disposed || !_hostVisible || _suspended || !_motion || _dragging || _rhythmEdgeActive) return;
            if (_physics.Active || _walking || !_physics.Grounded) return;
            if (_rng.NextDouble() > 0.42) return;

            double sx, sy;
            ReadDpiScale(out sx, out sy);
            Rect wa = DesktopPetPolicy.ResolveWorkAreaDip(Left + Width * 0.5, Top + Height * 0.5, sx, sy);
            double minX = wa.Left + 24.0;
            double maxX = Math.Max(minX, wa.Right - Width - 24.0);
            if (maxX - minX < 40.0) return;

            double delta = (_rng.NextDouble() * 2.0 - 1.0) * 180.0;
            if (Math.Abs(delta) < 36.0) delta = delta >= 0 ? 52.0 : -52.0;
            double target = Left + delta;
            if (target < minX) target = minX;
            if (target > maxX) target = maxX;
            if (Math.Abs(target - Left) < 18.0) return;

            _walkTargetX = target;
            _walkFacing = target >= Left ? 1 : -1;
            _walking = true;
            _lastPhysicsUtc = DateTime.UtcNow;
            _physicsTimer.Start();
            PushPoseState("walk", _walkFacing, 0);
        }

        private void StepMotionTick()
        {
            if (_disposed || !_hostVisible || _suspended)
            {
                _physicsTimer.Stop();
                return;
            }
            DateTime now = DateTime.UtcNow;
            double dt = _lastPhysicsUtc == DateTime.MinValue ? 0.016 : (now - _lastPhysicsUtc).TotalSeconds;
            _lastPhysicsUtc = now;
            if (dt <= 0) dt = 0.016;
            if (dt > 0.05) dt = 0.05;

            double sx, sy;
            ReadDpiScale(out sx, out sy);
            Rect wa = DesktopPetPolicy.ResolveWorkAreaDip(Left + Width * 0.5, Top + Height * 0.5, sx, sy);

            if (_physics.Active)
            {
                DesktopPetPolicy.StepPhysics(_physics, dt, wa);
                Left = _physics.X;
                Top = _physics.Y;
                if (!_physics.Active)
                {
                    _physicsTimer.Stop();
                    if (PositionCommitted != null) PositionCommitted(Left, Top);
                }
                return;
            }

            if (_walking)
            {
                double diff = _walkTargetX - Left;
                double step = (_rhythmEdgeActive ? 220.0 : 84.0) * dt;
                if (Math.Abs(diff) <= step)
                {
                    Left = _walkTargetX;
                    _physics.X = Left;
                    _walking = false;
                    _physicsTimer.Stop();
                    PushPoseState(_rhythmEdgeActive ? "cheer" : (_musicPlaying ? "listen" : "idle"), _walkFacing, 0);
                    if (PositionCommitted != null) PositionCommitted(Left, Top);
                }
                else
                {
                    Left += Math.Sign(diff) * step;
                    _physics.X = Left;
                }
                return;
            }

            _physicsTimer.Stop();
        }

        private void PushPoseState(string pose, int facing, int holdMs)
        {
            _currentPose = pose ?? "idle";
            if (!_pageReady || !_hostVisible || _suspended) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petState";
            msg["state"] = _currentPose;
            msg["facing"] = facing;
            if (holdMs > 0) msg["holdMs"] = holdMs;
            Post(msg);
        }

        private async void Initialise()
        {
            if (_initialising || _disposed) return;
            _initialising = true;
            try
            {
                if (!(System.Threading.SynchronizationContext.Current
                      is DispatcherSynchronizationContext))
                {
                    System.Threading.SynchronizationContext.SetSynchronizationContext(
                        new DispatcherSynchronizationContext(_view.Dispatcher));
                }

                CoreWebView2Environment environment = await WebWallpaper.Environment();
                if (_disposed) return;
                await _view.EnsureCoreWebView2Async(environment);
                if (_disposed) return;

                CoreWebView2 core = _view.CoreWebView2;
                try { core.IsMuted = true; }
                catch (Exception) { }

                CoreWebView2Settings settings = core.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;

                core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs ev)
                {
                    Log.Write("pet: process failed: " + ev.ProcessFailedKind);
                };
                core.WebMessageReceived += OnWebMessage;
                core.NavigationCompleted += OnNavigationCompleted;
                core.SetVirtualHostNameToFolderMapping(
                    "penguin-pet.local",
                    _petDir,
                    CoreWebView2HostResourceAccessKind.Allow);

                await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildHostBridgeScript(_hostTag));
                if (_disposed) return;

                _ready = true;
                Navigate();
            }
            catch (Exception ex)
            {
                Log.Write("pet: WebView2 init failed: " + ex.Message);
            }
        }

        private void Navigate()
        {
            if (!_ready || _disposed) return;
            _pageReady = false;
            try
            {
                long rev = _skin != null ? _skin.Revision : DateTime.UtcNow.Ticks;
                _view.CoreWebView2.Navigate("https://penguin-pet.local/index.html?v=" + rev.ToString(CultureInfo.InvariantCulture));
            }
            catch (Exception ex)
            {
                Log.Write("pet: navigate failed: " + ex.Message);
            }
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_disposed) return;
            if (!e.IsSuccess)
            {
                Log.Write("pet: page load failed: " + e.WebErrorStatus);
                return;
            }
            _pageReady = true;
            SyncAuxTimers();
            ScheduleHostPatch();
            if (_hostVisible && !_suspended)
            {
                PushInitSnapshot();
            }
            Log.Write("pet: ready (" + Width + "x" + Height + ")");
        }

        private void EnsureHostPatchTimer()
        {
            if (_hostPatchTimer == null)
            {
                _hostPatchTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
                _hostPatchTimer.Interval = TimeSpan.FromMilliseconds(150);
                _hostPatchTimer.Tick += delegate
                {
                    _hostPatchAttempts++;
                    bool settled = PatchChromeHostWindow();
                    if ((settled && _hostPatchAttempts >= 2) || _hostPatchAttempts >= 8)
                        _hostPatchTimer.Stop();
                };
            }
        }

        private void ScheduleHostPatchDebounced()
        {
            EnsureHostPatchTimer();
            if (!_hostPatchTimer.IsEnabled)
            {
                _hostPatchAttempts = 0;
                _hostPatchTimer.Start();
            }
        }

        private void ScheduleHostPatch()
        {
            _hostPatchAttempts = 0;
            PatchChromeHostWindow();
            EnsureHostPatchTimer();
            _hostPatchTimer.Stop();
            _hostPatchTimer.Start();
        }

        private bool PatchChromeHostWindow()
        {
            if (!_ready || _disposed || _view == null) return false;
            CoreWebView2 core;
            try { core = _view.CoreWebView2; }
            catch (Exception) { return false; }
            if (core == null) return false;

            uint browserPid = core.BrowserProcessId;
            if (browserPid == 0) return false;

            IntPtr ch = FindChromeHost(browserPid, _hostTag);
            if (ch == IntPtr.Zero) return false;
            _chromeHost = ch;

            int ex = Native.GetWindowLong(ch, Native.GWL_EXSTYLE);
            int want = ex | Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
            RECT r;
            bool hasRect = Native.GetWindowRect(ch, out r);
            bool needStyle = want != ex;
            bool needMove = !hasRect || r.Left > -30000 || r.Top > -30000;

            if (needStyle) Native.SetWindowLong(ch, Native.GWL_EXSTYLE, want);
            if (needStyle || needMove)
            {
                Native.SetWindowPos(ch, IntPtr.Zero, -32000, -32000, 0, 0,
                    Native.SWP_NOSIZE | Native.SWP_NOZORDER | Native.SWP_NOACTIVATE | Native.SWP_FRAMECHANGED);
            }

            RECT after;
            bool settledMove = Native.GetWindowRect(ch, out after) && after.Left <= -30000 && after.Top <= -30000;
            bool settledStyle = (Native.GetWindowLong(ch, Native.GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) != 0;
            return settledStyle && settledMove;
        }

        private IntPtr FindChromeHost(uint browserPid, string tag)
        {
            if (_chromeHost != IntPtr.Zero && Native.IsWindow(_chromeHost))
            {
                uint pid;
                Native.GetWindowThreadProcessId(_chromeHost, out pid);
                if (pid == browserPid && Native.ClassOf(_chromeHost) == "Chrome_WidgetWin_1")
                {
                    StringBuilder sb = new StringBuilder(256);
                    Native.GetWindowTextW(_chromeHost, sb, sb.Capacity);
                    if (sb.ToString().IndexOf(tag, StringComparison.Ordinal) >= 0) return _chromeHost;
                }
            }

            IntPtr found = IntPtr.Zero;
            Native.EnumWindows(delegate(IntPtr h, IntPtr lParam)
            {
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                if (pid != browserPid) return true;
                if (Native.ClassOf(h) != "Chrome_WidgetWin_1") return true;
                StringBuilder sb = new StringBuilder(256);
                Native.GetWindowTextW(h, sb, sb.Capacity);
                if (sb.ToString().IndexOf(tag, StringComparison.Ordinal) >= 0)
                {
                    found = h;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (_disposed) return;
            Dictionary<string, object> msg = null;
            try
            {
                string raw = e.WebMessageAsJson;
                if (!string.IsNullOrEmpty(raw))
                {
                    object parsed = _json.DeserializeObject(raw);
                    string inner = parsed as string;
                    if (inner != null) msg = _json.Deserialize<Dictionary<string, object>>(inner);
                    else msg = parsed as Dictionary<string, object>;
                }
            }
            catch (Exception) { return; }
            if (msg == null) return;

            string cmd = Str(msg, "cmd") ?? "";
            switch (cmd)
            {
                case "hitBox":
                {
                    Dictionary<string, object> hb = msg.ContainsKey("hitBox") ? msg["hitBox"] as Dictionary<string, object> : null;
                    if (hb != null)
                    {
                        _hitBox = new Rect(
                            Num(hb, "x", 40),
                            Num(hb, "y", 90),
                            Math.Max(40, Num(hb, "w", 148)),
                            Math.Max(40, Num(hb, "h", 168)));
                    }
                    _bubbleVisible = Bool(msg, "bubbleVisible");
                    Dictionary<string, object> br = msg.ContainsKey("bubbleRect") ? msg["bubbleRect"] as Dictionary<string, object> : null;
                    if (_bubbleVisible && br != null)
                    {
                        _bubbleRect = new Rect(
                            Num(br, "x", 0),
                            Num(br, "y", 0),
                            Math.Max(0, Num(br, "w", 0)),
                            Math.Max(0, Num(br, "h", 0)));
                    }
                    else
                    {
                        _bubbleRect = Rect.Empty;
                    }
                    break;
                }

                case "dragStart":
                    if (_clickThroughLocked) return;
                    StopAllMotion();
                    if (Native.GetCursorPos(out _dragStartCursorPx))
                    {
                        _dragStartLeft = Left;
                        _dragStartTop = Top;
                        _dragPrevCursorPx = _dragStartCursorPx;
                        _dragPrevUtc = DateTime.UtcNow;
                        _dragVelX = 0;
                        _dragVelY = 0;
                        ReadDpiScale(out _dragScaleX, out _dragScaleY);
                        _dragging = true;
                        ApplyClickThroughBit(false);
                    }
                    break;

                case "dragMove":
                    if (!_dragging || _clickThroughLocked) return;
                    POINT cur;
                    if (Native.GetCursorPos(out cur))
                    {
                        DateTime now = DateTime.UtcNow;
                        double dt = (now - _dragPrevUtc).TotalSeconds;
                        if (dt > 0.004)
                        {
                            double vx = ((cur.X - _dragPrevCursorPx.X) / _dragScaleX) / dt;
                            double vy = ((cur.Y - _dragPrevCursorPx.Y) / _dragScaleY) / dt;
                            _dragVelX = _dragVelX * 0.45 + ClampVel(vx) * 0.55;
                            _dragVelY = _dragVelY * 0.45 + ClampVel(vy) * 0.55;
                            _dragPrevCursorPx = cur;
                            _dragPrevUtc = now;
                        }
                        double nx = _dragStartLeft + (cur.X - _dragStartCursorPx.X) / _dragScaleX;
                        double ny = _dragStartTop + (cur.Y - _dragStartCursorPx.Y) / _dragScaleY;
                        Rect wa = DesktopPetPolicy.ResolveWorkAreaDip(nx + Width * 0.5, ny + Height * 0.5, _dragScaleX, _dragScaleY);
                        Point clamped = DesktopPetPolicy.ClampToWorkArea(nx, ny, Width, Height, wa);
                        Left = clamped.X;
                        Top = clamped.Y;
                    }
                    break;

                case "dragEnd":
                    if (!_dragging) return;
                    _dragging = false;
                    _physics.X = Left;
                    _physics.Y = Top;
                    _physics.Width = Width;
                    _physics.Height = Height;
                    _physics.Vx = ClampVel(_dragVelX);
                    _physics.Vy = ClampVel(_dragVelY);
                    _physics.Grounded = false;
                    _physics.Active = true;
                    _lastPhysicsUtc = DateTime.UtcNow;
                    _physicsTimer.Start();
                    break;

                case "contextMenu":
                    ShowNativeContextMenu();
                    break;

                case "action":
                {
                    string act = (Str(msg, "action") ?? "").Trim().ToLowerInvariant();
                    if (act == "pat" && PatRequested != null) PatRequested();
                    else if (act == "feed" && FeedRequested != null) FeedRequested();
                    break;
                }

                case "chatInputMode":
                    SetChatInputMode(Bool(msg, "open"), false);
                    break;

                case "chat":
                {
                    string text = (Str(msg, "text") ?? "").Trim();
                    SetChatInputMode(false, false);
                    if (text.Length > 0 && ChatRequested != null) ChatRequested(text);
                    break;
                }
            }
        }

        private static double ClampVel(double v)
        {
            if (v > 1400.0) return 1400.0;
            if (v < -1400.0) return -1400.0;
            return v;
        }

        private void ReadDpiScale(out double sx, out double sy)
        {
            HwndSource source = PresentationSource.FromVisual(this) as HwndSource;
            sx = source != null && source.CompositionTarget != null
                ? source.CompositionTarget.TransformToDevice.M11 : 1.0;
            sy = source != null && source.CompositionTarget != null
                ? source.CompositionTarget.TransformToDevice.M22 : 1.0;
            if (sx <= 0.1) sx = 1.0;
            if (sy <= 0.1) sy = 1.0;
        }

        private void ShowNativeContextMenu()
        {
            ContextMenu menu = new ContextMenu();

            if (_aiChatEnabled)
            {
                MenuItem chatItem = new MenuItem();
                chatItem.Header = "和企鹅聊一句...";
                chatItem.Click += delegate { OpenChatInput(); };
                menu.Items.Add(chatItem);
                menu.Items.Add(new Separator());
            }

            MenuItem patItem = new MenuItem();
            patItem.Header = "摸摸企鹅头";
            patItem.Click += delegate { if (PatRequested != null) PatRequested(); };
            menu.Items.Add(patItem);

            MenuItem feedItem = new MenuItem();
            feedItem.Header = "喂一颗小鱼干";
            feedItem.Click += delegate { if (FeedRequested != null) FeedRequested(); };
            menu.Items.Add(feedItem);

            menu.Items.Add(new Separator());

            MenuItem lockItem = new MenuItem();
            lockItem.Header = "锁定鼠标穿透（防误触）";
            lockItem.IsCheckable = true;
            lockItem.IsChecked = _clickThroughLocked;
            lockItem.Click += delegate { if (ClickThroughToggleRequested != null) ClickThroughToggleRequested(!_clickThroughLocked); };
            menu.Items.Add(lockItem);

            MenuItem resetItem = new MenuItem();
            resetItem.Header = "回到任务栏右侧";
            resetItem.Click += delegate { if (ResetPositionRequested != null) ResetPositionRequested(); };
            menu.Items.Add(resetItem);

            MenuItem reloadItem = new MenuItem();
            reloadItem.Header = "重新加载桌宠皮肤";
            reloadItem.Click += delegate { if (ReloadRequested != null) ReloadRequested(); };
            menu.Items.Add(reloadItem);

            menu.Items.Add(new Separator());

            MenuItem panelItem = new MenuItem();
            panelItem.Header = "打开桌宠设置...";
            panelItem.Click += delegate { if (OpenPanelRequested != null) OpenPanelRequested(); };
            menu.Items.Add(panelItem);

            MenuItem closeItem = new MenuItem();
            closeItem.Header = "关闭企鹅桌宠";
            closeItem.Click += delegate { if (DisablePetRequested != null) DisablePetRequested(); };
            menu.Items.Add(closeItem);

            menu.PlacementTarget = this;
            menu.Placement = System.Windows.Controls.Primitives.PlacementMode.MousePoint;
            menu.IsOpen = true;
        }

        private void PushInitSnapshot()
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petInit";
            msg["motion"] = _motion;
            msg["visible"] = _hostVisible;
            msg["accent"] = _accentHex;
            msg["aiChatEnabled"] = _aiChatEnabled;
            msg["gazeTracking"] = _gazeEnabled;
            msg["lipSync"] = _lipSyncEnabled;
            if (_skin != null)
            {
                msg["skinManifest"] = _skin.RawJson;
                msg["skinBaseUrl"] = "https://penguin-pet.local/skins/" + Uri.EscapeDataString(_skin.Id);
            }
            Post(msg);
            PushMusicState(_musicPlaying, "");
        }

        private void PushThemeMessage()
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "petTheme";
            msg["motion"] = _motion;
            msg["accent"] = _accentHex;
            msg["aiChatEnabled"] = _aiChatEnabled;
            msg["gazeTracking"] = _gazeEnabled;
            msg["lipSync"] = _lipSyncEnabled;
            if (_skin != null)
            {
                msg["skinManifest"] = _skin.RawJson;
                msg["skinBaseUrl"] = "https://penguin-pet.local/skins/" + Uri.EscapeDataString(_skin.Id);
            }
            Post(msg);
        }

        private void Post(Dictionary<string, object> payload)
        {
            if (_disposed || !_ready) return;
            try
            {
                _view.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (Exception ex)
            {
                Log.Write("pet: post failed: " + ex.Message);
            }
        }

        private static string BuildHostBridgeScript(string hostTag)
        {
            string tagJson = EscapeJsString(hostTag);
            return
                "(function(){" +
                "var tag=" + tagJson + ";" +
                "function stampTitle(){try{var t=document.title||'';if(t.indexOf(tag)<0)document.title=(t?t+' ':'')+tag;}catch(e){}}" +
                "stampTitle();" +
                "if(document.addEventListener){document.addEventListener('DOMContentLoaded',stampTitle);}" +
                "var listeners={};" +
                "function post(obj){try{if(window.chrome&&window.chrome.webview)window.chrome.webview.postMessage(obj);}catch(e){}}" +
                "function emit(type,data){var arr=listeners[type];if(arr){for(var i=0;i<arr.length;i++){try{arr[i](data);}catch(e){}}}}" +
                "if(window.chrome&&window.chrome.webview&&window.chrome.webview.addEventListener){" +
                  "window.chrome.webview.addEventListener('message',function(e){" +
                    "var d=e&&e.data;if(!d||!d.type)return;emit(d.type,d);" +
                  "});" +
                "}" +
                "window.penguinPet={" +
                  "on:function(type,fn){if(typeof fn!=='function')return;if(!listeners[type])listeners[type]=[];listeners[type].push(fn);}," +
                  "send:function(obj){post(obj);}," +
                  "reportHitBox:function(hitBox,bubbleRect,bubbleVisible){post({cmd:'hitBox',hitBox:hitBox,bubbleRect:bubbleRect,bubbleVisible:!!bubbleVisible});}," +
                  "dragStart:function(){post({cmd:'dragStart'});}," +
                  "dragMove:function(){post({cmd:'dragMove'});}," +
                  "dragEnd:function(){post({cmd:'dragEnd'});}," +
                  "openContextMenu:function(){post({cmd:'contextMenu'});}," +
                  "action:function(name){post({cmd:'action',action:name});}," +
                  "chat:function(text){post({cmd:'chat',text:text});}," +
                  "setChatInputMode:function(open){post({cmd:'chatInputMode',open:!!open});}" +
                "};" +
                "})();";
        }

        private static string EscapeJsString(string s)
        {
            if (s == null) return "\"\"";
            return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        private static double Num(Dictionary<string, object> d, string key, double fallback)
        {
            if (d == null) return fallback;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            try
            {
                double n = Convert.ToDouble(v, CultureInfo.InvariantCulture);
                return double.IsNaN(n) || double.IsInfinity(n) ? fallback : n;
            }
            catch (Exception) { return fallback; }
        }

        private static bool Bool(Dictionary<string, object> d, string key)
        {
            if (d == null) return false;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return false;
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
            return s == "true" || s == "1";
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _suspendGen++;
            if (_hostPatchTimer != null) _hostPatchTimer.Stop();
            if (_hitTestTimer != null) _hitTestTimer.Stop();
            if (_gazeTimer != null) _gazeTimer.Stop();
            if (_physicsTimer != null) _physicsTimer.Stop();
            if (_wanderTimer != null) _wanderTimer.Stop();
            try { Close(); }
            catch (Exception) { }
            try { if (_view != null) _view.Dispose(); }
            catch (Exception) { }
        }
    }
}
