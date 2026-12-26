using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    /// <summary>One playable thing on one monitor. Each monitor gets its own instance.</summary>
    internal abstract class WallpaperSource : IDisposable
    {
        public UIElement Visual { get; protected set; }

        /// <summary>
        /// A page asked for the top layer (open = true) or gave it back. The desktop host answers
        /// whether it could honour that; only a web source ever calls it.
        /// </summary>
        public Func<bool, bool> Overlay;

        public Action<string> VisualReady;

        protected void RaiseVisualReady(string reason)
        {
            Action<string> handler = VisualReady;
            if (handler != null) handler(reason);
        }

        /// <summary>
        /// Playback died after the source was built (the video decoder refused the file, the page
        /// could not load it). The engine answers with a second attempt on the other path and,
        /// when both are out, a card that says why - never a black desktop. See M28.
        /// </summary>
        public Action<WallpaperSource, string> Failed;

        protected void RaiseFailed(string reason)
        {
            Action<WallpaperSource, string> handler = Failed;
            if (handler != null) handler(this, reason);
        }

        public abstract void Start();
        public abstract void Suspend();
        public abstract void Resume();

        public virtual void Suspend(string reason)
        {
            Suspend();
        }

        public virtual void Resume(string reason)
        {
            Resume();
        }

        public virtual void SetParallax(double nx, double ny)
        {
        }

        public virtual bool WantsParallax { get { return false; } }

        /// <summary>§3.1: video playback speed (0.25..4.0).</summary>
        public virtual void SetPlaybackRate(double rate)
        {
        }

        /// <summary>§3.1: controlled audio gate (default muted, primary-only, muted on music/suspend).</summary>
        public virtual void SetAudioState(bool muted, double volume01)
        {
        }

        /// <summary>Position of the audio, in milliseconds. Only lyric-aware sources care.</summary>
        public virtual void SetClock(double positionMs, bool playing, double durationMs)
        {
        }

        public virtual void SetClock(double positionMs, bool playing, double durationMs, double speedRatio)
        {
            SetClock(positionMs, playing, durationMs);
        }

        /// <summary>
        /// M25: nominal clock message rate (ini clock_hz), assigned by the engine when the source
        /// is built and on SetClockHz. Lyric-aware pages get it as the clockHz field so they never
        /// have to guess the rate; other sources ignore it.
        /// </summary>
        private int _clockHz = 30;
        public int ClockHz
        {
            get { return _clockHz; }
            set { _clockHz = value; }
        }

        /// <summary>
        /// M22: the engine's single audio analysis cache, assigned next to ClockHz. Lyric-aware
        /// pages (and pages that called penguin.enableAudio()) get the optional clock fields
        /// from it; every other source ignores it.
        /// </summary>
        public Audio Audio;

        /// <summary>
        /// M34: the user's "pause animations" switch (ini ui_motion), assigned when the source
        /// is built and on Engine.SetUiMotion. Web pages get it as the clock's motion field
        /// (the renderer combines it with its own prefers-reduced-motion matchMedia); the WPF
        /// sources gate their decorative storyboards on it plus the OS animation preference
        /// (SystemParameters.ClientAreaAnimation - the same setting Chromium maps to
        /// prefers-reduced-motion). Video/web content itself is never gated: that is content,
        /// not decoration.
        /// </summary>
        private bool _motion = true;
        public bool Motion
        {
            get { return _motion; }
            set
            {
                if (_motion == value) return;
                _motion = value;
                OnMotion(value);
            }
        }

        /// <summary>M34: decorative-motion gate changed at runtime; sources with a storyboard answer.</summary>
        protected virtual void OnMotion(bool on)
        {
        }

        /// <summary>M34: WPF decorative animation allowed = user switch AND the OS animation
        /// preference (the page-side equivalent is matchMedia("(prefers-reduced-motion: reduce)")).</summary>
        protected static bool WpfMotionAllowed(bool userSwitch)
        {
            return userSwitch && SystemParameters.ClientAreaAnimation;
        }

        /// <summary>The lyric document to draw. Sources without a lyric layer ignore it.</summary>
        public virtual void SetLyric(Dictionary<string, object> doc)
        {
        }

        /// <summary>Every declared property of the current wallpaper, with the values in force.</summary>
        public virtual void SetProperties(Dictionary<string, object> values)
        {
        }

        /// <summary>One knob moved: push it into the page without waiting for a rebuild.</summary>
        public virtual void SetProperty(string key, object value)
        {
        }

        /// <summary>§3.7: forwards a rhythm-engine message into the wallpaper page.</summary>
        public virtual void PostRhythmMessage(Dictionary<string, object> payload)
        {
        }

        public virtual void Dispose()
        {
        }

        /// <summary>Never returns null: any failure falls back to the built-in animated gradient.</summary>
        public static WallpaperSource Create(WallpaperItem item, double width, double height, int fps,
                                             System.Drawing.Rectangle bounds)
        {
            if (item == null) return new GradientWallpaper(width, height, fps);
            try
            {
                switch (item.Kind)
                {
                    case WallpaperKind.Web: return new WebWallpaper(item.MediaPath, width, height, bounds, null, false, null);
                    case WallpaperKind.Video: return new VideoWallpaper(item.MediaPath, width, height);
                    default: return new ImageWallpaper(item.MediaPath, width, height);
                }
            }
            catch (Exception ex)
            {
                Log.Write("source: cannot play " + item.MediaPath + ": " + ex.Message);
            }
            return new GradientWallpaper(width, height, fps);
        }

    }

    // ------------------------------------------------------------------ image

    /// <summary>Still image with a very slow push so the desktop never looks frozen.
    /// M34: the push (scale + pan) is decorative continuous motion - the "pause animations"
    /// switch and the OS reduced-motion preference both stop it at the base transform.</summary>
    internal sealed class ImageWallpaper : WallpaperSource
    {
        private readonly Storyboard _board = new Storyboard();
        private readonly Canvas _canvas;
        private bool _running;      // M34: storyboard begun and not stopped
        private bool _suspended;    // M34: engine asked us to pause (fullscreen etc.)

        public ImageWallpaper(string path, double width, double height)
        {
            BitmapImage bitmap = new BitmapImage();
            bitmap.BeginInit();
            bitmap.CacheOption = BitmapCacheOption.OnLoad;
            bitmap.CreateOptions = BitmapCreateOptions.IgnoreImageCache;
            bitmap.UriSource = new Uri(path, UriKind.Absolute);
            bitmap.EndInit();
            bitmap.Freeze();
            Log.Write("image: wpf decoded " + path + " "
                      + bitmap.PixelWidth.ToString(CultureInfo.InvariantCulture) + "x"
                      + bitmap.PixelHeight.ToString(CultureInfo.InvariantCulture)
                      + " stage=" + Math.Round(width, 1).ToString(CultureInfo.InvariantCulture) + "x"
                      + Math.Round(height, 1).ToString(CultureInfo.InvariantCulture));

            const double overscan = 1.12;
            Image image = new Image();
            image.Source = bitmap;
            image.Stretch = Stretch.UniformToFill;
            image.Width = width * overscan;
            image.Height = height * overscan;

            _canvas = new Canvas();
            _canvas.Width = width;
            _canvas.Height = height;
            _canvas.ClipToBounds = true;
            _canvas.Background = Brushes.Black;
            Canvas.SetLeft(image, -(width * (overscan - 1) / 2));
            Canvas.SetTop(image, -(height * (overscan - 1) / 2));
            _canvas.Children.Add(image);

            ScaleTransform scale = new ScaleTransform(1.0, 1.0, width / 2, height / 2);
            TranslateTransform pan = new TranslateTransform();
            TransformGroup group = new TransformGroup();
            group.Children.Add(scale);
            group.Children.Add(pan);
            image.RenderTransform = group;

            Attach(Animation(1.0, 1.07, 70), scale, ScaleTransform.ScaleXProperty);
            Attach(Animation(1.0, 1.07, 70), scale, ScaleTransform.ScaleYProperty);
            Attach(Animation(-width * 0.018, width * 0.018, 53), pan, TranslateTransform.XProperty);
            Attach(Animation(-height * 0.012, height * 0.012, 43), pan, TranslateTransform.YProperty);

            Timeline.SetDesiredFrameRate(_board, 24);
            Visual = _canvas;
        }

        private static DoubleAnimation Animation(double from, double to, double seconds)
        {
            DoubleAnimation a = new DoubleAnimation(from, to, TimeSpan.FromSeconds(seconds));
            a.AutoReverse = true;
            a.RepeatBehavior = RepeatBehavior.Forever;
            a.EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut };
            return a;
        }

        private void Attach(AnimationTimeline animation, DependencyObject target, DependencyProperty property)
        {
            Storyboard.SetTarget(animation, target);
            Storyboard.SetTargetProperty(animation, new PropertyPath(property));
            _board.Children.Add(animation);
        }

        public override void Start()
        {
            _suspended = false;
            if (WpfMotionAllowed(Motion)) { _board.Begin(_canvas, true); _running = true; }
        }

        public override void Suspend()
        {
            _suspended = true;
            if (_running) _board.Pause(_canvas);
        }

        public override void Resume()
        {
            _suspended = false;
            if (!WpfMotionAllowed(Motion)) return;
            if (_running) _board.Resume(_canvas);
            else { _board.Begin(_canvas, true); _running = true; }
        }

        /// <summary>M34: stop = base transform (scale 1, pan 0), the full still image - a final
        /// state, never a half-zoomed frame. Start again only when the engine is not suspended.</summary>
        protected override void OnMotion(bool on)
        {
            if (on)
            {
                if (!_running && !_suspended && WpfMotionAllowed(true)) { _board.Begin(_canvas, true); _running = true; }
            }
            else if (_running)
            {
                _board.Stop(_canvas);
                _running = false;
            }
        }

        public override void Dispose()
        {
            _board.Stop(_canvas);
            _running = false;
        }
    }

    // ------------------------------------------------------------------ video

    internal sealed class VideoWallpaper : WallpaperSource
    {
        private readonly MediaElement _media;
        private readonly Canvas _canvas;
        private readonly string _path;
        private bool _reported;
        private bool _playing;
        private bool _opened;
        private bool _disposed;
        private double _speed = 1.0;
        private bool _muted = true;
        private double _volume = 0.5;
        private System.Windows.Threading.DispatcherTimer _stallTimer;

        public VideoWallpaper(string path, double width, double height)
        {
            _path = path;
            _media = new MediaElement();
            _media.LoadedBehavior = MediaState.Manual;
            _media.UnloadedBehavior = MediaState.Manual;
            _media.Stretch = Stretch.UniformToFill;
            _media.Width = width;
            _media.Height = height;
            _media.IsMuted = true;
            _media.Volume = _volume;
            _media.SpeedRatio = _speed;
            _media.Source = new Uri(path, UriKind.Absolute);
            _media.MediaEnded += delegate
            {
                try
                {
                    _media.Position = TimeSpan.Zero;
                    _media.SpeedRatio = _speed;
                    _media.Play();
                }
                catch (Exception ex) { Log.Write("video: loop failed " + ex.Message); }
            };
            _media.MediaOpened += delegate
            {
                _opened = true;
                try
                {
                    _media.SpeedRatio = _speed;
                    _media.IsMuted = _muted;
                    _media.Volume = _volume;
                }
                catch (Exception) { }
                Log.Write("video: opened " + Path.GetFileName(path)
                          + " " + _media.NaturalVideoWidth + "x" + _media.NaturalVideoHeight
                          + " duration=" + _media.NaturalDuration);
                if (_playing && !_disposed)
                {
                    try { _media.Play(); } catch (Exception) { }
                    StartStallCheck();
                }
            };
            // MediaFailed is the only place Media Foundation says anything useful: keep the whole
            // exception (HResult included - the message alone is a localized sentence like
            // "媒体文件下载失败。") and hand it to the engine, which tries the page next.
            _media.MediaFailed += delegate(object s, ExceptionRoutedEventArgs e)
            {
                StopStallCheck();
                string reason = DescribeFailure(e.ErrorException);
                Log.Write("video: failed " + path + " hresult=" + HResultOf(e.ErrorException)
                          + " msg=" + reason + " size=" + SizeOf(path));
                if (_reported) return;
                _reported = true;
                RaiseFailed(reason);
            };

            _canvas = new Canvas();
            _canvas.Width = width;
            _canvas.Height = height;
            _canvas.ClipToBounds = true;
            _canvas.Background = Brushes.Black;
            _canvas.Children.Add(_media);
            Visual = _canvas;
        }

        private void StartStallCheck()
        {
            if (_disposed || !_playing || !_opened || _reported) return;
            if (_stallTimer == null)
            {
                _stallTimer = new System.Windows.Threading.DispatcherTimer(
                    System.Windows.Threading.DispatcherPriority.Background, _media.Dispatcher);
                _stallTimer.Interval = TimeSpan.FromSeconds(4);
                _stallTimer.Tick += delegate
                {
                    StopStallCheck();
                    if (_disposed || !_playing || !_opened || _reported) return;
                    double posMs = 0;
                    try { posMs = _media.Position.TotalMilliseconds; }
                    catch (Exception) { return; }
                    if (posMs < 50.0)
                    {
                        Log.Write("video: wpf opened but stalled at 0ms for " + _path + ", falling back");
                        _reported = true;
                        RaiseFailed("MediaElement opened but did not advance");
                    }
                };
            }
            _stallTimer.Stop();
            _stallTimer.Start();
        }

        private void StopStallCheck()
        {
            if (_stallTimer != null) _stallTimer.Stop();
        }

        /// <summary>"异常来自 HRESULT:0xC00D11B1" adds nothing once the HResult is on the line.</summary>
        private static string DescribeFailure(Exception error)
        {
            if (error == null) return "?";
            string text = (error.Message ?? "").Trim();
            if (text.Length == 0) return error.GetType().Name;
            return text;
        }

        private static string HResultOf(Exception error)
        {
            if (error == null) return "0x00000000";
            return "0x" + error.HResult.ToString("X8", CultureInfo.InvariantCulture);
        }

        private static string SizeOf(string path)
        {
            try { return new FileInfo(path).Length.ToString(CultureInfo.InvariantCulture); }
            catch (Exception) { return "?"; }
        }

        public override void SetPlaybackRate(double rate)
        {
            if (double.IsNaN(rate) || double.IsInfinity(rate)) rate = 1.0;
            if (rate < 0.25) rate = 0.25;
            if (rate > 4.0) rate = 4.0;
            _speed = rate;
            if (_disposed) return;
            try { _media.SpeedRatio = _speed; }
            catch (Exception) { }
        }

        public override void SetAudioState(bool muted, double volume01)
        {
            if (double.IsNaN(volume01) || double.IsInfinity(volume01)) volume01 = 0.5;
            if (volume01 < 0.0) volume01 = 0.0;
            if (volume01 > 1.0) volume01 = 1.0;
            _muted = muted;
            _volume = volume01;
            if (_disposed) return;
            try
            {
                _media.IsMuted = _muted || !_playing;
                _media.Volume = _volume;
            }
            catch (Exception) { }
        }

        public override void Start()
        {
            _playing = true;
            try
            {
                _media.IsMuted = _muted;
                _media.Volume = _volume;
                _media.SpeedRatio = _speed;
                _media.Play();
            }
            catch (Exception ex) { Log.Write("video: play failed " + ex.Message); }
            if (_opened) StartStallCheck();
        }

        public override void Suspend()
        {
            _playing = false;
            StopStallCheck();
            try
            {
                _media.IsMuted = true;
                _media.Pause();
            }
            catch (Exception) { }
        }

        public override void Resume()
        {
            _playing = true;
            try
            {
                _media.IsMuted = _muted;
                _media.Volume = _volume;
                _media.SpeedRatio = _speed;
                _media.Play();
            }
            catch (Exception) { }
            if (_opened) StartStallCheck();
        }

        public override void Dispose()
        {
            _disposed = true;
            _playing = false;
            StopStallCheck();
            try
            {
                _media.Stop();
                _media.Close();
                _media.Source = null;
            }
            catch (Exception) { }
        }
    }

    // ------------------------------------------------------------------ broken video

    /// <summary>
    /// Both playback paths refused a video, so show why instead of a black desktop (M28): the
    /// file that failed, what ffprobe says it is, what each decoder answered, and what to do.
    /// The wallpaper's own preview picture sits behind it, dimmed, so it still looks like a
    /// wallpaper went wrong rather than the screen dying.
    /// </summary>
    internal sealed class BrokenWallpaper : WallpaperSource
    {
        private static readonly Brush Ink = new SolidColorBrush(Color.FromRgb(238, 242, 248));
        private static readonly Brush Muted = new SolidColorBrush(Color.FromRgb(154, 164, 178));
        private static readonly Brush Hot = new SolidColorBrush(Color.FromRgb(255, 176, 160));
        private static readonly Brush Accent = new SolidColorBrush(Color.FromRgb(143, 230, 255));

        public BrokenWallpaper(WallpaperItem item, string decoderReason, string pageReason,
                               MediaFacts facts, double width, double height)
        {
            Grid root = new Grid();
            root.Width = width;
            root.Height = height;
            root.Background = new SolidColorBrush(Color.FromRgb(10, 12, 16));
            root.ClipToBounds = true;

            string preview = item == null ? null : item.PreviewPath;
            if (!string.IsNullOrEmpty(preview) && File.Exists(preview))
            {
                try
                {
                    BitmapImage bitmap = new BitmapImage();
                    bitmap.BeginInit();
                    bitmap.CacheOption = BitmapCacheOption.OnLoad;
                    bitmap.CreateOptions = BitmapCreateOptions.IgnoreImageCache;
                    bitmap.DecodePixelWidth = (int)Math.Max(320, width);
                    bitmap.UriSource = new Uri(preview, UriKind.Absolute);
                    bitmap.EndInit();
                    bitmap.Freeze();

                    Image image = new Image();
                    image.Source = bitmap;
                    image.Stretch = Stretch.UniformToFill;
                    image.Opacity = 0.32;
                    root.Children.Add(image);
                }
                catch (Exception ex)
                {
                    Log.Write("video card: preview " + preview + " -> " + ex.Message);
                }
            }

            Border veil = new Border();
            veil.Background = new SolidColorBrush(Color.FromArgb(214, 6, 8, 12));
            root.Children.Add(veil);

            StackPanel stack = new StackPanel();
            stack.Children.Add(Text("这个视频在桌面播不了", 30, Ink, true));
            stack.Children.Add(Text(item == null ? "（未知文件）" : item.Title + " · "
                                  + Path.GetFileName(item.MediaPath), 16, Accent, false));
            stack.Children.Add(Spacer(10));
            if (facts != null)
                stack.Children.Add(Text(facts.Short + " · " + Bytes(facts.Size), 13, Muted, false));
            stack.Children.Add(Text("系统解码器（Media Foundation）：" + (decoderReason ?? "未尝试"),
                13, Hot, false));
            stack.Children.Add(Text("内置网页引擎（Chromium）：" + (pageReason ?? "未尝试"), 13, Hot, false));
            stack.Children.Add(Spacer(12));
            stack.Children.Add(Text(Suggestion(facts), 13, Muted, false));
            stack.Children.Add(Spacer(10));
            stack.Children.Add(Text("日志里有完整原因：loom.log 里的 video: failed 一行。",
                12, Muted, false));

            Border card = new Border();
            card.Background = new SolidColorBrush(Color.FromRgb(20, 23, 30));
            card.BorderBrush = new SolidColorBrush(Color.FromRgb(44, 50, 62));
            card.BorderThickness = new Thickness(1);
            card.CornerRadius = new CornerRadius(16);
            card.Padding = new Thickness(34, 28, 34, 30);
            card.MaxWidth = Math.Max(420, Math.Min(820, width * 0.74));
            card.HorizontalAlignment = HorizontalAlignment.Center;
            card.VerticalAlignment = VerticalAlignment.Center;
            card.Child = stack;
            root.Children.Add(card);

            Visual = root;
        }

        private static string Suggestion(MediaFacts facts)
        {
            if (facts != null && facts.Damage != null)
                return "建议：文件本身读不出来（" + facts.Damage + "），换一份完整文件。";
            string codec = facts == null ? null : facts.Codec;
            if (codec == "vp9" || codec == "av1" || codec == "hevc")
                return "建议：这台机器的系统解码器不支持 " + codec.ToUpperInvariant()
                       + "，换成 H.264 的 mp4 最稳；也可以先用 ffmpeg 转一份：\r\n"
                       + "ffmpeg -i \"" + (facts == null ? "in.webm" : Path.GetFileName(facts.Path))
                       + "\" -c:v libx264 -pix_fmt yuv420p out.mp4";
            return "建议：换成 H.264 的 mp4（win10/11 自带解码器），或确认文件没有损坏。";
        }

        private static TextBlock Spacer(double height)
        {
            TextBlock gap = new TextBlock();
            gap.Height = height;
            return gap;
        }

        private static TextBlock Text(string text, double size, Brush brush, bool bold)
        {
            TextBlock block = new TextBlock();
            block.Text = text;
            block.FontSize = size;
            block.Foreground = brush;
            block.FontFamily = new FontFamily("Microsoft YaHei UI, Microsoft YaHei, Segoe UI");
            block.TextWrapping = TextWrapping.Wrap;
            block.Margin = new Thickness(0, 0, 0, 6);
            if (bold) block.FontWeight = FontWeights.SemiBold;
            return block;
        }

        private static string Bytes(long bytes)
        {
            if (bytes <= 0) return "大小未知";
            if (bytes >= 1024L * 1024L * 1024L)
                return (bytes / (1024.0 * 1024.0 * 1024.0)).ToString("0.00", CultureInfo.InvariantCulture) + " GB";
            if (bytes >= 1024L * 1024L)
                return (bytes / (1024.0 * 1024.0)).ToString("0.0", CultureInfo.InvariantCulture) + " MB";
            return (bytes / 1024.0).ToString("0", CultureInfo.InvariantCulture) + " KB";
        }

        public override void Start()
        {
        }

        public override void Suspend()
        {
        }

        public override void Resume()
        {
        }
    }

    // ------------------------------------------------------------------ web

    internal static class WebViewSuspendHelper
    {
        private static CoreWebView2Controller ControllerOf(WebView2 view)
        {
            if (view == null) return null;
            FieldInfo baseField = typeof(WebView2).GetField("m_webview2Base",
                BindingFlags.Instance | BindingFlags.NonPublic);
            object webBase = baseField == null ? null : baseField.GetValue(view);
            if (webBase == null) return null;
            PropertyInfo ctrlProp = webBase.GetType().GetProperty("CoreWebView2Controller",
                BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public);
            return ctrlProp == null ? null : ctrlProp.GetValue(webBase, null) as CoreWebView2Controller;
        }

        public static void SetVisible(WebView2 view, bool visible)
        {
            if (view == null) return;
            view.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
            try
            {
                CoreWebView2Controller ctrl = ControllerOf(view);
                if (ctrl != null && ctrl.IsVisible != visible) ctrl.IsVisible = visible;
            }
            catch (Exception) { }
        }

        public static void SetCompositionVisible(WebView2CompositionControl view, bool visible)
        {
            if (view == null) return;
            try
            {
                FieldInfo baseField = typeof(WebView2CompositionControl).GetField("m_webview2Base",
                    BindingFlags.Instance | BindingFlags.NonPublic)
                    ?? view.GetType().GetField("m_webview2Base",
                    BindingFlags.Instance | BindingFlags.NonPublic);
                object webBase = baseField == null ? null : baseField.GetValue(view);
                if (webBase == null) return;
                PropertyInfo ctrlProp = webBase.GetType().GetProperty("CoreWebView2Controller",
                    BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public);
                CoreWebView2Controller ctrl = ctrlProp == null
                    ? null : ctrlProp.GetValue(webBase, null) as CoreWebView2Controller;
                if (ctrl != null && ctrl.IsVisible != visible) ctrl.IsVisible = visible;
            }
            catch (Exception) { }
        }

        public static void BounceVisible(WebView2 view)
        {
            if (view == null) return;
            try
            {
                CoreWebView2Controller ctrl = ControllerOf(view);
                if (ctrl != null)
                {
                    ctrl.IsVisible = false;
                    ctrl.IsVisible = true;
                }
            }
            catch (Exception) { }
        }

        public static string SyncLayoutAndBounds(WebView2 view, int pixelWidth, int pixelHeight, bool visible)
        {
            if (view == null) return "view=null";
            try { view.UpdateLayout(); }
            catch (Exception) { }
            try { view.UpdateWindowPos(); }
            catch (Exception) { }

            IntPtr hwnd = IntPtr.Zero;
            try { hwnd = view.Handle; }
            catch (Exception) { }

            RECT wr = new RECT();
            bool hwVis = false;
            bool repaired = false;
            if (hwnd != IntPtr.Zero)
            {
                try
                {
                    Native.GetWindowRect(hwnd, out wr);
                    hwVis = Native.IsWindowVisible(hwnd);
                    if (visible && (!hwVis || (pixelWidth > 0 && pixelHeight > 0 && (wr.Width <= 0 || wr.Height <= 0))))
                    {
                        int tw = pixelWidth > 0 ? pixelWidth : wr.Width;
                        int th = pixelHeight > 0 ? pixelHeight : wr.Height;
                        Native.SetWindowPos(hwnd, Native.HWND_TOP, 0, 0, tw, th,
                            Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
                        Native.GetWindowRect(hwnd, out wr);
                        hwVis = Native.IsWindowVisible(hwnd);
                        repaired = true;
                    }
                }
                catch (Exception) { }
            }

            string ctrlBounds = "none";
            string ctrlVis = "?";
            string ctrlParent = "0";
            try
            {
                CoreWebView2Controller ctrl = ControllerOf(view);
                if (ctrl != null)
                {
                    System.Drawing.Rectangle cb = ctrl.Bounds;
                    if (pixelWidth > 0 && pixelHeight > 0
                        && (cb.Width <= 0 || cb.Height <= 0 || cb.Width != pixelWidth || cb.Height != pixelHeight))
                    {
                        ctrl.Bounds = new System.Drawing.Rectangle(0, 0, pixelWidth, pixelHeight);
                        cb = ctrl.Bounds;
                        repaired = true;
                    }
                    if (ctrl.IsVisible != visible)
                    {
                        ctrl.IsVisible = visible;
                        repaired = true;
                    }
                    if (visible)
                    {
                        ctrl.NotifyParentWindowPositionChanged();
                        if (repaired && hwnd != IntPtr.Zero)
                        {
                            Native.RedrawWindow(hwnd, IntPtr.Zero, IntPtr.Zero,
                                Native.RDW_INVALIDATE | Native.RDW_UPDATENOW | Native.RDW_ALLCHILDREN);
                        }
                    }
                    ctrlBounds = cb.Width.ToString(CultureInfo.InvariantCulture) + "x"
                               + cb.Height.ToString(CultureInfo.InvariantCulture);
                    ctrlVis = ctrl.IsVisible.ToString();
                    ctrlParent = ctrl.ParentWindow.ToString("X");
                }
            }
            catch (Exception) { }

            return "hwnd=" + hwnd.ToString("X")
                 + " hw=" + wr.Width.ToString(CultureInfo.InvariantCulture) + "x"
                 + wr.Height.ToString(CultureInfo.InvariantCulture)
                 + " hwVis=" + (hwVis ? "1" : "0")
                 + " ctrl=" + ctrlBounds
                 + " ctrlVis=" + ctrlVis
                 + " ctrlParent=" + ctrlParent
                 + " repaired=" + (repaired ? "1" : "0");
        }
    }

    /// <summary>
    /// HTML/CSS/JS/WebGL wallpaper, rendered by the installed WebView2 runtime. The same view also
    /// hosts the lyric layer: the injected renderer paints its own canvas above whatever the page
    /// draws (scene, video or image), so lyrics and picture never need two windows.
    /// </summary>
    internal sealed class WebWallpaper : WallpaperSource
    {
        private static Task<CoreWebView2Environment> _environment;
        /// <summary>§3.1: set by Engine from ini wallpaper_audio_enabled (default true); false restores --mute-audio.</summary>
        internal static bool AllowWallpaperAudio = true;

        private readonly Canvas _canvas;
        private readonly WebView2 _view;
        private readonly Uri _uri;
        private readonly System.Drawing.Rectangle _bounds;
        private readonly string _extraScript;
        private readonly bool _lyrics;
        private readonly Func<double> _clockNow;
        private readonly JavaScriptSerializer _json = Json();

        private bool _initialising;
        private bool _ready;
        private bool _visible = true;
        private bool _disposed;
        private bool _isSuspended;
        private int _suspendGen;
        private bool _propsDirty;
        private double _speed = 1.0;
        private bool _muted = true;
        private double _volume = 0.5;

        public bool WebViewSuspend = true;
        public bool FreezeWatchdog = true;
        public bool SyncLayoutOnReady = true;
        public Func<bool> CanWatchdog;
        public bool RhythmBridgeEnabled;
        public Action<string, Dictionary<string, object>> RhythmMessage;
        public Action RhythmPageReady;

        /// <summary>This page was generated to show one video/image file (Lyrics.MediaPage). Only
        /// then is a media error in the page worth reporting to the engine.</summary>
        public bool MediaPage;

        private System.Windows.Threading.DispatcherTimer _watchdogTimer;
        private bool _watchdogInFlight;
        private double _watchdogLastTime = -1;
        private int _watchdogStallSec;
        private int _watchdogRecoveries;
        private int _watchdogCooldownSec;

        // Clock channel - alive when this page carries a lyric layer OR subscribed to audio
        // (M22, v1 §5.5: the gate is "lyrics on OR page subscribed", the two are independent).
        private bool _lyricReady;
        private bool _audioSubscribed;
        private bool _sentDoc;
        private double _positionMs;
        private bool _playing;
        private double _durationMs;
        private int _acks;
        private double _maxDrift;
        /// <summary>Set once the sidecar has parsed real lyrics; null keeps the demo document.</summary>
        private Dictionary<string, object> _lyricDoc;
        private bool _rendererLogged;

        // Property channel: what the panel drew, as the page wants it ({key: value}).
        private Dictionary<string, object> _props;
        private bool _pageReady;

        public WebWallpaper(string path, double width, double height, System.Drawing.Rectangle bounds,
                            string extraScript, bool lyrics, Func<double> clockNow)
        {
            _uri = new Uri(path, UriKind.Absolute);
            _bounds = bounds;
            _extraScript = extraScript;
            _lyrics = lyrics;
            _clockNow = clockNow;
            _audioSubscribed = lyrics;   // M22: a lyric renderer is subscribed by default (v1 §5.5)

            _view = new WebView2();
            _view.Width = width;
            _view.Height = height;
            _view.DefaultBackgroundColor = System.Drawing.Color.Black;

            _canvas = new Canvas();
            _canvas.Width = width;
            _canvas.Height = height;
            _canvas.ClipToBounds = true;
            _canvas.Background = Brushes.Black;
            _canvas.Children.Add(_view);
            Visual = _canvas;
        }

        public override void Start()
        {
            if (_initialising) return;
            _initialising = true;
            Initialise();
        }

        private async void Initialise()
        {
            try
            {
                // Surfaces start before WPF's message loop, and the ambient context there is a plain
                // SynchronizationContext: every await inside WebView2's own initialisation would then
                // resume on the thread pool, where it refuses to touch its controller ("members can
                // only be accessed from the UI thread"). Pin the thread to its dispatcher first.
                if (!(System.Threading.SynchronizationContext.Current
                      is System.Windows.Threading.DispatcherSynchronizationContext))
                {
                    System.Threading.SynchronizationContext.SetSynchronizationContext(
                        new System.Windows.Threading.DispatcherSynchronizationContext(_view.Dispatcher));
                }
                CoreWebView2Environment environment = await Environment();
                if (_disposed) return;
                await _view.EnsureCoreWebView2Async(environment);
                if (_disposed) return;

                // §3.1 保护规则 ①：默认静音，在首帧导航前即锁死 IsMuted = true。
                try { _view.CoreWebView2.IsMuted = true; }
                catch (Exception) { }

                CoreWebView2Settings settings = _view.CoreWebView2.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;

                _view.CoreWebView2.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e)
                {
                    Log.Write("web: process failed (" + e.ProcessFailedKind + ") for " + _uri);
                };

                // Runs in every document this view loads, before the page's own scripts.
                await _view.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(Bridge);
                if (_disposed) return;

                if (RhythmBridgeEnabled)
                {
                    await _view.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(RhythmBridgeScript);
                    if (_disposed) return;
                }

                // The lyric renderer, for pages that do not carry it themselves. Deferred via
                // WrapLyricExtraScript until DOMContentLoaded/document.body exists so scripts that
                // mount synchronously onto document.body do not throw before the DOM is created.
                if (!string.IsNullOrEmpty(_extraScript))
                {
                    await _view.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(WrapLyricExtraScript(_extraScript));
                    if (_disposed) return;
                }

                // The page tells us when it wants the top layer (a dialog, a fullscreen card):
                // the wallpaper layer itself is always behind the desktop icons.
                _view.CoreWebView2.WebMessageReceived += OnPageMessage;
                _view.CoreWebView2.NavigationCompleted += OnNavigationCompleted;

                _view.CoreWebView2.Navigate(_uri.AbsoluteUri);
                _ready = true;
                if (!_visible)
                {
                    WebViewSuspendHelper.SetVisible(_view, false);
                }
                else
                {
                    WebViewSuspendHelper.SetVisible(_view, true);
                    if (SyncLayoutOnReady)
                    {
                        string diag = WebViewSuspendHelper.SyncLayoutAndBounds(_view, _bounds.Width, _bounds.Height, true);
                        RaiseVisualReady("web-init");
                        Log.Write("web: layout " + diag + " for " + _uri.GetLeftPart(UriPartial.Path));
                    }
                    Pointer.Attach(_view.CoreWebView2, _view.Width, _view.Height, _bounds);
                }
                Log.Write("web: " + _uri + (_lyrics ? " (lyric layer)" : ""));
            }
            catch (Exception ex)
            {
                Log.Write("web: cannot start WebView2 for " + _uri + ": " + ex);
            }
        }

        // ---------------------------------------------------------------- lyric layer

        /// <summary>
        /// The page finished loading: the renderer is live, so hand it the document and the first
        /// clock sample. Until this moment messages would land in a page that has no listener yet.
        /// </summary>
        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_disposed) return;
            if (!e.IsSuccess)
            {
                Log.Write("lyric: page failed to load " + _uri + " (" + e.WebErrorStatus + ")");
                if (!_visible && WebViewSuspend && !_isSuspended) SuspendCoreAsync(++_suspendGen);
                return;
            }
            _pageReady = true;
            ApplyMediaAudioAndSpeed();
            SendProps();
            if (RhythmBridgeEnabled && RhythmPageReady != null)
            {
                try { RhythmPageReady(); }
                catch (Exception ex) { Log.Write("rhythm: page ready hook failed: " + ex.Message); }
            }
            if (_visible && SyncLayoutOnReady)
            {
                string diag = WebViewSuspendHelper.SyncLayoutAndBounds(_view, _bounds.Width, _bounds.Height, true);
                RaiseVisualReady("web-nav");
                Log.Write("web: nav-ready " + _uri.GetLeftPart(UriPartial.Path) + " (" + diag + ")");
            }
            if (_lyrics)
            {
                _lyricReady = true;
                SendDoc();
                PostClock();
                Log.Write("lyric: page ready " + _uri
                          + (_extraScript == null ? " (renderer from the page)" : " (renderer injected)"));
                if (!_visible && WebViewSuspend && !_isSuspended) SuspendCoreAsync(++_suspendGen);
                else if (_visible && MediaPage && FreezeWatchdog) StartWatchdog();
                return;
            }
            // M22: a plain web page that already subscribed gets its first clock sample too -
            // but only through the same gate (--no-audio means not one clock, as before M22).
            if (_audioSubscribed && Audio != null && Audio.WantsClock) PostClock();
            if (!_visible && WebViewSuspend && !_isSuspended) SuspendCoreAsync(++_suspendGen);
            else if (_visible && MediaPage && FreezeWatchdog) StartWatchdog();
        }

        // ---------------------------------------------------------------- properties

        /// <summary>Every declared knob and its current value, handed over once the page is up.</summary>
        public override void SetProperties(Dictionary<string, object> values)
        {
            _props = values;
            SendProps();
        }

        public override void SetPlaybackRate(double rate)
        {
            if (double.IsNaN(rate) || double.IsInfinity(rate)) rate = 1.0;
            if (rate < 0.25) rate = 0.25;
            if (rate > 4.0) rate = 4.0;
            _speed = rate;
            ApplyMediaAudioAndSpeed();
        }

        public override void SetAudioState(bool muted, double volume01)
        {
            if (double.IsNaN(volume01) || double.IsInfinity(volume01)) volume01 = 0.5;
            if (volume01 < 0.0) volume01 = 0.0;
            if (volume01 > 1.0) volume01 = 1.0;
            _muted = muted;
            _volume = volume01;
            ApplyMediaAudioAndSpeed();
        }

        private void ApplyMediaAudioAndSpeed()
        {
            if (_disposed || !_ready) return;
            bool effectiveMuted = !AllowWallpaperAudio || _muted || _isSuspended || !_visible;
            try
            {
                if (_view != null && _view.CoreWebView2 != null)
                    _view.CoreWebView2.IsMuted = effectiveMuted;
            }
            catch (Exception) { }
            if (MediaPage && _pageReady && !_isSuspended) PostMediaCtrl(effectiveMuted);
        }

        private void PostMediaCtrl(bool effectiveMuted)
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "penguin-media-ctrl";
            msg["playbackRate"] = Math.Round(_speed, 3);
            msg["muted"] = effectiveMuted;
            msg["volume"] = Math.Round(_volume, 3);
            Post(msg);
        }

        public override void SetProperty(string key, object value)
        {
            if (_props == null) _props = new Dictionary<string, object>();
            _props[key] = value;
            if (!_ready) return;
            if (_isSuspended) { _propsDirty = true; return; }
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "penguin-prop";
            message["key"] = key;
            message["value"] = value;
            Post(message);
        }

        private void SendProps()
        {
            if (_props == null) return;
            if (!_ready || !_pageReady || _isSuspended)
            {
                _propsDirty = true;
                return;
            }
            _propsDirty = false;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "penguin-props";
            message["values"] = _props;
            Post(message);
        }

        private double _clockSpeedRatio = 1.0;

        /// <summary>Called from the engine's music tick: clock_hz messages a second (default 30), one per surface.</summary>
        public override void SetClock(double positionMs, bool playing, double durationMs)
        {
            SetClock(positionMs, playing, durationMs, 1.0);
        }

        public override void SetClock(double positionMs, bool playing, double durationMs, double speedRatio)
        {
            _positionMs = positionMs;
            _playing = playing;
            _durationMs = durationMs;
            _clockSpeedRatio = (double.IsNaN(speedRatio) || double.IsInfinity(speedRatio) || speedRatio <= 0) ? 1.0 : speedRatio;
            // M22 (v1 §5.5): the gate was "lyrics on and ready"; now it is "lyrics on OR the
            // page subscribed to audio". --no-audio (Audio.WantsClock false) restores the
            // old gate exactly. No lyrics and no subscription: not one clock message, as before.
            bool lyricLive = _lyrics && _lyricReady;
            bool audioLive = _audioSubscribed && _pageReady && Audio != null && Audio.WantsClock;
            if (!lyricLive && !audioLive) return;
            if (lyricLive && !_sentDoc) SendDoc();
            PostClock();
        }

        private void PostClock()
        {
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "penguin-clock";
            message["positionMs"] = Math.Round(_positionMs, 1);
            message["playing"] = _playing;
            message["durationMs"] = Math.Round(_durationMs, 1);
            message["clockHz"] = ClockHz;   // M25: the page never guesses the rate (additive, old renderers ignore it)
            // M34: the user's pause switch (additive, old renderers ignore it). The renderer
            // combines it with its own prefers-reduced-motion matchMedia - either one stops motion.
            message["motion"] = Motion ? 1 : 0;
            if (Math.Abs(_clockSpeedRatio - 1.0) > 0.001) message["speed"] = Math.Round(_clockSpeedRatio, 3);
            // M22: optional audio fields, only for subscribers (additive, old renderers ignore
            // them; the contract stays penguin.lyric/1). Same cached frames as the panel tick.
            if (_audioSubscribed && Audio != null) Audio.AddFields(message, _positionMs);
            Post(message);
        }

        /// <summary>Ships the lyric document. Real lyrics once the sidecar has them, demo until then.</summary>
        private void SendDoc()
        {
            if (!_ready || !_lyricReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "penguin-lyric";
            message["doc"] = _lyricDoc ?? Lyrics.DemoDoc();
            Post(message);
            _sentDoc = true;
        }

        /// <summary>
        /// The engine hands over a parsed document (or an empty one, to clear the layer). Pages that
        /// are still loading just keep it: OnNavigationCompleted sends it as soon as they are up.
        /// </summary>
        public override void SetLyric(Dictionary<string, object> doc)
        {
            _lyricDoc = doc;
            if (!_lyrics) return;
            if (_lyricReady && _ready && !_isSuspended) SendDoc();
            else _sentDoc = false;
        }

        /// <summary>The page's own words, trimmed: the props ack only needs to prove it landed.</summary>
        private static string Shorten(string text)
        {
            string trimmed = text.Trim();
            return trimmed.Length <= 240 ? trimmed : trimmed.Substring(0, 240) + "...";
        }

        private void Post(Dictionary<string, object> payload)
        {
            if (_disposed || _isSuspended) return;
            try
            {
                CoreWebView2 core = _view.CoreWebView2;
                if (core == null) return;
                core.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (ObjectDisposedException)
            {
                _disposed = true;
                StopWatchdog();
            }
            catch (Exception ex)
            {
                Log.Write("lyric: post failed for " + _uri + ": " + ex.Message);
            }
        }

        /// <summary>A full screen PNG arrives as a base64 blob well over the 2 MB default limit.</summary>
        private static JavaScriptSerializer Json()
        {
            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = int.MaxValue;
            return json;
        }

        /// <summary>The renderer reports what its own clock says once a second; the difference to
        /// the player is the only honest measure of whether lyrics track the audio.</summary>
        private void OnAck(string text)
        {
            Dictionary<string, object> message;
            try { message = _json.Deserialize<Dictionary<string, object>>(text); }
            catch (Exception) { return; }
            if (message == null || _clockNow == null) return;

            // Which renderer is actually running: the built-in one or a replaced file. A custom
            // layer that speaks an older contract shows up here before anything else goes wrong.
            if (!_rendererLogged)
            {
                _rendererLogged = true;
                Log.Write("lyric: page renderer " + Str(message, "version") + " for " + _uri.GetLeftPart(UriPartial.Path));
            }

            // A page that has not received its first clock yet has nothing to compare against.
            object first;
            if (message.TryGetValue("seen", out first) && first is bool && !(bool)first) return;

            object raw;
            if (!message.TryGetValue("positionMs", out raw) || raw == null) return;
            double pageMs;
            if (!double.TryParse(Convert.ToString(raw, CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out pageMs)) return;

            double clockMs = _clockNow();
            double drift = pageMs - clockMs;
            if (Math.Abs(drift) > Math.Abs(_maxDrift)) _maxDrift = drift;

            _acks++;
            if (_acks <= 3 || _acks % 5 == 0)
            {
                // M25 (§8.9): optional clocks = how many penguin-clock messages the page has
                // received in total. Appended only when the renderer sends it (old renderers
                // don't); the acceptance reads the delta to measure the desktop's real rate.
                string clocks = "";
                object rawClocks;
                if (message.TryGetValue("clocks", out rawClocks) && rawClocks != null)
                    clocks = " clocks=" + Convert.ToString(rawClocks, CultureInfo.InvariantCulture);
                // M22 C3: optional audioMode = which degradation tier the renderer is actually
                // running (bands/beat/words/static). Appended only when the renderer sends it;
                // old renderers don't, the contract stays penguin.lyric/1.
                string audioMode = "";
                object rawAudioMode;
                if (message.TryGetValue("audioMode", out rawAudioMode) && rawAudioMode != null)
                    audioMode = " audio=" + Convert.ToString(rawAudioMode, CultureInfo.InvariantCulture);
                // M34: optional motion = the renderer's effective motion state (user switch AND
                // prefers-reduced-motion combined). Appended only when sent; old renderers don't.
                string motion = "";
                object rawMotion;
                if (message.TryGetValue("motion", out rawMotion) && rawMotion != null)
                    motion = " motion=" + Convert.ToString(rawMotion, CultureInfo.InvariantCulture);
                Log.Write(string.Format(CultureInfo.InvariantCulture,
                    "music: page drift={0:+0;-0;0}ms (page={1:0}ms clock={2:0}ms playing={3} max={4:+0;-0;0}ms"
                    + " index={5} lines={6} first={7} last={8} offset={9}{10}{11}{12})",
                    drift, pageMs, clockMs, _playing, _maxDrift,
                    Str(message, "index"), Str(message, "lines"), Str(message, "first"),
                    Str(message, "last"), Str(message, "offsetMs"), clocks, audioMode, motion));
            }
        }

        private static string Str(Dictionary<string, object> message, string key)
        {
            object value;
            return message.TryGetValue(key, out value) && value != null
                ? Convert.ToString(value, CultureInfo.InvariantCulture) : "?";
        }

        /// <summary>DevTools screenshot of this page - the only way to see what a wallpaper renders.</summary>
        public async void CapturePng(string path)
        {
            try
            {
                // 页面拍得到就够了：歌词层只是其中一种用途，属性演示页也要能截图。
                if (!_pageReady) { Log.Write("props: capture skipped, page not ready"); return; }
                if (_isSuspended) { Log.Write("lyric: capture skipped, webview suspended"); return; }
                string json = await _view.CoreWebView2.CallDevToolsProtocolMethodAsync(
                    "Page.captureScreenshot", "{\"format\":\"png\"}");
                Dictionary<string, object> result = _json.Deserialize<Dictionary<string, object>>(json);
                object data;
                if (result == null || !result.TryGetValue("data", out data) || data == null)
                {
                    Log.Write("lyric: capture returned no data");
                    return;
                }
                byte[] bytes = Convert.FromBase64String(Convert.ToString(data, CultureInfo.InvariantCulture));
                File.WriteAllBytes(path, bytes);
                Log.Write("lyric: captured " + path + " (" + bytes.Length + " bytes)"
                          + " at positionMs=" + Math.Round(_positionMs, 1)
                          + " acks=" + _acks);
            }
            catch (Exception ex)
            {
                Log.Write("lyric: capture failed: " + ex.Message);
            }
        }

        public override void PostRhythmMessage(Dictionary<string, object> payload)
        {
            if (!_ready || _disposed || !_pageReady || payload == null) return;
            try
            {
                if (_view.CoreWebView2 != null)
                    _view.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (Exception ex)
            {
                Log.Write("rhythm: post message failed: " + ex.Message);
            }
        }

        // ---------------------------------------------------------------- page messages

        /// <summary>
        /// The page's overlay report. While it wants the top layer the surface is lifted above
        /// the desktop icons and stops receiving the synthetic cursor - the real mouse reaches it
        /// there, which is what makes a dialog's own buttons work.
        /// </summary>
        private void OnPageMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string text = null;
            try { text = e.TryGetWebMessageAsString(); }
            catch (Exception)
            {
                try { text = e.WebMessageAsJson; }
                catch (Exception) { return; }
            }
            if (string.IsNullOrEmpty(text)) return;
            if (text.IndexOf("penguin-media-error", StringComparison.Ordinal) >= 0)
            {
                // A generated video page could not decode the file (the same file that just made
                // MediaElement fail, or a page that was the first choice). Keep the reason.
                string why = MediaReason(text);
                Log.Write("video: page failed " + _uri + " " + why);
                if (MediaPage) RaiseFailed(why);
                return;
            }
            if (text.IndexOf("penguin-media-stalled", StringComparison.Ordinal) >= 0)
            {
                Log.Write("video: page stalled " + _uri + " " + Shorten(text));
                return;
            }
            if (text.IndexOf("penguin-media-playing", StringComparison.Ordinal) >= 0)
            {
                Log.Write("video: page playing " + _uri + " " + MediaReason(text));
                return;
            }
            if (text.IndexOf("penguin-media-play-error", StringComparison.Ordinal) >= 0)
            {
                Log.Write("video: page play() rejected " + _uri + " " + MediaReason(text));
                return;
            }
            if (text.IndexOf("penguin-media-check", StringComparison.Ordinal) >= 0)
            {
                Log.Write("video: page watchdog " + _uri + " " + MediaReason(text));
                return;
            }
            if (text.IndexOf("penguin-image-loaded", StringComparison.Ordinal) >= 0)
            {
                Log.Write("image: page loaded " + _uri + " " + MediaReason(text));
                return;
            }
            if (text.IndexOf("penguin-image-error", StringComparison.Ordinal) >= 0)
            {
                Log.Write("image: page failed " + _uri + " " + MediaReason(text));
                return;
            }
            if (text.IndexOf("penguin-ack", StringComparison.Ordinal) >= 0)
            {
                if (_lyrics) OnAck(text);
                return;
            }
            if (text.IndexOf("penguin-lyric-error", StringComparison.Ordinal) >= 0)
            {
                Log.Write("lyric: page error " + Shorten(text) + " for " + _uri);
                return;
            }
            if (text.IndexOf("penguin-props-ack", StringComparison.Ordinal) >= 0)
            {
                Log.Write("props: page applied " + Shorten(text) + " for " + _uri);
                return;
            }
            if (text.IndexOf("penguin-audio", StringComparison.Ordinal) >= 0)
            {
                // M22: window.penguin.enableAudio() - the page wants the clock's audio fields.
                if (!_audioSubscribed)
                {
                    _audioSubscribed = true;
                    Log.Write("audio: page subscribed " + _uri);
                    // First sample only through the gate: --no-audio keeps the pre-M22
                    // "lyrics only" behaviour even for a page that asks to subscribe.
                    if (_pageReady && Audio != null && Audio.WantsClock) PostClock();
                }
                return;
            }
            if (RhythmBridgeEnabled
                && (text.IndexOf("\"rhythm-judge\"", StringComparison.Ordinal) >= 0
                    || text.IndexOf("\"rhythm-result\"", StringComparison.Ordinal) >= 0
                    || text.IndexOf("\"rhythm-exit\"", StringComparison.Ordinal) >= 0
                    || text.IndexOf("\"rhythm-enter\"", StringComparison.Ordinal) >= 0
                    || text.IndexOf("\"rhythm-open-music\"", StringComparison.Ordinal) >= 0
                    || text.IndexOf("\"rhythm-set-prop\"", StringComparison.Ordinal) >= 0
                    || text.IndexOf("\"rhythm-pause-capture\"", StringComparison.Ordinal) >= 0))
            {
                try
                {
                    Dictionary<string, object> rm = _json.Deserialize<Dictionary<string, object>>(text);
                    object rawType;
                    if (rm != null && rm.TryGetValue("type", out rawType) && rawType != null)
                    {
                        string rtype = Convert.ToString(rawType, CultureInfo.InvariantCulture);
                        Action<string, Dictionary<string, object>> rhandler = RhythmMessage;
                        if (rhandler != null) rhandler(rtype, rm);
                    }
                }
                catch (Exception ex)
                {
                    Log.Write("rhythm: bad page message: " + ex.Message);
                }
                return;
            }
            if (text.IndexOf("penguin-overlay", StringComparison.Ordinal) < 0) return;

            bool open = text.IndexOf("\"open\":true", StringComparison.Ordinal) >= 0;
            Func<bool, bool> handler = Overlay;
            bool honoured = handler != null && handler(open);
            Log.Write("web: page " + (open ? "wants" : "left") + " the top layer"
                      + (honoured ? "" : " (host could not move the surface)") + " for " + _uri);

            if (honoured)
            {
                if (open) Pointer.Detach(_view.CoreWebView2);
                else if (_visible) Pointer.Attach(_view.CoreWebView2, _view.Width, _view.Height, _bounds);
            }
        }

        /// <summary>The page posts {"penguinMedia":"…","detail":"…"}: keep the detail only, short.</summary>
        private static string MediaReason(string text)
        {
            try
            {
                JavaScriptSerializer json = new JavaScriptSerializer();
                Dictionary<string, object> message = json.Deserialize<Dictionary<string, object>>(text);
                object detail;
                if (message != null && message.TryGetValue("detail", out detail) && detail != null)
                {
                    string clean = Convert.ToString(detail, CultureInfo.InvariantCulture);
                    if (!string.IsNullOrEmpty(clean))
                        return clean.Length <= 160 ? clean : clean.Substring(0, 160) + "…";
                }
            }
            catch (Exception) { }
            return Shorten(text);
        }

        internal static Task<CoreWebView2Environment> Environment()
        {
            if (_environment == null || _environment.IsFaulted || _environment.IsCanceled)
            {
                string data = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "webview2-data");
                CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions(
                    "--autoplay-policy=no-user-gesture-required" +
                    " --allow-file-access-from-files" +
                    " --disable-backgrounding-occluded-windows" +
                    " --disable-renderer-backgrounding" +
                    " --disable-background-timer-throttling" +
                    " --disable-features=CalculateNativeWinOcclusion,BackgroundVideoTrackOptimization");
                _environment = CoreWebView2Environment.CreateAsync(CoreSidecar.FindBundledWebView2(), data, options);
            }
            return _environment;
        }

        private async void SuspendCoreAsync(int gen)
        {
            if (!WebViewSuspend || !_ready || _disposed || _visible) return;
            CoreWebView2 core = _view.CoreWebView2;
            if (core == null) return;
            try
            {
                if (MediaPage)
                {
                    try
                    {
                        await core.ExecuteScriptAsync(
                            "document.querySelectorAll('video').forEach(function(v){try{v.pause();}catch(e){}});");
                    }
                    catch (Exception) { }
                    if (_disposed || _visible || gen != _suspendGen)
                    {
                        if (!_disposed)
                        {
                            WebViewSuspendHelper.SetVisible(_view, true);
                            try
                            {
                                await core.ExecuteScriptAsync(
                                    "document.querySelectorAll('video').forEach(function(v){try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}});");
                            }
                            catch (Exception) { }
                        }
                        return;
                    }
                }
                WebViewSuspendHelper.SetVisible(_view, false);
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low; }
                catch (Exception) { }

                bool ok = await core.TrySuspendAsync();
                if (!ok && WebViewSuspend && !_disposed && !_visible && gen == _suspendGen)
                {
                    await Task.Delay(150);
                    if (_disposed || _visible || gen != _suspendGen)
                    {
                        if (!_disposed)
                        {
                            WebViewSuspendHelper.SetVisible(_view, true);
                            if (MediaPage)
                            {
                                try
                                {
                                    await core.ExecuteScriptAsync(
                                        "document.querySelectorAll('video').forEach(function(v){try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}});");
                                }
                                catch (Exception) { }
                            }
                        }
                        return;
                    }
                    WebViewSuspendHelper.SetVisible(_view, false);
                    ok = await core.TrySuspendAsync();
                }
                if (_disposed || _visible || gen != _suspendGen)
                {
                    if (!_disposed && ok)
                    {
                        try { core.Resume(); } catch (Exception) { }
                        try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; } catch (Exception) { }
                    }
                    if (!_disposed)
                    {
                        WebViewSuspendHelper.SetVisible(_view, true);
                        if (MediaPage)
                        {
                            try
                            {
                                await core.ExecuteScriptAsync(
                                    "document.querySelectorAll('video').forEach(function(v){try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}});");
                            }
                            catch (Exception) { }
                        }
                    }
                    return;
                }
                _isSuspended = ok;
                Log.Write("web: suspended (trySuspend=" + ok + ") for " + _uri.GetLeftPart(UriPartial.Path));
            }
            catch (Exception ex)
            {
                Log.Write("web: suspend failed for " + _uri.GetLeftPart(UriPartial.Path) + ": " + ex.Message);
            }
        }

        public override void Suspend()
        {
            Suspend("unknown");
        }

        public override void Suspend(string reason)
        {
            _visible = false;
            int gen = ++_suspendGen;
            StopWatchdog();
            Log.Write("web: suspend enter ready=" + _ready + " pageReady=" + _pageReady
                      + " reason=" + (reason ?? "unknown") + " for " + _uri.GetLeftPart(UriPartial.Path));
            WebViewSuspendHelper.SetVisible(_view, false);
            if (_ready)
            {
                try { if (_view.CoreWebView2 != null) _view.CoreWebView2.IsMuted = true; }
                catch (Exception) { }
                if (MediaPage && _pageReady) PostMediaCtrl(true);
                Pointer.Detach(_view.CoreWebView2);
                if (WebViewSuspend && _pageReady) SuspendCoreAsync(gen);
            }
        }

        public override void Resume()
        {
            Resume("unknown");
        }

        public override void Resume(string reason)
        {
            _visible = true;
            _suspendGen++;
            CoreWebView2 core = null;
            if (_view != null)
            {
                try { core = _view.CoreWebView2; }
                catch (Exception) { }
            }
            bool coreSuspended = false;
            if (core != null)
            {
                try { coreSuspended = core.IsSuspended; }
                catch (Exception) { }
            }
            bool wasSuspended = _isSuspended || coreSuspended;
            WebViewSuspendHelper.SetVisible(_view, true);

            Log.Write("web: resume enter ready=" + _ready + " wasSuspended=" + wasSuspended
                      + " coreSuspended=" + coreSuspended + " mediaPage=" + MediaPage
                      + " reason=" + (reason ?? "unknown") + " for " + _uri.GetLeftPart(UriPartial.Path));

            if (!_ready)
            {
                Log.Write("web: resume skipped (not ready, visibility restored) for " + _uri.GetLeftPart(UriPartial.Path));
                return;
            }

            _isSuspended = false;
            if (core != null)
            {
                if (wasSuspended)
                {
                    try { core.Resume(); }
                    catch (Exception ex) { Log.Write("web: resume failed: " + ex.Message); }
                    try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                    catch (Exception) { }
                    Log.Write("web: resumed for " + _uri.GetLeftPart(UriPartial.Path));
                }
                else
                {
                    try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                    catch (Exception) { }
                }
            }

            WebViewSuspendHelper.SetVisible(_view, true);
            if (_visible && SyncLayoutOnReady)
            {
                WebViewSuspendHelper.SyncLayoutAndBounds(_view, _bounds.Width, _bounds.Height, true);
                RaiseVisualReady("web-resume");
            }
            if (core != null && MediaPage)
            {
                try
                {
                    core.ExecuteScriptAsync(
                        "document.querySelectorAll('video').forEach(function(v){try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}});");
                }
                catch (Exception) { }
                if (FreezeWatchdog && _pageReady) StartWatchdog();
            }
            if (core != null) Pointer.Attach(core, _view.Width, _view.Height, _bounds);
            ApplyMediaAudioAndSpeed();
            if (_propsDirty) SendProps();
            bool lyricLive = _lyrics && _lyricReady;
            bool audioLive = _audioSubscribed && _pageReady && Audio != null && Audio.WantsClock;
            if (lyricLive && !_sentDoc) SendDoc();
            if (lyricLive || audioLive) PostClock();
        }

        private void StartWatchdog()
        {
            if (_disposed || !MediaPage || !FreezeWatchdog) return;
            _watchdogStallSec = 0;
            _watchdogLastTime = -1;
            _watchdogInFlight = false;
            if (_watchdogTimer == null)
            {
                _watchdogTimer = new System.Windows.Threading.DispatcherTimer(
                    System.Windows.Threading.DispatcherPriority.Background, _view.Dispatcher);
                _watchdogTimer.Interval = TimeSpan.FromSeconds(1);
                _watchdogTimer.Tick += delegate { TickWatchdog(); };
            }
            _watchdogTimer.Start();
        }

        private void StopWatchdog()
        {
            if (_watchdogTimer != null) _watchdogTimer.Stop();
            _watchdogStallSec = 0;
            _watchdogLastTime = -1;
            _watchdogInFlight = false;
            _watchdogCooldownSec = 0;
        }

        private async void TickWatchdog()
        {
            if (_disposed || !_visible || !_ready || !_pageReady || _isSuspended || !MediaPage || !FreezeWatchdog) return;
            if (CanWatchdog != null && !CanWatchdog())
            {
                _watchdogStallSec = 0;
                _watchdogLastTime = -1;
                return;
            }
            if (_watchdogCooldownSec > 0)
            {
                _watchdogCooldownSec--;
                return;
            }

            CoreWebView2 core = null;
            try { core = _view == null ? null : _view.CoreWebView2; }
            catch (Exception) { return; }
            if (core == null) return;

            bool coreSuspended = false;
            try { coreSuspended = core.IsSuspended; }
            catch (Exception) { }
            if (coreSuspended)
            {
                _watchdogStallSec++;
                if (_watchdogStallSec >= 5)
                {
                    Log.Write("video: freeze detected (coreSuspended=True while visible, stall="
                              + _watchdogStallSec + "s attempt=" + (_watchdogRecoveries + 1) + ") for "
                              + _uri.GetLeftPart(UriPartial.Path));
                    TriggerFreezeRecovery(core);
                }
                return;
            }

            if (_watchdogInFlight) return;
            _watchdogInFlight = true;
            try
            {
                string raw = await core.ExecuteScriptAsync(
                    "(function(){var v=document.querySelector('video');if(!v)return 'none';"
                    + "if(v.readyState<2||v.ended)return 'loading';"
                    + "var q=v.getVideoPlaybackQuality?v.getVideoPlaybackQuality():null;"
                    + "var df=q?q.totalVideoFrames:-1;"
                    + "return (v.paused?'paused:':'play:')+v.currentTime.toFixed(3)+'|rs='+v.readyState+'|ns='+v.networkState+'|df='+df;})()");
                if (_disposed || !_visible || _isSuspended || (CanWatchdog != null && !CanWatchdog())) return;
                if (string.IsNullOrEmpty(raw)) return;
                string payload = raw.Trim();
                if (payload.Length >= 2 && payload[0] == '"' && payload[payload.Length - 1] == '"')
                    payload = payload.Substring(1, payload.Length - 2);
                if (payload == "none" || payload == "loading" || payload == "null")
                {
                    _watchdogStallSec = 0;
                    _watchdogLastTime = -1;
                    return;
                }

                int bar = payload.IndexOf('|');
                string stateStr = bar >= 0 ? payload.Substring(0, bar) : payload;
                string diag = bar >= 0 ? payload.Substring(bar + 1) : "";

                bool isPaused = stateStr.StartsWith("paused:", StringComparison.Ordinal);
                int colon = stateStr.IndexOf(':');
                double t;
                if (colon < 0 || !double.TryParse(stateStr.Substring(colon + 1),
                    NumberStyles.Float, CultureInfo.InvariantCulture, out t))
                {
                    return;
                }

                if (!isPaused && _watchdogLastTime < 0)
                {
                    _watchdogLastTime = t;
                    _watchdogStallSec = 0;
                    return;
                }

                if (isPaused || Math.Abs(t - _watchdogLastTime) < 0.01)
                {
                    if (_watchdogLastTime < 0) _watchdogLastTime = t;
                    _watchdogStallSec++;
                }
                else
                {
                    if (_watchdogRecoveries > 0)
                    {
                        Log.Write("video: freeze recovered (t=" + t.ToString("0.000", CultureInfo.InvariantCulture)
                                  + " after " + _watchdogRecoveries + " attempt(s)) for "
                                  + _uri.GetLeftPart(UriPartial.Path));
                    }
                    _watchdogLastTime = t;
                    _watchdogStallSec = 0;
                    _watchdogRecoveries = 0;
                    return;
                }

                if (_watchdogStallSec >= 5)
                {
                    Log.Write("video: freeze detected (state=" + stateStr
                              + (diag.Length > 0 ? " " + diag : "")
                              + " stall=" + _watchdogStallSec + "s ready=" + _ready
                              + " coreSuspended=" + coreSuspended
                              + " attempt=" + (_watchdogRecoveries + 1) + ") for "
                              + _uri.GetLeftPart(UriPartial.Path));
                    TriggerFreezeRecovery(core);
                }
            }
            catch (Exception) { }
            finally
            {
                _watchdogInFlight = false;
            }
        }

        private void TriggerFreezeRecovery(CoreWebView2 core)
        {
            _watchdogStallSec = 0;
            _watchdogLastTime = -1;
            _watchdogRecoveries++;
            int attempt = _watchdogRecoveries;

            if (attempt == 1)
            {
                Resume("watchdog-freeze-L1");
                WebViewSuspendHelper.BounceVisible(_view);
                if (core != null)
                {
                    try
                    {
                        core.ExecuteScriptAsync(
                            "(function(){var v=document.querySelector('video');if(!v)return;"
                            + "try{v.pause();}catch(e){}"
                            + "try{if(isFinite(v.duration)&&v.duration>0.2){v.currentTime=(v.currentTime+0.05<v.duration)?(v.currentTime+0.05):0;}}catch(e){}"
                            + "try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}})();");
                    }
                    catch (Exception) { }
                }
                return;
            }

            if (attempt == 2)
            {
                Resume("watchdog-freeze-L2");
                WebViewSuspendHelper.BounceVisible(_view);
                if (core != null)
                {
                    Log.Write("video: freeze recovery L2 video.load() for " + _uri.GetLeftPart(UriPartial.Path));
                    try
                    {
                        core.ExecuteScriptAsync(
                            "(function(){var v=document.querySelector('video');if(!v)return;"
                            + "var t=v.currentTime||0;"
                            + "try{v.pause();v.load();}catch(e){}"
                            + "v.addEventListener('loadeddata',function(){try{if(t>0&&isFinite(v.duration)&&t<v.duration)v.currentTime=t;}catch(e){}"
                            + "try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}},{once:true});"
                            + "try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}})();");
                    }
                    catch (Exception) { }
                }
                return;
            }

            _watchdogCooldownSec = attempt >= 4 ? 60 : 20;
            WebViewSuspendHelper.BounceVisible(_view);
            if (core != null)
            {
                Log.Write("video: freeze recovery L3 reload (attempt=" + attempt + ") for "
                          + _uri.GetLeftPart(UriPartial.Path));
                try { core.Reload(); }
                catch (Exception ex) { Log.Write("video: reload failed: " + ex.Message); }
            }
        }

        public override void Dispose()
        {
            _disposed = true;
            _suspendGen++;
            _isSuspended = false;
            StopWatchdog();

            IntPtr oldHwnd = IntPtr.Zero;
            try
            {
                if (_view != null) oldHwnd = _view.Handle;
            }
            catch (Exception) { }

            try
            {
                if (_ready && _view != null && _view.CoreWebView2 != null)
                    Pointer.Detach(_view.CoreWebView2);
            }
            catch (Exception) { }

            try
            {
                if (_view != null) WebViewSuspendHelper.SetVisible(_view, false);
            }
            catch (Exception) { }

            try
            {
                if (_view != null) _view.Dispose();
            }
            catch (Exception ex)
            {
                Log.Write("web: dispose failed for " + _uri.GetLeftPart(UriPartial.Path) + ": " + ex.Message);
            }

            bool alive = oldHwnd != IntPtr.Zero && Native.IsWindow(oldHwnd);
            bool vis = alive && Native.IsWindowVisible(oldHwnd);
            if (vis) Native.ShowWindow(oldHwnd, Native.SW_HIDE);
            Log.Write("web: disposed " + _uri.GetLeftPart(UriPartial.Path)
                      + " (oldHwnd=" + oldHwnd.ToString("X")
                      + " alive=" + (alive ? "1" : "0")
                      + " vis=" + (vis ? "1" : "0") + ")");
        }

        internal static string WrapLyricExtraScript(string script)
        {
            if (string.IsNullOrEmpty(script)) return script;
            return "(function () {\n" +
                   "  if (window.__pwLyricLayerWrapped) return;\n" +
                   "  window.__pwLyricLayerWrapped = true;\n" +
                   "  var __pwErrCount = 0;\n" +
                   "  function __pwReportLyricError(msg) {\n" +
                   "    if (__pwErrCount >= 3) return;\n" +
                   "    __pwErrCount++;\n" +
                   "    try {\n" +
                   "      if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {\n" +
                   "        window.chrome.webview.postMessage(JSON.stringify({ type: 'penguin-lyric-error', message: String(msg || 'unknown') }));\n" +
                   "      }\n" +
                   "    } catch (e) { }\n" +
                   "  }\n" +
                   "  window.addEventListener('error', function (e) {\n" +
                   "    __pwReportLyricError(e && e.message ? e.message : 'script error');\n" +
                   "  });\n" +
                   "  function __pwInstallClearGuard() {\n" +
                   "    try {\n" +
                   "      if (typeof CanvasRenderingContext2D === 'undefined') return;\n" +
                   "      var p = CanvasRenderingContext2D.prototype;\n" +
                   "      if (!p || p.__pwClearGuard) return;\n" +
                   "      var origFill = p.fillText;\n" +
                   "      p.fillText = function () {\n" +
                   "        if (this.shadowBlur > 0) {\n" +
                   "          var sc = 1;\n" +
                   "          try {\n" +
                   "            if (typeof this.getTransform === 'function') {\n" +
                   "              var m = this.getTransform();\n" +
                   "              var d = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;\n" +
                   "              sc = Math.max(1, (Math.hypot(m.a, m.b) / d) || 1, (Math.hypot(m.c, m.d) / d) || 1);\n" +
                   "            }\n" +
                   "          } catch (e) { }\n" +
                   "          var off = Math.max(Math.abs(this.shadowOffsetX || 0), Math.abs(this.shadowOffsetY || 0));\n" +
                   "          var bl = Math.min(96, Math.max(24, Math.ceil((this.shadowBlur * 2.5 + off) * sc) + 8));\n" +
                   "          this.__pwShadowBleed = Math.max(this.__pwShadowBleed || 0, bl);\n" +
                   "        }\n" +
                   "        return origFill.apply(this, arguments);\n" +
                   "      };\n" +
                   "      var origClear = p.clearRect;\n" +
                   "      p.clearRect = function (x, y, w, h) {\n" +
                   "        var cv = this.canvas;\n" +
                   "        var isLyric = cv && (cv.id === 'penguin-lyric-layer' || cv.__pwLyricCanvas === true || window.__pwIsLyricOnlyPage === true);\n" +
                   "        if (isLyric && w > 0 && h > 0) {\n" +
                   "          var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;\n" +
                   "          var cw = cv.width / dpr;\n" +
                   "          var ch = cv.height / dpr;\n" +
                   "          if (cw > 0 && ch > 0 && (x > 1 || y > 1 || w < cw - 2 || h < ch - 2)) {\n" +
                   "            var pad = Math.max(24, this.__pwShadowBleed || 0);\n" +
                   "            var nx = Math.floor(x - pad);\n" +
                   "            var ny = Math.floor(y - pad);\n" +
                   "            var nw = Math.ceil(x + w + pad) - nx;\n" +
                   "            var nh = Math.ceil(y + h + pad) - ny;\n" +
                   "            return origClear.call(this, nx, ny, nw, nh);\n" +
                   "          }\n" +
                   "        }\n" +
                   "        return origClear.apply(this, arguments);\n" +
                   "      };\n" +
                   "      p.__pwClearGuard = true;\n" +
                   "    } catch (e) { }\n" +
                   "  }\n" +
                   "  function __pwRunLyricLayer() {\n" +
                   "    if (window.__pwLyricLayerRan) return;\n" +
                   "    if (!document.body && document.readyState === 'loading') return;\n" +
                   "    if (!document.body && !document.documentElement) return;\n" +
                   "    window.__pwLyricLayerRan = true;\n" +
                   "    __pwInstallClearGuard();\n" +
                   "    var __pwBefore = 0;\n" +
                   "    try { __pwBefore = document.getElementsByTagName('canvas').length; } catch (e) { }\n" +
                   "    function __pwPromoteCanvases() {\n" +
                   "      try {\n" +
                   "        var __pwCs = document.getElementsByTagName('canvas');\n" +
                   "        for (var __pwI = __pwBefore; __pwI < __pwCs.length; __pwI++) {\n" +
                   "          var __pwC = __pwCs[__pwI];\n" +
                   "          if (__pwC) __pwC.__pwLyricCanvas = true;\n" +
                   "          if (__pwC && __pwC.style && __pwC.style.position === 'fixed') {\n" +
                   "            if (!__pwC.style.zIndex) __pwC.style.zIndex = '2147483647';\n" +
                   "            if (!__pwC.style.width) __pwC.style.width = '100%';\n" +
                   "            if (!__pwC.style.height) __pwC.style.height = '100%';\n" +
                   "          }\n" +
                   "        }\n" +
                   "      } catch (e) { }\n" +
                   "    }\n" +
                   "    try {\n" +
                   "(function () {\n" +
                   script +
                   "\n})();\n" +
                   "    } catch (err) {\n" +
                   "      __pwReportLyricError(err && err.message ? err.message : String(err));\n" +
                   "    }\n" +
                   "    __pwPromoteCanvases();\n" +
                   "    try { setTimeout(__pwPromoteCanvases, 50); } catch (e) { }\n" +
                   "  }\n" +
                   "  if (document.readyState !== 'loading' && document.body) {\n" +
                   "    __pwRunLyricLayer();\n" +
                   "  } else {\n" +
                   "    document.addEventListener('DOMContentLoaded', __pwRunLyricLayer, false);\n" +
                   "    window.addEventListener('load', __pwRunLyricLayer, false);\n" +
                   "  }\n" +
                   "})();\n";
        }

        /// <summary>
        /// Re-dispatches the forwarded cursor as the event sequence a real mouse produces: the
        /// Pointer Event first and the mouse event it stands for. Contemporary workshop
        /// wallpapers listen to pointer events - the pond here feeds its fish from the canvas's
        /// own 'pointerdown' - and a dispatched MouseEvent never produces one, so mouse events
        /// alone left every interactive wallpaper dead to clicks.
        /// </summary>
        private const string Bridge = @"
(function () {
  if (window.__penguinBridge) return;
  window.__penguinBridge = true;

  var POINTER_ID = 1;
  var lastX = null, lastY = null, lastButtons = 0, hot = null, downEl = null;

  // A page that grabs the pointer would otherwise abort its own handler on our synthetic id.
  try {
    var capture = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (id) {
      try { capture.call(this, id); } catch (e) { }
    };
    var release = Element.prototype.releasePointerCapture;
    Element.prototype.releasePointerCapture = function (id) {
      try { release.call(this, id); } catch (e) { }
    };
  } catch (e) { }

  function hit(x, y) {
    return document.elementFromPoint(x, y) || document.body || document.documentElement;
  }

  function shared(x, y, buttons, button) {
    return { bubbles: true, cancelable: true, composed: true, view: window,
             clientX: x, clientY: y, screenX: x, screenY: y,
             button: button || 0, buttons: buttons || 0 };
  }

  function pointer(type, el, x, y, buttons, button, down, bubbles) {
    if (!el) return;
    var o = shared(x, y, buttons, button);
    o.bubbles = bubbles !== false;
    o.pointerId = POINTER_ID;
    o.pointerType = 'mouse';
    o.isPrimary = true;
    o.width = 1;
    o.height = 1;
    o.pressure = down ? 0.5 : 0;
    o.tiltX = 0;
    o.tiltY = 0;
    try { el.dispatchEvent(new PointerEvent(type, o)); } catch (e) { }
  }

  function mouse(type, el, x, y, buttons, button) {
    if (!el) return;
    try { el.dispatchEvent(new MouseEvent(type, shared(x, y, buttons, button))); } catch (e) { }
  }

  // Hover transitions, so a page that reveals its controls on pointerover still sees them.
  function hover(el, x, y, buttons) {
    if (el === hot) return;
    if (hot) {
      pointer('pointerout', hot, x, y, 0, 0, false);
      pointer('pointerleave', hot, x, y, 0, 0, false, false);
      mouse('mouseout', hot, x, y, 0, 0);
    }
    hot = el;
    if (!el) return;
    pointer('pointerover', el, x, y, buttons, 0, false);
    pointer('pointerenter', el, x, y, buttons, 0, false, false);
    mouse('mouseover', el, x, y, buttons, 0);
  }

  function step(kind, x, y, buttons, button) {
    var el = hit(x, y);
    if (!el) return;
    hover(el, x, y, buttons);
    if (kind === 'move') {
      pointer('pointermove', el, x, y, buttons, 0, false);
      mouse('mousemove', el, x, y, buttons, 0);
    } else if (kind === 'down') {
      downEl = el;
      pointer('pointerdown', el, x, y, buttons, button, true);
      mouse('mousedown', el, x, y, buttons, button);
    } else {
      pointer('pointerup', el, x, y, buttons, button, false);
      mouse('mouseup', el, x, y, buttons, button);
      // Only one click, and only when press and release stayed on the same element - a drag
      // across the desktop must not read as a click. Chromium's own click is a PointerEvent.
      if (downEl && (el === downEl || (el.contains && el.contains(downEl)))) {
        pointer('click', el, x, y, buttons, button, false);
      }
      downEl = null;
    }
    window.__penguinMouse = { x: x, y: y, buttons: buttons || 0 };
  }

  // ---------------------------------------------------------------- properties
  // wallpaper.json 里声明的旋钮，值由面板推下来：window.penguin.properties 随时可读，
  // window.penguin.onProperty(fn) 在有值时（包括订阅那一刻已有的值）回调 fn(key, value)。
  var props = {}, propHandlers = [];

  function announce(key, value) {
    for (var i = 0; i < propHandlers.length; i++) {
      try { propHandlers[i](key, value); } catch (e) { }
    }
    try {
      window.dispatchEvent(new CustomEvent('penguin:prop', { detail: { key: key, value: value } }));
    } catch (e) { }
  }

  function setProp(key, value, quiet) {
    props[key] = value;
    if (!quiet) announce(key, value);
  }

  var penguin = window.penguin = window.penguin || {};
  penguin.properties = props;
  penguin.get = function (key) { return props[key]; };
  penguin.onProperty = function (fn) {
    if (typeof fn !== 'function') return fn;
    propHandlers.push(fn);
    for (var key in props) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
      try { fn(key, props[key]); } catch (e) { }
    }
    return fn;
  };

  function propsIn(m) {
    var values = m.values || {}, key;
    for (key in values) {
      if (Object.prototype.hasOwnProperty.call(values, key)) setProp(key, values[key], true);
    }
    for (key in values) {
      if (Object.prototype.hasOwnProperty.call(values, key)) announce(key, values[key]);
    }
  }

  function propsAck() {
    try {
      var snapshot = {}, key;
      for (key in props) if (Object.prototype.hasOwnProperty.call(props, key)) snapshot[key] = props[key];
      if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(JSON.stringify({ type: 'penguin-props-ack', values: snapshot }));
      }
    } catch (e) { }
  }

  // ---------------------------------------------------------------- audio (M22)
  // window.penguin.enableAudio() subscribes this page to the clock's audio fields (the
  // lyric renderer is subscribed by default, a plain wallpaper page asks for it here).
  // window.penguin.audio holds the latest frame; 'penguin:audio' fires on each one.
  // No subscription -> the kernel sends no clock at all to a page without lyrics.
  var audioOn = false;
  penguin.audio = null;
  penguin.enableAudio = function () {
    if (audioOn) return;
    audioOn = true;
    try {
      if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(JSON.stringify({ type: 'penguin-audio', subscribe: true }));
      }
    } catch (e) { }
  };

  function audioIn(m) {
    if (!audioOn) return;
    if (m.audioIndex === undefined && m.audioPending === undefined) return;
    var frame = { positionMs: m.positionMs, playing: m.playing, clockHz: m.clockHz,
                  bands: m.bands || null, energy: m.energy, beat: m.beat,
                  audioIndex: m.audioIndex, audioPending: !!m.audioPending };
    penguin.audio = frame;
    try { window.dispatchEvent(new CustomEvent('penguin:audio', { detail: frame })); } catch (e) { }
  }

  var BUTTONS = [{ mask: 1, button: 0 }, { mask: 2, button: 2 }, { mask: 4, button: 1 }];

  function forwardLyric(m) {
    try { window.dispatchEvent(new MessageEvent('message', { data: m })); } catch (e) { }
  }

  function handle(m) {
    if (!m) return;
    if (m.type === 'penguin-props') { propsIn(m); propsAck(); return; }
    if (m.type === 'penguin-prop') { setProp(m.key, m.value); propsAck(); return; }
    if (m.type === 'penguin-clock') { audioIn(m); forwardLyric(m); return; }
    if (m.type === 'penguin-lyric') { forwardLyric(m);
      try {
        if (m.doc && m.doc.lines && m.doc.lines.length) {
          var api = window.penguinLyric;
          if (api && typeof api.hasDoc === 'function' && !api.hasDoc() && typeof api.setDoc === 'function') {
            api.setDoc(m.doc);
          }
        }
      } catch (e) { }
      return;
    }
    if (m.type !== 'penguin-mouse') return;
    var x = m.x, y = m.y, b = m.buttons || 0;
    if (x !== lastX || y !== lastY) step('move', x, y, b, 0);
    for (var i = 0; i < BUTTONS.length; i++) {
      var bit = BUTTONS[i];
      if ((b & bit.mask) && !(lastButtons & bit.mask)) step('down', x, y, b, bit.button);
      else if (!(b & bit.mask) && (lastButtons & bit.mask)) step('up', x, y, b & ~bit.mask, bit.button);
    }
    lastX = x; lastY = y; lastButtons = b;
  }

  if (window.chrome && window.chrome.webview) {
    window.chrome.webview.addEventListener('message', function (e) { handle(e.data); });
  }
  // Small public surface so a page can poll instead of listening for events.
  window.wallpaperMouse = { position: function () { return window.__penguinMouse || null; } };

  // ---------------------------------------------------------------- top layer
  // The wallpaper is drawn behind the desktop icon window, so a page's own dialog or card is
  // covered by the icons. Whenever the page puts something up that belongs on top - a <dialog>,
  // a modal built out of divs, a fullscreen element - tell the host, which lifts the whole
  // surface above the icon layer until the page gives it back.
  var overlayOpen = false, overlayTimer = null;

  function shown(el) {
    var r = el.getBoundingClientRect();
    if (r.width * r.height < 4) return false;
    var s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  }

  function wantsTopLayer() {
    if (document.fullscreenElement) return true;
    var dialogs = document.querySelectorAll('dialog[open],[aria-modal=true],[role=dialog],[role=alertdialog]');
    for (var i = 0; i < dialogs.length; i++) if (shown(dialogs[i])) return true;
    // A modal built from plain elements: pinned, stacked high, and covering a good part of the page.
    var all = document.body ? document.body.getElementsByTagName('*') : [];
    if (all.length > 4000) return false;
    var minArea = innerWidth * innerHeight * 0.18;
    for (var j = 0; j < all.length; j++) {
      var el = all[j], tag = el.tagName;
      if (tag === 'CANVAS' || tag === 'VIDEO' || tag === 'IMG' || tag === 'svg') continue;
      var s = getComputedStyle(el);
      if (s.position !== 'fixed') continue;
      if ((Number(s.zIndex) || 0) < 500) continue;
      if (!shown(el)) continue;
      var r = el.getBoundingClientRect();
      if (r.width * r.height >= minArea) return true;
    }
    return false;
  }

  function report(open) {
    if (open === overlayOpen) return;
    overlayOpen = open;
    try {
      if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
        window.chrome.webview.postMessage(JSON.stringify({ type: 'penguin-overlay', open: open }));
      }
    } catch (e) { }
  }

  function scan() {
    overlayTimer = null;
    try { report(wantsTopLayer()); } catch (e) { }
  }

  function schedule() {
    if (overlayTimer) return;
    overlayTimer = setTimeout(scan, 200);
  }

  try {
    new MutationObserver(schedule).observe(document.documentElement,
      { childList: true, subtree: true, attributes: true,
        attributeFilter: ['open', 'class', 'style', 'hidden', 'aria-modal'] });
  } catch (e) { }
  addEventListener('load', schedule);
  setInterval(schedule, 1500);
})();";

        private const string RhythmBridgeScript = @"
(function () {
  if (window.penguinRhythm) return;
  var state = { enabled: false, active: false, musicPlaying: false, hasTrack: false, stageMode: 'desktop', offsetMs: 0, hotkey: 'Alt+R', keys: ['D','F','J','K'] };
  var chart = null;
  var lastClock = null;
  var lastClockPerf = 0;
  var stateListeners = [];
  var chartListeners = [];
  var clockListeners = [];
  var inputListeners = [];
  var mouseListeners = [];

  function fire(list, arg) {
    for (var i = 0; i < list.length; i++) {
      try { list[i](arg); } catch (e) { }
    }
  }

  function post(type, extra) {
    try {
      if (!window.chrome || !window.chrome.webview) return;
      var msg = {};
      if (extra && typeof extra === 'object') {
        for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
      }
      msg.type = type;
      window.chrome.webview.postMessage(JSON.stringify(msg));
    } catch (e) { }
  }

  var api = {
    get state() { return state; },
    get chart() { return chart; },
    get lastClock() { return lastClock; },
    get offsetMs() { return (state && typeof state.offsetMs === 'number') ? state.offsetMs : 0; },
    onState: function (fn) { if (typeof fn === 'function') { stateListeners.push(fn); try { fn(state); } catch (e) { } } return fn; },
    onChart: function (fn) { if (typeof fn === 'function') { chartListeners.push(fn); if (chart) { try { fn(chart); } catch (e) { } } } return fn; },
    onClock: function (fn) { if (typeof fn === 'function') clockListeners.push(fn); return fn; },
    onInput: function (fn) { if (typeof fn === 'function') inputListeners.push(fn); return fn; },
    onMouse: function (fn) { if (typeof fn === 'function') mouseListeners.push(fn); return fn; },
    getNowMs: function () {
      if (!lastClock) return 0;
      var base = Number(lastClock.positionMs) || 0;
      var elapsed = lastClock.playing ? Math.max(0, performance.now() - lastClockPerf) : 0;
      var off = (state && typeof state.offsetMs === 'number') ? state.offsetMs : 0;
      return base + elapsed + off;
    },
    reportJudge: function (data) { post('rhythm-judge', data); },
    reportResult: function (data) { post('rhythm-result', data); },
    requestExit: function () { post('rhythm-exit', {}); },
    requestEnter: function () { post('rhythm-enter', {}); },
    requestOpenMusic: function () { post('rhythm-open-music', {}); },
    setProperty: function (key, value) { post('rhythm-set-prop', { key: key, value: value }); },
    setCapturePaused: function (paused) { post('rhythm-pause-capture', { paused: !!paused }); }
  };

  window.penguinRhythm = api;

  if (window.chrome && window.chrome.webview) {
    window.chrome.webview.addEventListener('message', function (e) {
      var m = e.data;
      if (!m || !m.type) return;
      if (m.type === 'rhythm-state') {
        state = m;
        fire(stateListeners, m);
      } else if (m.type === 'rhythm-chart') {
        chart = m;
        fire(chartListeners, m);
      } else if (m.type === 'rhythm-clock') {
        lastClock = m;
        lastClockPerf = performance.now();
        fire(clockListeners, m);
      } else if (m.type === 'rhythm-input') {
        fire(inputListeners, m);
      } else if (m.type === 'rhythm-mouse') {
        fire(mouseListeners, m);
      }
    });
  }
})();";
    }

    // ------------------------------------------------------------------ fallback

    /// <summary>When a file cannot be decoded: a slow dark gradient instead of a black screen.
    /// M34: the opacity breathe is a persistent animation - gated like the image push; stopped
    /// it rests at full opacity (the base value), never dimmed.</summary>
    internal sealed class GradientWallpaper : WallpaperSource
    {
        private readonly Canvas _canvas;
        private readonly Storyboard _board = new Storyboard();
        private bool _running;      // M34
        private bool _suspended;    // M34

        public GradientWallpaper(double width, double height, int fps)
        {
            LinearGradientBrush brush = new LinearGradientBrush();
            brush.StartPoint = new Point(0, 0);
            brush.EndPoint = new Point(1, 1);
            brush.GradientStops.Add(new GradientStop(Color.FromRgb(9, 14, 28), 0));
            brush.GradientStops.Add(new GradientStop(Color.FromRgb(18, 40, 62), 0.6));
            brush.GradientStops.Add(new GradientStop(Color.FromRgb(6, 8, 16), 1));

            _canvas = new Canvas();
            _canvas.Width = width;
            _canvas.Height = height;
            _canvas.Background = brush;
            Visual = _canvas;

            DoubleAnimation breathe = new DoubleAnimation(0.55, 1.0, TimeSpan.FromSeconds(9));
            breathe.AutoReverse = true;
            breathe.RepeatBehavior = RepeatBehavior.Forever;
            breathe.EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut };
            Storyboard.SetTarget(breathe, _canvas);
            Storyboard.SetTargetProperty(breathe, new PropertyPath(UIElement.OpacityProperty));
            _board.Children.Add(breathe);
            Timeline.SetDesiredFrameRate(_board, fps);
        }

        public override void Start()
        {
            _suspended = false;
            if (WpfMotionAllowed(Motion)) { _board.Begin(_canvas, true); _running = true; }
        }

        public override void Suspend()
        {
            _suspended = true;
            if (_running) _board.Pause(_canvas);
        }

        public override void Resume()
        {
            _suspended = false;
            if (!WpfMotionAllowed(Motion)) return;
            if (_running) _board.Resume(_canvas);
            else { _board.Begin(_canvas, true); _running = true; }
        }

        /// <summary>M34: Stop removes the animation and the canvas rests at its base opacity
        /// (1.0) - a final state, not the 0.55 trough of the breathe.</summary>
        protected override void OnMotion(bool on)
        {
            if (on)
            {
                if (!_running && !_suspended && WpfMotionAllowed(true)) { _board.Begin(_canvas, true); _running = true; }
            }
            else if (_running)
            {
                _board.Stop(_canvas);
                _running = false;
            }
        }

        public override void Dispose()
        {
            _board.Stop(_canvas);
            _running = false;
        }
    }
}
