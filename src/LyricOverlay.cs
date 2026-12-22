using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// M30: the lyric layer lifted above every window. One layered WPF window per screen
    /// (AllowsTransparency + Topmost), each hosting a WebView2CompositionControl. The M30
    /// spike proved this is the combination that shows OTHER windows through the transparent
    /// pixels: the composition control draws into the WPF visual tree with no child HWND
    /// (a windowed WebView2 is a child HWND and ignores the layered alpha, and
    /// DwmExtendFrameIntoClientArea went 40% black). All screens share one layer for now.
    ///
    /// The page is an empty transparent document with the SAME renderer the desktop layer
    /// uses (Lyrics.Script), inlined into one NavigateToString - never
    /// AddScriptToExecuteOnDocumentCreatedAsync, which would stack a second renderer on
    /// every song change and paint two canvases over each other. Clock and document arrive
    /// over the existing penguin-clock / penguin-lyric messages; the renderer builds its own
    /// canvas and connects itself, so no bridge is needed here.
    /// </summary>
    internal sealed class LyricOverlay : IDisposable
    {
        private readonly List<LyricOverlayWindow> _windows = new List<LyricOverlayWindow>();
        // The constructor Show()s every window once so Loaded can fire (WebView2 warms up
        // even while the panel is in front). That physical show is NOT an engine decision:
        // _shown only tracks SetVisible's last verdict, and the first verdict must always
        // apply - otherwise an overlay created while the panel is away early-returns on
        // visible == _shown and never logs "overlay shown" (M30 B5).
        private bool _shown;
        private bool _decided;
        private bool _disposed;

        public LyricOverlay()
        {
            try
            {
                foreach (WF.Screen screen in WF.Screen.AllScreens)
                {
                    LyricOverlayWindow window = new LyricOverlayWindow(screen);
                    _windows.Add(window);
                    // Show once so SourceInitialized (styles) and Loaded (WebView2) run even
                    // while the panel is in front; SetVisible hides it again right after.
                    window.Show();
                }
            }
            catch (Exception)
            {
                // Never leave half of the screens covered by windows we cannot manage.
                foreach (LyricOverlayWindow window in _windows) window.Dispose();
                _windows.Clear();
                throw;
            }
        }

        /// <summary>Same renderer text as the desktop layer; unchanged text does nothing.</summary>
        public void SetRenderer(string script)
        {
            foreach (LyricOverlayWindow window in _windows) window.SetRenderer(script);
        }

        public void SetDoc(Dictionary<string, object> doc)
        {
            foreach (LyricOverlayWindow window in _windows) window.SetDoc(doc);
        }

        /// <summary>Called from the engine's existing music tick - no second clock.</summary>
        public void SetClock(double positionMs, bool playing, double durationMs)
        {
            SetClock(positionMs, playing, durationMs, 1.0);
        }

        public void SetClock(double positionMs, bool playing, double durationMs, double speedRatio)
        {
            foreach (LyricOverlayWindow window in _windows) window.SetClock(positionMs, playing, durationMs, speedRatio);
        }

        /// <summary>M25: both lyric layers eat the same clock, so both carry the same clockHz.</summary>
        public void SetClockHz(int hz)
        {
            foreach (LyricOverlayWindow window in _windows) window.SetClockHz(hz);
        }

        /// <summary>M22: the same analysis cache the desktop layers read - one row, one index rule.</summary>
        public void SetAudio(Audio audio)
        {
            foreach (LyricOverlayWindow window in _windows) window.SetAudio(audio);
        }

        /// <summary>M34: both lyric layers eat the same pause switch, so both carry the same motion.</summary>
        public void SetMotion(bool on)
        {
            foreach (LyricOverlayWindow window in _windows) window.SetMotion(on);
        }

        public void SetWebViewSuspend(bool on)
        {
            foreach (LyricOverlayWindow window in _windows) window.WebViewSuspend = on;
        }

        /// <summary>Hide()/Show(), never opacity: a hidden overlay must not keep painting.</summary>
        public void SetVisible(bool visible, string why)
        {
            if (_disposed || (_decided && visible == _shown)) return;
            _decided = true;
            _shown = visible;
            foreach (LyricOverlayWindow window in _windows) window.SetShown(visible);
            Log.Write(visible ? "lyric: overlay shown" : "lyric: overlay hidden (" + why + ")");
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            foreach (LyricOverlayWindow window in _windows) window.Dispose();
            _windows.Clear();
        }
    }

    /// <summary>One screen's overlay window. Everything runs on the WPF dispatcher thread.</summary>
    internal sealed class LyricOverlayWindow : Window
    {
        private readonly WF.Screen _screen;
        private readonly WebView2CompositionControl _view;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly string _hostTag;

        private string _renderer;       // the text the current page was built from
        private bool _initialising;
        private bool _ready;            // CoreWebView2 is up
        private bool _pageReady;        // a navigation finished: the renderer is listening
        private bool _shown = true;
        private bool _docDirty;
        public bool WebViewSuspend = true;
        private int _suspendGen;
        private bool _isSuspended;
        private bool _disposed;
        private IntPtr _chromeHost;
        private DispatcherTimer _hostPatchTimer;
        private int _hostPatchAttempts;
        private Dictionary<string, object> _doc;
        private double _positionMs;
        private bool _playing;
        private double _durationMs;
        private double _speedRatio = 1.0;
        private int _clockHz = 30;      // M25: nominal rate, handed over by the engine
        private Audio _audio;           // M22: the engine's analysis cache (null until SetAudio)
        private bool _motion = true;    // M34: the user's pause switch (ini ui_motion)

        private const string MessageBridge =
            "(function(){window.__pwIsLyricOnlyPage=true;" +
            "try{if(typeof CanvasRenderingContext2D!=='undefined'){var p=CanvasRenderingContext2D.prototype;" +
            "if(p&&!p.__pwClearGuard){var oF=p.fillText,oC=p.clearRect;" +
            "p.fillText=function(){if(this.shadowBlur>0){var sc=1;try{if(typeof this.getTransform==='function'){" +
            "var m=this.getTransform(),d=window.devicePixelRatio||1;" +
            "sc=Math.max(1,(Math.hypot(m.a,m.b)/d)||1,(Math.hypot(m.c,m.d)/d)||1);}}catch(e){}" +
            "var off=Math.max(Math.abs(this.shadowOffsetX||0),Math.abs(this.shadowOffsetY||0));" +
            "this.__pwShadowBleed=Math.max(this.__pwShadowBleed||0,Math.min(96,Math.max(24,Math.ceil((this.shadowBlur*2.5+off)*sc)+8)));}" +
            "return oF.apply(this,arguments);};" +
            "p.clearRect=function(x,y,w,h){var cv=this.canvas;" +
            "if(cv&&w>0&&h>0){var d=window.devicePixelRatio||1,cw=cv.width/d,ch=cv.height/d;" +
            "if(cw>0&&ch>0&&(x>1||y>1||w<cw-2||h<ch-2)){var pad=Math.max(24,this.__pwShadowBleed||0)," +
            "nx=Math.floor(x-pad),ny=Math.floor(y-pad),nw=Math.ceil(x+w+pad)-nx,nh=Math.ceil(y+h+pad)-ny;" +
            "return oC.call(this,nx,ny,nw,nh);}}return oC.apply(this,arguments);};p.__pwClearGuard=true;}}}catch(e){}" +
            "if(window.chrome&&window.chrome.webview&&window.chrome.webview.addEventListener){" +
            "window.chrome.webview.addEventListener('message',function(e){" +
            "var d=e&&e.data;if(d&&(d.type==='penguin-clock'||d.type==='penguin-lyric')){" +
            "try{window.dispatchEvent(new MessageEvent('message',{data:d}));}catch(err){}" +
            "if(d.type==='penguin-lyric'&&d.doc&&d.doc.lines&&d.doc.lines.length){" +
            "try{var api=window.penguinLyric;" +
            "if(api&&typeof api.hasDoc==='function'&&!api.hasDoc()&&typeof api.setDoc==='function')api.setDoc(d.doc);" +
            "}catch(err){}}" +
            "}});}})();";

        public LyricOverlayWindow(WF.Screen screen)
        {
            _screen = screen;
            _hostTag = "LoomLyricOverlayHost-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            Title = "LoomLyricOverlay";
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            AllowDrop = false;
            IsHitTestVisible = false;
            Focusable = false;
            WindowStartupLocation = WindowStartupLocation.Manual;

            _view = new WebView2CompositionControl();
            _view.DefaultBackgroundColor = System.Drawing.Color.Transparent;
            _view.IsHitTestVisible = false;
            _view.Focusable = false;
            Grid root = new Grid();
            root.IsHitTestVisible = false;
            root.Children.Add(_view);
            Content = root;

            SourceInitialized += OnSourceInitialized;
            IsVisibleChanged += delegate { if (IsVisible) EnsureClickThrough(true); };
            SizeChanged += delegate { if (_shown && _ready) ScheduleHostPatch(); };
            LocationChanged += delegate { if (_shown && _ready) ScheduleHostPatch(); };
            // Hide()/Show() can raise Loaded again; Initialise guards itself.
            Loaded += delegate { Initialise(); };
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
            if (!_ready || _view == null) return false;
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
                int nowEx = Native.GetWindowLong(ch, Native.GWL_EXSTYLE);
                Log.Write("lyric: overlay chrome-host patched hwnd=0x" + ch.ToString("X")
                          + " ex=0x" + ex.ToString("X8", CultureInfo.InvariantCulture)
                          + "->0x" + nowEx.ToString("X8", CultureInfo.InvariantCulture)
                          + " pos=" + r.Left + "," + r.Top + "->-32000,-32000");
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

        private void EnsureClickThrough(bool logDrop)
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            int want = ex | Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
            if (want != ex)
            {
                Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, want);
                Native.SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
                    Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOZORDER | Native.SWP_NOACTIVATE | Native.SWP_FRAMECHANGED);
                if (logDrop)
                {
                    int now = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                    Log.Write("lyric: overlay click-through restored (was=0x"
                              + ex.ToString("X8", CultureInfo.InvariantCulture)
                              + " now=0x" + now.ToString("X8", CultureInfo.InvariantCulture) + ")");
                }
            }
        }

        private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == Native.WM_NCHITTEST)
            {
                handled = true;
                return new IntPtr(Native.HTTRANSPARENT);
            }
            if (msg == Native.WM_MOUSEACTIVATE)
            {
                handled = true;
                return new IntPtr(Native.MA_NOACTIVATE);
            }
            return IntPtr.Zero;
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            // WPF's Left/Top/Width/Height are DIPs while Screen.Bounds is pixels (this machine
            // runs at 125%): handing pixels to WPF directly would misplace the window.
            HwndSource source = PresentationSource.FromVisual(this) as HwndSource;
            double sx = source != null && source.CompositionTarget != null
                ? source.CompositionTarget.TransformToDevice.M11 : 1.0;
            double sy = source != null && source.CompositionTarget != null
                ? source.CompositionTarget.TransformToDevice.M22 : 1.0;
            if (sx <= 0) sx = 1.0;
            if (sy <= 0) sy = 1.0;
            System.Drawing.Rectangle b = _screen.Bounds;
            Left = b.X / sx;
            Top = b.Y / sy;
            Width = b.Width / sx;
            Height = b.Height / sy;

            if (source != null) source.AddHook(WndProc);

            // Click-through: the overlay must never eat a click meant for the window below.
            // Native.SetWindowLong is the 32-bit flavour (Interop.cs has no SetWindowLongPtr);
            // that is safe here because WS_EX_TRANSPARENT / NOACTIVATE / TOOLWINDOW all live
            // in the low 32 bits of GWL_EXSTYLE - no pointer-sized value is involved.
            EnsureClickThrough(false);
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            int read = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Log.Write("lyric: overlay styles=0x" + read.ToString("X8", CultureInfo.InvariantCulture));
        }

        private async void Initialise()
        {
            if (_initialising) return;
            _initialising = true;
            try
            {
                // Same pin as WebWallpaper.Initialise: without it every await inside WebView2
                // would resume on the thread pool, where it refuses to touch its controller.
                if (!(System.Threading.SynchronizationContext.Current
                      is System.Windows.Threading.DispatcherSynchronizationContext))
                {
                    System.Threading.SynchronizationContext.SetSynchronizationContext(
                        new System.Windows.Threading.DispatcherSynchronizationContext(_view.Dispatcher));
                }
                // The SAME environment as the desktop pages (same webview2-data folder, same
                // flags): a second set of options would be refused with "different options".
                CoreWebView2Environment environment = await WebWallpaper.Environment();
                await _view.EnsureCoreWebView2Async(environment);
                try { _view.CoreWebView2.IsMuted = true; } catch (Exception) { }

                CoreWebView2Settings settings = _view.CoreWebView2.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;

                _view.CoreWebView2.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e)
                {
                    Log.Write("lyric: overlay process failed (" + e.ProcessFailedKind + ")");
                };
                _view.CoreWebView2.NavigationCompleted += OnNavigationCompleted;
                _ready = true;
                Navigate();
            }
            catch (Exception ex)
            {
                Log.Write("lyric: overlay cannot start WebView2: " + ex);
            }
        }

        /// <summary>Swaps the renderer only when the text really changed (song change, edit).</summary>
        public void SetRenderer(string script)
        {
            string text = script ?? "";
            if (text == _renderer) return;
            _renderer = text;
            if (_ready) Navigate();
        }

        /// <summary>
        /// One self-contained document per renderer. A literal "</script" inside the renderer
        /// would close the inline tag early, so it is escaped to "<\/script" (the same string
        /// to JavaScript, a different byte sequence to the HTML parser).
        /// </summary>
        private void Navigate()
        {
            _pageReady = false;
            string renderer = Regex.Replace(_renderer ?? "", "</script", "<\\/script", RegexOptions.IgnoreCase);
            string html = "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>"
                + _hostTag + "</title><style>"
                + "html,body{margin:0;height:100%;background:transparent;overflow:hidden}"
                + "canvas#penguin-lyric-layer{width:100%;height:100%}"
                + "</style></head><body><script>" + MessageBridge + "</script><script>" + renderer + "</script></body></html>";
            try
            {
                _view.CoreWebView2.NavigateToString(html);
            }
            catch (Exception ex)
            {
                Log.Write("lyric: overlay navigate failed: " + ex.Message);
            }
        }

        /// <summary>The page is up: hand it the document and the latest clock sample.</summary>
        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (!e.IsSuccess)
            {
                Log.Write("lyric: overlay page failed to load (" + e.WebErrorStatus + ")");
                return;
            }
            _pageReady = true;
            ScheduleHostPatch();
            if (_shown)
            {
                SendDoc();
                PostClock();
            }
            else
            {
                _docDirty = _doc != null;
                if (WebViewSuspend && !_disposed) ScheduleSuspendAsync(++_suspendGen);
            }
            Log.Write("lyric: overlay page ready");
        }

        public void SetDoc(Dictionary<string, object> doc)
        {
            _doc = doc;
            _docDirty = true;
            if (_pageReady && _shown) SendDoc();
        }

        public void SetClock(double positionMs, bool playing, double durationMs)
        {
            SetClock(positionMs, playing, durationMs, 1.0);
        }

        public void SetClock(double positionMs, bool playing, double durationMs, double speedRatio)
        {
            _positionMs = positionMs;
            _playing = playing;
            _durationMs = durationMs;
            _speedRatio = (double.IsNaN(speedRatio) || double.IsInfinity(speedRatio) || speedRatio <= 0) ? 1.0 : speedRatio;
            if (_pageReady && _shown) PostClock();
        }

        public void SetClockHz(int hz)
        {
            _clockHz = hz;
        }

        public void SetMotion(bool on)
        {
            _motion = on;   // the next PostClock carries it; the renderer also reads matchMedia
        }

        public void SetAudio(Audio audio)
        {
            _audio = audio;
        }

        public void SetShown(bool shown)
        {
            if (_shown == shown) return;
            _shown = shown;
            // Hide()/Show() the window only. Collapsing the composition control itself was
            // tried and breaks it: collapsed while the core initialises, it never presents
            // again after becoming visible (M30 smoke: pure backdrop, zero lyric pixels).
            if (shown)
            {
                _suspendGen++;
                ResumeIfSuspended();
                Show();
                EnsureClickThrough(true);
                ScheduleHostPatch();
                if (_pageReady)
                {
                    if (_docDirty) SendDoc();
                    PostClock();
                }
            }
            else
            {
                if (_pageReady) PostClockWithPlaying(false);
                Hide();
                Log.Write("lyric: overlay idle (clock paused)");
                if (WebViewSuspend && _ready && !_disposed) ScheduleSuspendAsync(++_suspendGen);
            }
        }

        private async void ScheduleSuspendAsync(int gen)
        {
            try
            {
                await Task.Delay(400);
                if (_disposed || _shown || !_ready || !WebViewSuspend || gen != _suspendGen) return;
                CoreWebView2 core = _view != null ? _view.CoreWebView2 : null;
                if (core == null) return;
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low; }
                catch (Exception) { }
                bool ok = await core.TrySuspendAsync();
                if (!ok && !_disposed && !_shown && WebViewSuspend && gen == _suspendGen)
                {
                    WebViewSuspendHelper.SetCompositionVisible(_view, false);
                    await Task.Delay(150);
                    if (_disposed || _shown || !WebViewSuspend || gen != _suspendGen)
                    {
                        if (!_disposed) WebViewSuspendHelper.SetCompositionVisible(_view, true);
                        return;
                    }
                    ok = await core.TrySuspendAsync();
                }
                if (_disposed || _shown || !WebViewSuspend || gen != _suspendGen)
                {
                    if (!_disposed)
                    {
                        WebViewSuspendHelper.SetCompositionVisible(_view, true);
                        if (ok) ResumeIfSuspended();
                    }
                    return;
                }
                _isSuspended = ok;
                Log.Write("lyric: overlay suspended (trySuspend=" + ok + ")");
            }
            catch (Exception ex)
            {
                if (!_disposed) WebViewSuspendHelper.SetCompositionVisible(_view, true);
                Log.Write("lyric: overlay suspend failed: " + ex.Message);
            }
        }

        private void ResumeIfSuspended()
        {
            if (_view == null) return;
            CoreWebView2 core = null;
            try { core = _view.CoreWebView2; }
            catch (Exception) { }
            bool wasSuspended = _isSuspended || (core != null && core.IsSuspended);
            _isSuspended = false;
            if (core != null && wasSuspended)
            {
                try { core.Resume(); }
                catch (Exception ex) { Log.Write("lyric: overlay resume failed: " + ex.Message); }
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                catch (Exception) { }
            }
            WebViewSuspendHelper.SetCompositionVisible(_view, true);
        }

        // Message shapes are exactly WebWallpaper's (Sources.cs): the renderer cannot tell
        // whether it lives on the desktop or up here.
        private void SendDoc()
        {
            if (_doc == null) return;
            _docDirty = false;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "penguin-lyric";
            message["doc"] = _doc;
            Post(message);
        }

        private void PostClock()
        {
            PostClockWithPlaying(_playing);
        }

        private void PostClockWithPlaying(bool playing)
        {
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "penguin-clock";
            message["positionMs"] = Math.Round(_positionMs, 1);
            message["playing"] = playing;
            message["durationMs"] = Math.Round(_durationMs, 1);
            message["clockHz"] = _clockHz;   // M25: same shape as WebWallpaper.PostClock
            message["motion"] = _motion ? 1 : 0;   // M34: same shape as WebWallpaper.PostClock
            if (Math.Abs(_speedRatio - 1.0) > 0.001) message["speed"] = Math.Round(_speedRatio, 3);
            // M22: the overlay hosts a lyric renderer - subscribed by default, same fields
            // (and the same cached frames) as the desktop layer and the panel tick.
            if (_audio != null) _audio.AddFields(message, _positionMs);
            Post(message);
        }

        private void Post(Dictionary<string, object> payload)
        {
            try
            {
                _view.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (Exception ex)
            {
                Log.Write("lyric: overlay post failed: " + ex.Message);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _suspendGen++;
            if (_hostPatchTimer != null) _hostPatchTimer.Stop();
            try { Close(); }
            catch (Exception) { }
            try { _view.Dispose(); }
            catch (Exception) { }
        }
    }
}
