using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    /// <summary>
    /// Focusable, resizable, pinnable transparent WebView2CompositionControl tool window
    /// for widgets/lyric-tapper/. Intentionally omits WS_EX_NOACTIVATE / MA_NOACTIVATE so
    /// keyboard tapping works natively with zero focus friction.
    /// </summary>
    internal sealed class LyricTapperWindow : Window, IDisposable
    {
        private readonly Settings _config;
        private readonly string _widgetsRootDir;
        private readonly WidgetWebView2 _view;
        private readonly JavaScriptSerializer _json;
        private readonly DispatcherTimer _saveTimer;
        private readonly string _hostTag;

        private bool _initialising;
        private bool _ready;
        private bool _pageReady;
        private bool _forceClosing;
        private bool _disposed;
        private bool _motion = true;
        private string _accentHex = "#5CE1E6";

        private IntPtr _chromeHost;
        private DispatcherTimer _hostPatchTimer;
        private int _hostPatchAttempts;

        private bool _resizing;
        private POINT _resizeStartPx;
        private double _resizeStartW;
        private double _resizeStartH;
        private double _resizeScaleX = 1.0;
        private double _resizeScaleY = 1.0;

        private Dictionary<string, object> _dirtyDraft;

        public event Action<string, Dictionary<string, object>> CommandReceived;
        public event Action PageReady;
        public event Action ClosedByUser;

        public LyricTapperWindow(Settings config, string widgetsRootDir, bool topmost, string accentHex, bool motion)
        {
            _config = config;
            _widgetsRootDir = widgetsRootDir ?? DesktopWidgetStore.DefaultWidgetsDir();
            _json = CreateSerializer();
            _hostTag = "LoomLyricTapper-" + Guid.NewGuid().ToString("N").Substring(0, 6);
            if (!string.IsNullOrEmpty(accentHex)) _accentHex = accentHex;
            _motion = motion;

            Title = "Loom 歌词打歌台";
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = true;
            ShowActivated = true;
            Topmost = topmost;
            MinWidth = LyricTapperPolicy.MinWidth;
            MinHeight = LyricTapperPolicy.MinHeight;
            WindowStartupLocation = WindowStartupLocation.Manual;

            Rect initRect = LoadSavedBounds();
            Left = initRect.Left;
            Top = initRect.Top;
            Width = initRect.Width;
            Height = initRect.Height;

            _view = new WidgetWebView2();
            _view.DefaultBackgroundColor = System.Drawing.Color.Transparent;
            _view.Focusable = true;
            Grid root = new Grid();
            root.Background = Brushes.Transparent;
            root.Children.Add(_view);
            Content = root;

            _saveTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _saveTimer.Interval = TimeSpan.FromMilliseconds(400);
            _saveTimer.Tick += delegate
            {
                _saveTimer.Stop();
                SaveBounds();
            };

            LocationChanged += delegate { ScheduleSaveBounds(); if (_ready) ScheduleHostPatch(); };
            SizeChanged += delegate { ScheduleSaveBounds(); if (_ready) ScheduleHostPatch(); };
            Loaded += delegate { InitializeWebView(); };
            Closing += OnWindowClosing;
        }

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            return s;
        }

        private Rect LoadSavedBounds()
        {
            Rect wa = SystemParameters.WorkArea;
            double left = ParseConfigDouble("lyric_tapper_left", double.NaN);
            double top = ParseConfigDouble("lyric_tapper_top", double.NaN);
            double width = ParseConfigDouble("lyric_tapper_width", LyricTapperPolicy.DefaultWidth);
            double height = ParseConfigDouble("lyric_tapper_height", LyricTapperPolicy.DefaultHeight);
            return LyricTapperPolicy.ClampBounds(left, top, width, height, wa);
        }

        private double ParseConfigDouble(string key, double fallback)
        {
            if (_config == null) return fallback;
            string raw = _config.Get(key, null);
            if (string.IsNullOrEmpty(raw)) return fallback;
            double v;
            return double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : fallback;
        }

        private void ScheduleSaveBounds()
        {
            if (_disposed || _forceClosing || _config == null) return;
            _saveTimer.Stop();
            _saveTimer.Start();
        }

        private void SaveBounds()
        {
            if (_config == null || _disposed) return;
            try
            {
                if (ActualWidth < LyricTapperPolicy.MinWidth || ActualHeight < LyricTapperPolicy.MinHeight) return;
                _config.Set("lyric_tapper_left", ((int)Math.Round(Left)).ToString(CultureInfo.InvariantCulture));
                _config.Set("lyric_tapper_top", ((int)Math.Round(Top)).ToString(CultureInfo.InvariantCulture));
                _config.Set("lyric_tapper_width", ((int)Math.Round(ActualWidth)).ToString(CultureInfo.InvariantCulture));
                _config.Set("lyric_tapper_height", ((int)Math.Round(ActualHeight)).ToString(CultureInfo.InvariantCulture));
                _config.Save();
            }
            catch (Exception ex)
            {
                Log.Write("tapper: save bounds failed: " + ex.Message);
            }
        }

        public void BringToFront()
        {
            if (_disposed) return;
            try
            {
                if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
                if (!IsVisible) Show();
                Activate();
                if (_view != null) _view.Focus();
            }
            catch (Exception) { }
        }

        public Dictionary<string, object> TakeDirtyDraft()
        {
            Dictionary<string, object> copy = _dirtyDraft;
            _dirtyDraft = null;
            return copy;
        }

        public void ClearDirtyDraft()
        {
            _dirtyDraft = null;
        }

        public void PushTheme(string accentHex, bool motion)
        {
            if (!string.IsNullOrEmpty(accentHex)) _accentHex = accentHex;
            _motion = motion;
            if (!_pageReady || _disposed) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "tapperTheme";
            msg["accent"] = _accentHex;
            msg["motion"] = _motion ? 1 : 0;
            PostMessage(msg);
        }

        public void PushTick(double positionMs, bool playing, double durationMs, double speed, Audio audio)
        {
            if (!_pageReady || _disposed) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "tapperTick";
            msg["positionMs"] = Math.Round(positionMs, 1);
            msg["durationMs"] = Math.Round(durationMs, 1);
            msg["playing"] = playing;
            msg["speed"] = Math.Round(LyricTapperPolicy.ClampSpeedRatio(speed), 3);
            if (audio != null) audio.AddFields(msg, positionMs);
            PostMessage(msg);
        }

        public void PostMessage(Dictionary<string, object> payload)
        {
            if (_disposed || !_ready || _view == null || payload == null) return;
            try
            {
                CoreWebView2 core = _view.CoreWebView2;
                if (core != null)
                {
                    core.PostWebMessageAsJson(_json.Serialize(payload));
                }
            }
            catch (Exception ex)
            {
                Log.Write("tapper: post failed: " + ex.Message);
            }
        }

        private async void InitializeWebView()
        {
            if (_initialising || _disposed || _view == null) return;
            _initialising = true;
            try
            {
                if (!(System.Threading.SynchronizationContext.Current is DispatcherSynchronizationContext))
                {
                    System.Threading.SynchronizationContext.SetSynchronizationContext(
                        new DispatcherSynchronizationContext(_view.Dispatcher));
                }

                CoreWebView2Environment env = await WebWallpaper.Environment();
                if (_disposed) return;
                await _view.EnsureCoreWebView2Async(env);
                if (_disposed) return;

                CoreWebView2 core = _view.CoreWebView2;
                try { core.IsMuted = true; } catch (Exception) { }
                CoreWebView2Settings settings = core.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;

                core.SetVirtualHostNameToFolderMapping(
                    "penguin-widgets.local",
                    _widgetsRootDir,
                    CoreWebView2HostResourceAccessKind.Allow);

                string bridgeScript = BuildBridgeScript(_hostTag);
                await core.AddScriptToExecuteOnDocumentCreatedAsync(bridgeScript);
                if (_disposed) return;

                core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e)
                {
                    Log.Write("tapper: webview process failed (" + e.ProcessFailedKind + ")");
                };
                core.WebMessageReceived += OnWebMessage;
                core.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs e)
                {
                    if (!e.IsSuccess)
                    {
                        Log.Write("tapper: navigation failed (" + e.WebErrorStatus + ")");
                        return;
                    }
                    ScheduleHostPatch();
                };

                string ver = DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture);
                _ready = true;
                core.Navigate("https://penguin-widgets.local/lyric-tapper/index.html?v=" + ver);
            }
            catch (Exception ex)
            {
                Log.Write("tapper: WebView2 init failed: " + ex.Message);
            }
        }

        private static string BuildBridgeScript(string hostTag)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("(function(){");
            sb.Append("function stamp(){try{var t=document.title||'';if(t.indexOf('");
            sb.Append(hostTag);
            sb.Append("')<0)document.title=(t?t+' ':'')+'");
            sb.Append(hostTag);
            sb.Append("';}catch(e){}}stamp();document.addEventListener('DOMContentLoaded',stamp);");
            sb.Append("if(window.penguinTapper)return;");
            sb.Append("var wv=(window.chrome&&window.chrome.webview)?window.chrome.webview:null;");
            sb.Append("var listeners=[];");
            sb.Append("if(wv&&wv.addEventListener){wv.addEventListener('message',function(e){");
            sb.Append("var d=e&&e.data;if(typeof d==='string'){try{d=JSON.parse(d);}catch(err){return;}}");
            sb.Append("if(!d)return;for(var i=0;i<listeners.length;i++){try{listeners[i](d);}catch(err){}}");
            sb.Append("});}");
            sb.Append("function post(obj){try{if(wv)wv.postMessage(JSON.stringify(obj));}catch(e){}}");
            sb.Append("window.penguinTapper={");
            sb.Append("on:function(fn){if(typeof fn==='function')listeners.push(fn);},");
            sb.Append("send:post,");
            sb.Append("ready:function(){post({cmd:'ready'});},");
            sb.Append("window:{");
            sb.Append("drag:function(){post({cmd:'drag'});},");
            sb.Append("minimize:function(){post({cmd:'minimize'});},");
            sb.Append("close:function(){post({cmd:'close'});},");
            sb.Append("setTopmost:function(on){post({cmd:'setPrefs',topmost:!!on});},");
            sb.Append("resizeStart:function(){post({cmd:'resizeStart'});},");
            sb.Append("resizeMove:function(){post({cmd:'resizeMove'});},");
            sb.Append("resizeEnd:function(){post({cmd:'resizeEnd'});}");
            sb.Append("},");
            sb.Append("music:{");
            sb.Append("playPause:function(){post({cmd:'playPause'});},");
            sb.Append("play:function(){post({cmd:'play'});},");
            sb.Append("pause:function(){post({cmd:'pause'});},");
            sb.Append("prev:function(){post({cmd:'prev'});},");
            sb.Append("next:function(){post({cmd:'next'});},");
            sb.Append("seek:function(ms){post({cmd:'seek',positionMs:Number(ms)||0});},");
            sb.Append("setSpeed:function(r){post({cmd:'setSpeed',speed:Number(r)||1});}");
            sb.Append("},");
            sb.Append("lyric:{");
            sb.Append("preview:function(doc){post({cmd:'previewDoc',doc:doc});},");
            sb.Append("restorePreview:function(){post({cmd:'restorePreview'});},");
            sb.Append("saveManual:function(payload){post(Object.assign({cmd:'saveManual'},payload||{}));},");
            sb.Append("saveDraft:function(payload){post(Object.assign({cmd:'saveDraft'},payload||{}));},");
            sb.Append("syncDirtyDraft:function(payload){post(Object.assign({cmd:'syncDirtyDraft'},payload||{}));},");
            sb.Append("deleteDraft:function(src,id){post({cmd:'deleteDraft',source:src||'',id:id||''});},");
            sb.Append("resetManual:function(src,id){post({cmd:'resetManual',source:src||'',id:id||''});},");
            sb.Append("export:function(format,doc){post({cmd:'export',format:format||'yrc',doc:doc||null});},");
            sb.Append("importTextFile:function(){post({cmd:'importTextFile'});}");
            sb.Append("},");
            sb.Append("prefs:{");
            sb.Append("save:function(p){post(Object.assign({cmd:'setPrefs'},p||{}));}");
            sb.Append("}");
            sb.Append("};");
            sb.Append("})();");
            return sb.ToString();
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (_disposed) return;
            string raw = null;
            try { raw = e.TryGetWebMessageAsString(); }
            catch (Exception) { }
            if (string.IsNullOrEmpty(raw))
            {
                try { raw = e.WebMessageAsJson; }
                catch (Exception) { return; }
            }
            if (string.IsNullOrEmpty(raw)) return;

            Dictionary<string, object> msg;
            try { msg = _json.Deserialize<Dictionary<string, object>>(raw); }
            catch (Exception) { return; }
            if (msg == null) return;

            string cmd = Str(msg, "cmd") ?? "";
            if (cmd == "ready")
            {
                _pageReady = true;
                Action ready = PageReady;
                if (ready != null) ready();
                return;
            }
            if (cmd == "drag")
            {
                try
                {
                    Native.ReleaseCapture();
                    Native.SendMessage(new WindowInteropHelper(this).Handle, Native.WM_NCLBUTTONDOWN,
                        new IntPtr(Native.HTCAPTION), IntPtr.Zero);
                }
                catch (Exception) { }
                return;
            }
            if (cmd == "minimize")
            {
                try { WindowState = WindowState.Minimized; }
                catch (Exception) { }
                return;
            }
            if (cmd == "resizeStart")
            {
                if (Native.GetCursorPos(out _resizeStartPx))
                {
                    _resizeStartW = ActualWidth;
                    _resizeStartH = ActualHeight;
                    ReadDpiScale(out _resizeScaleX, out _resizeScaleY);
                    _resizing = true;
                }
                return;
            }
            if (cmd == "resizeMove")
            {
                if (!_resizing) return;
                POINT cur;
                if (Native.GetCursorPos(out cur))
                {
                    double nw = _resizeStartW + (cur.X - _resizeStartPx.X) / _resizeScaleX;
                    double nh = _resizeStartH + (cur.Y - _resizeStartPx.Y) / _resizeScaleY;
                    Rect next = LyricTapperPolicy.ClampBounds(Left, Top, nw, nh, SystemParameters.WorkArea);
                    Width = next.Width;
                    Height = next.Height;
                }
                return;
            }
            if (cmd == "resizeEnd")
            {
                _resizing = false;
                ScheduleSaveBounds();
                return;
            }
            if (cmd == "syncDirtyDraft")
            {
                object dirtyObj;
                bool isDirty = msg.TryGetValue("dirty", out dirtyObj) && dirtyObj is bool && (bool)dirtyObj;
                if (isDirty)
                {
                    _dirtyDraft = msg;
                }
                else
                {
                    _dirtyDraft = null;
                }
                return;
            }

            Action<string, Dictionary<string, object>> handler = CommandReceived;
            if (handler != null) handler(cmd, msg);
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

        private void ScheduleHostPatch()
        {
            if (!_ready || _disposed) return;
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

        private void OnWindowClosing(object sender, System.ComponentModel.CancelEventArgs e)
        {
            if (_forceClosing) return;
            e.Cancel = true;
            Action handler = ClosedByUser;
            if (handler != null) handler();
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _forceClosing = true;
            _saveTimer.Stop();
            SaveBounds();
            if (_hostPatchTimer != null) _hostPatchTimer.Stop();
            try { Close(); }
            catch (Exception) { }
            try { _view.Dispose(); }
            catch (Exception) { }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }
    }
}
