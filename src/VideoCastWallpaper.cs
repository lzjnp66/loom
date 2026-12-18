using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Controls;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using MediaBrushes = System.Windows.Media.Brushes;

namespace PenguinWall
{
    /// <summary>
    /// §3.5 V3 桌面壁纸层影视投放源：挂载在目标显示器 Surface 中，承载纯播放 + 弹幕 + 字幕页，
    /// 支持跨集热更新、全屏游戏挂起/秒级恢复与受控音量（不强制静音）。
    /// </summary>
    internal sealed class VideoCastWallpaper : WallpaperSource
    {
        private readonly Canvas _canvas;
        private readonly WebView2 _view;
        private readonly Rectangle _bounds;
        private readonly JavaScriptSerializer _json = CreateSerializer();
        private readonly string _tempFile;
        private readonly Uri _uri;

        private VideoPlaybackSpec _spec;
        private bool _initialising;
        private bool _ready;
        private bool _pageReady;
        private bool _suspended;
        private bool _isSuspended;
        private int _suspendGen;
        private bool _disposed;

        public double CurrentTime { get; private set; }
        public double Duration { get; private set; }
        public bool Paused { get; private set; }
        public bool DmOn { get; private set; }
        public bool SubOn { get; private set; }
        public int Volume { get; private set; }
        public bool Muted { get; private set; }

        public event Action<Dictionary<string, object>> StateReported;
        public event Action EpisodeEnded;
        public event Action<string> PlaybackError;

        public VideoCastWallpaper(VideoPlaybackSpec spec, double width, double height, Rectangle bounds)
        {
            _spec = spec != null ? spec.Clone() : new VideoPlaybackSpec();
            _bounds = bounds;
            CurrentTime = _spec.CurrentTime;
            Duration = _spec.Duration;
            Paused = _spec.Paused;
            DmOn = _spec.DmOn;
            SubOn = _spec.SubOn;
            Volume = _spec.Volume;
            Muted = _spec.Muted;
            Motion = _spec.Motion;

            _tempFile = VideoSurfacePage.WriteTempPage("cast");
            _uri = new Uri(_tempFile, UriKind.Absolute);

            _view = new WebView2();
            _view.Width = width;
            _view.Height = height;
            _view.DefaultBackgroundColor = Color.Black;

            _canvas = new Canvas();
            _canvas.Width = width;
            _canvas.Height = height;
            _canvas.ClipToBounds = true;
            _canvas.Background = MediaBrushes.Black;
            _canvas.Children.Add(_view);
            Visual = _canvas;
        }

        internal static Task<CoreWebView2Environment> GetVideoEnvironment()
        {
            return WebWallpaper.Environment();
        }

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            return s;
        }

        public override void Start()
        {
            if (_initialising || _disposed) return;
            _initialising = true;
            Initialise();
        }

        private async void Initialise()
        {
            try
            {
                if (!(SynchronizationContext.Current is DispatcherSynchronizationContext))
                {
                    SynchronizationContext.SetSynchronizationContext(
                        new DispatcherSynchronizationContext(_view.Dispatcher));
                }
                CoreWebView2Environment env = await GetVideoEnvironment();
                if (_disposed) return;
                await _view.EnsureCoreWebView2Async(env);
                if (_disposed) return;

                try { _view.CoreWebView2.IsMuted = _spec.Muted || _suspended; }
                catch (Exception) { }

                CoreWebView2Settings settings = _view.CoreWebView2.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;

                _view.CoreWebView2.WebMessageReceived += OnWebMessage;
                _view.CoreWebView2.NavigationCompleted += OnNavigationCompleted;
                _view.CoreWebView2.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e)
                {
                    Log.Write("video-cast: process failed (" + e.ProcessFailedKind + ")");
                };

                _view.CoreWebView2.Navigate(_uri.AbsoluteUri);
                _ready = true;
                if (_suspended)
                {
                    WebViewSuspendHelper.SetVisible(_view, false);
                }
                else
                {
                    WebViewSuspendHelper.SetVisible(_view, true);
                    WebViewSuspendHelper.SyncLayoutAndBounds(_view, _bounds.Width, _bounds.Height, true);
                    RaiseVisualReady("cast-init");
                }
            }
            catch (Exception ex)
            {
                Log.Write("video-cast: init failed: " + ex.Message);
                if (PlaybackError != null) PlaybackError(ex.Message);
            }
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_disposed) return;
            if (!e.IsSuccess)
            {
                Log.Write("video-cast: navigation failed " + e.WebErrorStatus);
                if (PlaybackError != null) PlaybackError("投放页面加载失败：" + e.WebErrorStatus);
                return;
            }
            try { _view.CoreWebView2.IsMuted = _spec.Muted || _suspended; }
            catch (Exception) { }
            if (!_suspended)
            {
                WebViewSuspendHelper.SyncLayoutAndBounds(_view, _bounds.Width, _bounds.Height, true);
                RaiseVisualReady("cast-nav");
            }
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

            string type = Str(msg, "type");
            if (type == "ready")
            {
                _pageReady = true;
                SendInit();
                if (_suspended) SendCommand("suspend", null);
                return;
            }
            if (type == "state")
            {
                ApplyReportedState(msg);
                if (StateReported != null) StateReported(msg);
                return;
            }
            if (type == "ended")
            {
                if (EpisodeEnded != null) EpisodeEnded();
                return;
            }
            if (type == "error")
            {
                string errText = Str(msg, "message") ?? "视频播放异常";
                Log.Write("video-cast: playback error " + errText);
                if (PlaybackError != null) PlaybackError(errText);
            }
        }

        private void ApplyReportedState(Dictionary<string, object> msg)
        {
            object v;
            if (msg.TryGetValue("currentTime", out v) && v != null)
                CurrentTime = ToDouble(v, CurrentTime);
            if (msg.TryGetValue("duration", out v) && v != null)
                Duration = ToDouble(v, Duration);
            if (msg.TryGetValue("paused", out v) && v is bool)
                Paused = (bool)v;
            if (msg.TryGetValue("dmOn", out v) && v is bool)
                DmOn = (bool)v;
            if (msg.TryGetValue("subOn", out v) && v is bool)
                SubOn = (bool)v;
            if (msg.TryGetValue("volume", out v) && v != null)
                Volume = VideoLinkPolicy.ClampVolume((int)Math.Round(ToDouble(v, Volume)));
            if (msg.TryGetValue("muted", out v) && v is bool)
                Muted = (bool)v;

            _spec.CurrentTime = CurrentTime;
            _spec.Duration = Duration;
            _spec.Paused = Paused;
            _spec.DmOn = DmOn;
            _spec.SubOn = SubOn;
            _spec.Volume = Volume;
            _spec.Muted = Muted;
        }

        public void UpdateSpec(VideoPlaybackSpec spec)
        {
            if (spec == null) return;
            _spec = spec.Clone();
            _spec.Motion = Motion;
            CurrentTime = _spec.CurrentTime;
            Duration = _spec.Duration;
            Paused = _spec.Paused;
            DmOn = _spec.DmOn;
            SubOn = _spec.SubOn;
            Volume = _spec.Volume;
            Muted = _spec.Muted;
            if (_ready && _view.CoreWebView2 != null)
            {
                try { _view.CoreWebView2.IsMuted = _spec.Muted || _suspended; }
                catch (Exception) { }
            }
            if (_pageReady) SendInit();
        }

        private void SendInit()
        {
            if (_disposed || !_ready || !_pageReady || _view.CoreWebView2 == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "init";
            VideoPlaybackSpec sendSpec = _spec.Clone();
            sendSpec.Motion = Motion;
            payload["spec"] = sendSpec.ToJsonPayload();
            Post(payload);
        }

        public void SendCommand(string action, Dictionary<string, object> extra)
        {
            if (string.IsNullOrEmpty(action)) return;
            if (action == "setMuted" && extra != null && extra.ContainsKey("value"))
            {
                bool muted = extra["value"] is bool && (bool)extra["value"];
                _spec.Muted = muted;
                Muted = muted;
                if (_ready && _view.CoreWebView2 != null)
                {
                    try { _view.CoreWebView2.IsMuted = muted || _suspended; }
                    catch (Exception) { }
                }
            }
            if (action == "setDanmaku" && extra != null && extra.ContainsKey("value") && extra["value"] is bool)
            {
                DmOn = (bool)extra["value"];
                _spec.DmOn = DmOn;
            }
            Dictionary<string, object> payload = extra != null
                ? new Dictionary<string, object>(extra)
                : new Dictionary<string, object>();
            payload["type"] = "cmd";
            payload["action"] = action;
            Post(payload);
        }

        private void Post(Dictionary<string, object> payload)
        {
            if (_disposed || _view == null || _view.CoreWebView2 == null) return;
            try
            {
                _view.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (Exception ex)
            {
                Log.Write("video-cast: post failed " + ex.Message);
            }
        }

        public override void Suspend()
        {
            Suspend("unknown");
        }

        public override void Suspend(string reason)
        {
            _suspended = true;
            int gen = ++_suspendGen;
            WebViewSuspendHelper.SetVisible(_view, false);
            if (_ready && _view.CoreWebView2 != null)
            {
                try { _view.CoreWebView2.IsMuted = true; }
                catch (Exception) { }
                SendCommand("suspend", null);
                ScheduleSuspendAsync(gen);
            }
            Log.Write("video-cast: suspended (" + (reason ?? "unknown") + ")");
        }

        public override void Resume()
        {
            Resume("unknown");
        }

        public override void Resume(string reason)
        {
            _suspended = false;
            _suspendGen++;
            ResumeIfSuspended();
            WebViewSuspendHelper.SetVisible(_view, true);
            if (_ready)
            {
                if (_view.CoreWebView2 != null)
                {
                    try { _view.CoreWebView2.IsMuted = _spec.Muted; }
                    catch (Exception) { }
                }
                WebViewSuspendHelper.SyncLayoutAndBounds(_view, _bounds.Width, _bounds.Height, true);
                RaiseVisualReady("cast-resume");
                SendCommand("resume", null);
            }
            Log.Write("video-cast: resumed (" + (reason ?? "unknown") + ")");
        }

        private async void ScheduleSuspendAsync(int gen)
        {
            try
            {
                await Task.Delay(400);
                if (_disposed || !_suspended || !_ready || gen != _suspendGen) return;
                CoreWebView2 core = _view != null ? _view.CoreWebView2 : null;
                if (core == null) return;
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low; }
                catch (Exception) { }
                bool ok = await core.TrySuspendAsync();
                if (_disposed || !_suspended || gen != _suspendGen)
                {
                    if (ok && !_disposed) ResumeIfSuspended();
                    return;
                }
                _isSuspended = ok;
                Log.Write("video-cast: webview suspended (trySuspend=" + ok + ")");
            }
            catch (Exception ex)
            {
                Log.Write("video-cast: webview suspend failed: " + ex.Message);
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
                catch (Exception ex) { Log.Write("video-cast: webview resume failed: " + ex.Message); }
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                catch (Exception) { }
            }
        }

        protected override void OnMotion(bool on)
        {
            _spec.Motion = on;
            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["value"] = on;
            SendCommand("setMotion", extra);
        }

        public override void Dispose()
        {
            _disposed = true;
            _suspendGen++;
            IntPtr oldHwnd = IntPtr.Zero;
            try { if (_view != null) oldHwnd = _view.Handle; }
            catch (Exception) { }

            try { if (_view != null) WebViewSuspendHelper.SetVisible(_view, false); }
            catch (Exception) { }

            try { if (_view != null) _view.Dispose(); }
            catch (Exception ex) { Log.Write("video-cast: dispose failed " + ex.Message); }

            if (oldHwnd != IntPtr.Zero && Native.IsWindow(oldHwnd) && Native.IsWindowVisible(oldHwnd))
            {
                Native.ShowWindow(oldHwnd, Native.SW_HIDE);
            }
            VideoSurfacePage.TryDeleteTempPage(_tempFile);
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        private static double ToDouble(object v, double fallback)
        {
            if (v is double) return (double)v;
            if (v is int) return (int)v;
            double parsed;
            return double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out parsed) ? parsed : fallback;
        }
    }
}
