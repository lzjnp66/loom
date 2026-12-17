using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    /// <summary>
    /// Suppresses duplicate 0x203 double-click forwarding (WebView2Feedback #5099).
    /// </summary>
    internal sealed class WidgetWebView2 : WebView2CompositionControl
    {
        protected override void OnMouseDoubleClick(MouseButtonEventArgs e)
        {
            // Keep clean Down->Up->Down->Up pairs so DOM click/dblclick stay consistent.
        }
    }

    /// <summary>
    /// §3.4C Single transparent WebView2CompositionControl host window for a desktop widget.
    /// </summary>
    internal sealed class DesktopWidgetWindow : Window, IDisposable
    {
        private readonly string _widgetsRootDir;
        private readonly bool _skipDesktopBind;
        private readonly WidgetWebView2 _view;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly string _hostTag;

        private WidgetManifest _manifest;
        private int _scale = 100;
        private bool _pinned;
        private bool _locked;
        private bool _motion = true;
        private int _opacityPct = DesktopWidgetPolicy.DefaultOpacity;
        private string _accentHex = "#5CE1E6";
        private bool _webViewSuspend = true;

        private WidgetMusicSnapshot _music = new WidgetMusicSnapshot();
        private WidgetReaderSnapshot _reader = new WidgetReaderSnapshot();
        private double[] _lastBars = new double[4];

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

        private bool _dragging;
        private POINT _dragStartCursorPx;
        private double _dragStartLeft;
        private double _dragStartTop;
        private double _dragScaleX = 1.0;
        private double _dragScaleY = 1.0;

        public event Action<string, double, double> Moved;
        public event Action<string, bool> PinRequested;
        public event Action<bool> LockToggleRequested;
        public event Action<string> ResetPositionRequested;
        public event Action<string> ReloadRequested;
        public event Action<string> DisableWidgetRequested;
        public event Action OpenPanelRequested;
        public event Action PlayPauseRequested;
        public event Action PrevRequested;
        public event Action NextRequested;
        public event Action<double> SeekRequested;
        public event Action<string> ReaderActionRequested;

        public DesktopWidgetWindow(
            WidgetManifest manifest,
            WidgetInstanceState state,
            string widgetsRootDir,
            bool skipDesktopBind,
            bool webViewSuspend)
        {
            _manifest = manifest;
            _widgetsRootDir = widgetsRootDir;
            _skipDesktopBind = skipDesktopBind;
            _webViewSuspend = webViewSuspend;
            _scale = state != null ? DesktopWidgetPolicy.ClampScale(state.Scale) : 100;
            _pinned = state != null && state.Pinned;
            _hostTag = "LoomWidgetHost-" + manifest.Id + "-" + Guid.NewGuid().ToString("N").Substring(0, 6);

            Title = "LoomWidget-" + manifest.Id;
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = false;
            Topmost = _pinned;
            AllowDrop = false;
            WindowStartupLocation = WindowStartupLocation.Manual;

            ApplyWindowSize();
            ApplyInitialPosition(state);

            _view = new WidgetWebView2();
            _view.DefaultBackgroundColor = System.Drawing.Color.Transparent;
            _view.Focusable = true;
            Grid root = new Grid();
            root.Background = Brushes.Transparent;
            root.Children.Add(_view);
            Content = root;

            SourceInitialized += OnSourceInitialized;
            SizeChanged += delegate { if (_hostVisible && _ready) ScheduleHostPatch(); };
            LocationChanged += delegate { if (_hostVisible && _ready) ScheduleHostPatch(); };
            Loaded += delegate { Initialise(); };
        }

        public string WidgetId
        {
            get { return _manifest != null ? _manifest.Id : ""; }
        }

        public long Revision
        {
            get { return _manifest != null ? _manifest.Revision : 0; }
        }

        public bool WebViewSuspend
        {
            get { return _webViewSuspend; }
            set { _webViewSuspend = value; }
        }

        private void ApplyWindowSize()
        {
            if (_manifest == null) return;
            double factor = _scale / 100.0;
            Width = Math.Max(_manifest.MinWidth, Math.Round(_manifest.Width * factor));
            Height = Math.Max(_manifest.MinHeight, Math.Round(_manifest.Height * factor));
        }

        private void ApplyInitialPosition(WidgetInstanceState state)
        {
            Rect wa = SystemParameters.WorkArea;
            if (state != null && state.HasPosition)
            {
                Point clamped = DesktopWidgetPolicy.ClampPosition(state.X, state.Y, Width, Height, wa);
                Left = clamped.X;
                Top = clamped.Y;
            }
            else
            {
                Point pt = DesktopWidgetPolicy.ComputeDefaultPosition(
                    wa, Width, Height, _manifest.Anchor, _manifest.OffsetX, _manifest.OffsetY, 0);
                Left = pt.X;
                Top = pt.Y;
            }
        }

        public void SetPosition(double x, double y)
        {
            if (_disposed) return;
            Point clamped = DesktopWidgetPolicy.ClampPosition(x, y, Width, Height, SystemParameters.WorkArea);
            Left = clamped.X;
            Top = clamped.Y;
        }

        public void SetScale(int scale)
        {
            int next = DesktopWidgetPolicy.ClampScale(scale);
            if (_scale == next) return;
            _scale = next;
            ApplyWindowSize();
            Point clamped = DesktopWidgetPolicy.ClampPosition(Left, Top, Width, Height, SystemParameters.WorkArea);
            Left = clamped.X;
            Top = clamped.Y;
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void SetPinned(bool pinned)
        {
            if (_pinned == pinned) return;
            _pinned = pinned;
            BindDesktopOwner();
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void PushTheme(string accentHex, int opacityPct, bool motion, bool locked, int scale, bool pinned)
        {
            _accentHex = string.IsNullOrEmpty(accentHex) ? "#5CE1E6" : accentHex;
            _opacityPct = DesktopWidgetPolicy.ClampOpacity(opacityPct);
            _motion = motion;
            _locked = locked;
            if (_scale != DesktopWidgetPolicy.ClampScale(scale)) SetScale(scale);
            if (_pinned != pinned) SetPinned(pinned);
            if (_pageReady && _hostVisible && !_suspended) PushThemeMessage();
        }

        public void PushMusic(WidgetMusicSnapshot music)
        {
            _music = music ?? new WidgetMusicSnapshot();
            if (!_manifest.Capabilities.Contains("music") && !_manifest.Capabilities.Contains("audio")) return;
            if (_pageReady && _hostVisible && !_suspended) PushMusicMessage();
        }

        public void PushReader(WidgetReaderSnapshot reader)
        {
            _reader = reader ?? new WidgetReaderSnapshot();
            if (!_manifest.Capabilities.Contains("reader")) return;
            if (_pageReady && _hostVisible && !_suspended) PushReaderMessage();
        }

        public void PushTick(double positionMs, bool playing, double durationMs, double[] bars4)
        {
            if (_music == null) _music = new WidgetMusicSnapshot();
            _music.PositionMs = positionMs;
            _music.Playing = playing;
            _music.DurationMs = durationMs;
            if (bars4 != null && bars4.Length >= 4)
            {
                for (int i = 0; i < 4; i++) _lastBars[i] = bars4[i];
            }
            if (!_manifest.Capabilities.Contains("music") && !_manifest.Capabilities.Contains("audio")) return;
            if (_pageReady && _hostVisible && !_suspended) PushTickMessage();
        }

        public void Reload(WidgetManifest updatedManifest)
        {
            if (_disposed) return;
            if (updatedManifest != null)
            {
                _manifest = updatedManifest;
                ApplyWindowSize();
                Point clamped = DesktopWidgetPolicy.ClampPosition(Left, Top, Width, Height, SystemParameters.WorkArea);
                Left = clamped.X;
                Top = clamped.Y;
            }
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
                if (_pageReady && !_suspended)
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "widgetVisibility";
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
                BindDesktopOwner();
                ScheduleHostPatch();
                if (_pageReady)
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "widgetVisibility";
                    msg["visible"] = true;
                    msg["suspended"] = false;
                    msg["reason"] = reason ?? "visible";
                    Post(msg);
                    PushInitAndSnapshot();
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
                    Log.Write("widgets: suspend failed (" + WidgetId + "): " + ex.Message);
                }
                if (_disposed || _hostVisible || gen != _suspendGen)
                {
                    if (ok) ResumeIfSuspended();
                    return;
                }
                _suspended = ok;
                Log.Write("widgets: suspended " + WidgetId + " ok=" + ok);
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
                catch (Exception ex) { Log.Write("widgets: resume failed (" + WidgetId + "): " + ex.Message); }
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
                int want = ex | Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE;
                if (want != ex) Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, want);
            }
            BindDesktopOwner();
        }

        public void BindDesktopOwner()
        {
            if (_disposed) return;
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;

            if (_pinned || _skipDesktopBind)
            {
                Native.SetWindowLongPtr(hwnd, Native.GWL_HWNDPARENT, IntPtr.Zero);
                Topmost = _pinned;
                return;
            }

            Topmost = false;
            IntPtr owner = DesktopHost.FindDefView();
            if (owner == IntPtr.Zero) owner = DesktopHost.Progman;
            if (owner != IntPtr.Zero)
            {
                Native.SetWindowLongPtr(hwnd, Native.GWL_HWNDPARENT, owner);
            }
        }

        private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == Native.WM_MOUSEACTIVATE)
            {
                handled = true;
                return new IntPtr(Native.MA_NOACTIVATE);
            }
            return IntPtr.Zero;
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
                    Log.Write("widgets: process failed (" + WidgetId + "): " + ev.ProcessFailedKind);
                };
                core.WebMessageReceived += OnWebMessage;
                core.NavigationCompleted += OnNavigationCompleted;
                core.SetVirtualHostNameToFolderMapping(
                    "penguin-widgets.local",
                    _widgetsRootDir,
                    CoreWebView2HostResourceAccessKind.Allow);

                await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildHostBridgeScript(_hostTag, _manifest.Id));
                if (_disposed) return;

                _ready = true;
                Navigate();
            }
            catch (Exception ex)
            {
                Log.Write("widgets: init failed (" + WidgetId + "): " + ex.Message);
            }
        }

        private void Navigate()
        {
            if (!_ready || _disposed || _manifest == null) return;
            _pageReady = false;
            try
            {
                string url = BuildEntryUrl(_manifest);
                _view.CoreWebView2.Navigate(url);
            }
            catch (Exception ex)
            {
                Log.Write("widgets: navigate failed (" + WidgetId + "): " + ex.Message);
            }
        }

        private static string BuildEntryUrl(WidgetManifest manifest)
        {
            string[] parts = (manifest.Entry ?? "index.html").Replace('\\', '/').Split('/');
            StringBuilder pathBuilder = new StringBuilder();
            pathBuilder.Append("https://penguin-widgets.local/");
            pathBuilder.Append(Uri.EscapeDataString(manifest.Id));
            for (int i = 0; i < parts.Length; i++)
            {
                string p = parts[i];
                if (string.IsNullOrEmpty(p)) continue;
                pathBuilder.Append('/');
                pathBuilder.Append(Uri.EscapeDataString(p));
            }
            pathBuilder.Append("?v=");
            pathBuilder.Append(manifest.Revision.ToString(CultureInfo.InvariantCulture));
            return pathBuilder.ToString();
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_disposed) return;
            if (!e.IsSuccess)
            {
                Log.Write("widgets: page load failed (" + WidgetId + "): " + e.WebErrorStatus);
                return;
            }
            _pageReady = true;
            ScheduleHostPatch();
            if (_hostVisible && !_suspended)
            {
                PushInitAndSnapshot();
            }
            Log.Write("widgets: ready " + WidgetId + " (" + Width + "x" + Height + ")");
        }

        private void ScheduleHostPatch()
        {
            _hostPatchAttempts = 0;
            PatchChromeHostWindow();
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
                case "dragStart":
                    if (_locked) return;
                    if (Native.GetCursorPos(out _dragStartCursorPx))
                    {
                        _dragStartLeft = Left;
                        _dragStartTop = Top;
                        ReadDpiScale(out _dragScaleX, out _dragScaleY);
                        _dragging = true;
                    }
                    break;

                case "dragMove":
                    if (!_dragging || _locked) return;
                    POINT cur;
                    if (Native.GetCursorPos(out cur))
                    {
                        double nx = _dragStartLeft + (cur.X - _dragStartCursorPx.X) / _dragScaleX;
                        double ny = _dragStartTop + (cur.Y - _dragStartCursorPx.Y) / _dragScaleY;
                        Point clamped = DesktopWidgetPolicy.ClampPosition(nx, ny, Width, Height, SystemParameters.WorkArea);
                        Left = clamped.X;
                        Top = clamped.Y;
                    }
                    break;

                case "dragEnd":
                    if (!_dragging) return;
                    _dragging = false;
                    if (Moved != null) Moved(WidgetId, Left, Top);
                    break;

                case "contextMenu":
                    ShowNativeContextMenu();
                    break;

                case "openPanel":
                    if (OpenPanelRequested != null) OpenPanelRequested();
                    break;

                case "music":
                    if (!_manifest.Capabilities.Contains("musiccontrol")) return;
                    string action = (Str(msg, "action") ?? "").Trim().ToLowerInvariant();
                    if (action == "toggle" && PlayPauseRequested != null) PlayPauseRequested();
                    else if (action == "prev" && PrevRequested != null) PrevRequested();
                    else if (action == "next" && NextRequested != null) NextRequested();
                    else if (action == "seek" && SeekRequested != null) SeekRequested(Num(msg, "positionMs", 0.0));
                    break;

                case "reader":
                    if (!_manifest.Capabilities.Contains("readercontrol")) return;
                    string rAct = (Str(msg, "action") ?? "").Trim();
                    if (rAct.Length > 0 && ReaderActionRequested != null) ReaderActionRequested(rAct);
                    break;
            }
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

            MenuItem pinItem = new MenuItem();
            pinItem.Header = "置顶悬浮（覆盖普通窗口）";
            pinItem.IsCheckable = true;
            pinItem.IsChecked = _pinned;
            pinItem.Click += delegate { if (PinRequested != null) PinRequested(WidgetId, !_pinned); };
            menu.Items.Add(pinItem);

            MenuItem lockItem = new MenuItem();
            lockItem.Header = "锁定全部组件位置";
            lockItem.IsCheckable = true;
            lockItem.IsChecked = _locked;
            lockItem.Click += delegate { if (LockToggleRequested != null) LockToggleRequested(!_locked); };
            menu.Items.Add(lockItem);

            MenuItem resetItem = new MenuItem();
            resetItem.Header = "重置默认位置";
            resetItem.Click += delegate { if (ResetPositionRequested != null) ResetPositionRequested(WidgetId); };
            menu.Items.Add(resetItem);

            MenuItem reloadItem = new MenuItem();
            reloadItem.Header = "重新加载组件";
            reloadItem.Click += delegate { if (ReloadRequested != null) ReloadRequested(WidgetId); };
            menu.Items.Add(reloadItem);

            menu.Items.Add(new Separator());

            MenuItem panelItem = new MenuItem();
            panelItem.Header = "打开桌面组件设置...";
            panelItem.Click += delegate { if (OpenPanelRequested != null) OpenPanelRequested(); };
            menu.Items.Add(panelItem);

            MenuItem closeItem = new MenuItem();
            closeItem.Header = "关闭此组件";
            closeItem.Click += delegate { if (DisableWidgetRequested != null) DisableWidgetRequested(WidgetId); };
            menu.Items.Add(closeItem);

            menu.PlacementTarget = this;
            menu.Placement = System.Windows.Controls.Primitives.PlacementMode.MousePoint;
            menu.IsOpen = true;
        }

        private void PushInitAndSnapshot()
        {
            Dictionary<string, object> init = new Dictionary<string, object>();
            init["type"] = "widgetInit";
            init["id"] = _manifest.Id;
            init["name"] = _manifest.Name;
            init["version"] = _manifest.Version;
            init["width"] = Width;
            init["height"] = Height;
            init["scale"] = _scale;
            init["pinned"] = _pinned;
            init["locked"] = _locked;
            init["motion"] = _motion;
            init["opacity"] = _opacityPct;
            init["accent"] = _accentHex;
            init["visible"] = _hostVisible;
            Post(init);

            PushThemeMessage();
            if (_manifest.Capabilities.Contains("music") || _manifest.Capabilities.Contains("audio"))
            {
                PushMusicMessage();
                PushTickMessage();
            }
            if (_manifest.Capabilities.Contains("reader"))
            {
                PushReaderMessage();
            }
        }

        private void PushThemeMessage()
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "widgetTheme";
            msg["accent"] = _accentHex;
            msg["opacity"] = _opacityPct;
            msg["motion"] = _motion;
            msg["locked"] = _locked;
            msg["scale"] = _scale;
            msg["pinned"] = _pinned;
            Post(msg);
        }

        private void PushMusicMessage()
        {
            WidgetMusicSnapshot m = _music ?? new WidgetMusicSnapshot();
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "widgetMusic";
            msg["hasTrack"] = m.HasTrack;
            msg["playing"] = m.Playing;
            msg["title"] = m.Title ?? "";
            msg["subtitle"] = m.Subtitle ?? "";
            msg["coverUrl"] = m.CoverUrl ?? "";
            msg["fallbackCoverDataUri"] = m.FallbackCoverDataUri ?? "";
            msg["positionMs"] = Math.Round(m.PositionMs, 1);
            msg["durationMs"] = Math.Round(m.DurationMs, 1);
            Post(msg);
        }

        private void PushTickMessage()
        {
            WidgetMusicSnapshot m = _music ?? new WidgetMusicSnapshot();
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "widgetTick";
            msg["playing"] = m.Playing;
            msg["positionMs"] = Math.Round(m.PositionMs, 1);
            msg["durationMs"] = Math.Round(m.DurationMs, 1);
            if (_manifest.Capabilities.Contains("audio"))
            {
                double[] bars = new double[4];
                for (int i = 0; i < 4; i++) bars[i] = Math.Round(_lastBars[i], 3);
                msg["bars"] = bars;
            }
            Post(msg);
        }

        private void PushReaderMessage()
        {
            WidgetReaderSnapshot r = _reader ?? new WidgetReaderSnapshot();
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "widgetReader";
            msg["active"] = r.Active;
            msg["bookId"] = r.BookId ?? "";
            msg["bookName"] = r.BookName ?? "";
            msg["chapterTitle"] = r.ChapterTitle ?? "";
            msg["chapterIndex"] = r.ChapterIndex;
            msg["chapterCount"] = r.ChapterCount;
            msg["excerpt"] = r.Excerpt ?? "";
            msg["lineIndex"] = r.LineIndex;
            msg["lineCount"] = r.LineCount;
            msg["progressText"] = r.ProgressText ?? "";
            msg["ttsPlaying"] = r.TtsPlaying;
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
                Log.Write("widgets: post failed (" + WidgetId + "): " + ex.Message);
            }
        }

        private static string BuildHostBridgeScript(string hostTag, string widgetId)
        {
            string tagJson = EscapeJsString(hostTag);
            string idJson = EscapeJsString(widgetId);
            return
                "(function(){" +
                "var tag=" + tagJson + ";" +
                "function stampTitle(){" +
                  "try{var t=document.title||'';if(t.indexOf(tag)<0)document.title=(t?t+' ':'')+tag;}catch(e){}" +
                "}" +
                "stampTitle();" +
                "if(document.addEventListener){document.addEventListener('DOMContentLoaded',stampTitle);}" +
                "var listeners={};" +
                "var cache={id:" + idJson + ",theme:null,music:null,tick:null,reader:null,visibility:{visible:true,suspended:false}};" +
                "function post(obj){try{if(window.chrome&&window.chrome.webview)window.chrome.webview.postMessage(obj);}catch(e){}}" +
                "function emit(type,data){" +
                  "var arr=listeners[type];if(arr){for(var i=0;i<arr.length;i++){try{arr[i](data);}catch(e){}}}" +
                  "var all=listeners['*'];if(all){for(var j=0;j<all.length;j++){try{all[j](data);}catch(e){}}}" +
                  "try{window.dispatchEvent(new CustomEvent('penguin-widget',{detail:data}));}catch(e){}" +
                "}" +
                "if(window.chrome&&window.chrome.webview&&window.chrome.webview.addEventListener){" +
                  "window.chrome.webview.addEventListener('message',function(e){" +
                    "var d=e&&e.data;if(!d||!d.type)return;" +
                    "if(d.type==='widgetTheme')cache.theme=d;" +
                    "else if(d.type==='widgetMusic')cache.music=d;" +
                    "else if(d.type==='widgetTick')cache.tick=d;" +
                    "else if(d.type==='widgetReader')cache.reader=d;" +
                    "else if(d.type==='widgetVisibility')cache.visibility=d;" +
                    "else if(d.type==='widgetInit')cache.init=d;" +
                    "emit(d.type,d);" +
                  "});" +
                "}" +
                "var dragState=null;" +
                "window.addEventListener('pointerdown',function(e){" +
                  "if(e.button!==0)return;" +
                  "if(e.target&&e.target.closest&&e.target.closest('button,a,input,select,textarea,[data-no-drag]'))return;" +
                  "dragState={x:e.clientX,y:e.clientY,active:false,pid:e.pointerId,el:e.target};" +
                "},true);" +
                "window.addEventListener('pointermove',function(e){" +
                  "if(!dragState)return;" +
                  "if((e.buttons&1)===0){if(dragState.active)post({cmd:'dragEnd'});dragState=null;return;}" +
                  "if(!dragState.active){" +
                    "var dx=e.clientX-dragState.x,dy=e.clientY-dragState.y;" +
                    "if(dx*dx+dy*dy<16)return;" +
                    "dragState.active=true;" +
                    "try{if(dragState.el&&dragState.el.setPointerCapture)dragState.el.setPointerCapture(dragState.pid);}catch(err){}" +
                    "post({cmd:'dragStart'});" +
                  "}" +
                  "post({cmd:'dragMove'});" +
                "},true);" +
                "function finishDrag(){" +
                  "if(!dragState)return;" +
                  "if(dragState.active)post({cmd:'dragEnd'});" +
                  "dragState=null;" +
                "}" +
                "window.addEventListener('pointerup',finishDrag,true);" +
                "window.addEventListener('pointercancel',finishDrag,true);" +
                "window.addEventListener('contextmenu',function(e){e.preventDefault();post({cmd:'contextMenu'});});" +
                "window.penguinWidget={" +
                  "id:" + idJson + "," +
                  "on:function(type,fn){if(typeof fn!=='function')return;if(!listeners[type])listeners[type]=[];listeners[type].push(fn);}," +
                  "send:function(obj){post(obj);}," +
                  "openPanel:function(){post({cmd:'openPanel'});}," +
                  "getState:function(){return cache;}," +
                  "music:{" +
                    "toggle:function(){post({cmd:'music',action:'toggle'});}," +
                    "prev:function(){post({cmd:'music',action:'prev'});}," +
                    "next:function(){post({cmd:'music',action:'next'});}," +
                    "seek:function(ms){post({cmd:'music',action:'seek',positionMs:Number(ms)||0});}" +
                  "}," +
                  "reader:{" +
                    "prevPage:function(){post({cmd:'reader',action:'prevPage'});}," +
                    "nextPage:function(){post({cmd:'reader',action:'nextPage'});}," +
                    "prevChapter:function(){post({cmd:'reader',action:'prevChapter'});}," +
                    "nextChapter:function(){post({cmd:'reader',action:'nextChapter'});}," +
                    "openReader:function(){post({cmd:'reader',action:'openReader'});}," +
                    "toggleFloat:function(){post({cmd:'reader',action:'toggleFloat'});}" +
                  "}" +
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

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _suspendGen++;
            if (_hostPatchTimer != null) _hostPatchTimer.Stop();
            try { Close(); }
            catch (Exception) { }
            try { if (_view != null) _view.Dispose(); }
            catch (Exception) { }
        }
    }
}
