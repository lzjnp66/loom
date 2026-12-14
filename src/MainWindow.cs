using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// The control panel. Its whole UI is one HTML page in a WebView2 - the same shape as
    /// Wallpaper Engine's own CEF panel - and it talks to the engine over postMessage JSON.
    /// </summary>
    internal sealed partial class MainWindow : Window
    {
        private readonly Engine _engine;
        private readonly Options _options;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private IWebView2 _web;
        private UIElement _webElement;
        private readonly bool _windowTransparent;
        private readonly string _windowAcrylicMode;
        private readonly bool _useLayered;
        private readonly bool _windowRound;
        private readonly bool _windowInset;
        private readonly string _windowRgnMode;
        private System.Windows.Controls.Border _frame;
        private bool _dwmFrameExtended;
        private string _lastBackdropLog;
        private string _lastShapeLog;
        private Microsoft.Win32.SessionSwitchEventHandler _sessionSwitchHandler;
        private IntPtr _ciceroHook;
        private Native.WinEventDelegate _ciceroHookProc;
        private const double WindowCornerDip = 10.0;
        private bool _uiReady;
        private bool _reallyClosing;
        private bool _panelDormant;
        private bool _panelWebSuspended;
        private int _panelSuspendGen;
        private bool _lastPanelFocused = true;
        private bool _dirtyState;
        private bool _dirtyStatus;
        private bool _dirtyMusic;
        private bool _dirtyLyric;
        private int _suppressedPushes;
        private System.Windows.Threading.DispatcherTimer _panelSuspendTimer;
        private System.Windows.Threading.DispatcherTimer _boundsTimer;

        // The music page's own state. The queue lives here (not in the page) so a track keeps
        // starting the next one after the panel is closed; the page only draws what it is told.
        private List<Dictionary<string, object>> _queue = new List<Dictionary<string, object>>();
        private int _queueIndex = -1;
        private Dictionary<string, object> _now;
        private int _playGen;

        /// <summary>面板「正在播放」页那份歌词（桌面歌词关掉时也照样给它，页面上总得有字）。</summary>
        private Dictionary<string, object> _panelLyric;

        /// <summary>现在顺序播放的是哪一份列表（搜索结果 / 某张歌单 / 我的喜欢 / 某个榜单）。</summary>
        private string _queueLabel = "";
        private System.Windows.Threading.DispatcherTimer _musicTimer;
        private Hotkeys _hotkeys;
        private System.Windows.Interop.HwndSource _hotkeySource;

        // 歌词动画库（M17）：哪首歌用哪份动画，真相在 lyric\library.json。
        private LyricLibrary _library;
        private string _libraryMatchedBy = "builtin";
        private string _libraryCurrentId = "";
        // M20：动画库预览缩略图（隐藏 WebView2 + 沙盒页 + CDP 截图 -> lyric\thumbs\<id>.png）。
        private LayerPreview _preview;
        // M23：分析驱动自动风格。只影响 Resolve 的「默认/内置」档，绑定与歌名绝不抢（D11）。
        private string _autoStyleKey = "";        // 已为哪首歌做过决定（换歌清空，避免重复挑）
        private Dictionary<string, object> _autoStyle;   // 面板要看的判断依据（null=还没决定/关着）
        // 这次生成是为哪首歌（M19）：落盘时定文件名与绑定，回来时判断"要不要立刻换上"。
        private Dictionary<string, object> _generatingTrack;
        // M29 C1：这次生成要随库条目落定的情绪画像（null=这次没有画像：llm_mood_pass=0、
        // Pass 1 没给出可用形状、或库关着）。只是元数据，不参与匹配/去重/D11 优先级。
        private Dictionary<string, object> _pendingMood;
        private long _pendingMoodAt;

        // 「AI 写动画」：一次只跑一单，状态就一行字，推回页面。
        private bool _llmBusy;
        private string _llmStatus = "";
        private Dictionary<string, object> _llmLastUsage;

        // 用哪个接口、哪个模型、哪个密钥（M16）。密钥在 DPAPI 库里，页面只拿得到「有没有」
        // 和末四位；_llmNote 是「刷新模型列表 / 测试连接」那一行的结果。
        private LlmConfig _llm;
        private string _llmNote = "";
        // 边车自己换过模型（M16.5 的重试）就 +1：面板拿它跟自己的草稿比，对不上就把模型格改成新的。
        private int _llmModelEpoch;

        /// <summary>Width of the invisible grip left around the WebView2 for edge resizing.</summary>
        private const int Grip = 6;

        /// <summary>The flattened panel document in %TEMP%; deleted on exit.</summary>
        public string RuntimeFile { get; private set; }

        /// <summary>Fallback notification when the panel is dormant or not ready yet (BUG-001).</summary>
        public Action<string, bool> BackgroundNotify;

        /// <summary>
        /// Workaround for MicrosoftEdge/WebView2Feedback #5099 (WebView2.Wpf 1.0.3179.45 on .NET 4.8):
        /// On ClickCount==2, UIElement.OnMouseDownThunk calls OnMouseDown (0x201 LeftButtonDown) BEFORE
        /// Control.HandleDoubleClick calls OnMouseDoubleClick (0x203 LeftButtonDoubleClick). Sending
        /// 0x201 + 0x203 back-to-back without an intervening Up corrupts Chromium's click_count so DOM
        /// dblclick never fires. Suppressing the redundant OnMouseDoubleClick lets Chromium receive
        /// clean Down->Up->Down->Up pairs and synthesize native click(detail=2) + dblclick everywhere.
        /// </summary>
        private sealed class PanelWebView2 : WebView2CompositionControl
        {
            protected override void OnMouseDoubleClick(System.Windows.Input.MouseButtonEventArgs e)
            {
                Log.Write("ui: web-dblclick suppressed-dup btn="
                          + (e == null ? "?" : e.ChangedButton.ToString())
                          + " count=" + (e == null ? 0 : e.ClickCount));
            }
        }

        public MainWindow(Engine engine, Options options)
        {
            _engine = engine;
            _options = options;
            _json.MaxJsonLength = 16 * 1024 * 1024;

            // AI 接口 / 模型 / 密钥（M16）：读 data\llm.json；第一次启动时顺手把老 ini 里的
            // llm_base / llm_model / llm_key 迁进来（key 进 DPAPI 库，ini 里那份删掉）。
            _llm = LlmConfig.Load(_engine.Config);
            _musicAccounts = new MusicAccountVault(CoreSidecar.Folder());

            Title = "Loom · 织境";
            MinWidth = 1080;
            MinHeight = 680;
            Width = Math.Max(MinWidth, _engine.Config.GetInt("window_width", 1360));
            Height = Math.Max(MinHeight, _engine.Config.GetInt("window_height", 860));

            // A 1360x860 panel is taller than the work area on a 1080p screen at 125%, and
            // WindowStartupLocation.CenterScreen centres on the whole screen: the title bar
            // ended up above the screen edge (top = -22), which put its buttons out of reach.
            Rect area = SystemParameters.WorkArea;
            Width = Math.Min(Width, Math.Max(MinWidth, area.Width));
            Height = Math.Min(Height, Math.Max(MinHeight, area.Height));
            WindowStartupLocation = WindowStartupLocation.Manual;
            Left = area.Left + (area.Width - Width) / 2;
            Top = area.Top + (area.Height - Height) / 2;
            _windowTransparent = _engine.Config.GetBool("window_transparent", true);
            _windowAcrylicMode = _windowTransparent
                ? ParseWindowAcrylicMode(_engine.Config.Get("window_acrylic", "off"))
                : "off";
            _useLayered = ResolveWindowLayered(
                _engine.Config.Get("window_layered", "auto"), _windowTransparent, _windowAcrylicMode);
            _windowRound = _engine.Config.GetBool("window_round", true);
            _windowInset = _engine.Config.GetBool("window_inset", true);
            _windowRgnMode = ParseWindowRgnMode(_engine.Config.Get("window_rgn", "auto"));

            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.CanResize;
            if (_windowTransparent)
            {
                if (_useLayered) AllowsTransparency = true;
                Background = System.Windows.Media.Brushes.Transparent;
            }
            else
            {
                Background = new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromRgb(13, 16, 20));
            }
            try { Icon = Imaging.CreateBitmapSourceFromHIcon(Icons.App.Handle, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions()); }
            catch (Exception) { }

            System.Windows.Shell.WindowChrome chrome = new System.Windows.Shell.WindowChrome();
            chrome.CaptionHeight = 0;
            chrome.ResizeBorderThickness = new Thickness(_windowTransparent || _windowInset ? 8 : Grip);
            chrome.GlassFrameThickness = (_windowTransparent && !_useLayered) ? new Thickness(-1) : new Thickness(0);
            chrome.UseAeroCaptionButtons = false;
            System.Windows.Shell.WindowChrome.SetWindowChrome(this, chrome);

            // 动画库要在建任何页面之前读好：Engine.Start() 之后立刻就会注入渲染器。
            if (options.NoLyricLibrary)
            {
                Log.Write("library: off (--no-lyric-library)");
            }
            else
            {
                string layer = string.IsNullOrEmpty(options.LyricLayer)
                    ? _engine.Config.Get("lyric_layer", "") : options.LyricLayer;
                _library = new LyricLibrary(CoreSidecar.LyricFolder, _engine.Config);
                _library.Load(layer);
                // M23：分析就绪是异步的（换歌那一刻往往还没算完）。就绪事件回来再挑一次默认档。
                _engine.Audio.AnalysisReady += OnAudioReadyForAutoStyle;
                // M20：预览缩略图。ini lyric_thumbs=0 整套关掉（回滚开关），列表退回文件名首字。
                if (_engine.Config.GetBool("lyric_thumbs", true))
                {
                    _preview = new LayerPreview(_library);
                    _preview.Ready += OnLyricThumbReady;
                }
                else Log.Write("thumb: off (lyric_thumbs=0)");
            }

            if (_windowTransparent)
            {
                // M30 proved standard windowed WebView2 (child HWND) ignores AllowsTransparency;
                // WebView2CompositionControl composites into WPF visual tree with true per-pixel alpha.
                WebView2CompositionControl comp = new PanelWebView2();
                comp.DefaultBackgroundColor = Color.Transparent;
                _web = comp;
                _webElement = comp;
            }
            else
            {
                WebView2 host = new WebView2();
                host.DefaultBackgroundColor = Color.FromArgb(13, 16, 20);
                _web = host;
                _webElement = host;
            }

            // The WebView2 is a native child window covering the whole client area, so mouse
            // messages (including WM_NCHITTEST) go straight to it and the WindowChrome resize
            // borders never get a chance to answer: the window was impossible to resize. Leaving
            // a few pixels of WPF around it gives the edges something to hit.
            System.Windows.Controls.Border frame = new System.Windows.Controls.Border();
            _frame = frame;
            if (!_windowTransparent)
            {
                frame.Background = Background;
            }
            else if (_useLayered)
            {
                frame.Background = new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromArgb(1, 13, 16, 20));
            }
            else
            {
                frame.Background = System.Windows.Media.Brushes.Transparent;
            }
            if (_windowTransparent && _useLayered && _windowAcrylicMode != "off")
            {
                frame.BorderThickness = new Thickness(0);
                frame.CornerRadius = _windowRound ? new CornerRadius(WindowCornerDip) : new CornerRadius(0);
            }
            else
            {
                frame.BorderThickness = new Thickness(0);
                frame.CornerRadius = new CornerRadius(0);
            }
            // Transparent WebView2CompositionControl has no child HWND, so ResizeBorderThickness
            // handles edge resizing without exposing a dark 8px ring around the web layer.
            frame.Padding = new Thickness(_windowTransparent ? 0 : Grip);
            frame.SnapsToDevicePixels = true;
            frame.SizeChanged += delegate { ApplyWindowShape("frame-size"); };
            frame.Child = _webElement;
            Content = frame;

            AllowDrop = true;
            frame.AllowDrop = true;
            _webElement.AllowDrop = true;
            PreviewDragEnter += OnWindowDragEnter;
            PreviewDragOver += OnWindowDragOver;
            PreviewDragLeave += OnWindowDragLeave;
            PreviewDrop += OnWindowDrop;

            Loaded += delegate
            {
                if (_engine.Config.GetBool("window_maximized", false)) WindowState = WindowState.Maximized;
                InitializeWebView();
                // M20：启动扫一遍库（后台排队拍图，不挡面板也不挡音乐）。
                if (_preview != null) _preview.Ensure();
            };
            Closing += OnClosing;
            Closed += delegate
            {
                _panelSuspendGen++;
                if (_panelSuspendTimer != null) _panelSuspendTimer.Stop();
                if (_musicTimer != null) _musicTimer.Stop();
                if (_preview != null) _preview.Dispose();
                DisposeVideoSniffer();
                DisposeReaderTts();
                if (_hotkeys != null) _hotkeys.Dispose();
                if (_sessionSwitchHandler != null)
                {
                    Microsoft.Win32.SystemEvents.SessionSwitch -= _sessionSwitchHandler;
                    _sessionSwitchHandler = null;
                }
                if (_ciceroHook != IntPtr.Zero)
                {
                    Native.UnhookWinEvent(_ciceroHook);
                    _ciceroHook = IntPtr.Zero;
                    _ciceroHookProc = null;
                }
            };
            // M30: the topmost lyric layer hides while the panel is in the foreground.
            Activated += delegate
            {
                _engine.SetPanelActive(true);
                HideGhostCiceroFrames("activated");
                SendPanelFocus(true);
            };
            Deactivated += delegate
            {
                _engine.SetPanelActive(false);
                SendPanelFocus(false);
            };
            IsVisibleChanged += delegate
            {
                SyncPanelActivity();
                if (IsVisible)
                {
                    ApplyWindowBackdrop("visible");
                    HideGhostCiceroFrames("visible");
                }
                SendPanelFocus(IsVisible && WindowState != WindowState.Minimized && IsActive);
            };
            LocationChanged += delegate { HideGhostCiceroFrames("moved"); };
            if (_windowTransparent)
            {
                _sessionSwitchHandler = delegate(object s, Microsoft.Win32.SessionSwitchEventArgs e)
                {
                    if (e.Reason == Microsoft.Win32.SessionSwitchReason.SessionUnlock)
                    {
                        Dispatcher.BeginInvoke(new Action(delegate { ApplyWindowBackdrop("unlock"); }));
                    }
                };
                Microsoft.Win32.SystemEvents.SessionSwitch += _sessionSwitchHandler;
            }
            SizeChanged += delegate
            {
                ScheduleSaveBounds();
                ApplyWindowShape("size");
            };
            StateChanged += delegate
            {
                ScheduleSaveBounds();
                SyncPanelActivity();
                if (WindowState != WindowState.Minimized)
                {
                    ApplyWindowBackdrop("state");
                    HideGhostCiceroFrames("state");
                }
                SendPanelFocus(IsVisible && WindowState != WindowState.Minimized && IsActive);
                ApplyWindowShape("state");
                if (WindowState != WindowState.Minimized)
                {
                    Dispatcher.BeginInvoke(new Action(delegate
                    {
                        if (WindowState != WindowState.Minimized) ApplyWindowShape("state-post");
                    }));
                }
            };

            _engine.Changed += OnEngineChanged;
            _engine.StatusChanged += OnStatusChanged;
            _engine.ThumbReady += OnThumbReady;
            _engine.LyricDocChanged += OnEngineLyricDocChanged;
            HookDesktopShelfEvents();
            HookDynamicIslandEvents();
            HookDesktopWidgetEvents();
            HookRhythmEvents();
            HookDesktopPetEvents();
            HookVideoCoreEvents();

            // A finished track advances the queue even when nobody is looking at the panel.
            _engine.Music.Ended += delegate { AdvanceQueue(1, true); };
            // MediaOpened / Play / Pause change Playing asynchronously; push musicState so UI accent updates immediately.
            _engine.Music.PlayingChanged += delegate
            {
                if (Dispatcher.CheckAccess()) SendMusicState();
                else Dispatcher.BeginInvoke(new Action(SendMusicState));
            };

            // What the panel already knows before the user clicks anything: a track started from
            // the command line (--music / --music-lx) is a one-item queue.
            SeedQueueFromOptions();
        }

        private void SeedQueueFromOptions()
        {
            Dictionary<string, object> track = null;
            if (!string.IsNullOrEmpty(_options.MusicLx))
                track = Track(_options.LxSource, _options.LxId, null, null, null, 0);
            else if (!string.IsNullOrEmpty(_options.Music))
                track = Track("file", _options.Music, Path.GetFileNameWithoutExtension(_options.Music), null, null, 0);

            if (track == null) return;
            _queue = new List<Dictionary<string, object>> { track };
            _queueIndex = 0;
            _now = track;
            _lyricQs = null;            // 换歌 = 换源选择作废
            // M29 修复：命令行启动的歌也是「换歌」——绑定动画必须在启动时就挑好（M17 语义）。
            // 以前只有面板播放（PlayTrack）走 SyncLyricLibrary，--music-lx/--music 自动播放时
            // 库里明明有这首歌的绑定档却永远不应用，桌面一直停在内置渲染器（第五步截图失真根因）。
            // 构造期调用是安全的：表面还没建（ApplyAll 空转），ini 先记下正确的那份，
            // Engine.Start() 建页面时 BuildSource 读到的就是它；--lyric-layer 钉住时照旧不抢。
            SyncLyricLibrary(track);
        }

        private void OnClosing(object sender, System.ComponentModel.CancelEventArgs e)
        {
            if (_reallyClosing) return;
            // Closing the panel keeps the wallpaper alive in the tray - same as WE.
            e.Cancel = true;
            ExitWebFullScreenIfNeeded(); SaveBounds();
            NotifyTrayHideForVideo();
            Hide();
            _engine.SetPanelActive(false);
            SyncPanelActivity();
        }

        /// <summary>Remembers the panel size between runs - dragging resizes fire a lot of
        /// events, so it waits for them to stop before touching the ini.</summary>
        private void ScheduleSaveBounds()
        {
            if (_boundsTimer == null)
            {
                _boundsTimer = new System.Windows.Threading.DispatcherTimer(
                    System.Windows.Threading.DispatcherPriority.Background, Dispatcher);
                _boundsTimer.Interval = TimeSpan.FromMilliseconds(400);
                _boundsTimer.Tick += delegate
                {
                    _boundsTimer.Stop();
                    ExitWebFullScreenIfNeeded(); SaveBounds();
                };
            }
            _boundsTimer.Stop();
            _boundsTimer.Start();
        }

        private void SaveBounds() { if (_isWebFullScreen) return;
            try
            {
                Rect bounds = WindowState == WindowState.Normal
                    ? new Rect(Left, Top, ActualWidth, ActualHeight)
                    : RestoreBounds;
                if (bounds.Width >= MinWidth && bounds.Height >= MinHeight)
                {
                    _engine.Config.Set("window_width", (int)Math.Round(bounds.Width));
                    _engine.Config.Set("window_height", (int)Math.Round(bounds.Height));
                }
                _engine.Config.Set("window_maximized", WindowState == WindowState.Maximized);
                _engine.Config.Save();
            }
            catch (Exception ex)
            {
                Log.Write("window: could not save bounds: " + ex.Message);
            }
        }

        public void Shutdown()
        {
            _reallyClosing = true;
            CancelAudioDownload();
            Close();
        }

        /// <summary>
        /// Restores and brings the panel to the front. Windows only grants SetForegroundWindow to
        /// a process the user just clicked in, so a panel opened from the tray - and in
        /// particular one restored from the minimised state our own title bar button creates -
        /// stayed behind the window the user was working in. The topmost flip is the one raise
        /// that goes through regardless, and it leaves the panel a normal window.
        /// </summary>
        public void Raise()
        {
            _panelSuspendGen++;
            if (_panelSuspendTimer != null && _panelSuspendTimer.IsEnabled) _panelSuspendTimer.Stop();
            ResumePanelWebView();
            if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
            Show();
            try
            {
                IntPtr handle = new WindowInteropHelper(this).Handle;
                Native.SetWindowPos(handle, Native.HWND_TOPMOST, 0, 0, 0, 0,
                    Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_SHOWWINDOW);
                Native.SetWindowPos(handle, Native.HWND_NOTOPMOST, 0, 0, 0, 0,
                    Native.SWP_NOMOVE | Native.SWP_NOSIZE);
                Native.SetForegroundWindow(handle);
            }
            catch (Exception ex)
            {
                Log.Write("window: raise failed: " + ex.Message);
            }
            Activate();
            SyncPanelActivity();
        }

        private bool PanelAutomationActive()
        {
            return !string.IsNullOrEmpty(_options.EvalFile)
                || !string.IsNullOrEmpty(_options.UiShot)
                || !string.IsNullOrEmpty(_options.Shot);
        }

        private void SyncPanelActivity()
        {
            if (_reallyClosing) return;
            bool hidden = !IsVisible || WindowState == WindowState.Minimized;
            bool wantDormant = hidden && !PanelAutomationActive() && _engine.Config.GetBool("panel_suspend", true);

            if (wantDormant)
            {
                if (!_panelDormant)
                {
                    _panelDormant = true;
                    _suppressedPushes = 0;
                    if (_musicTimer != null && _musicTimer.IsEnabled) _musicTimer.Stop();
                    Log.Write("ui: panel dormant (musicTick & pushes paused)");
                }
                if (_uiReady && !_panelWebSuspended && _engine.WebViewSuspend && VideoLinkPolicy.ShouldSuspendPanelWebView(_panelDormant, _videoDetachedMode))
                {
                    if (_panelSuspendTimer == null)
                    {
                        _panelSuspendTimer = new System.Windows.Threading.DispatcherTimer(
                            System.Windows.Threading.DispatcherPriority.Background, Dispatcher);
                        _panelSuspendTimer.Interval = TimeSpan.FromSeconds(2);
                        _panelSuspendTimer.Tick += delegate
                        {
                            _panelSuspendTimer.Stop();
                            SuspendPanelWebViewAsync(++_panelSuspendGen);
                        };
                    }
                    if (!_panelSuspendTimer.IsEnabled) _panelSuspendTimer.Start();
                }
                return;
            }

            _panelSuspendGen++;
            if (_panelSuspendTimer != null && _panelSuspendTimer.IsEnabled) _panelSuspendTimer.Stop();
            ResumePanelWebView();

            if (_panelDormant)
            {
                _panelDormant = false;
                Log.Write("ui: panel active (suppressed=" + _suppressedPushes + ")");
                _suppressedPushes = 0;
                if (_uiReady)
                {
                    if (_musicTimer == null) StartMusicTimer();
                    else if (!_musicTimer.IsEnabled) _musicTimer.Start();

                    if (_dirtyState)
                    {
                        _dirtyState = false;
                        _dirtyStatus = false;
                        _dirtyMusic = false;
                        SendState();
                    }
                    else
                    {
                        if (_dirtyStatus) { _dirtyStatus = false; SendStatus(); }
                        if (_dirtyMusic) { _dirtyMusic = false; SendMusicState(); }
                    }
                    if (_dirtyLyric)
                    {
                        _dirtyLyric = false;
                        SendLyricDoc();
                    }
                    SendMusicTick();
                    bool focused = IsVisible && WindowState != WindowState.Minimized && IsActive;
                    _lastPanelFocused = !focused;
                    SendPanelFocus(focused);
                }
            }
        }

        private void SendPanelFocus(bool active)
        {
            if (_lastPanelFocused == active) return;
            _lastPanelFocused = active;
            if (!_uiReady || _panelDormant) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "panelFocus";
            msg["active"] = active;
            Send(msg);
        }

        private static string ParseWindowAcrylicMode(string raw)
        {
            string s = (raw ?? "off").Trim().ToLowerInvariant();
            if (s == "1" || s == "true" || s == "yes" || s == "acrylic") return "acrylic";
            if (s == "blur") return "blur";
            if (s == "dwm") return "dwm";
            return "off";
        }

        private static bool ResolveWindowLayered(string raw, bool transparent, string acrylicMode)
        {
            if (!transparent) return false;
            string s = (raw ?? "auto").Trim().ToLowerInvariant();
            if (s == "1" || s == "true" || s == "yes") return true;
            if (s == "0" || s == "false" || s == "no") return false;
            return acrylicMode == "off";
        }

        private static string ParseWindowRgnMode(string raw)
        {
            string s = (raw ?? "auto").Trim().ToLowerInvariant();
            if (s == "1" || s == "true" || s == "yes" || s == "on") return "on";
            if (s == "0" || s == "false" || s == "no" || s == "off") return "off";
            return "auto";
        }

        private static AccentPolicy BuildWindowAccentPolicy(string mode)
        {
            AccentPolicy policy = new AccentPolicy();
            if (mode == "off" || mode == "dwm")
            {
                policy.AccentState = AccentState.ACCENT_DISABLED;
                policy.AccentFlags = 0;
                policy.GradientColor = 0u;
                return policy;
            }
            policy.AccentFlags = 2;
            if (mode == "blur")
            {
                policy.AccentState = AccentState.ACCENT_ENABLE_BLURBEHIND;
                policy.GradientColor = 0x5214100Du;
            }
            else
            {
                policy.AccentState = AccentState.ACCENT_ENABLE_ACRYLICBLURBEHIND;
                policy.GradientColor = 0x6614100Du;
            }
            return policy;
        }

        private void ApplyWindowBackdrop(string reason)
        {
            if (!_windowTransparent)
            {
                if (_lastBackdropLog != "opaque")
                {
                    _lastBackdropLog = "opaque";
                    Log.Write("ui: window transparent=0 layered=0 acrylic=off (" + reason + ")");
                }
                return;
            }
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;

            if (!_useLayered && !_dwmFrameExtended)
                _dwmFrameExtended = Native.TryExtendFrameIntoClientArea(hwnd);
            if (!_useLayered)
                Native.TrySetCaptionColor(hwnd, 0x0014100D);

            bool wcaOk;
            bool sbtOk;
            if (_windowAcrylicMode == "dwm")
            {
                wcaOk = Native.TrySetWindowCompositionAttribute(hwnd, BuildWindowAccentPolicy("off"));
                sbtOk = Native.TrySetSystemBackdropType(hwnd, Native.DWMSBT_TRANSIENTWINDOW);
            }
            else
            {
                sbtOk = Native.TrySetSystemBackdropType(hwnd, Native.DWMSBT_NONE);
                wcaOk = Native.TrySetWindowCompositionAttribute(hwnd, BuildWindowAccentPolicy(_windowAcrylicMode));
            }

            string key = _windowAcrylicMode + "|" + (_useLayered ? "1" : "0") + "|"
                + (_dwmFrameExtended ? "1" : "0") + "|" + (wcaOk ? "1" : "0") + "|" + (sbtOk ? "1" : "0");
            if (reason == "init" || key != _lastBackdropLog)
            {
                _lastBackdropLog = key;
                Log.Write("ui: window transparent=1 layered=" + (_useLayered ? "1" : "0")
                          + " acrylic=" + _windowAcrylicMode
                          + " dwmExt=" + (_useLayered ? "skip" : (_dwmFrameExtended ? "ok" : "fail"))
                          + " wca=" + (wcaOk ? "ok" : "failed")
                          + " sbt=" + (_windowAcrylicMode == "dwm" ? (sbtOk ? "ok" : "fail") : "none")
                          + " (" + reason + ")");
            }
        }

        private void ApplyWindowShape(string reason)
        {
            bool max = WindowState == WindowState.Maximized || _isWebFullScreen;
            bool wantRound = _windowRound && !max;
            bool wantInset = _windowInset && !max;
            int pad = _windowTransparent ? 0 : (max ? 0 : Grip);
            // On Win11, SetWindowRgn on a non-layered DwmExtendFrameIntoClientArea(-1) window forces DWM
            // out of Acrylic blur into a solid Accent-Color frame. For pure transparent frame mode
            // (layered && acrylic=off), WebView2 alpha already clips anti-aliased corners cleanly without
            // GDI SetWindowRgn jagged clipping or WPF RectangleGeometry eating 1px CSS outer borders.
            bool useRgn = wantRound && (_windowRgnMode == "on" || (_windowRgnMode == "auto" && _useLayered && _windowAcrylicMode != "off"));
            double cornerDip = !wantRound ? 0.0 : (useRgn ? WindowCornerDip : (_useLayered ? 0.0 : 8.0));

            if (_frame != null)
            {
                _frame.Padding = new Thickness(pad);
                if (wantRound && useRgn)
                {
                    _frame.CornerRadius = new CornerRadius(WindowCornerDip);
                    _frame.BorderThickness = new Thickness(0);
                    double w = _frame.ActualWidth > 0 ? _frame.ActualWidth : ActualWidth;
                    double h = _frame.ActualHeight > 0 ? _frame.ActualHeight : ActualHeight;
                    if (w > 0 && h > 0)
                        _frame.Clip = new System.Windows.Media.RectangleGeometry(
                            new Rect(0, 0, w, h), WindowCornerDip, WindowCornerDip);
                    else
                        _frame.Clip = null;
                }
                else
                {
                    // Non-layered Win11 DWMWCP_ROUND, layered transparent frame, or unrounded/maximized:
                    // let DWM or WebView2 alpha clip the outer edge cleanly without WPF RectangleGeometry.
                    _frame.CornerRadius = new CornerRadius(0);
                    _frame.BorderThickness = new Thickness(0);
                    _frame.Clip = null;
                }
            }

            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;

            HwndSource src = PresentationSource.FromVisual(this) as HwndSource;
            double dpi = src != null && src.CompositionTarget != null && src.CompositionTarget.TransformToDevice.M11 > 0
                ? src.CompositionTarget.TransformToDevice.M11 : 1.0;

            bool dwmOk;
            int radPx;
            bool rgnOk;
            if (useRgn)
            {
                // Avoid fighting Win11 native 8px DWM corner against custom WindowCornerDip SetWindowRgn.
                dwmOk = Native.TrySetWindowCornerPreference(hwnd, Native.DWMWCP_DONOTROUND);
                radPx = Math.Max(8, (int)Math.Round(WindowCornerDip * dpi));
                rgnOk = Native.TrySetRoundedRegion(hwnd, radPx);
            }
            else if (wantRound && _useLayered)
            {
                radPx = 0;
                rgnOk = Native.TrySetRoundedRegion(hwnd, 0);
                dwmOk = Native.TrySetWindowCornerPreference(hwnd, Native.DWMWCP_DONOTROUND);
            }
            else if (wantRound)
            {
                radPx = 0;
                rgnOk = Native.TrySetRoundedRegion(hwnd, 0);
                dwmOk = Native.TrySetWindowCornerPreference(hwnd, Native.DWMWCP_ROUND);
            }
            else
            {
                radPx = 0;
                rgnOk = Native.TrySetRoundedRegion(hwnd, 0);
                dwmOk = Native.TrySetWindowCornerPreference(hwnd, Native.DWMWCP_DONOTROUND);
            }

            string key = (wantRound ? "1" : "0") + "|" + (wantInset ? "1" : "0") + "|" + pad + "|"
                + cornerDip + "|" + (useRgn ? "1" : "0") + "|" + radPx + "|" + (dwmOk ? "1" : "0") + "|" + (rgnOk ? "1" : "0");
            if (reason == "init" || key != _lastShapeLog)
            {
                _lastShapeLog = key;
                Log.Write("ui: window shape round=" + (wantRound ? "1" : "0")
                          + " inset=" + (wantInset ? "1" : "0")
                          + " pad=" + pad
                          + " cornerDip=" + cornerDip
                          + " useRgn=" + (useRgn ? "1" : "0")
                          + " radPx=" + radPx
                          + " dwm=" + (dwmOk ? "ok" : "skip")
                          + " rgn=" + (rgnOk ? "ok" : "fail")
                          + " (" + reason + ")");
            }
        }

        private static bool RectOverlaps(RECT a, int left, int top, int right, int bottom)
        {
            return a.Left < right && a.Right > left && a.Top < bottom && a.Bottom > top;
        }

        private void LogCornerOverlap(string reason)
        {
            try
            {
                IntPtr self = new WindowInteropHelper(this).Handle;
                if (self == IntPtr.Zero) return;
                RECT winRect;
                if (!Native.GetWindowRect(self, out winRect)) return;

                uint webPid = 0;
                try
                {
                    if (_web != null && _web.CoreWebView2 != null)
                        webPid = _web.CoreWebView2.BrowserProcessId;
                }
                catch (Exception) { }

                int logged = 0;
                Native.EnumWindows(delegate(IntPtr h, IntPtr lParam)
                {
                    if (h == self || !Native.IsWindowVisible(h)) return true;
                    RECT r;
                    if (!Native.GetWindowRect(h, out r) || r.Width <= 0 || r.Height <= 0) return true;

                    uint pid = 0;
                    Native.GetWindowThreadProcessId(h, out pid);
                    string cls = Native.ClassOf(h);
                    bool hitScreenCorner = RectOverlaps(r, 0, 0, 260, 260);
                    bool hitWinCorner = RectOverlaps(r, winRect.Left - 20, winRect.Top - 20, winRect.Left + 240, winRect.Top + 240);
                    bool isWebHost = webPid != 0 && pid == webPid && cls.StartsWith("Chrome_WidgetWin", StringComparison.Ordinal);
                    if (!hitScreenCorner && !hitWinCorner && !isWebHost) return true;

                    System.Text.StringBuilder sb = new System.Text.StringBuilder(256);
                    Native.GetWindowTextW(h, sb, sb.Capacity);
                    int style = Native.GetWindowLong(h, Native.GWL_STYLE);
                    int ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                    Log.Write("ui: corner-diag (" + reason + ") hwnd=0x" + h.ToString("X")
                              + " pid=" + pid + " webPid=" + webPid
                              + " cls=" + cls + " title=\"" + sb.ToString() + "\""
                              + " rect=" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom
                              + " (" + r.Width + "x" + r.Height + ")"
                              + " style=0x" + style.ToString("X8", CultureInfo.InvariantCulture)
                              + " ex=0x" + ex.ToString("X8", CultureInfo.InvariantCulture));
                    logged++;
                    return logged < 8;
                }, IntPtr.Zero);

                if (logged == 0)
                {
                    Log.Write("ui: corner-diag (" + reason + ") none (win="
                              + winRect.Left + "," + winRect.Top + " webPid=" + webPid + ")");
                }
            }
            catch (Exception ex)
            {
                Log.Write("ui: corner-diag (" + reason + ") failed: " + ex.Message);
            }
        }

        private void InstallCiceroGuard()
        {
            if (_ciceroHook != IntPtr.Zero) return;
            try
            {
                uint selfPid = Native.GetCurrentProcessId();
                _ciceroHookProc = delegate(IntPtr hHook, uint eventType, IntPtr hwnd,
                    int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
                {
                    if (idObject == Native.OBJID_WINDOW && hwnd != IntPtr.Zero)
                        TrySuppressGhostCicero(hwnd, "show-hook");
                };
                _ciceroHook = Native.SetWinEventHook(
                    Native.EVENT_OBJECT_SHOW, Native.EVENT_OBJECT_SHOW,
                    IntPtr.Zero, _ciceroHookProc, selfPid, 0, Native.WINEVENT_OUTOFCONTEXT);
                Log.Write("ui: cicero-guard installed (pid=" + selfPid
                          + " hook=0x" + _ciceroHook.ToString("X") + ")");
            }
            catch (Exception ex)
            {
                Log.Write("ui: cicero-guard failed: " + ex.Message);
            }
        }

        private void HideGhostCiceroFrames(string reason)
        {
            try
            {
                uint selfPid = Native.GetCurrentProcessId();
                Native.EnumWindows(delegate(IntPtr h, IntPtr lParam)
                {
                    uint pid = 0;
                    Native.GetWindowThreadProcessId(h, out pid);
                    if (pid == selfPid) TrySuppressGhostCicero(h, reason);
                    return true;
                }, IntPtr.Zero);
            }
            catch (Exception) { }
        }

        private void TrySuppressGhostCicero(IntPtr h, string reason)
        {
            try
            {
                IntPtr self = new WindowInteropHelper(this).Handle;
                if (h == IntPtr.Zero || h == self || !Native.IsWindow(h) || !Native.IsWindowVisible(h)) return;
                uint pid = 0;
                Native.GetWindowThreadProcessId(h, out pid);
                if (pid != Native.GetCurrentProcessId()) return;
                if (Native.ClassOf(h) != "CiceroUIWndFrame") return;

                int style = Native.GetWindowLong(h, Native.GWL_STYLE);
                int ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                if ((style & Native.WS_DISABLED) == 0 || (ex & Native.WS_EX_LAYERED) == 0) return;

                RECT r;
                Native.GetWindowRect(h, out r);
                Native.ShowWindow(h, Native.SW_HIDE);
                Native.PostMessage(h, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                Log.Write("ui: cicero-ghost suppressed hwnd=0x" + h.ToString("X")
                          + " rect=" + r.Left + "," + r.Top + " (" + r.Width + "x" + r.Height + ")"
                          + " style=0x" + style.ToString("X8", CultureInfo.InvariantCulture)
                          + " ex=0x" + ex.ToString("X8", CultureInfo.InvariantCulture)
                          + " (" + reason + ")");
            }
            catch (Exception) { }
        }

        private void SetPanelWebVisible(bool visible)
        {
            WebView2 host = _web as WebView2;
            if (host != null)
            {
                WebViewSuspendHelper.SetVisible(host, visible);
                return;
            }
            if (_webElement != null)
                _webElement.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
            if (_web == null) return;
            try
            {
                FieldInfo baseField = typeof(WebView2CompositionControl).GetField("m_webview2Base",
                    BindingFlags.Instance | BindingFlags.NonPublic)
                    ?? _web.GetType().GetField("m_webview2Base",
                    BindingFlags.Instance | BindingFlags.NonPublic);
                object webBase = baseField == null ? null : baseField.GetValue(_web);
                if (webBase == null) return;
                PropertyInfo ctrlProp = webBase.GetType().GetProperty("CoreWebView2Controller",
                    BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public);
                CoreWebView2Controller ctrl = ctrlProp == null
                    ? null : ctrlProp.GetValue(webBase, null) as CoreWebView2Controller;
                if (ctrl != null && ctrl.IsVisible != visible) ctrl.IsVisible = visible;
            }
            catch (Exception) { }
        }

        private async void SuspendPanelWebViewAsync(int gen)
        {
            if (!_panelDormant || _reallyClosing || !_uiReady || !_engine.WebViewSuspend) return;
            CoreWebView2 core = _web == null ? null : _web.CoreWebView2;
            if (core == null) return;
            try
            {
                SetPanelWebVisible(false);
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low; }
                catch (Exception) { }

                bool ok = await core.TrySuspendAsync();
                if (!ok && _panelDormant && !_reallyClosing && _engine.WebViewSuspend && gen == _panelSuspendGen)
                {
                    await Task.Delay(150);
                    if (!_panelDormant || _reallyClosing || !_engine.WebViewSuspend || gen != _panelSuspendGen) return;
                    SetPanelWebVisible(false);
                    ok = await core.TrySuspendAsync();
                }
                if (!_panelDormant || _reallyClosing || !_engine.WebViewSuspend || gen != _panelSuspendGen)
                {
                    SetPanelWebVisible(true);
                    if (ok)
                    {
                        try { core.Resume(); } catch (Exception) { }
                        try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; } catch (Exception) { }
                    }
                    return;
                }
                _panelWebSuspended = ok;
                Log.Write("ui: panel suspended (trySuspend=" + ok + ")");
            }
            catch (Exception ex)
            {
                SetPanelWebVisible(true);
                Log.Write("ui: panel suspend failed: " + ex.Message);
            }
        }

        private void ResumePanelWebView()
        {
            if (_web == null) return;
            CoreWebView2 core = _web.CoreWebView2;
            bool wasSuspended = _panelWebSuspended || (core != null && core.IsSuspended);
            _panelWebSuspended = false;
            if (core != null && wasSuspended)
            {
                try { core.Resume(); }
                catch (Exception ex) { Log.Write("ui: panel resume failed: " + ex.Message); }
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                catch (Exception) { }
                Log.Write("ui: panel resumed");
            }
            SetPanelWebVisible(true);
        }

        // ---------------------------------------------------------------- webview

        private async void InitializeWebView()
        {
            try
            {
                string data = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "webview2-ui");
                CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions(
                    "--autoplay-policy=no-user-gesture-required --allow-file-access-from-files");
                string browserFolder = CoreSidecar.FindBundledWebView2();
                CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(browserFolder, data, options);
                await _web.EnsureCoreWebView2Async(environment);

                CoreWebView2Settings settings = _web.CoreWebView2.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.AreDevToolsEnabled = true;
                _web.CoreWebView2.WebMessageReceived += OnWebMessage;
                _web.CoreWebView2.ContainsFullScreenElementChanged += OnContainsFullScreenElementChanged;

                string index = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ui", "index.html");
                if (!File.Exists(index))
                {
                    Log.Write("ui: missing " + index);
                    Dialogs.ShowMessage(this, "找不到界面文件：\r\n" + index, "Loom · 织境", MessageBoxImage.Warning);
                    return;
                }

                // WebView2 keeps file:// documents in its disk cache (and ignores the query
                // string for file URLs), which makes an updated panel look unchanged. Flatten
                // the three files into one document under a brand new file name: nothing to
                // cache, and the page still lives on file:// so the preview can show the very
                // same local media the desktop is playing.
                string document = Flatten(index);
                RuntimeFile = WriteRuntimeDocument(document);
                _web.CoreWebView2.Navigate(new Uri(RuntimeFile).AbsoluteUri);
                Log.Write("ui: loaded " + index + " -> " + RuntimeFile);
                HideGhostCiceroFrames("web-ready");
                LogCornerOverlap("web-ready");
            }
            catch (Exception ex)
            {
                Log.Write("ui: WebView2 failed: " + ex);
                Dialogs.ShowMessage(this, FormatWebView2Error(ex), "Loom · 织境", MessageBoxImage.Warning);
            }
        }

        private static string FormatWebView2Error(Exception ex)
        {
            string full = ex == null ? "" : ex.ToString();
            string typeName = ex == null ? "" : ex.GetType().Name;
            if (typeName.IndexOf("WebView2RuntimeNotFound", StringComparison.OrdinalIgnoreCase) >= 0
                || full.IndexOf("WebView2RuntimeNotFound", StringComparison.OrdinalIgnoreCase) >= 0
                || full.IndexOf("Couldn't find a compatible Webview2 Runtime", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return "控制面板没能启动：当前电脑缺少 Microsoft Edge WebView2 运行时。\r\n\r\n" +
                       "Windows 11 自带该组件；Windows 10 用户请安装微软官方 WebView2 Evergreen Runtime，" +
                       "或下载带 runtime\\webview2 的完整环境包。\r\n\r\n" +
                       "原始信息：" + ex.Message;
            }
            return "控制面板没能启动。\r\n\r\n" + (ex == null ? "未知错误" : ex.Message);
        }

        /// <summary>
        /// Writes the flattened panel under a fresh file name so WebView2 cannot serve a cached
        /// copy. Prefers the app's own ui folder (next to the media it may want to preview) and
        /// falls back to %TEMP% when that folder is read-only.
        /// </summary>
        private static string WriteRuntimeDocument(string document)
        {
            string name = "runtime-" + DateTime.Now.Ticks.ToString(CultureInfo.InvariantCulture) + ".html";
            System.Text.UTF8Encoding encoding = new System.Text.UTF8Encoding(false);

            string folder = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ui");
            try
            {
                foreach (string stale in Directory.GetFiles(folder, "runtime-*.html"))
                {
                    try { File.Delete(stale); } catch (Exception) { }
                }
                string path = Path.Combine(folder, name);
                File.WriteAllText(path, document, encoding);
                return path;
            }
            catch (Exception ex)
            {
                Log.Write("ui: app folder not writable (" + ex.Message + "), using %TEMP%");
            }

            folder = CoreSidecar.TempFolder;
            Directory.CreateDirectory(folder);
            foreach (string stale in Directory.GetFiles(folder, "ui-*.html"))
            {
                try { File.Delete(stale); } catch (Exception) { }
            }
            string fallback = Path.Combine(folder, "ui-" + name.Substring(8));
            File.WriteAllText(fallback, document, encoding);
            return fallback;
        }

        /// <summary>Inlines all local stylesheets and scripts declared in index.html into the panel document.</summary>
        private static string Flatten(string index)
        {
            string folder = Path.GetDirectoryName(index);
            string html = File.ReadAllText(index);
            html = Regex.Replace(
                html,
                "<link\\s+rel=\"stylesheet\"\\s+href=\"([^\"]+)\">",
                delegate(Match match)
                {
                    string rel = match.Groups[1].Value;
                    if (rel.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                        || rel.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                        || rel.StartsWith("//", StringComparison.Ordinal))
                        return match.Value;
                    string cssPath = Path.Combine(folder, rel.Replace('/', Path.DirectorySeparatorChar));
                    if (!File.Exists(cssPath)) return match.Value;
                    return "<style>" + File.ReadAllText(cssPath) + "</style>";
                });
            html = Regex.Replace(
                html,
                "<script\\s+src=\"([^\"]+)\"></script>",
                delegate(Match match)
                {
                    string rel = match.Groups[1].Value;
                    if (rel.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                        || rel.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                        || rel.StartsWith("//", StringComparison.Ordinal))
                        return match.Value;
                    string scriptPath = Path.Combine(folder, rel.Replace('/', Path.DirectorySeparatorChar));
                    if (!File.Exists(scriptPath)) return match.Value;
                    string scriptText = Regex.Replace(File.ReadAllText(scriptPath), "</script", "<\\/script", RegexOptions.IgnoreCase);
                    return "<script>" + scriptText + "</script>";
                });
            return html;
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string text = null;
            try { text = e.TryGetWebMessageAsString(); }
            catch (Exception) { }
            if (string.IsNullOrEmpty(text))
            {
                try { text = e.WebMessageAsJson; }
                catch (Exception) { return; }
            }
            if (string.IsNullOrEmpty(text)) return;

            Dictionary<string, object> message;
            try { message = _json.Deserialize<Dictionary<string, object>>(text); }
            catch (Exception ex)
            {
                Log.Write("ui: bad message " + text + " (" + ex.Message + ")");
                return;
            }
            if (message == null) return;

            string cmd = Str(message, "cmd");
            try
            {
                if (cmd == "dropImport")
                {
                    List<string> droppedPaths = new List<string>();
                    try
                    {
                        if (e.AdditionalObjects != null)
                        {
                            foreach (object obj in e.AdditionalObjects)
                            {
                                CoreWebView2File file = obj as CoreWebView2File;
                                if (file != null && !string.IsNullOrEmpty(file.Path))
                                    droppedPaths.Add(file.Path);
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        Log.Write("library: drop AdditionalObjects read failed: " + ex.Message);
                    }
                    HandleDropImport(message, droppedPaths);
                    return;
                }
                HandleCommand(cmd, message);
            }
            catch (Exception ex)
            {
                Log.Write("ui: command " + cmd + " failed: " + ex);
                Toast("操作失败：" + ex.Message, "warn");
            }
        }


        /// <summary>
        /// Screenshots the panel straight from the browser (DevTools protocol): the WebView2
        /// surface is a child HWND, so an ordinary screen grab is the only other option and it
        /// needs the window to be on top.
        /// </summary>
        public async void CapturePage(string path)
        {
            ResumePanelWebView();
            try
            {
                string json = await _web.CoreWebView2.CallDevToolsProtocolMethodAsync(
                    "Page.captureScreenshot", "{\"format\":\"png\"}");
                Dictionary<string, object> result = _json.Deserialize<Dictionary<string, object>>(json);
                string data = Convert.ToString(result["data"], CultureInfo.InvariantCulture);
                File.WriteAllBytes(path, Convert.FromBase64String(data));
                Log.Write("ui: page captured -> " + path);
            }
            catch (Exception ex)
            {
                Log.Write("ui: page capture failed: " + ex.Message);
            }
        }

        /// <summary>Runs JavaScript in the panel - used to exercise the bridge from tests.</summary>
        public async void Evaluate(string code)
        {
            ResumePanelWebView();
            try
            {
                string result = await _web.CoreWebView2.ExecuteScriptAsync(code);
                Log.Write("ui: eval -> " + result);
            }
            catch (Exception ex)
            {
                Log.Write("ui: eval failed: " + ex.Message);
            }
        }

        private async void LogPanelGeometry()
        {
            try
            {
                string info = await _web.CoreWebView2.ExecuteScriptAsync(
                    "JSON.stringify({titlebar:!!document.querySelector('.titlebar')," +
                    "w:innerWidth,h:innerHeight,dpr:devicePixelRatio,url:location.href," +
                    "css:getComputedStyle(document.querySelector('.titlebar')||document.body).height," +
                    "app:(function(){var a=document.getElementById('app');if(!a)return null;var r=a.getBoundingClientRect();return{t:Math.round(r.top),b:Math.round(r.bottom),h:Math.round(r.height)};})()," +
                    "mini:(function(){var m=document.getElementById('miniPlayer');if(!m)return null;var r=m.getBoundingClientRect();return{hidden:m.hidden,t:Math.round(r.top),b:Math.round(r.bottom),w:Math.round(r.width),h:Math.round(r.height),inView:r.height>=60&&r.bottom<=innerHeight+1&&r.top>=0};})()})");
                Log.Write("ui: geometry " + info);
            }
            catch (Exception ex)
            {
                Log.Write("ui: geometry probe failed: " + ex.Message);
            }
        }



        protected override void OnSourceInitialized(EventArgs e)
        {
            base.OnSourceInitialized(e);
            IntPtr handle = new WindowInteropHelper(this).Handle;
            int dark = 1;
            Native.DwmSetWindowAttribute(handle, Native.DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, 4);
            Native.DwmSetWindowAttribute(handle, Native.DWMWA_USE_IMMERSIVE_DARK_MODE_OLD, ref dark, 4);

            if (_windowTransparent && !_useLayered)
            {
                HwndSource src = PresentationSource.FromVisual(this) as HwndSource;
                if (src != null && src.CompositionTarget != null)
                    src.CompositionTarget.BackgroundColor = System.Windows.Media.Colors.Transparent;
                Native.TrySetCaptionColor(handle, 0x0014100D);
                _dwmFrameExtended = Native.TryExtendFrameIntoClientArea(handle);
            }
            ApplyWindowBackdrop("init");
            ApplyWindowShape("init");
            InstallCiceroGuard();
            HideGhostCiceroFrames("init");

            // Media keys need a window to post WM_HOTKEY to. The panel window lives for the whole
            // session (closing it only hides), so it is the right home for them.
            string origin = _options.NoMediaKeys ? "--no-media-keys"
                : (_engine.Config.GetBool("media_keys", true) ? null : "media_keys=0 in the ini");
            bool enabled = !_options.NoMediaKeys && _engine.Config.GetBool("media_keys", true);
            _hotkeys = new Hotkeys(enabled, origin);
            _hotkeys.SetDesktopIconsHotkey(_engine.Config.Get("desktop_icons_hotkey", "off"));
            InitVideoHotkeys(_hotkeys);
            InitReaderHotkeys(_hotkeys);
            InitRhythmHotkeys(_hotkeys);
            InitPetHotkeys(_hotkeys);

            _hotkeySource = System.Windows.Interop.HwndSource.FromHwnd(handle) as System.Windows.Interop.HwndSource;
            if (_hotkeySource != null) _hotkeySource.AddHook(WindowProc);
            _hotkeys.Attach(handle);
        }

        private IntPtr WindowProc(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (message != Hotkeys.WM_HOTKEY) return IntPtr.Zero;

            int id = wParam.ToInt32();
            Log.Write("hotkey: " + Hotkeys.NameOf(id));
            DispatchHotkey(id);
            handled = true;
            return IntPtr.Zero;
        }

        // ---------------------------------------------------------------- called by the tray too

        public bool DesktopIconsVisible { get { return _engine.DesktopIcons.IconsVisible; } }

        public void ToggleDesktopIcons(string origin)
        {
            bool ok = _engine.DesktopIcons.Toggle(origin);
            if (!ok)
            {
                Toast("找不到桌面图标列表（Explorer 桌面未挂载）", "warn");
                return;
            }
            Toast(_engine.DesktopIcons.IconsVisible ? "桌面图标已显示" : "桌面图标已隐藏", "info");
            SendSettingsPatch();
        }

        /// <summary>Play/pause from anywhere (panel, tray, a media key).</summary>
        public void ToggleMusic(string origin)
        {
            MusicEngine music = _engine.Music;
            music.Toggle();
            if (music.Playing) OnMusicPlaybackStarted();
            Log.Write("music: " + origin + " " + (music.Playing ? "resume" : "pause"));
            SendMusicState();
        }

        /// <summary>The topmost lyric switch from the tray; the panel's setting goes through
        /// the same Engine method, so all entries always agree.</summary>
        public void ToggleLyricTopmost(string from)
        {
            bool on = !_engine.LyricTopmost;
            Log.Write("ui: lyricTopmost " + from + " -> " + on);
            _engine.SetLyricTopmost(on);
            NotifyLyricTopmost();
            SendSettingsPatch();
        }

        /// <summary>Turning it on must say the layer hides while the panel is in front,
        /// or the user clicks the switch and thinks nothing happened.</summary>
        private void NotifyLyricTopmost()
        {
            Toast(_engine.LyricTopmost
                ? "歌词置顶：开（悬浮在所有窗口之上；面板在前台时不显示，切到别的窗口才看得到）"
                : "歌词置顶：关（歌词回到桌面壁纸层）", "info");
        }

        public void NextTrack(string origin)
        {
            AdvanceQueue(1, false, origin);
        }

        public void PreviousTrack(string origin)
        {
            AdvanceQueue(-1, false, origin);
        }

        /// <summary>"歌名 - 歌手", or null when nothing is queued.</summary>
        public string MusicTitle
        {
            get
            {
                if (_now == null) return null;
                string name = Str(_now, "name");
                string singer = Str(_now, "singer");
                if (string.IsNullOrEmpty(name)) return singer;
                return string.IsNullOrEmpty(singer) ? name : name + " - " + singer;
            }
        }

        public bool MusicPlaying { get { return _engine.Music.Playing; } }

        /// <summary>Raised whenever the music page's state changes, whatever the panel is showing.</summary>
        public event Action MusicStateChanged;

        /// <summary>Grabs the panel as it is on screen - the WebView2 surface is invisible to WPF rendering.</summary>
        public bool CaptureWindow(string path)
        {
            ResumePanelWebView();
            try
            {
                IntPtr handle = new WindowInteropHelper(this).Handle;
                // The screen copy needs the panel on top: raise it, give DWM a moment to
                // compose, then grab the very same rectangle.
                Native.SetWindowPos(handle, Native.HWND_TOPMOST, 0, 0, 0, 0,
                    Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_SHOWWINDOW);
                Native.SetForegroundWindow(handle);
                System.Threading.Thread.Sleep(450);

                RECT rect;
                if (!Native.GetWindowRect(handle, out rect)) return false;
                int width = rect.Width;
                int height = rect.Height;
                if (width <= 0 || height <= 0) return false;

                using (Bitmap bitmap = new Bitmap(width, height))
                {
                    using (Graphics g = Graphics.FromImage(bitmap))
                        g.CopyFromScreen(rect.Left, rect.Top, 0, 0, new System.Drawing.Size(width, height));
                    bitmap.Save(path, System.Drawing.Imaging.ImageFormat.Png);
                }

                Native.SetWindowPos(handle, Native.HWND_NOTOPMOST, 0, 0, 0, 0,
                    Native.SWP_NOMOVE | Native.SWP_NOSIZE);
                Log.Write("ui: window captured -> " + path + " (" + width + "x" + height + ")");
                return true;
            }
            catch (Exception ex)
            {
                Log.Write("ui: capture failed: " + ex.Message);
                return false;
            }
        }
    }
}
