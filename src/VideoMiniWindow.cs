using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Shell;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    /// <summary>
    /// §3.5 V3 独立置顶小窗（PiP）：主面板隐藏到托盘后仍保留观看，支持拖拽、调尺寸与一键投屏/回面板。
    /// </summary>
    internal sealed class VideoMiniWindow : Window
    {
        private readonly Settings _config;
        private readonly WebView2 _web;
        private readonly JavaScriptSerializer _json = CreateSerializer();
        private readonly string _tempFile;
        private readonly Uri _uri;
        private readonly DispatcherTimer _saveTimer;

        private VideoPlaybackSpec _spec;
        private bool _ready;
        private bool _pageReady;
        private bool _forceClosing;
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
        public event Action<string, Dictionary<string, object>> ActionRequested;
        public event Action ClosedByUser;

        public VideoMiniWindow(Settings config, VideoPlaybackSpec spec)
        {
            _config = config;
            _spec = spec != null ? spec.Clone() : new VideoPlaybackSpec();
            CurrentTime = _spec.CurrentTime;
            Duration = _spec.Duration;
            Paused = _spec.Paused;
            DmOn = _spec.DmOn;
            SubOn = _spec.SubOn;
            Volume = _spec.Volume;
            Muted = _spec.Muted;

            _tempFile = VideoSurfacePage.WriteTempPage("mini");
            _uri = new Uri(_tempFile, UriKind.Absolute);

            Title = "Loom 影视小窗";
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.CanResize;
            Topmost = true;
            ShowInTaskbar = false;
            MinWidth = 320;
            MinHeight = 180;
            Background = new SolidColorBrush(System.Windows.Media.Color.FromRgb(7, 10, 15));

            WindowChrome chrome = new WindowChrome();
            chrome.CaptionHeight = 0;
            chrome.ResizeBorderThickness = new Thickness(6);
            chrome.GlassFrameThickness = new Thickness(0);
            chrome.UseAeroCaptionButtons = false;
            WindowChrome.SetWindowChrome(this, chrome);

            Rect initRect = LoadSavedBounds();
            WindowStartupLocation = WindowStartupLocation.Manual;
            Left = initRect.Left;
            Top = initRect.Top;
            Width = initRect.Width;
            Height = initRect.Height;

            _web = new WebView2();
            _web.DefaultBackgroundColor = System.Drawing.Color.FromArgb(7, 10, 15);

            Border border = new Border();
            border.BorderThickness = new Thickness(1);
            border.BorderBrush = new SolidColorBrush(System.Windows.Media.Color.FromArgb(140, 92, 225, 230));
            border.Background = Background;
            border.Child = _web;
            Content = border;

            _saveTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _saveTimer.Interval = TimeSpan.FromMilliseconds(400);
            _saveTimer.Tick += delegate
            {
                _saveTimer.Stop();
                SaveBounds();
            };

            LocationChanged += delegate { ScheduleSaveBounds(); };
            SizeChanged += delegate { ScheduleSaveBounds(); };
            Loaded += delegate { InitializeWebView(); };
            Closing += OnWindowClosing;
            Closed += delegate { CleanupWeb(); };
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
            double left = ParseConfigDouble("video_mini_left", double.NaN);
            double top = ParseConfigDouble("video_mini_top", double.NaN);
            double width = ParseConfigDouble("video_mini_width", 560.0);
            double height = ParseConfigDouble("video_mini_height", 315.0);
            return VideoLinkPolicy.ClampMiniWindowBounds(left, top, width, height, wa);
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
            if (_disposed || _forceClosing) return;
            _saveTimer.Stop();
            _saveTimer.Start();
        }

        private void SaveBounds()
        {
            if (_config == null || _disposed) return;
            try
            {
                if (ActualWidth < 200 || ActualHeight < 120) return;
                _config.Set("video_mini_left", ((int)Math.Round(Left)).ToString(CultureInfo.InvariantCulture));
                _config.Set("video_mini_top", ((int)Math.Round(Top)).ToString(CultureInfo.InvariantCulture));
                _config.Set("video_mini_width", ((int)Math.Round(ActualWidth)).ToString(CultureInfo.InvariantCulture));
                _config.Set("video_mini_height", ((int)Math.Round(ActualHeight)).ToString(CultureInfo.InvariantCulture));
                _config.Save();
            }
            catch (Exception ex)
            {
                Log.Write("video-mini: save bounds failed " + ex.Message);
            }
        }

        private async void InitializeWebView()
        {
            try
            {
                CoreWebView2Environment env = await VideoCastWallpaper.GetVideoEnvironment();
                if (_disposed) return;
                await _web.EnsureCoreWebView2Async(env);
                if (_disposed) return;

                CoreWebView2Settings settings = _web.CoreWebView2.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;

                _web.CoreWebView2.WebMessageReceived += OnWebMessage;
                _web.CoreWebView2.Navigate(_uri.AbsoluteUri);
                _ready = true;
            }
            catch (Exception ex)
            {
                Log.Write("video-mini: WebView2 init failed: " + ex.Message);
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
            if (type == "action")
            {
                string act = Str(msg, "action") ?? "";
                if (act == "drag")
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
                if (ActionRequested != null) ActionRequested(act, msg);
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

        public void LoadSpec(VideoPlaybackSpec spec)
        {
            if (spec == null) return;
            _spec = spec.Clone();
            CurrentTime = _spec.CurrentTime;
            Duration = _spec.Duration;
            Paused = _spec.Paused;
            DmOn = _spec.DmOn;
            SubOn = _spec.SubOn;
            Volume = _spec.Volume;
            Muted = _spec.Muted;
            if (_pageReady) SendInit();
        }

        private void SendInit()
        {
            if (_disposed || !_ready || !_pageReady || _web.CoreWebView2 == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "init";
            payload["spec"] = _spec.ToJsonPayload();
            Post(payload);
        }

        public void SendCommand(string action, Dictionary<string, object> extra)
        {
            if (string.IsNullOrEmpty(action)) return;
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

        public void SetMotion(bool on)
        {
            _spec.Motion = on;
            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["value"] = on;
            SendCommand("setMotion", extra);
        }

        private void Post(Dictionary<string, object> payload)
        {
            if (_disposed || _web == null || _web.CoreWebView2 == null) return;
            try
            {
                _web.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (Exception ex)
            {
                Log.Write("video-mini: post failed " + ex.Message);
            }
        }

        private void OnWindowClosing(object sender, CancelEventArgs e)
        {
            if (_forceClosing) return;
            e.Cancel = true;
            SaveBounds();
            if (ClosedByUser != null) ClosedByUser();
        }

        public void ForceClose()
        {
            _forceClosing = true;
            SaveBounds();
            CleanupWeb();
            try { Close(); }
            catch (Exception) { }
        }

        private void CleanupWeb()
        {
            if (_disposed) return;
            _disposed = true;
            _saveTimer.Stop();
            try { if (_web != null) _web.Dispose(); }
            catch (Exception) { }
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
