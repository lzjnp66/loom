using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Web.Script.Serialization;
using System.Windows.Threading;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// The render core: one surface per monitor, the library, the playlist and the
    /// "when may we burn GPU time" policy. Everything runs on the WPF dispatcher thread.
    /// </summary>
    internal sealed class Engine : IDisposable
    {
        private readonly Dispatcher _dispatcher;
        private readonly List<Surface> _surfaces = new List<Surface>();
        private readonly DispatcherTimer _housekeeping;
        private readonly DispatcherTimer _cursor;
        private readonly DispatcherTimer _thumbs;
        private readonly Playlist _playlist;
        private readonly LibraryWatcher _watcher;
        private readonly List<string> _pendingThumbs = new List<string>();
        private readonly object _videoThumbGate = new object();
        private readonly Queue<string[]> _videoThumbQueue = new Queue<string[]>();
        private readonly HashSet<string> _videoThumbQueued = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private bool _videoThumbWorkerRunning;
        private volatile bool _disposed;

        private POINT _lastCursor;
        private IntPtr _progman;
        private IntPtr _host;
        private bool _suspended;
        private bool _reported;
        private DateTime _lastAttempt = DateTime.MinValue;
        private DateTime _lastSwitch = DateTime.MinValue;
        private int _attempts;
        /// <summary>The parsed lyric document, kept so a re-attach does not lose it.</summary>
        private Dictionary<string, object> _lyricDoc;
        /// <summary>Knobs of the current wallpaper (wallpaper.json) and the values in force.</summary>
        private WallpaperProperties _properties = new WallpaperProperties();
        private Dictionary<string, object> _propValues = new Dictionary<string, object>();
        /// <summary>M30: the topmost lyric layer, null while the switch is off.</summary>
        private LyricOverlay _overlay;
        /// <summary>The panel window is in the foreground: the overlay hides while it is.</summary>
        private bool _panelActive;
        /// <summary>True while the desktop layer hands its lyrics to the overlay (single layer).</summary>
        private bool _desktopPaused;
        /// <summary>True when the current desktop surfaces were built with lyric injection active.</summary>
        private bool _desktopLyricsInjected;
        private bool _evalLogged;
        private bool _lastGlobalSuspend;
        private string _lastGlobalReason = "";
        private int _lastNotifyState = -1;
        private bool _hostWasVisibleAtAttach;
        private DateTime _lastHealthRebuild = DateTime.MinValue;
        private VideoPlaybackSpec _videoCastSpec;
        private VideoCastWallpaper _videoCastSource;
        private readonly Dictionary<string, int> _tempClockRequests =
            new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        private bool _videoSuppressLyrics;
        private readonly object _readerBridgeGate = new object();

        public event Action LyricDocChanged;
        public event Action VideoCastExitedExternally;
        public event Action<Dictionary<string, object>> VideoCastStateReported;
        public event Action VideoCastEpisodeEnded;
        public event Action<string> VideoCastPlaybackError;

        public Engine(Dispatcher dispatcher, Settings config, Options options)
        {
            _dispatcher = dispatcher;
            Config = config;
            Options = options;
            _layerPinned = !string.IsNullOrEmpty(options.LyricLayer);
            _appliedLayer = NormalizeLayer(options.LyricLayer != null && options.LyricLayer.Length > 0
                ? options.LyricLayer : config.Get("lyric_layer", ""));
            Fps = config.GetInt("fps", options.Fps);
            if (Fps < 12) Fps = 12;
            if (Fps > 144) Fps = 144;
            // M25: clock message rate, a different knob from the render fps above (plan §4.1).
            ClockHz = NormalizeClockHz(config.GetInt("clock_hz", 30));

            PauseOnFullscreen = config.GetBool("pause_fullscreen", true);
            PauseOnMaximized = config.GetBool("pause_maximized", false);
            PauseStopsMusic = config.GetBool("pause_stops_music", false);
            WebViewSuspend = config.GetBool("webview_suspend", true);
            CoreLazy = config.GetBool("core_lazy", true);
            MediaFreezeWatchdog = config.GetBool("media_freeze_watchdog", true);
            LyricInjectOnDemand = config.GetBool("lyric_inject_on_demand", true);
            VideoPreferPage = NormalizePreferPage("video_prefer_page", config.Get("video_prefer_page", "auto"));
            ImagePreferPage = NormalizePreferPage("image_prefer_page", config.Get("image_prefer_page", "auto"));
            SurfaceHealthCheck = config.GetBool("surface_health_check", true);
            ApplyRebuildSurface = config.GetBool("apply_rebuild_surface", false);
            VideoThumbsEnabled = config.GetBool("video_thumbs", true);
            LibraryWatchEnabled = config.GetBool("library_watch", true);
            WallpaperAudioEnabled = config.GetBool("wallpaper_audio_enabled", true);
            WallpaperAudioMuteReason = WallpaperAudioEnabled ? "off" : "policy_disabled";
            WebWallpaper.AllowWallpaperAudio = WallpaperAudioEnabled;
            BatteryMode = NormalizeBatteryMode(config.Get("battery_mode", "saver"));
            // M34: the user's "pause animations" switch (ini ui_motion, default on). Separate
            // from audio_reactive - that one kills the whole audio reaction, this one only
            // stops decorative motion (lyric layer pulse/bars, image push, gradient breathe).
            UiMotion = config.GetBool("ui_motion", true);
            // Lyrics on the desktop are on by default: play a song and they show up. The panel's
            // switch writes ini `lyrics`; --lyrics (or --no-lyrics) only overrides for this run.
            LyricsEnabled = options.NoLyrics ? false
                : (options.Lyrics || config.GetBool("lyrics", true));

            Folders = new List<LibraryFolder>();
            BuildFolders();
            Library.EnsureFolder(Library.DefaultFolder());

            _playlist = new Playlist(config);
            Items = new List<WallpaperItem>();

            _housekeeping = new DispatcherTimer(DispatcherPriority.Background, dispatcher);
            _housekeeping.Interval = TimeSpan.FromSeconds(1);
            _housekeeping.Tick += delegate { Housekeeping(); };

            _cursor = new DispatcherTimer(DispatcherPriority.Background, dispatcher);
            _cursor.Interval = TimeSpan.FromMilliseconds(50);
            _cursor.Tick += delegate { TrackCursor(); };

            _thumbs = new DispatcherTimer(DispatcherPriority.Background, dispatcher);
            _thumbs.Interval = TimeSpan.FromMilliseconds(25);
            _thumbs.Tick += delegate { PumpThumbnails(); };
            _watcher = new LibraryWatcher(dispatcher, OnLibraryFilesChanged);

            // One audio player for the whole app: it is the clock every wallpaper layer follows.
            Music = new MusicEngine(dispatcher, config);
            Music.Tick += OnMusicTick;
            Music.TargetOpened += OnMusicTargetOpened;
            Music.PlayingChanged += delegate { SyncWallpaperAudio("music"); };
            Music.SetClockHz(ClockHz);
            Log.Write("music: clock_hz=" + ClockHz);

            // M22: one analysis cache for the whole app - the desktop layers, the topmost
            // overlay and the panel tick all read frames through this single instance.
            Audio = new Audio(dispatcher, config, options, delegate { return ClockHz; });

            Taskbar = new TaskbarStyle(dispatcher);
            DesktopIcons = new DesktopIcons(dispatcher, Path.Combine(CoreSidecar.Folder(), "icon-layouts.json"));
            DesktopIcons.Changed += delegate
            {
                if (DynamicIsland != null) DynamicIsland.SetDesktopIconsVisible(DesktopIcons.IconsVisible);
                RaiseChanged();
                RaiseStatus();
            };
            DesktopShelf = new DesktopShelf(dispatcher, Path.Combine(CoreSidecar.Folder(), "desktop-shelf.json"));
            DesktopShelf.Changed += delegate
            {
                if (DynamicIsland != null)
                {
                    DynamicIsland.SetShelfGroups(DesktopShelf.GetQuickGroups(4));
                    DynamicIsland.SetQuickItems(DesktopShelf.GetQuickItems(12));
                }
                RaiseChanged();
            };
            DesktopShelf.LockChangedFromDock += delegate(bool locked) { SetDesktopShelfLocked(locked); };
            DynamicIsland = new DynamicIsland(dispatcher, Path.Combine(CoreSidecar.Folder(), "island-stash.json"));
            DynamicIsland.Changed += delegate { RaiseChanged(); };
            DesktopWidgets = new DesktopWidgetHost(
                dispatcher,
                DesktopWidgetStore.DefaultWidgetsDir(),
                Path.Combine(CoreSidecar.Folder(), "desktop-widgets.json"));
            DesktopWidgets.Changed += delegate { RaiseChanged(); };
            DesktopWidgets.LockChangedFromWidget += delegate(bool locked) { SetDesktopWidgetsLocked(locked); };

            EventBus = new PluginEventBus();
            Rhythm = new RhythmEngine(dispatcher, config, EventBus);
            Rhythm.GetCore = delegate { return Core; };
            Rhythm.GetCurrentWallpaper = delegate { return Current; };
            Rhythm.GetCurrentProperties = delegate { return _properties; };
            Rhythm.GetPrimarySurface = delegate { return PrimarySurface; };
            Rhythm.GetAudio = delegate { return Audio; };
            Rhythm.GetUiMotion = delegate { return UiMotion; };
            Rhythm.GetPropValues = delegate { return _propValues; };
            Rhythm.IsIconsVisible = delegate { return DesktopIcons != null && DesktopIcons.IconsVisible; };
            Rhythm.IsShelfActive = delegate { return DesktopShelf != null && DesktopShelf.Enabled; };
            Rhythm.SetIconsVisible = delegate(bool visible, string origin)
            {
                if (DesktopIcons == null || !DesktopIcons.Available) return false;
                if (DesktopIcons.IconsVisible == visible) return true;
                return DesktopIcons.Toggle(origin);
            };
            Rhythm.SetTempClockHz = SetTemporaryClockHz;
            Rhythm.ClearTempClockHz = ClearTemporaryClockHz;
            Rhythm.RefreshWallpaperIfCapable = delegate { ApplyAll(); };
            Rhythm.SyncCoreFlag = delegate(bool on)
            {
                if (Core != null) Core.RhythmEnabled = on;
            };

            DesktopWidgets.ExternalEnabledCheck = delegate(string id)
            {
                if (string.Equals(id, "rhythm-engine", StringComparison.OrdinalIgnoreCase))
                    return Rhythm != null && Rhythm.Enabled;
                if (string.Equals(id, "penguin-pet", StringComparison.OrdinalIgnoreCase))
                    return DesktopPet != null && DesktopPet.Enabled;
                if (string.Equals(id, "lyric-tapper", StringComparison.OrdinalIgnoreCase))
                    return LyricTapper != null && LyricTapper.Enabled;
                return false;
            };
            DesktopWidgets.ExternalRunningCheck = delegate(string id)
            {
                if (string.Equals(id, "rhythm-engine", StringComparison.OrdinalIgnoreCase))
                    return Rhythm != null && Rhythm.Active;
                if (string.Equals(id, "penguin-pet", StringComparison.OrdinalIgnoreCase))
                    return DesktopPet != null && DesktopPet.Running;
                if (string.Equals(id, "lyric-tapper", StringComparison.OrdinalIgnoreCase))
                    return LyricTapper != null && LyricTapper.Running;
                return false;
            };
            DesktopWidgets.ExternalToggleHandler = delegate(string id, bool on)
            {
                if (string.Equals(id, "rhythm-engine", StringComparison.OrdinalIgnoreCase) && Rhythm != null)
                    return Rhythm.SetEnabled(on);
                if (string.Equals(id, "penguin-pet", StringComparison.OrdinalIgnoreCase) && DesktopPet != null)
                    return DesktopPet.SetEnabled(on);
                if (string.Equals(id, "lyric-tapper", StringComparison.OrdinalIgnoreCase) && LyricTapper != null)
                    return on ? LyricTapper.Open("widgets-panel") : LyricTapper.Close("widgets-panel");
                return null;
            };

            DesktopPet = new DesktopPetHost(
                dispatcher,
                config,
                EventBus,
                DesktopPetStore.DefaultPetDir(),
                Path.Combine(CoreSidecar.Folder(), "desktop-pet.json"));
            DesktopPet.Changed += delegate { RaiseChanged(); };

            LyricTapper = new LyricTapperHost(dispatcher, config, DesktopWidgetStore.DefaultWidgetsDir());
            LyricTapper.Changed += delegate { RaiseChanged(); };
            LyricTapper.SetTempClockHz = delegate(int hz) { SetTemporaryClockHz("lyric-tapper", hz); };
            LyricTapper.ClearTempClockHz = delegate { ClearTemporaryClockHz("lyric-tapper"); };
            LyricTapper.ResetSpeed = delegate { if (Music != null) Music.SetSpeedRatio(1.0); };
        }

        /// <summary>
        /// M25 (§8.1): clock_hz only accepts 25/30/50/60; anything else falls back to the default
        /// 30 with a warn that names both the rejected value and the fallback.
        /// </summary>
        private static int NormalizeClockHz(int raw)
        {
            if (raw == 25 || raw == 30 || raw == 50 || raw == 60) return raw;
            Log.Write("music: warn clock_hz=" + raw + " not in whitelist 25/30/50/60, falling back to 30");
            return 30;
        }

        private static string NormalizeBatteryMode(string raw)
        {
            string value = (raw ?? "").Trim().ToLowerInvariant();
            if (value == "" || value == "saver") return "saver";
            if (value == "battery" || value == "off") return value;
            Log.Write("engine: warn battery_mode=" + raw + " not in whitelist saver/battery/off, falling back to saver");
            return "saver";
        }

        private static string NormalizePreferPage(string key, string raw)
        {
            string value = (raw ?? "").Trim().ToLowerInvariant();
            if (value == "" || value == "auto") return "auto";
            if (value == "1" || value == "true" || value == "always" || value == "page") return "1";
            if (value == "0" || value == "false" || value == "wpf") return "0";
            Log.Write("engine: warn " + key + "=" + raw + " not in whitelist auto/1/0, falling back to auto");
            return "auto";
        }

        private bool ShouldPreferVideoPage()
        {
            if (VideoPreferPage == "1") return true;
            if (VideoPreferPage == "0") return false;
            return !Options.NoLyrics;
        }

        private bool ShouldPreferImagePage()
        {
            if (ImagePreferPage == "1") return true;
            if (ImagePreferPage == "0") return false;
            return !Options.NoLyrics;
        }

        private void OnMusicTick(double positionMs, bool playing, double durationMs)
        {
            // M22: a --music request made before the file opened learns its duration here.
            Audio.NoteDuration(durationMs);
            double speed = Music != null ? Music.SpeedRatio : 1.0;
            foreach (Surface surface in _surfaces) surface.SetClock(positionMs, playing, durationMs, speed);
            // The overlay follows the SAME clock - no second timer, no extra /v1/lyric ask.
            if (_overlay != null) _overlay.SetClock(positionMs, playing, durationMs, speed);
            if (DynamicIsland != null && DynamicIsland.Enabled) DynamicIsland.OnMusicTick(positionMs, playing, durationMs, Audio);
            if (DesktopWidgets != null && DesktopWidgets.Enabled) DesktopWidgets.OnMusicTick(positionMs, playing, durationMs, Audio);
            if (DesktopPet != null && DesktopPet.Enabled) DesktopPet.OnMusicTick(positionMs, playing, durationMs, Audio);
            if (Rhythm != null && Rhythm.Active) Rhythm.OnMusicTick(positionMs, playing, durationMs, Audio);
            if (LyricTapper != null && LyricTapper.Running) LyricTapper.OnMusicTick(positionMs, playing, durationMs, speed, Audio);
        }

        public event Action Changed;          // library / selection / playlist changed
        public event Action StatusChanged;    // render state changed
        public event Action<WallpaperItem> ThumbReady;

        public Settings Config { get; private set; }
        public Options Options { get; private set; }
        /// <summary>M34: ini ui_motion (default true). The user's "pause animations" switch;
        /// the panel button writes it, the renderers get it as the clock's motion field.</summary>
        public bool UiMotion { get; private set; }
        public MusicEngine Music { get; private set; }
        /// <summary>M22: the audio analysis cache the clock fields come from (src/Audio.cs).</summary>
        public Audio Audio { get; private set; }
        /// <summary>The Node sidecar (sources, proxy, lyrics), null when it is switched off.</summary>
        public CoreSidecar Core { get; private set; }
        /// <summary>§3.6 阅读书源 Cloudflare 过盾与同内核代抓回环桥（仅 reader_enabled=1 时启动）。</summary>
        public ReaderWebViewBridge ReaderBridge { get; private set; }
        public List<WallpaperItem> Items { get; private set; }
        public List<LibraryFolder> Folders { get; private set; }
        public Playlist Playlist { get { return _playlist; } }
        public string CurrentId { get; private set; }
        /// <summary>哪个渲染器在页面上（相对路径，"" = 内置）。换歌时跟目标值比一下，
        /// 一样就不重建页面 —— 整张专辑共用一份默认动画时不该闪十几次。</summary>
        private string _appliedLayer = "";
        /// <summary>命令行 --lyric-layer 钉住了渲染器：动画库不许抢。</summary>
        private bool _layerPinned;
        /// <summary>M30: the topmost lyric layer is live (the panel/tray switch reads this).</summary>
        public bool LyricTopmost { get { return _overlay != null; } }
        /// <summary>The renderer both lyric layers use ("" = built-in).</summary>
        public string AppliedLayer { get { return _appliedLayer; } }
        /// <summary>Set by Start() when the wallpaper saved in the ini was a Wallpaper Engine
        /// scene. Scenes are no longer scanned, so a playable one is picked instead and the panel
        /// explains the switch once (it clears this after showing the toast).</summary>
        public string SceneSwitchedFrom { get; set; }
        /// <summary>Videos whose WPF decoder refused them in this run: the next attempt for the
        /// same file goes straight to the WebView2 page (M28).</summary>
        private readonly HashSet<string> _pageFallback = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        /// <summary>Videos that failed on both paths: the desktop shows the reason card.</summary>
        private readonly HashSet<string> _gaveUp = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        /// <summary>Why each of those failed, for the card and the log.</summary>
        private readonly Dictionary<string, string> _decoderReason =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, string> _pageReason =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        /// <summary>A retry is queued on the dispatcher: one failure at a time rebuilds the screens.</summary>
        private bool _fallbackScheduled;
        public bool UserPaused { get; private set; }
        public bool Attached { get { return _host != IntPtr.Zero && _surfaces.Count > 0; } }
        public string AttachError { get { return DesktopHost.LastError; } }
        public int SurfaceCount { get { return _surfaces.Count; } }
        public int Fps { get; private set; }
        /// <summary>M25: nominal clock message rate (ini clock_hz), independent of the render Fps.</summary>
        public int ClockHz { get; private set; }
        public bool LyricsEnabled;
        public bool PauseOnFullscreen;
        public bool PauseOnMaximized;
        public bool PauseStopsMusic { get; private set; }
        public bool WebViewSuspend { get; private set; }
        public bool CoreLazy { get; private set; }
        public bool MediaFreezeWatchdog { get; private set; }
        public bool LyricInjectOnDemand { get; private set; }
        public string VideoPreferPage { get; private set; }
        public string ImagePreferPage { get; private set; }
        public bool SurfaceHealthCheck { get; private set; }
        public bool ApplyRebuildSurface { get; private set; }
        public bool VideoThumbsEnabled { get; private set; }
        public bool LibraryWatchEnabled { get; private set; }
        public bool WallpaperAudioEnabled { get; private set; }
        public string WallpaperAudioMuteReason { get; private set; }
        public string BatteryMode { get; private set; }
        public TaskbarStyle Taskbar { get; private set; }
        public DesktopIcons DesktopIcons { get; private set; }
        public DesktopShelf DesktopShelf { get; private set; }
        public DynamicIsland DynamicIsland { get; private set; }
        public DesktopWidgetHost DesktopWidgets { get; private set; }
        public PluginEventBus EventBus { get; private set; }
        public RhythmEngine Rhythm { get; private set; }
        public DesktopPetHost DesktopPet { get; private set; }
        public LyricTapperHost LyricTapper { get; private set; }
        public bool VideoCastActive { get; private set; }
        public string VideoCastScreenDevice { get; private set; }
        public VideoCastWallpaper ActiveVideoCast { get { return _videoCastSource; } }

        public Surface PrimarySurface
        {
            get
            {
                foreach (Surface s in _surfaces)
                {
                    if (s.IsPrimary) return s;
                }
                return _surfaces.Count > 0 ? _surfaces[0] : null;
            }
        }

        public void SetTemporaryClockHz(int hz)
        {
            SetTemporaryClockHz("rhythm", hz);
        }

        public void ClearTemporaryClockHz()
        {
            ClearTemporaryClockHz("rhythm");
        }

        public void SetTemporaryClockHz(string owner, int hz)
        {
            string key = string.IsNullOrEmpty(owner) ? "default" : owner;
            _tempClockRequests[key] = NormalizeClockHz(hz);
            ApplyEffectiveClockHz();
        }

        public void ClearTemporaryClockHz(string owner)
        {
            string key = string.IsNullOrEmpty(owner) ? "default" : owner;
            if (_tempClockRequests.Remove(key)) ApplyEffectiveClockHz();
        }

        private void ApplyEffectiveClockHz()
        {
            int effective = ClockHz;
            foreach (int req in _tempClockRequests.Values)
            {
                if (req > effective) effective = req;
            }
            if (Music != null) Music.SetClockHz(effective);
            foreach (Surface surface in _surfaces) surface.SetClockHz(effective);
            if (_overlay != null) _overlay.SetClockHz(effective);
        }

        public WallpaperItem Current
        {
            get { return Find(CurrentId); }
        }

        public WallpaperItem Find(string id)
        {
            if (id == null) return null;
            foreach (WallpaperItem item in Items)
                if (string.Equals(item.Id, id, StringComparison.OrdinalIgnoreCase)) return item;
            return null;
        }

        // ---------------------------------------------------------------- lifecycle

        /// <summary>Re-reads the folder list from the ini (called after the user adds a folder).</summary>
        public void RefreshFolders()
        {
            BuildFolders();
            if (_watcher != null) _watcher.Configure(Folders, LibraryWatchEnabled);
            Rescan(true);
        }

        private void OnLibraryFilesChanged(HashSet<string> changedPaths)
        {
            if (_disposed || changedPaths == null || changedPaths.Count == 0) return;

            WallpaperItem current = Current;
            bool currentModified = false;
            if (current != null)
            {
                if (!string.IsNullOrEmpty(current.MediaPath) && changedPaths.Contains(current.MediaPath))
                    currentModified = true;
                else if (!string.IsNullOrEmpty(current.PreviewPath) && changedPaths.Contains(current.PreviewPath))
                    currentModified = true;
                else if (current.Kind == WallpaperKind.Web && !string.IsNullOrEmpty(current.Folder))
                {
                    string prefix = current.Folder.TrimEnd('\\') + "\\";
                    foreach (string p in changedPaths)
                    {
                        if (p.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                        {
                            currentModified = true;
                            break;
                        }
                    }
                }
            }

            foreach (WallpaperItem item in Items)
            {
                if (!string.IsNullOrEmpty(item.MediaPath) && changedPaths.Contains(item.MediaPath))
                {
                    _wallpaperHexCache.Remove(item.Id);
                    item.Thumb = null;
                    if (!string.IsNullOrEmpty(item.PreviewPath)
                        && item.PreviewPath.StartsWith(Thumbs.VideoThumbCacheFolder, StringComparison.OrdinalIgnoreCase))
                        item.PreviewPath = null;
                }
                else if (!string.IsNullOrEmpty(item.PreviewPath) && changedPaths.Contains(item.PreviewPath))
                {
                    _wallpaperHexCache.Remove(item.Id);
                    item.Thumb = null;
                }
            }

            string prevId = CurrentId;
            Log.Write("library: hot-reload rescan (" + changedPaths.Count + " path(s))");
            Rescan(true);
            EnsureThumbnails();

            if (CurrentId != prevId || (currentModified && Current != null && File.Exists(Current.MediaPath)))
            {
                if (!string.IsNullOrEmpty(CurrentId))
                {
                    _pageFallback.Remove(CurrentId);
                    _gaveUp.Remove(CurrentId);
                    _decoderReason.Remove(CurrentId);
                    _pageReason.Remove(CurrentId);
                }
                Log.Write("library: hot-reload current wallpaper " + (CurrentId ?? "none"));
                ApplyAll();
                RaiseStatus();
            }
        }

        private void BuildFolders()
        {
            Folders.Clear();
            Folders.Add(new LibraryFolder(Library.DefaultFolder(), "本地"));
            foreach (string extra in Config.Get("folders", "").Split(';'))
            {
                string path = extra.Trim();
                if (path.Length == 0) continue;
                if (Directory.Exists(path)) Folders.Add(new LibraryFolder(path, "本地"));
            }
            if (!Options.NoWallpaperEngineLibrary)
                foreach (LibraryFolder folder in Library.WallpaperEngineFolders()) Folders.Add(folder);
        }

        public void Start()
        {
            Rescan(false);
            string wanted = Options.File ?? Config.Get("current", null);
            WallpaperItem item = Find(wanted);
            if (item == null && Library.LooksLikeScene(wanted))
            {
                SceneSwitchedFrom = wanted;
                Log.Write("library: saved wallpaper is a WE scene (no longer supported): " + wanted);
            }
            if (item == null && Items.Count > 0) item = Items[0];
            CurrentId = item == null ? null : item.Id;
            if (SceneSwitchedFrom != null)
            {
                // Drop the dead id so the next start does not repeat this.
                Config.Set("current", CurrentId ?? "");
                Config.Save();
                Log.Write("library: scene fallback -> " + (CurrentId ?? "<built-in gradient>"));
            }

            Rebuild();
            if (Options.StartPaused)
            {
                UserPaused = true;
                Evaluate();
            }
            // M30: the ini remembers the topmost switch; --no-lyric-topmost only silences
            // this run and never writes the ini.
            if (!Options.NoLyricTopmost && Config.GetBool("lyric_topmost", false))
            {
                Log.Write("lyric: overlay restored");
                _overlay = new LyricOverlay();
                _overlay.SetClockHz(ClockHz);
                _overlay.SetAudio(Audio);
                _overlay.SetMotion(UiMotion);   // M34: the pause switch reaches the overlay too
                _overlay.SetWebViewSuspend(WebViewSuspend);
                if (_lyricDoc != null) _overlay.SetDoc(_lyricDoc);
                RefreshOverlay();
                SyncLyricDocToSurfaces();
                RaiseStatus();
            }
            _housekeeping.Start();
            SyncCursorTimer();
            if (!_cursor.IsEnabled) Log.Write("cursor: timer idle (no parallax consumer)");
            _thumbs.Start();
            if (_watcher != null) _watcher.Configure(Folders, LibraryWatchEnabled);
            _lastSwitch = DateTime.UtcNow;

            string tbMode = Options.NoTaskbar ? "off" : TaskbarStyle.NormalizeMode(Config.Get("taskbar_mode", "off"));
            bool tbDyn = Config.GetBool("taskbar_dynamic", true);
            string tbMax = TaskbarStyle.NormalizeMaxMode(Config.Get("taskbar_max_mode", "acrylic"));
            string tbTint = TaskbarStyle.NormalizeTint(Config.Get("taskbar_tint", "off"));
            if (Options.NoTaskbar) Log.Write("taskbar: disabled (--no-taskbar)");
            Taskbar.Configure(tbMode, tbDyn, tbMax, tbTint);
            if (Taskbar.Active && Taskbar.Tint == "wallpaper") Taskbar.SetWallpaperColor(SampleWallpaperHex(Current));

            bool dblHide = Config.GetBool("desktop_dblclick_hide", false);
            bool autoRestore = Config.GetBool("icon_layout_auto_restore", false);
            bool restoreExit = Config.GetBool("desktop_icons_restore_on_exit", true);
            DesktopIcons.Configure(dblHide, autoRestore, restoreExit);

            bool shelfEnabled = !Options.NoShelf && Config.GetBool("desktop_shelf_enabled", false);
            bool shelfLocked = Config.GetBool("desktop_shelf_locked", false);
            bool shelfMood = Config.GetBool("desktop_shelf_mood_accent", true);
            int shelfOpacity = Config.GetInt("desktop_shelf_opacity", 72);
            DesktopShelf.SetMotion(UiMotion);
            DesktopShelf.Configure(shelfEnabled, shelfLocked, shelfMood, shelfOpacity, Options.TestSurface || Options.Preview);
            if (shelfEnabled) DesktopShelf.SetWallpaperColor(SampleWallpaperHex(Current));
            Log.Write("shelf: enabled=" + (DesktopShelf.Enabled ? "1" : "0")
                      + " locked=" + (DesktopShelf.Locked ? "1" : "0")
                      + " mood=" + (DesktopShelf.MoodAccent ? "1" : "0")
                      + " opacity=" + DesktopShelf.Opacity);

            bool islandEnabled = !Options.NoIsland && Config.GetBool("dynamic_island_enabled", false);
            bool islandMood = Config.GetBool("dynamic_island_mood_accent", true);
            int islandOpacity = Config.GetInt("dynamic_island_opacity", 78);
            bool islandAutoSliver = Config.GetBool("dynamic_island_auto_sliver", true);
            bool islandHoverExpand = Config.GetBool("dynamic_island_hover_expand", true);
            bool islandNotifyEnabled = Config.GetBool("dynamic_island_notify_enabled", false);
            bool islandNotifyPrivacy = Config.GetBool("dynamic_island_notify_privacy", true);
            string islandNotifyScope = IslandNotifyPolicy.NormalizeScope(Config.Get("dynamic_island_notify_scope", "chat"));
            bool islandNotifyFullscreen = Config.GetBool("dynamic_island_notify_fullscreen", true);
            DynamicIsland.SetMotion(UiMotion);
            DynamicIsland.SetDesktopIconsVisible(DesktopIcons.IconsVisible);
            DynamicIsland.SetShelfGroups(DesktopShelf.GetQuickGroups(4));
            DynamicIsland.SetQuickItems(DesktopShelf.GetQuickItems(12));
            DynamicIsland.Configure(
                islandEnabled,
                islandMood,
                islandOpacity,
                islandAutoSliver,
                islandHoverExpand,
                islandNotifyEnabled,
                islandNotifyPrivacy,
                islandNotifyScope,
                islandNotifyFullscreen);
            if (islandEnabled)
            {
                DynamicIsland.SetWallpaperColor(SampleWallpaperHex(Current));
                DynamicIsland.SetFallbackCoverPath(WallpaperCoverPath(Current));
            }
            Log.Write("island: enabled=" + (DynamicIsland.Enabled ? "1" : "0")
                      + " mood=" + (DynamicIsland.MoodAccent ? "1" : "0")
                      + " opacity=" + DynamicIsland.Opacity
                      + " auto_sliver=" + (DynamicIsland.AutoSliver ? "1" : "0")
                      + " hover_expand=" + (DynamicIsland.HoverExpand ? "1" : "0"));

            bool widgetsEnabled = !Options.NoWidgets && Config.GetBool("desktop_widgets_enabled", false);
            bool widgetsLocked = Config.GetBool("desktop_widgets_locked", false);
            bool widgetsMood = Config.GetBool("desktop_widgets_mood_accent", true);
            int widgetsOpacity = Config.GetInt("desktop_widgets_opacity", DesktopWidgetPolicy.DefaultOpacity);
            DesktopWidgets.SetMotion(UiMotion);
            DesktopWidgets.Configure(
                widgetsEnabled,
                widgetsLocked,
                widgetsMood,
                widgetsOpacity,
                WebViewSuspend,
                Options.TestSurface || Options.Preview);
            if (widgetsEnabled)
            {
                DesktopWidgets.SetWallpaperColor(SampleWallpaperHex(Current));
                DesktopWidgets.SetFallbackCoverPath(WallpaperCoverPath(Current));
            }
            Log.Write("widgets: enabled=" + (DesktopWidgets.Enabled ? "1" : "0")
                      + " locked=" + (DesktopWidgets.Locked ? "1" : "0")
                      + " mood=" + (DesktopWidgets.MoodAccent ? "1" : "0")
                      + " opacity=" + DesktopWidgets.Opacity);

            bool petEnabled = !Options.NoPet && Config.GetBool("pet_enabled", false);
            string petSkin = Config.Get("pet_skin", "default-penguin") ?? "default-penguin";
            bool petClickThrough = Config.GetBool("pet_click_through", false);
            int petScale = Config.GetInt("pet_scale", 100);
            bool petAiChat = Config.GetBool("pet_ai_chat_enabled", true);
            string petVoice = Config.Get("pet_voice_mode", "off") ?? "off";
            string petHotkey = Config.Get("pet_hotkey", "off") ?? "off";
            bool petGaze = Config.GetBool("pet_gaze_tracking", true);
            bool petLipSync = Config.GetBool("pet_lip_sync", true);
            DesktopPet.Configure(
                petEnabled,
                petSkin,
                petClickThrough,
                petScale,
                petAiChat,
                petVoice,
                petHotkey,
                UiMotion,
                WebViewSuspend,
                petGaze,
                petLipSync);
            if (petEnabled)
            {
                DesktopPet.SetWallpaperColor(SampleWallpaperHex(Current));
            }
            Log.Write("pet: enabled=" + (DesktopPet.Enabled ? "1" : "0")
                      + " skin=" + DesktopPet.SkinId
                      + " scale=" + DesktopPet.Scale);

            Log.Write("m40: taskbar_mode=" + Taskbar.Mode + " dynamic=" + (Taskbar.Dynamic ? "1" : "0")
                      + " max=" + Taskbar.MaxMode + " tint=" + Taskbar.Tint
                      + " dblclick=" + (DesktopIcons.DoubleClickHide ? "1" : "0")
                      + " hotkey=" + (Config.Get("desktop_icons_hotkey", "off") ?? "off")
                      + " auto_restore=" + (DesktopIcons.AutoRestoreOnTopologyChange ? "1" : "0"));
            Log.Write("engine: perf webview_suspend=" + (WebViewSuspend ? "1" : "0") + " battery_mode=" + BatteryMode);
            Log.Write("engine: policy media_freeze_watchdog=" + (MediaFreezeWatchdog ? "1" : "0")
                      + " lyric_inject_on_demand=" + (LyricInjectOnDemand ? "1" : "0")
                      + " video_prefer_page=" + VideoPreferPage
                      + " image_prefer_page=" + ImagePreferPage
                      + " surface_health_check=" + (SurfaceHealthCheck ? "1" : "0")
                      + " apply_rebuild_surface=" + (ApplyRebuildSurface ? "1" : "0"));
            Log.Write("engine: started, wallpaper=" + (CurrentId ?? "<built-in gradient>")
                      + " fps=" + Fps + " playlist=" + (_playlist.Enabled ? "on" : "off"));

            if (!string.IsNullOrEmpty(Options.Music))
            {
                if (Options.MusicVolume >= 0) Music.SetVolume(Options.MusicVolume);
                Music.Open(Options.Music, true);
                // M22: analyse what is playing. Duration 0 = the player has not opened the
                // file yet; the first clock ticks feed it in via Audio.NoteDuration.
                Audio.Request(SongKey.TrackKey("file", Options.Music), Options.Music, 0);
            }

            // The sidecar owns everything that can hang or be replaced: sources, the stream proxy,
            // lyric parsing. The desktop never waits for it, so it starts last.
            if (!Options.NoCore && Config.GetBool("core_enabled", true))
            {
                Core = new CoreSidecar(Config);
                CoreSidecar core = Core;
                // Remote tracks go through the sidecar: Range/206 for seeking, UA and Referer for
                // hosts that want them, ffmpeg for containers Media Foundation cannot open.
                Music.ProxyUrl = delegate(string url) { return core.ProxyUrl(url); };
                Music.FallbackUrl = delegate(string url) { return core.FallbackUrl(url); };
                Core.NoAudio = Options.NoAudio;   // M22: both halves see the same hard off
                Core.LyricQs = Config.GetBool("lyric_qs", false);   // 默认关：多一次网络换行内分布
                Core.LyricManualIo = Config.GetBool("lyric_manual_io", true);
                Core.LyricKgKrc = Config.GetBool("lyric_kg_krc", true);
                Core.VideoEnabled = Config.GetBool("video_enabled", true);
                Core.VideoAdFilter = Config.GetBool("video_ad_filter", true);
                Core.VideoSniff = Config.GetBool("video_sniff", true);
                Core.VideoAiAssist = Config.GetBool("video_ai_assist", true);
                Core.VideoDanmakuApi = (Config.Get("video_danmaku_api", "") ?? "").Trim();
                Core.ReaderEnabled = Config.GetBool("reader_enabled", true);
                int rCache = Config.GetInt("reader_cache_chapters", 3);
                if (rCache < 0) rCache = 0;
                if (rCache > 20) rCache = 20;
                Core.ReaderCacheChapters = rCache;
                Core.ReaderTtsHttp = (Config.Get("reader_tts_http", "") ?? "").Trim();
                Core.RhythmEnabled = Rhythm != null && Rhythm.Enabled;
                Core.CoreProxy = (Config.Get("core_proxy", "system") ?? "system").Trim();
                Core.BeforeStart = delegate { SyncReaderBridgeForCore(); };
                bool startNow = !CoreLazy
                    || !string.IsNullOrEmpty(Options.Music)
                    || !string.IsNullOrEmpty(Options.MusicLx)
                    || !string.IsNullOrEmpty(Options.EvalFile)
                    || (Rhythm != null && Rhythm.Enabled);
                if (startNow)
                {
                    Core.EnsureStarted("startup");
                }
                else
                {
                    Core.MarkStandby();
                    Log.Write("core: lazy standby (starts on demand; core_lazy=1)");
                }
            }
            Audio.Attach(Core);

            if (!string.IsNullOrEmpty(Options.Music) && Core != null)
            {
                CoreSidecar localCore = Core;
                string localFile = Options.Music;
                bool siblingEnabled = Config.GetBool("local_sibling_lyrics", true);
                localCore.ResolveLyric("file", localFile, delegate(Dictionary<string, object> doc, string error)
                {
                    if (doc != null)
                    {
                        _dispatcher.BeginInvoke((Action)delegate
                        {
                            ApplyLyricDoc(doc);
                        });
                        return;
                    }
                    if (!siblingEnabled) return;
                    LocalLyrics.TryLoadSibling(localCore, localFile, delegate(Dictionary<string, object> sibDoc, string sibPath, string sibErr)
                    {
                        if (sibDoc == null) return;
                        Log.Write("lyric: local sibling loaded " + sibPath);
                        _dispatcher.BeginInvoke((Action)delegate
                        {
                            ApplyLyricDoc(sibDoc);
                        });
                    });
                });
            }

            // --music-lx: the address itself comes from an LX script, so it can only be asked once
            // the sidecar is up. The answer arrives on a sidecar thread and is played on ours.
            if (!string.IsNullOrEmpty(Options.MusicLx))
            {
                if (Options.MusicVolume >= 0) Music.SetVolume(Options.MusicVolume);
                if (Core == null)
                {
                    Log.Write("music: --music-lx needs the sidecar (node); it is off, so nothing plays");
                }
                else
                {
                    CoreSidecar core = Core;
                    string spec = Options.MusicLx;
                    core.ResolveLx(Options.LxSource, Options.LxId, Options.LxQuality,
                        delegate(string url, string error)
                        {
                            _dispatcher.BeginInvoke((Action)delegate
                            {
                                if (error != null)
                                {
                                    Log.Write("music: lx " + spec + " failed: " + error);
                                    return;
                                }
                                Log.Write("music: lx " + spec + " -> " + url);
                                Music.Open(url, true);
                                // M22: the sidecar analyses the ORIGINAL remote url (it rides
                                // its own loopback proxy); duration comes from the player.
                                Audio.Request(SongKey.TrackKey(Options.LxSource, Options.LxId), url, 0);
                            });
                        });

                    // Lyrics come from the same source, in parallel: neither waits for the other.
                    if (LyricsEnabled)
                    {
                        Log.Write("lyric: asking " + Options.LxSource + ":" + Options.LxId);
                        core.ResolveLyric(Options.LxSource, Options.LxId,
                            delegate(Dictionary<string, object> doc, string error)
                            {
                                _dispatcher.BeginInvoke((Action)delegate
                                {
                                    if (doc == null)
                                    {
                                        Log.Write("lyric: no doc for " + spec + ": " + error);
                                        ApplyLyricDoc(EmptyLyric());
                                        return;
                                    }
                                    ApplyLyricDoc(doc);
                                });
                            });
                    }
                }
            }
        }

        /// <summary>Reattach everything, e.g. after the user pressed "重试挂载".</summary>
        public void RetryAttach()
        {
            Log.Write("engine: manual re-attach");
            _reported = false;
            _lastAttempt = DateTime.MinValue;
            Rebuild();
        }

        private void Rebuild()
        {
            if (VideoCastActive)
            {
                RebuildVideoCastSurface();
                return;
            }
            _lastAttempt = DateTime.UtcNow;
            CloseSurfaces();

            if (Options.Preview)
            {
                Log.Write("engine: preview mode, not touching the desktop");
                return;
            }

            if (Options.TestSurface)
            {
                WF.Screen primary = WF.Screen.PrimaryScreen;
                try
                {
                    Surface surface = Surface.Create(IntPtr.Zero, IntPtr.Zero, new POINT(), primary, Fps);
                    if (surface != null) _surfaces.Add(surface);
                }
                catch (Exception ex)
                {
                    Log.Write("create test surface failed: " + ex);
                }
                Log.Write("engine: test-surface mode, surfaces=" + _surfaces.Count);
                _suspended = false;
                ApplyAll();
                Evaluate();
                RaiseStatus();
                return;
            }

            _progman = DesktopHost.Progman;
            _host = DesktopHost.Attach();
            if (_host == IntPtr.Zero)
            {
                RaiseStatus();
                return;
            }
            _hostWasVisibleAtAttach = Native.IsWindowVisible(_host);

            POINT origin = DesktopHost.Origin(_host);
            foreach (WF.Screen screen in WF.Screen.AllScreens)
            {
                try
                {
                    Surface surface = Surface.Create(_host, _progman, origin, screen, Fps);
                    if (surface != null) _surfaces.Add(surface);
                }
                catch (Exception ex)
                {
                    DesktopHost.LastError = "建渲染窗口失败：" + ex.Message;
                    Log.Write("create surface failed on " + screen.DeviceName + ": " + ex);
                }
            }
            Log.Write("engine: rebuild, surfaces=" + _surfaces.Count);
            _suspended = false;
            ApplyAll();
            Evaluate();
            if (_surfaces.Count == 0) ReportFailure();
            RaiseStatus();
        }

        /// <summary>Zero surfaces means the user sees nothing at all - say why, exactly once.</summary>
        private void ReportFailure()
        {
            if (_reported) return;
            _reported = true;
            Log.Write("engine: no surface on the desktop (" + DesktopHost.LastError + ")");
            if (Options.NoDialog) return;
            try
            {
                Dialogs.ShowMessage(
                    null,
                    "没能把壁纸贴到桌面上。\r\n\r\n原因：" + DesktopHost.LastError +
                    "\r\n\r\n控制面板里可以点「重试挂载」，程序也会每 5 秒自动重试。\r\n日志：" +
                    (Log.Path ?? "loom.log"),
                    "Loom · 织境", System.Windows.MessageBoxImage.Warning);
            }
            catch (Exception ex)
            {
                Log.Write("dialog failed: " + ex.Message);
            }
        }

        private void CloseSurfaces()
        {
            foreach (Surface surface in _surfaces) surface.Dispose();
            _surfaces.Clear();
        }

        // ---------------------------------------------------------------- library

        public void Rescan(bool notify)
        {
            string previous = CurrentId;
            Items = Library.Scan(Folders);

            // Playlist may reference wallpapers that were deleted: drop those entries.
            _playlist.Prune(delegate(string id) { return Find(id) != null; });

            if (CurrentId != null && Find(CurrentId) == null)
            {
                CurrentId = Items.Count > 0 ? Items[0].Id : null;
                Log.Write("library: current wallpaper vanished, switching to " + CurrentId);
            }
            if (notify) Changed();

            foreach (WallpaperItem item in Items)
            {
                if (item.Thumb == null && !_pendingThumbs.Contains(item.Id)) _pendingThumbs.Add(item.Id);
            }
            if (previous != null) { }
        }

        private void PumpThumbnails()
        {
            while (_pendingThumbs.Count > 0)
            {
                string id = _pendingThumbs[0];
                _pendingThumbs.RemoveAt(0);
                WallpaperItem item = Find(id);
                if (item == null || item.Thumb != null) continue;

                string source = item.PreviewPath;
                if (string.IsNullOrEmpty(source) && item.Kind == WallpaperKind.Video && VideoThumbsEnabled)
                {
                    string cached = Thumbs.TryGetCachedVideoThumb(item.MediaPath);
                    if (cached != null)
                    {
                        item.PreviewPath = cached;
                        source = cached;
                    }
                    else
                    {
                        EnqueueVideoThumb(item.Id, item.MediaPath);
                        continue;
                    }
                }
                item.Thumb = Thumbs.DataUri(source, 448);
                if (ThumbReady != null) ThumbReady(item);
                return; // one per tick keeps the UI honest
            }
            _thumbs.Stop();
        }

        private void EnqueueVideoThumb(string id, string mediaPath)
        {
            if (_disposed || string.IsNullOrEmpty(id) || string.IsNullOrEmpty(mediaPath)) return;
            bool startWorker = false;
            lock (_videoThumbGate)
            {
                if (_disposed || _videoThumbQueued.Contains(id)) return;
                _videoThumbQueued.Add(id);
                _videoThumbQueue.Enqueue(new string[] { id, mediaPath });
                if (!_videoThumbWorkerRunning)
                {
                    _videoThumbWorkerRunning = true;
                    startWorker = true;
                }
            }
            if (startWorker) System.Threading.ThreadPool.QueueUserWorkItem(VideoThumbWorker);
        }

        private void VideoThumbWorker(object state)
        {
            for (;;)
            {
                string[] next = null;
                lock (_videoThumbGate)
                {
                    if (_disposed || _videoThumbQueue.Count == 0)
                    {
                        _videoThumbWorkerRunning = false;
                        return;
                    }
                    next = _videoThumbQueue.Dequeue();
                }
                string id = next[0];
                string mediaPath = next[1];
                string jpg = Thumbs.ExtractVideoFrame(mediaPath, Config, 448);
                lock (_videoThumbGate) { _videoThumbQueued.Remove(id); }
                if (_disposed || string.IsNullOrEmpty(jpg)) continue;
                _dispatcher.BeginInvoke((Action)delegate
                {
                    if (_disposed) return;
                    WallpaperItem item = Find(id);
                    if (item == null) return;
                    item.PreviewPath = jpg;
                    item.Thumb = Thumbs.DataUri(jpg, 448);
                    if (ThumbReady != null) ThumbReady(item);
                });
            }
        }

        public void EnsureThumbnails()
        {
            foreach (WallpaperItem item in Items)
                if (item.Thumb == null && !_pendingThumbs.Contains(item.Id)) _pendingThumbs.Add(item.Id);
            if (_pendingThumbs.Count > 0 && !_thumbs.IsEnabled) _thumbs.Start();
        }

        // ---------------------------------------------------------------- selection

        private bool CheckDesktopSurfaceHealth(out string reason)
        {
            if (Options.Preview || Options.TestSurface)
            {
                reason = null;
                return true;
            }
            if (!DesktopHost.IsHostHealthy(_progman, _host, _hostWasVisibleAtAttach, out reason))
                return false;
            if (_surfaces.Count == 0)
            {
                reason = "no surfaces";
                return false;
            }
            WF.Screen[] screens = WF.Screen.AllScreens;
            int expectedCount = VideoCastActive ? (screens.Length > 0 ? 1 : 0) : screens.Length;
            if (expectedCount != _surfaces.Count)
            {
                reason = "screen count changed (" + _surfaces.Count + "->" + expectedCount + ")";
                return false;
            }
            foreach (Surface surface in _surfaces)
            {
                if (!surface.IsHealthy(_host, out reason)) return false;
            }
            reason = null;
            return true;
        }

        public void Apply(string id, bool persist)
        {
            WallpaperItem item = Find(id);
            if (item == null) return;
            bool wasCasting = VideoCastActive;
            if (wasCasting)
            {
                VideoCastActive = false;
                VideoCastScreenDevice = "";
                _videoCastSpec = null;
                _videoCastSource = null;
                Log.Write("video: cast exited because wallpaper changed to " + id);
                if (VideoCastExitedExternally != null) VideoCastExitedExternally();
            }
            CurrentId = id;
            Log.Write("engine: apply " + id);
            // An explicit apply is a fresh attempt: a video that failed before gets both decoders
            // again instead of coming straight back as a reason card.
            _pageFallback.Remove(id);
            _gaveUp.Remove(id);
            _decoderReason.Remove(id);
            _pageReason.Remove(id);
            if (persist)
            {
                Config.Set("current", id);
                Config.Save();
            }
            if (!Options.Preview && !Options.TestSurface)
            {
                if (wasCasting)
                {
                    Rebuild();
                    _lastSwitch = DateTime.UtcNow;
                    Changed();
                    RaiseStatus();
                    return;
                }
                if (ApplyRebuildSurface)
                {
                    Log.Write("engine: apply rebuild surface (apply_rebuild_surface=1)");
                    Rebuild();
                    _lastSwitch = DateTime.UtcNow;
                    Changed();
                    RaiseStatus();
                    return;
                }
                if (SurfaceHealthCheck)
                {
                    string healthReason;
                    if (!CheckDesktopSurfaceHealth(out healthReason))
                    {
                        _lastHealthRebuild = DateTime.UtcNow;
                        Log.Write("engine: apply detected unhealthy surface (" + healthReason + "), rebuilding");
                        Rebuild();
                        _lastSwitch = DateTime.UtcNow;
                        Changed();
                        RaiseStatus();
                        return;
                    }
                }
            }
            ApplyAll();
            _lastSwitch = DateTime.UtcNow;
            Changed();
            RaiseStatus();
        }

        public void Next()
        {
            WallpaperItem next = _playlist.Next(Find(CurrentId), Items);
            if (next == null) return;
            Apply(next.Id, true);
        }

        public void Previous()
        {
            WallpaperItem previous = _playlist.Previous(Find(CurrentId), Items);
            if (previous == null) return;
            Apply(previous.Id, true);
        }

        private void OnMusicTargetOpened()
        {
            EnsureDesktopLyricsInjection("music started");
        }

        public bool ShouldInjectDesktopLyrics()
        {
            if (Options.LyricDemo) return true;
            if (!LyricsEnabled) return false;
            if (!LyricInjectOnDemand) return true;
            if (LyricTopmost) return false;
            return HasMusicForDesktopLyrics();
        }

        private bool HasMusicForDesktopLyrics()
        {
            if (Options.Lyrics) return true;
            if (!string.IsNullOrEmpty(Options.Music) || !string.IsNullOrEmpty(Options.MusicLx)) return true;
            if (Music != null && !string.IsNullOrEmpty(Music.Target)) return true;
            return HasLyricLines(_lyricDoc);
        }

        private static bool HasLyricLines(Dictionary<string, object> doc)
        {
            if (doc == null) return false;
            object raw;
            if (!doc.TryGetValue("lines", out raw) || raw == null) return false;
            object[] list = AsArray(raw);
            return list != null && list.Length > 0;
        }

        private void EnsureDesktopLyricsInjection(string reason)
        {
            if (!LyricInjectOnDemand || _surfaces.Count == 0) return;
            bool want = ShouldInjectDesktopLyrics();
            if (want && !_desktopLyricsInjected)
            {
                Log.Write("lyric: desktop layer inject (" + reason + ")");
                ApplyAll();
            }
        }

        private void ApplyAll()
        {
            WallpaperItem item = Current;
            LoadProperties(item);
            bool hasRhythmCap = _properties != null && _properties.HasCapability("rhythm");
            if (Rhythm != null && Rhythm.Active && !hasRhythmCap)
            {
                Rhythm.ExitPlayMode("wallpaper-changed");
            }
            bool wantDesktopLyrics = ShouldInjectDesktopLyrics();
            _desktopLyricsInjected = wantDesktopLyrics;
            foreach (Surface surface in _surfaces)
            {
                surface.EnsureSwapPresentation = SurfaceHealthCheck;
                WallpaperSource source = BuildSource(surface, item, wantDesktopLyrics);
                if (source != null) source.Failed = OnSourceFailed;
                if (source != null) source.ClockHz = ClockHz;   // M25: penguin-clock carries it
                if (source != null) source.Audio = Audio;       // M22: the same cached frames for every screen
                if (source != null) source.Motion = UiMotion;   // M34: penguin-clock carries it too
                WebWallpaper web = source as WebWallpaper;
                if (web != null)
                {
                    web.WebViewSuspend = WebViewSuspend;
                    web.FreezeWatchdog = MediaFreezeWatchdog;
                    web.SyncLayoutOnReady = SurfaceHealthCheck;
                    web.CanWatchdog = delegate
                    {
                        return !UserPaused && !_suspended && Native.NotificationState() != Native.QUNS_NOT_PRESENT;
                    };
                    if (Rhythm != null && hasRhythmCap)
                    {
                        web.RhythmBridgeEnabled = true;
                        web.RhythmMessage = Rhythm.OnPageMessage;
                        web.RhythmPageReady = Rhythm.OnPageReady;
                    }
                }
                surface.Load(source);
            }
            // A page that was just created has no document yet: hand it what we already have
            // (or an empty one while the topmost overlay owns the lyrics).
            SyncLyricDocToSurfaces();
            if (_properties.Any)
                foreach (Surface surface in _surfaces) surface.SetProperties(_propValues);
            if (Taskbar != null && Taskbar.Active && Taskbar.Tint == "wallpaper")
                Taskbar.SetWallpaperColor(SampleWallpaperHex(item));
            if (DesktopShelf != null && DesktopShelf.Enabled)
                DesktopShelf.SetWallpaperColor(SampleWallpaperHex(item));
            if (DynamicIsland != null && DynamicIsland.Enabled)
            {
                DynamicIsland.SetWallpaperColor(SampleWallpaperHex(item));
                DynamicIsland.SetFallbackCoverPath(WallpaperCoverPath(item));
            }
            if (DesktopWidgets != null && DesktopWidgets.Enabled)
            {
                DesktopWidgets.SetWallpaperColor(SampleWallpaperHex(item));
                DesktopWidgets.SetFallbackCoverPath(WallpaperCoverPath(item));
            }
            if (DesktopPet != null && DesktopPet.Enabled)
            {
                DesktopPet.SetWallpaperColor(SampleWallpaperHex(item));
            }
            // The overlay follows the same renderer as the desktop layer, so a song change
            // (SelectLyricLayer -> ApplyAll) swaps it here too.
            RefreshOverlay();
            SyncCursorTimer();
            WallpaperPlayback playback = GetWallpaperPlayback(CurrentId);
            foreach (Surface surface in _surfaces) surface.SetPlaybackRate(playback.Speed);
            SyncWallpaperAudio("apply");
            if (Rhythm != null) Rhythm.NotifyWallpaperChanged();
        }

        // ---------------------------------------------------------------- §3.1 倍速与受控音量

        private readonly Dictionary<string, WallpaperPlayback> _playbackPrefs =
            new Dictionary<string, WallpaperPlayback>(StringComparer.OrdinalIgnoreCase);

        public WallpaperPlayback GetWallpaperPlayback(string id)
        {
            if (string.IsNullOrEmpty(id)) return new WallpaperPlayback();
            WallpaperPlayback pref;
            if (_playbackPrefs.TryGetValue(id, out pref)) return pref;

            pref = new WallpaperPlayback();
            string stored = Config.Get(PlaybackKey(id), null);
            if (!string.IsNullOrEmpty(stored))
            {
                try
                {
                    JavaScriptSerializer json = new JavaScriptSerializer();
                    Dictionary<string, object> map = json.Deserialize<Dictionary<string, object>>(stored);
                    if (map != null)
                    {
                        object v;
                        if (map.TryGetValue("speed", out v) && v != null)
                        {
                            double spd;
                            if (double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture),
                                NumberStyles.Float, CultureInfo.InvariantCulture, out spd))
                                pref.Speed = ClampSpeed(spd);
                        }
                        if (map.TryGetValue("audio", out v) && v != null)
                        {
                            if (v is bool) pref.AudioOn = (bool)v;
                            else pref.AudioOn = Convert.ToString(v, CultureInfo.InvariantCulture) == "1";
                        }
                        if (map.TryGetValue("volume", out v) && v != null)
                        {
                            int vol;
                            if (int.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture),
                                NumberStyles.Integer, CultureInfo.InvariantCulture, out vol))
                                pref.Volume = ClampVolume(vol);
                        }
                    }
                }
                catch (Exception ex)
                {
                    Log.Write("video: bad playback pref for " + id + ": " + ex.Message);
                }
            }
            _playbackPrefs[id] = pref;
            return pref;
        }

        public void SetWallpaperPlayback(string id, double? speed, bool? audioOn, int? volume)
        {
            if (string.IsNullOrEmpty(id)) return;
            WallpaperPlayback pref = GetWallpaperPlayback(id);
            if (speed.HasValue) pref.Speed = ClampSpeed(speed.Value);
            if (audioOn.HasValue) pref.AudioOn = audioOn.Value;
            if (volume.HasValue) pref.Volume = ClampVolume(volume.Value);

            JavaScriptSerializer json = new JavaScriptSerializer();
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["speed"] = pref.Speed;
            map["audio"] = pref.AudioOn;
            map["volume"] = pref.Volume;
            Config.Set(PlaybackKey(id), json.Serialize(map));
            Config.Save();

            if (string.Equals(id, CurrentId, StringComparison.OrdinalIgnoreCase))
            {
                foreach (Surface surface in _surfaces) surface.SetPlaybackRate(pref.Speed);
                SyncWallpaperAudio("panel");
            }
            Log.Write(string.Format(CultureInfo.InvariantCulture,
                "video: playback {0} speed={1:0.##} audio={2} vol={3}",
                Path.GetFileName(id), pref.Speed, pref.AudioOn ? "1" : "0", pref.Volume));
            Changed();
            RaiseStatus();
        }

        /// <summary>
        /// 强制执行四条受控音量保护规则：
        /// ① 默认静音；② 仅主屏出声；③ 播音乐时自动静音壁纸（停播后恢复）；④ 锁屏/全屏/遮挡挂起同步静音。
        /// </summary>
        public void SyncWallpaperAudio(string reason)
        {
            if (VideoCastActive) return;
            WallpaperPlayback pref = GetWallpaperPlayback(CurrentId);
            bool musicActive = Music != null && Music.Playing;
            bool lockedOrSuspended = UserPaused || _suspended || Native.NotificationState() == Native.QUNS_NOT_PRESENT;

            Surface primary = null;
            foreach (Surface s in _surfaces)
            {
                if (s.IsPrimary) { primary = s; break; }
            }
            if (primary == null && _surfaces.Count > 0) primary = _surfaces[0];

            foreach (Surface surface in _surfaces)
            {
                bool allowSound = WallpaperAudioEnabled
                    && pref.AudioOn
                    && (surface == primary)
                    && !musicActive
                    && !lockedOrSuspended
                    && !surface.Suspended;
                surface.SetAudioState(!allowSound, pref.Volume / 100.0);
            }

            string nextReason = !WallpaperAudioEnabled ? "policy_disabled"
                : (!pref.AudioOn ? "off"
                : (musicActive ? "music"
                : (lockedOrSuspended ? "suspended" : "active")));

            if (!string.Equals(WallpaperAudioMuteReason, nextReason, StringComparison.Ordinal))
            {
                WallpaperAudioMuteReason = nextReason;
                Log.Write("video: audio " + nextReason + " (" + (reason ?? "sync") + ")");
                RaiseStatus();
            }
        }

        private static double ClampSpeed(double speed)
        {
            if (double.IsNaN(speed) || double.IsInfinity(speed)) return 1.0;
            if (speed < 0.25) return 0.25;
            if (speed > 4.0) return 4.0;
            return Math.Round(speed, 2);
        }

        private static int ClampVolume(int volume)
        {
            if (volume < 0) return 0;
            if (volume > 100) return 100;
            return volume;
        }

        private static string PlaybackKey(string id)
        {
            uint hash = 2166136261;
            foreach (char c in id)
            {
                hash ^= c;
                hash *= 16777619;
            }
            return "vpref_" + hash.ToString("x8", CultureInfo.InvariantCulture);
        }

        // ---------------------------------------------------------------- topmost lyric layer (M30)

        /// <summary>
        /// The panel/tray switch. Writes ini `lyric_topmost`, then builds or tears down the
        /// overlay. The desktop pages are NOT rebuilt here - that would reload the wallpaper
        /// and interrupt the music; they just receive an empty document instead.
        /// </summary>
        public void SetLyricTopmost(bool on)
        {
            Config.Set("lyric_topmost", on);
            Config.Save();
            if (on && _overlay == null)
            {
                Log.Write("lyric: overlay on");
                _overlay = new LyricOverlay();
                _overlay.SetClockHz(ClockHz);
                _overlay.SetAudio(Audio);
                _overlay.SetMotion(UiMotion);   // M34: the pause switch reaches the overlay too
                _overlay.SetWebViewSuspend(WebViewSuspend);
                // A song may already be playing: seed the document so NavigationCompleted
                // has something to hand the fresh page (the next ApplyLyricDoc would only
                // come with the next song).
                if (_lyricDoc != null) _overlay.SetDoc(_lyricDoc);
            }
            else if (!on && _overlay != null)
            {
                _overlay.Dispose();
                _overlay = null;
                Log.Write("lyric: overlay off");
            }
            RefreshOverlay();
            SyncLyricDocToSurfaces();
            if (!on && ShouldInjectDesktopLyrics() && !_desktopLyricsInjected)
            {
                Log.Write("lyric: desktop layer inject (overlay off)");
                ApplyAll();
            }
            Changed();
            RaiseStatus();
        }

        /// <summary>The panel took or left the foreground; the overlay hides while it is there.</summary>
        public void SetPanelActive(bool active)
        {
            if (_panelActive == active) return;
            _panelActive = active;
            RefreshOverlay();
        }

        /// <summary>
        /// Keeps the overlay on the desktop layer's renderer and decides whether it may show:
        /// never while the panel is in the foreground, never while rendering is suspended
        /// (fullscreen game / lock screen - the same NotificationState the surfaces follow).
        /// </summary>
        private void RefreshOverlay()
        {
            if (_overlay == null) return;
            _overlay.SetRenderer(Lyrics.Script(_appliedLayer));
            bool visible = !_panelActive && !_suspended && !_videoSuppressLyrics && !VideoCastActive;
            string why = _panelActive ? "panel active"
                : (_videoSuppressLyrics || VideoCastActive ? "video active" : SuspendReason);
            _overlay.SetVisible(visible, why);
        }

        /// <summary>
        /// Only one layer paints lyrics at a time. While the overlay is live the desktop
        /// surfaces get an empty document (the renderer clears its canvas) instead of a page
        /// rebuild; the moment it is gone they receive the real document again.
        /// </summary>
        private void SyncLyricDocToSurfaces()
        {
            bool paused = _overlay != null || _videoSuppressLyrics || VideoCastActive;
            if (paused != _desktopPaused)
            {
                _desktopPaused = paused;
                Log.Write(paused ? "lyric: desktop layer paused" : "lyric: desktop layer resumed");
            }
            if (paused)
            {
                foreach (Surface surface in _surfaces) surface.SetLyric(EmptyLyric());
            }
            else if (_lyricDoc != null)
            {
                foreach (Surface surface in _surfaces) surface.SetLyric(_lyricDoc);
            }
        }

        // ---------------------------------------------------------------- §3.5 V3 video cast & exclusion

        public void SetVideoSuppressLyrics(bool suppress)
        {
            if (_videoSuppressLyrics == suppress) return;
            _videoSuppressLyrics = suppress;
            RefreshOverlay();
            SyncLyricDocToSurfaces();
        }

        public List<Dictionary<string, object>> GetMonitorsPayload()
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            WF.Screen[] screens = WF.Screen.AllScreens;
            for (int i = 0; i < screens.Length; i++)
            {
                WF.Screen sc = screens[i];
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["deviceName"] = sc.DeviceName ?? "";
                item["primary"] = sc.Primary;
                item["width"] = sc.Bounds.Width;
                item["height"] = sc.Bounds.Height;
                item["label"] = (sc.Primary ? "主显示器" : ("显示器 " + (i + 1)))
                    + " · " + sc.Bounds.Width + "×" + sc.Bounds.Height;
                list.Add(item);
            }
            return list;
        }

        public bool StartVideoCast(VideoPlaybackSpec spec, out string error)
        {
            if (!Config.GetBool("video_cast_enabled", true))
            {
                error = "已关闭桌面投放功能（video_cast_enabled=0）";
                return false;
            }
            if (spec == null || string.IsNullOrEmpty(spec.ProxyUrl))
            {
                error = "当前没有可投放的视频流";
                return false;
            }
            error = null;
            _videoCastSpec = spec.Clone();
            _videoCastSpec.Motion = UiMotion;
            VideoCastActive = true;
            RebuildVideoCastSurface();
            RefreshOverlay();
            SyncLyricDocToSurfaces();
            Evaluate();
            RaiseStatus();
            Log.Write("video: cast started on " + (VideoCastScreenDevice ?? "?") + " (surfaces=" + _surfaces.Count + ")");
            return true;
        }

        public void UpdateVideoCast(VideoPlaybackSpec spec)
        {
            if (!VideoCastActive || spec == null) return;
            string nextDevice = spec.ScreenDevice ?? "";
            bool screenChanged = !string.IsNullOrEmpty(nextDevice)
                && !string.Equals(nextDevice, VideoCastScreenDevice, StringComparison.OrdinalIgnoreCase);
            _videoCastSpec = spec.Clone();
            _videoCastSpec.Motion = UiMotion;
            if (screenChanged || _videoCastSource == null)
            {
                RebuildVideoCastSurface();
                Evaluate();
                RaiseStatus();
                return;
            }
            _videoCastSource.UpdateSpec(_videoCastSpec);
        }

        public void StopVideoCast(string reason)
        {
            if (!VideoCastActive) return;
            VideoCastActive = false;
            VideoCastScreenDevice = "";
            _videoCastSpec = null;
            _videoCastSource = null;
            CloseSurfaces();
            Rebuild();
            RefreshOverlay();
            SyncLyricDocToSurfaces();
            SyncWallpaperAudio("cast-stop");
            RaiseStatus();
            Log.Write("video: cast stopped (" + (reason ?? "user") + "), restored wallpaper " + (CurrentId ?? "none"));
        }

        private void RebuildVideoCastSurface()
        {
            _lastAttempt = DateTime.UtcNow;
            CloseSurfaces();
            _videoCastSource = null;

            if (Options.Preview || _videoCastSpec == null)
            {
                VideoCastScreenDevice = "";
                return;
            }

            WF.Screen[] screens = WF.Screen.AllScreens;
            if (screens.Length == 0)
            {
                VideoCastScreenDevice = "";
                RaiseStatus();
                return;
            }

            string[] names = new string[screens.Length];
            int primaryIdx = 0;
            for (int i = 0; i < screens.Length; i++)
            {
                names[i] = screens[i].DeviceName ?? "";
                if (screens[i].Primary) primaryIdx = i;
            }
            int picked = VideoLinkPolicy.ResolveTargetScreenIndex(_videoCastSpec.ScreenDevice, names, primaryIdx);
            if (picked < 0) picked = 0;
            WF.Screen targetScreen = screens[picked];
            VideoCastScreenDevice = targetScreen.DeviceName ?? "";

            if (Options.TestSurface)
            {
                try
                {
                    Surface surface = Surface.Create(IntPtr.Zero, IntPtr.Zero, new POINT(), targetScreen, Fps);
                    if (surface != null)
                    {
                        _surfaces.Add(surface);
                        AttachVideoCastToSurface(surface, targetScreen.Bounds);
                    }
                }
                catch (Exception ex) { Log.Write("video: cast test-surface failed: " + ex.Message); }
                _suspended = false;
                Evaluate();
                RaiseStatus();
                return;
            }

            _progman = DesktopHost.Progman;
            _host = DesktopHost.Attach();
            if (_host == IntPtr.Zero)
            {
                RaiseStatus();
                return;
            }
            _hostWasVisibleAtAttach = Native.IsWindowVisible(_host);

            POINT origin = DesktopHost.Origin(_host);
            try
            {
                Surface surface = Surface.Create(_host, _progman, origin, targetScreen, Fps);
                if (surface != null)
                {
                    _surfaces.Add(surface);
                    AttachVideoCastToSurface(surface, targetScreen.Bounds);
                }
            }
            catch (Exception ex)
            {
                DesktopHost.LastError = "建投放渲染窗口失败：" + ex.Message;
                Log.Write("video: create cast surface failed: " + ex);
            }

            _suspended = false;
            Evaluate();
            if (_surfaces.Count == 0) ReportFailure();
            RaiseStatus();
        }

        private void AttachVideoCastToSurface(Surface surface, Rectangle bounds)
        {
            if (surface == null || _videoCastSpec == null) return;
            surface.EnsureSwapPresentation = SurfaceHealthCheck;
            VideoCastWallpaper cast = new VideoCastWallpaper(_videoCastSpec, surface.StageWidth, surface.StageHeight, bounds);
            cast.Motion = UiMotion;
            cast.StateReported += delegate(Dictionary<string, object> msg)
            {
                if (VideoCastStateReported != null) VideoCastStateReported(msg);
            };
            cast.EpisodeEnded += delegate
            {
                if (VideoCastEpisodeEnded != null) VideoCastEpisodeEnded();
            };
            cast.PlaybackError += delegate(string err)
            {
                if (VideoCastPlaybackError != null) VideoCastPlaybackError(err);
            };
            _videoCastSource = cast;
            surface.Load(cast);
        }

        // ---------------------------------------------------------------- properties

        /// <summary>Declared knobs of the current wallpaper, for the panel to draw.</summary>
        public WallpaperProperties Properties { get { return _properties; } }

        public Dictionary<string, object> PropertyValues { get { return _propValues; } }

        private void LoadProperties(WallpaperItem item)
        {
            _properties = WallpaperProperties.Load(item);
            _propValues = _properties.Defaults();
            if (!_properties.Any) return;

            // What the user last left each knob at, kept in the ini as one JSON object per wallpaper.
            string stored = Config.Get(PropertyKey(item.Id), null);
            if (!string.IsNullOrEmpty(stored))
            {
                try
                {
                    JavaScriptSerializer json = new JavaScriptSerializer();
                    Dictionary<string, object> values = json.Deserialize<Dictionary<string, object>>(stored);
                    if (values != null)
                        foreach (KeyValuePair<string, object> pair in values)
                        {
                            WallpaperProperty property = _properties.Find(pair.Key);
                            object value = _properties.Coerce(property, pair.Value);
                            if (value != null) _propValues[property.Key] = value;
                        }
                }
                catch (Exception ex)
                {
                    Log.Write("props: stored values for " + item.Id + " are unreadable: " + ex.Message);
                }
            }

            // --prop key=value: only for this run. Applied last so it wins over the ini.
            if (Options.Props.Count > 0)
                foreach (KeyValuePair<string, string> pair in Options.Props)
                {
                    WallpaperProperty property = _properties.Find(pair.Key);
                    object value = _properties.Coerce(property, pair.Value);
                    if (value == null)
                    {
                        Log.Write("props: --prop " + pair.Key + "=" + pair.Value + " refused");
                        continue;
                    }
                    _propValues[property.Key] = value;
                    Log.Write("props: --prop " + property.Key + " = "
                              + Convert.ToString(value, CultureInfo.InvariantCulture) + " (this run only)");
                }
        }

        /// <summary>One knob moved from the panel: apply now, remember for the next start.</summary>
        public bool SetProperty(string key, object value)
        {
            // 面板走的这条路一定记住；--prop 是启动时的临时覆盖，见 LoadProperties。
            WallpaperProperty property = _properties.Find(key);
            object coerced = _properties.Coerce(property, value);
            if (coerced == null)
            {
                Log.Write("props: " + (property == null ? "no such property '" + key + "'" : "'" + key + "' refused value " + value));
                return false;
            }
            _propValues[property.Key] = coerced;
            foreach (Surface surface in _surfaces) surface.SetProperty(property.Key, coerced);
            if (Rhythm != null) Rhythm.SyncStageProperty(property.Key, coerced);
            SaveProperties();
            Log.Write("props: " + property.Key + " = " + Convert.ToString(coerced, CultureInfo.InvariantCulture)
                      + " (surfaces=" + _surfaces.Count + ")");
            return true;
        }

        private void SaveProperties()
        {
            string id = CurrentId;
            if (string.IsNullOrEmpty(id) || !_properties.Any) return;
            JavaScriptSerializer json = new JavaScriptSerializer();
            Config.Set(PropertyKey(id), json.Serialize(_propValues));
            Config.Save();
        }

        /// <summary>Ini keys must be stable and short: FNV-1a over the wallpaper path.</summary>
        private static string PropertyKey(string id)
        {
            uint hash = 2166136261;
            foreach (char c in id)
            {
                hash ^= c;
                hash *= 16777619;
            }
            return "props_" + hash.ToString("x8", CultureInfo.InvariantCulture);
        }

        /// <summary>Keeps the parsed document and pushes it to every screen; also survives a rebuild.</summary>
        /// <summary>Hands a parsed lyric document to every page (the panel's play uses this).</summary>
        public void ApplyLyricDoc(Dictionary<string, object> doc)        {
            _lyricDoc = doc;
            int lines = 0;
            int words = 0;
            int translated = 0;
            string format = "?";
            object raw;

            if (doc != null && doc.TryGetValue("lines", out raw))
            {
                object[] list = AsArray(raw);
                foreach (object entry in list ?? new object[0])
                {
                    Dictionary<string, object> line = entry as Dictionary<string, object>;
                    if (line == null) continue;
                    lines++;
                    object extra;
                    object[] wordsOfLine;
                    if (line.TryGetValue("words", out extra)
                        && (wordsOfLine = AsArray(extra)) != null) words += wordsOfLine.Length;
                    if (line.TryGetValue("translation", out extra) && extra != null
                        && Convert.ToString(extra).Length > 0) translated++;
                }
            }

            if (doc != null && doc.TryGetValue("source", out raw))
            {
                Dictionary<string, object> source = raw as Dictionary<string, object>;
                object field;
                if (source != null && source.TryGetValue("format", out field) && field != null)
                    format = Convert.ToString(field);
            }

            Log.Write("lyric: doc " + lines + " lines, " + words + " words, " + translated
                      + " translated, format=" + format);
            if (_overlay != null) _overlay.SetDoc(doc);
            if (ShouldInjectDesktopLyrics() && !_desktopLyricsInjected)
                EnsureDesktopLyricsInjection("lyric doc");
            else
                SyncLyricDocToSurfaces();
            if (_lyricDoc != null)
            {
                Action changed = LyricDocChanged;
                if (changed != null) changed();
            }
        }

        /// <summary>The document the pages are drawing right now (null until the first song).</summary>
        public Dictionary<string, object> LyricDoc
        {
            get { return _lyricDoc; }
        }

        /// <summary>An empty document: the page clears the layer instead of showing the demo text.</summary>
        /// <summary>An empty document, so the page clears instead of keeping the last song's words.</summary>
        public static Dictionary<string, object> EmptyLyric()
        {
            Dictionary<string, object> doc = new Dictionary<string, object>();
            doc["schema"] = "lyra.lyric.v1";
            doc["offsetMs"] = 0;
            doc["lines"] = new object[0];
            return doc;
        }

        /// <summary>
        /// JSON arrays do not always come back as object[] (JavaScriptSerializer may hand over an
        /// ArrayList), and the difference is invisible until a count silently reads zero.
        /// </summary>
        private static object[] AsArray(object value)
        {
            object[] array = value as object[];
            if (array != null) return array;
            System.Collections.IList list = value as System.Collections.IList;
            if (list == null) return null;
            object[] copy = new object[list.Count];
            list.CopyTo(copy, 0);
            return copy;
        }

        /// <summary>
        /// Picks what one screen shows. With the lyric layer on, the picture has to live in the
        /// same WebView2 page as the lyrics, so a video or image wallpaper becomes a generated
        /// page (M3) and a web scene just gets the renderer injected (M3). Anything Chromium
        /// cannot decode keeps the WPF path and simply goes without lyrics. Videos always go
        /// through <see cref="BuildVideo"/>, whatever the lyric switch says: that is the only way
        /// a file cannot play on one path and go black on the other (M28).
        /// </summary>
        private WallpaperSource BuildSource(Surface surface, WallpaperItem item, bool wantDesktopLyrics)
        {
            double width = surface.StageWidth;
            double height = surface.StageHeight;
            Rectangle bounds = surface.Monitor == null
                ? new Rectangle(0, 0, 1, 1) : surface.Monitor.Bounds;

            if (Options.LyricDemo)
            {
                string page = Lyrics.DemoPage();
                if (File.Exists(page))
                {
                    Log.Write("lyric: mode=demo " + page);
                    return new WebWallpaper(page, width, height, bounds, null, true,
                        delegate { return Music.PositionMs; });
                }
                Log.Write("lyric: demo page missing " + page);
                return WallpaperSource.Create(item, width, height, Fps, bounds);
            }

            if (LyricsEnabled && !wantDesktopLyrics && item != null)
            {
                Log.Write("lyric: desktop inject skipped ("
                          + (LyricTopmost ? "topmost overlay on" : "no active music")
                          + ") for " + item.MediaPath);
            }

            string script = wantDesktopLyrics
                ? Lyrics.Script(string.IsNullOrEmpty(Options.LyricLayer)
                    ? Config.Get("lyric_layer", null) : Options.LyricLayer)
                : null;
            // 歌词可读性：给每个字垫一层柔和阴影（ini lyric_shadow，默认开）。
            // 排在渲染器前面注入，内置与 AI 动画层一起吃。
            if (script != null && Config.GetBool("lyric_shadow", true))
            {
                // 强度 0–100 折成三个数：浓度、模糊半径、竖向偏移（都按字号比例）。
                int strength = Math.Max(0, Math.Min(100, Config.GetInt("lyric_shadow_strength", 70)));
                double t = strength / 100.0;
                string cfg = "window.__penguinShadow={alpha:"
                    + (0.35 + 0.60 * t).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture)
                    + ",blur:" + (0.10 + 0.16 * t).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture)
                    + ",dy:" + (0.02 + 0.05 * t).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture)
                    + "};";
                script = cfg + Environment.NewLine + Lyrics.ShadowScript() + Environment.NewLine + script;
            }

            if (item != null && item.Kind == WallpaperKind.Video)
                return BuildVideo(item, width, height, bounds, script, wantDesktopLyrics);
            if (item != null && item.Kind == WallpaperKind.Image)
                return BuildImage(item, width, height, bounds, script, wantDesktopLyrics);

            if (!wantDesktopLyrics || item == null)
                return WallpaperSource.Create(item, width, height, Fps, bounds);

            if (script == null)
            {
                Log.Write("lyric: no renderer, " + item.Kind.ToString().ToLowerInvariant()
                          + " keeps the plain path");
                return WallpaperSource.Create(item, width, height, Fps, bounds);
            }

            if (item.Kind == WallpaperKind.Web)
            {
                Log.Write("lyric: mode=inject-page " + item.MediaPath);
                return new WebWallpaper(item.MediaPath, width, height, bounds, script, true,
                    delegate { return Music.PositionMs; });
            }

            if (Lyrics.PageCanRender(item))
            {
                string page = Lyrics.MediaPage(item.MediaPath, false);
                Log.Write("lyric: mode=media-page image " + item.MediaPath);
                return new WebWallpaper(page, width, height, bounds, script, true,
                    delegate { return Music.PositionMs; });
            }

            Log.Write("lyric: cannot put " + Path.GetFileName(item.MediaPath)
                      + " in a page (Chromium has no decoder), keeping the WPF path without lyrics");
            return WallpaperSource.Create(item, width, height, Fps, bounds);
        }

        private WallpaperSource BuildImage(WallpaperItem item, double width, double height,
                                           Rectangle bounds, string script, bool wantDesktopLyrics)
        {
            bool pageOk = Lyrics.PageCanRender(item);
            bool wantLyrics = wantDesktopLyrics && script != null;
            if (wantDesktopLyrics && script == null)
                Log.Write("lyric: no renderer, image keeps the plain path");
            bool preferPage = pageOk && (wantLyrics || ShouldPreferImagePage());
            if (preferPage)
            {
                string page = Lyrics.MediaPage(item.MediaPath, false);
                Log.Write("lyric: mode=media-page image " + item.MediaPath
                          + (wantLyrics ? "" : " (no lyrics, the page only renders the image)"));
                return new WebWallpaper(page, width, height, bounds,
                    wantLyrics ? script : null, wantLyrics, delegate { return Music.PositionMs; });
            }
            if (wantDesktopLyrics && !pageOk)
            {
                Log.Write("lyric: cannot put " + Path.GetFileName(item.MediaPath)
                          + " in a page (Chromium has no decoder), keeping the WPF path without lyrics");
            }
            return WallpaperSource.Create(item, width, height, Fps, bounds);
        }

        /// <summary>
        /// One video, three possible answers (M28). The page (Chromium) is tried first when it can
        /// open the file and either the lyrics use the same page anyway or the probe says Media
        /// Foundation has no decoder for that codec; otherwise the WPF decoder plays it and a
        /// failure comes back through OnSourceFailed, which walks this list a second time and
        /// finally shows the reason card. Only the desktop lyrics switch changes which path a file
        /// takes - the same file never silently plays on one and goes black on the other.
        /// </summary>
        private WallpaperSource BuildVideo(WallpaperItem item, double width, double height,
                                           Rectangle bounds, string script, bool wantDesktopLyrics)
        {
            string id = item.Id;
            MediaFacts facts = MediaProbe.Get(item.MediaPath, Config);

            if (_gaveUp.Contains(id))
            {
                Log.Write("video: reason card for " + item.MediaPath);
                return new BrokenWallpaper(item, Reason(_decoderReason, id), Reason(_pageReason, id),
                    facts, width, height);
            }

            bool pageOk = Lyrics.PageCanRender(item);
            bool wantLyrics = wantDesktopLyrics && script != null;
            if (wantDesktopLyrics && script == null)
                Log.Write("lyric: no renderer, " + item.Kind.ToString().ToLowerInvariant()
                          + " keeps the plain path");
            // Three reasons to put the file in a page instead of Media Foundation: the lyrics
            // already need that page, the default page-first video policy is active, the probe
            // says MF has no decoder for the codec, or the decoder has just refused this very file.
            bool preferPage = pageOk
                              && (wantLyrics || ShouldPreferVideoPage() || NoDecoder(facts) || _pageFallback.Contains(id));
            if (preferPage)
            {
                string page = Lyrics.MediaPage(item.MediaPath, true);
                Log.Write("lyric: mode=media-page video " + item.MediaPath
                          + (wantLyrics ? "" : " (no lyrics, the page only decodes the video)"));
                WebWallpaper web = new WebWallpaper(page, width, height, bounds,
                    wantLyrics ? script : null, wantLyrics, delegate { return Music.PositionMs; });
                web.MediaPage = true;
                return web;
            }

            if (!pageOk && _pageFallback.Contains(id))
            {
                // Media Foundation refused it and Chromium has no demuxer for this container.
                Log.Write("video: " + Path.GetFileName(item.MediaPath)
                          + " cannot be retried in a page (Chromium opens " + Lyrics.PageExtensions
                          + " only)");
                _gaveUp.Add(id);
                return new BrokenWallpaper(item, Reason(_decoderReason, id), "这个格式无法交给网页引擎",
                    facts, width, height);
            }

            Log.Write("video: mode=wpf " + item.MediaPath
                      + (wantDesktopLyrics ? " (Chromium cannot take this file, so no lyrics)" : ""));
            return WallpaperSource.Create(item, width, height, Fps, bounds);
        }

        /// <summary>Codecs the installed Chromium decodes and Media Foundation on Windows does not.</summary>
        private static bool NoDecoder(MediaFacts facts)
        {
            if (facts == null || !facts.Known) return false;
            return facts.Codec == "vp9" || facts.Codec == "av1" || facts.Codec == "vp8";
        }

        private static string Reason(Dictionary<string, string> reasons, string id)
        {
            string text;
            return reasons.TryGetValue(id, out text) ? text : null;
        }

        /// <summary>
        /// A source died after it was on screen. One retry on the other path, then the reason
        /// card: a black desktop never tells the user anything (M28).
        /// </summary>
        private void OnSourceFailed(WallpaperSource source, string reason)
        {
            WallpaperItem item = Current;
            if (item == null || item.Kind != WallpaperKind.Video) return;
            string id = item.Id;
            bool page = source is WebWallpaper;
            if (page) _pageReason[id] = reason;
            else _decoderReason[id] = reason;

            // Called from a MediaElement event: never rebuild the surfaces underneath it.
            if (_fallbackScheduled) return;
            _fallbackScheduled = true;
            WallpaperSource failed = source;
            _dispatcher.BeginInvoke((Action)delegate
            {
                _fallbackScheduled = false;
                RetryAfterFailure(failed, page);
            });
        }

        private void RetryAfterFailure(WallpaperSource failed, bool pageFailed)
        {
            WallpaperItem item = Current;
            if (item == null || item.Kind != WallpaperKind.Video) return;
            string id = item.Id;

            if (pageFailed)
            {
                if (_gaveUp.Contains(id)) return;
                _gaveUp.Add(id);
                Log.Write("video: both decoders refused " + item.MediaPath
                          + " - media foundation: " + Reason(_decoderReason, id)
                          + " / webview2: " + Reason(_pageReason, id));
                ApplyAll();
                RaiseStatus();
                return;
            }

            if (_pageFallback.Contains(id)) return;
            _pageFallback.Add(id);
            if (!Lyrics.PageCanRender(item))
            {
                Log.Write("video: media foundation refused " + item.MediaPath + " ("
                          + Reason(_decoderReason, id) + ") and Chromium opens "
                          + Lyrics.PageExtensions + " only - no second path for this file");
                _gaveUp.Add(id);
            }
            else
            {
                Log.Write("video: media foundation refused " + item.MediaPath + " ("
                          + Reason(_decoderReason, id) + "), retrying the same file in webview2");
            }
            ApplyAll();
            RaiseStatus();
        }

        /// <summary>Screenshots every lyric surface, so a wallpaper page can be inspected at all.</summary>
        public void SnapshotLyric(string path)
        {
            if (_surfaces.Count == 0)
            {
                Log.Write("lyric snapshot: no surface");
                return;
            }
            for (int i = 0; i < _surfaces.Count; i++)
            {
                string target = i == 0 ? path : path.Replace(".png", "-" + i + ".png");
                _surfaces[i].CaptureLyric(target);
            }
        }

        public void SetPaused(bool paused)
        {
            if (UserPaused == paused) return;
            UserPaused = paused;
            Log.Write(paused ? "engine: paused by user" : "engine: resumed by user");
            // pause_stops_music defaults to 0 (wallpaper pause does not stop music); set to 1 to link them.
            if (PauseStopsMusic)
            {
                if (paused) Music.Pause();
                else Music.Play();
            }
            Evaluate();
            SyncWallpaperAudio("pause");
            RaiseStatus();
        }

        public void SetPauseStopsMusic(bool on)
        {
            if (PauseStopsMusic == on) return;
            PauseStopsMusic = on;
            Config.Set("pause_stops_music", on);
            Config.Save();
            Log.Write("engine: pause_stops_music=" + (on ? "1" : "0"));
            Changed();
        }

        public void SetFps(int fps)
        {
            if (fps < 12) fps = 12;
            if (fps > 144) fps = 144;
            Fps = fps;
            Config.Set("fps", fps);
            Config.Save();
            // Frame rate is applied by the sources; reload so it takes effect immediately.
            ApplyAll();
            Changed();
        }

        /// <summary>
        /// M25: change the clock message rate at runtime. Unlike SetFps this never rebuilds a
        /// surface (no ApplyAll): only the music timer, the sources' clockHz field and the
        /// overlay change, so the wallpaper keeps drawing and the music never interrupts.
        /// </summary>
        public void SetClockHz(int hz)
        {
            hz = NormalizeClockHz(hz);
            if (hz == ClockHz) return;
            ClockHz = hz;
            Config.Set("clock_hz", hz);
            Config.Save();
            Music.SetClockHz(hz);
            foreach (Surface surface in _surfaces) surface.SetClockHz(hz);
            if (_overlay != null) _overlay.SetClockHz(hz);
            Audio.SetClockHz(hz);   // M22: re-request at the new fps; old frames serve at their own fps meanwhile
            Log.Write("music: clock_hz=" + hz);
            Changed();
        }

        /// <summary>
        /// M34: the panel's "pause animations" button (WCAG 2.2.2 - a visible control, not just
        /// an ini key). Writes ini ui_motion and fans out to every source and the overlay; the
        /// renderers see it as the next penguin-clock's motion field (no rebuild, no reload,
        /// music never interrupts). The system's own reduced-motion preference is read page-side
        /// (matchMedia) and, for the WPF sources, via SystemParameters.ClientAreaAnimation.
        /// </summary>
        public void SetUiMotion(bool on)
        {
            if (UiMotion == on) return;
            UiMotion = on;
            Config.Set("ui_motion", on);
            Config.Save();
            foreach (Surface surface in _surfaces) surface.SetMotion(on);
            if (_videoCastSource != null) _videoCastSource.Motion = on;
            if (_overlay != null) _overlay.SetMotion(on);
            if (DesktopShelf != null) DesktopShelf.SetMotion(on);
            if (DynamicIsland != null) DynamicIsland.SetMotion(on);
            if (DesktopWidgets != null) DesktopWidgets.SetMotion(on);
            if (DesktopPet != null) DesktopPet.SetMotion(on);
            if (LyricTapper != null) LyricTapper.SetMotion(on);
            Log.Write("ui: motion " + (on ? "on" : "off") + " (ui_motion=" + (on ? "1" : "0") + ")");
        }

        public void SetPauseRules(bool fullscreen, bool maximized)
        {
            PauseOnFullscreen = fullscreen;
            PauseOnMaximized = maximized;
            Config.Set("pause_fullscreen", fullscreen);
            Config.Set("pause_maximized", maximized);
            Config.Save();
            Evaluate();
            Changed();
        }

        public void SetTaskbarMode(string mode)
        {
            string normalized = TaskbarStyle.NormalizeMode(mode);
            if (Options.NoTaskbar) normalized = "off";
            Config.Set("taskbar_mode", normalized);
            Config.Save();
            Taskbar.Configure(normalized, Taskbar.Dynamic, Taskbar.MaxMode, Taskbar.Tint);
            if (Taskbar.Active && Taskbar.Tint == "wallpaper") Taskbar.SetWallpaperColor(SampleWallpaperHex(Current));
            Changed();
            RaiseStatus();
        }

        public void SetTaskbarDynamic(bool dynamic)
        {
            Config.Set("taskbar_dynamic", dynamic);
            Config.Save();
            Taskbar.Configure(Taskbar.Mode, dynamic, Taskbar.MaxMode, Taskbar.Tint);
            Changed();
        }

        public void SetTaskbarMaxMode(string maxMode)
        {
            string normalized = TaskbarStyle.NormalizeMaxMode(maxMode);
            Config.Set("taskbar_max_mode", normalized);
            Config.Save();
            Taskbar.Configure(Taskbar.Mode, Taskbar.Dynamic, normalized, Taskbar.Tint);
            Changed();
        }

        public void SetTaskbarTint(string tint)
        {
            string normalized = TaskbarStyle.NormalizeTint(tint);
            Config.Set("taskbar_tint", normalized);
            Config.Save();
            Taskbar.Configure(Taskbar.Mode, Taskbar.Dynamic, Taskbar.MaxMode, normalized);
            if (Taskbar.Active && normalized == "wallpaper") Taskbar.SetWallpaperColor(SampleWallpaperHex(Current));
            Changed();
        }

        public void SetTaskbarMoodColor(string hex)
        {
            if (Taskbar != null) Taskbar.SetMoodColor(hex);
            if (DesktopShelf != null) DesktopShelf.SetMoodColor(hex);
            if (DynamicIsland != null) DynamicIsland.SetMoodColor(hex);
            if (DesktopWidgets != null) DesktopWidgets.SetMoodColor(hex);
            if (DesktopPet != null) DesktopPet.SetMoodColor(hex);
            if (LyricTapper != null) LyricTapper.SetMoodColor(hex);
        }

        public void SetDesktopShelfEnabled(bool on)
        {
            bool effective = !Options.NoShelf && on;
            Config.Set("desktop_shelf_enabled", on);
            Config.Save();
            if (DesktopShelf != null)
            {
                DesktopShelf.SetEnabled(effective);
                if (!effective && DesktopShelf.HidIconsForShelf)
                {
                    DesktopIcons.SetVisible(true, "shelf-off");
                    DesktopShelf.MarkHidIconsForShelf(false);
                }
                else if (effective)
                {
                    DesktopShelf.SetWallpaperColor(SampleWallpaperHex(Current));
                }
            }
            Changed();
        }

        public void SetDesktopShelfLocked(bool locked)
        {
            Config.Set("desktop_shelf_locked", locked);
            Config.Save();
            if (DesktopShelf != null) DesktopShelf.SetLocked(locked);
            Changed();
        }

        public void SetDesktopShelfMoodAccent(bool on)
        {
            Config.Set("desktop_shelf_mood_accent", on);
            Config.Save();
            if (DesktopShelf != null) DesktopShelf.SetMoodAccent(on);
            Changed();
        }

        public void SetDesktopShelfOpacity(int opacity)
        {
            int clamped = Math.Max(25, Math.Min(95, opacity));
            Config.Set("desktop_shelf_opacity", clamped);
            Config.Save();
            if (DesktopShelf != null) DesktopShelf.SetOpacity(clamped);
            Changed();
        }

        public void SetDynamicIslandEnabled(bool on)
        {
            bool effective = !Options.NoIsland && on;
            Config.Set("dynamic_island_enabled", on);
            Config.Save();
            if (DynamicIsland != null)
            {
                DynamicIsland.SetEnabled(effective);
                if (effective)
                {
                    DynamicIsland.SetDesktopIconsVisible(DesktopIcons.IconsVisible);
                    DynamicIsland.SetShelfGroups(DesktopShelf != null ? DesktopShelf.GetQuickGroups(4) : new List<IslandQuickGroup>());
                    DynamicIsland.SetQuickItems(DesktopShelf != null ? DesktopShelf.GetQuickItems(12) : new List<string>());
                    DynamicIsland.SetWallpaperColor(SampleWallpaperHex(Current));
                    DynamicIsland.SetFallbackCoverPath(WallpaperCoverPath(Current));
                }
            }
            Changed();
        }

        public void SetDynamicIslandMoodAccent(bool on)
        {
            Config.Set("dynamic_island_mood_accent", on);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetMoodAccent(on);
            Changed();
        }

        public void SetDynamicIslandOpacity(int opacity)
        {
            int clamped = DynamicIslandPolicy.ClampOpacity(opacity);
            Config.Set("dynamic_island_opacity", clamped);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetOpacity(clamped);
            Changed();
        }

        public void SetDynamicIslandAutoSliver(bool on)
        {
            Config.Set("dynamic_island_auto_sliver", on);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetAutoSliver(on);
            Changed();
        }

        public void SetDynamicIslandHoverExpand(bool on)
        {
            Config.Set("dynamic_island_hover_expand", on);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetHoverExpand(on);
            Changed();
        }

        public void SetDynamicIslandNotifyEnabled(bool on)
        {
            Config.Set("dynamic_island_notify_enabled", on);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetNotifyEnabled(on);
            Changed();
        }

        public void SetDynamicIslandNotifyPrivacy(bool on)
        {
            Config.Set("dynamic_island_notify_privacy", on);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetNotifyPrivacy(on);
            Changed();
        }

        public void SetDynamicIslandNotifyScope(string scope)
        {
            string norm = IslandNotifyPolicy.NormalizeScope(scope);
            Config.Set("dynamic_island_notify_scope", norm);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetNotifyScope(norm);
            Changed();
        }

        public void SetDynamicIslandNotifyInFullscreen(bool on)
        {
            Config.Set("dynamic_island_notify_fullscreen", on);
            Config.Save();
            if (DynamicIsland != null) DynamicIsland.SetNotifyInFullscreen(on);
            Changed();
        }

        public void SetDesktopWidgetsEnabled(bool on)
        {
            bool effective = !Options.NoWidgets && on;
            Config.Set("desktop_widgets_enabled", on);
            Config.Save();
            if (DesktopWidgets != null)
            {
                DesktopWidgets.SetEnabled(effective);
                if (effective)
                {
                    DesktopWidgets.SetWallpaperColor(SampleWallpaperHex(Current));
                    DesktopWidgets.SetFallbackCoverPath(WallpaperCoverPath(Current));
                }
            }
            Changed();
        }

        public void SetDesktopWidgetsLocked(bool locked)
        {
            Config.Set("desktop_widgets_locked", locked);
            Config.Save();
            if (DesktopWidgets != null) DesktopWidgets.SetLocked(locked);
            Changed();
        }

        public void SetDesktopWidgetsMoodAccent(bool on)
        {
            Config.Set("desktop_widgets_mood_accent", on);
            Config.Save();
            if (DesktopWidgets != null) DesktopWidgets.SetMoodAccent(on);
            Changed();
        }

        public void SetDesktopWidgetsOpacity(int opacity)
        {
            int clamped = DesktopWidgetPolicy.ClampOpacity(opacity);
            Config.Set("desktop_widgets_opacity", clamped);
            Config.Save();
            if (DesktopWidgets != null) DesktopWidgets.SetOpacity(clamped);
            Changed();
        }

        private static string WallpaperCoverPath(WallpaperItem item)
        {
            if (item == null) return "";
            if (!string.IsNullOrEmpty(item.PreviewPath) && File.Exists(item.PreviewPath)) return item.PreviewPath;
            if (item.Kind == WallpaperKind.Image && !string.IsNullOrEmpty(item.MediaPath) && File.Exists(item.MediaPath))
                return item.MediaPath;
            return "";
        }

        public void SetDesktopDblClick(bool on)
        {
            Config.Set("desktop_dblclick_hide", on);
            Config.Save();
            DesktopIcons.Configure(on, DesktopIcons.AutoRestoreOnTopologyChange, DesktopIcons.RestoreOnExit);
            Changed();
        }

        public void SetIconLayoutAutoRestore(bool on)
        {
            Config.Set("icon_layout_auto_restore", on);
            Config.Save();
            DesktopIcons.Configure(DesktopIcons.DoubleClickHide, on, DesktopIcons.RestoreOnExit);
            Changed();
        }

        private readonly Dictionary<string, string> _wallpaperHexCache =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        private string SampleWallpaperHex(WallpaperItem item)
        {
            if (item == null) return "";
            string cached;
            if (_wallpaperHexCache.TryGetValue(item.Id, out cached)) return cached;
            string path = !string.IsNullOrEmpty(item.PreviewPath) ? item.PreviewPath
                : (item.Kind == WallpaperKind.Image ? item.MediaPath : null);
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return "";
            try
            {
                System.Windows.Media.Imaging.BitmapImage bmp = new System.Windows.Media.Imaging.BitmapImage();
                bmp.BeginInit();
                bmp.CacheOption = System.Windows.Media.Imaging.BitmapCacheOption.OnLoad;
                bmp.CreateOptions = System.Windows.Media.Imaging.BitmapCreateOptions.IgnoreImageCache;
                bmp.DecodePixelWidth = 16;
                bmp.UriSource = new Uri(path, UriKind.Absolute);
                bmp.EndInit();
                bmp.Freeze();

                System.Windows.Media.Imaging.FormatConvertedBitmap converted =
                    new System.Windows.Media.Imaging.FormatConvertedBitmap(
                        bmp, System.Windows.Media.PixelFormats.Bgra32, null, 0);
                int w = converted.PixelWidth;
                int h = converted.PixelHeight;
                if (w <= 0 || h <= 0) return "";
                int stride = w * 4;
                byte[] pixels = new byte[stride * h];
                converted.CopyPixels(pixels, stride, 0);

                long sumR = 0, sumG = 0, sumB = 0;
                int count = 0;
                for (int i = 0; i < pixels.Length; i += 4)
                {
                    if (pixels[i + 3] < 32) continue;
                    byte b = pixels[i];
                    byte g = pixels[i + 1];
                    byte r = pixels[i + 2];
                    int max = Math.Max(r, Math.Max(g, b));
                    int min = Math.Min(r, Math.Min(g, b));
                    int weight = (max - min) > 24 ? 3 : 1;
                    sumR += r * weight;
                    sumG += g * weight;
                    sumB += b * weight;
                    count += weight;
                }
                if (count == 0) return "";
                string hex = string.Format(CultureInfo.InvariantCulture, "#{0:x2}{1:x2}{2:x2}",
                    (int)(sumR / count), (int)(sumG / count), (int)(sumB / count));
                _wallpaperHexCache[item.Id] = hex;
                return hex;
            }
            catch (Exception ex)
            {
                Log.Write("taskbar: sample wallpaper hex failed: " + ex.Message);
                return "";
            }
        }

        /// <summary>
        /// 桌面歌词的总开关。歌词层是建页面时注入的，没有中途往里塞的路，所以改了就重建表面；
        /// ini 里存 `lyrics`，下次启动还是这个样子。
        /// </summary>
        public void SetLyrics(bool on)
        {
            if (LyricsEnabled == on) return;
            LyricsEnabled = on;
            Config.Set("lyrics", on);
            Config.Save();
            Log.Write("lyric: desktop lyrics " + (on ? "on" : "off") + " (panel)");
            if (!LyricInjectOnDemand || ShouldInjectDesktopLyrics() != _desktopLyricsInjected)
                ApplyAll();
            Changed();
            RaiseStatus();
        }

        /// <summary>
        /// Which renderer the lyric layer uses: "" means the built-in one, anything else a script
        /// file (relative = next to the exe). Every surface is rebuilt, so the page gets the new
        /// renderer injected right away instead of on the next wallpaper change.
        /// </summary>
        public void SetLyricLayer(string path)
        {
            string value = (path ?? "").Trim();
            _appliedLayer = NormalizeLayer(value);
            Config.Set("lyric_layer", value);
            Config.Save();
            Log.Write("lyric: renderer -> " + (value.Length == 0 ? "built-in" : value));
            if (ShouldInjectDesktopLyrics()) ApplyAll();
            else RefreshOverlay();
            Changed();
            RaiseStatus();
        }

        /// <summary>
        /// 换渲染器（M17）：只在"真的不一样"时重建页面。桌面歌词关着时只写 ini —— 页面根本没
        /// 注入歌词层，重建没有意义，下次打开歌词时自然会用上新的那份。
        /// </summary>
        public void SelectLyricLayer(string path, string why)
        {
            if (_layerPinned)
            {
                if (!string.IsNullOrEmpty(path) && NormalizeLayer(path) != _appliedLayer)
                    Log.Write("lyric: layer pinned by --lyric-layer, not switching to \"" + path
                              + "\" (" + (why ?? "") + ")");
                return;
            }

            string value = NormalizeLayer(path);
            if (value == _appliedLayer)
            {
                Log.Write("lyric: layer kept " + (value.Length == 0 ? "built-in" : value)
                          + " (" + (why ?? "") + ")");
                return;
            }

            _appliedLayer = value;
            Config.Set("lyric_layer", value);
            Config.Save();
            string label = value.Length == 0 ? "built-in" : value;
            if (!ShouldInjectDesktopLyrics())
            {
                // 不写 "renderer ->"：那行表示"页面重建过"，关掉桌面歌词时什么都没重建。
                Log.Write("lyric: renderer saved -> " + label + " (" + (why ?? "")
                          + ", desktop lyrics inactive, nothing is rebuilt)");
                // The topmost layer is independent of the desktop lyrics switch: it still
                // has to follow the song's renderer even when no page is rebuilt (M30).
                RefreshOverlay();
                return;
            }
            Log.Write("lyric: renderer -> " + label + " (" + (why ?? "") + ")");
            ApplyAll();
            Changed();
            RaiseStatus();
        }

        /// <summary>库里存相对路径（lyric\x.js）；绝对路径在程序目录下面也认，比较前归一化。</summary>
        public static string NormalizeLayer(string path)
        {
            if (string.IsNullOrEmpty(path)) return "";
            string value = path.Trim().Replace('/', '\\');
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
                if (Path.IsPathRooted(value) && value.StartsWith(baseDir + "\\", StringComparison.OrdinalIgnoreCase))
                    value = value.Substring(baseDir.Length + 1);
            }
            catch (Exception) { }
            return value;
        }

        public void SavePlaylist(bool enabled, bool shuffle, int intervalSeconds, List<string> ids)
        {
            _playlist.Set(ids, enabled, shuffle, intervalSeconds);
            _playlist.Save(Config);
            _lastSwitch = DateTime.UtcNow;
            Changed();
        }

        // ---------------------------------------------------------------- housekeeping

        private void Housekeeping()
        {
            if (Options.Preview) return;

            if (!Options.TestSurface)
            {
                if (_host == IntPtr.Zero || !Native.IsWindow(_host)
                    || DesktopHost.Progman != _progman || _progman == IntPtr.Zero)
                {
                    Log.Write("housekeeping: desktop host changed, re-attaching");
                    Rebuild();
                    return;
                }

                if (SurfaceHealthCheck && !_suspended && _surfaces.Count > 0)
                {
                    string healthReason;
                    if (!CheckDesktopSurfaceHealth(out healthReason))
                    {
                        if ((DateTime.UtcNow - _lastHealthRebuild).TotalSeconds >= 3)
                        {
                            _lastHealthRebuild = DateTime.UtcNow;
                            Log.Write("housekeeping: desktop surface unhealthy (" + healthReason + "), re-attaching");
                            Rebuild();
                            return;
                        }
                    }
                }

                if (_surfaces.Count == 0)
                {
                    if ((DateTime.UtcNow - _lastAttempt).TotalSeconds < 5) return;
                    _attempts++;
                    Log.Write("housekeeping: no surface, retry #" + _attempts);
                    Rebuild();
                    return;
                }
            }

            Evaluate();
            RotateIfDue();
            if (DesktopShelf != null && DesktopShelf.Enabled) DesktopShelf.RebindOwners();
            if (DynamicIsland != null && DynamicIsland.Enabled) DynamicIsland.RefreshClock();
            if (DesktopWidgets != null && DesktopWidgets.Enabled) DesktopWidgets.RebindOwners();
        }

        private void RotateIfDue()
        {
            if (VideoCastActive) return;
            if (!_playlist.Enabled || UserPaused) return;
            if (_playlist.IntervalSeconds <= 0) return;
            if ((DateTime.UtcNow - _lastSwitch).TotalSeconds < _playlist.IntervalSeconds) return;
            _lastSwitch = DateTime.UtcNow;
            WallpaperItem next = _playlist.Next(Find(CurrentId), Items);
            if (next == null) return;
            Log.Write("playlist: rotating to " + next.Title);
            Apply(next.Id, false);
        }

        public string SuspendReason = "none";

        private void SyncCursorTimer()
        {
            bool needed = false;
            if (!_suspended)
            {
                foreach (Surface surface in _surfaces)
                {
                    if (!surface.Suspended && surface.WantsParallax) { needed = true; break; }
                }
            }
            if (needed && !_cursor.IsEnabled)
            {
                _cursor.Start();
                Log.Write("cursor: timer started");
            }
            else if (!needed && _cursor.IsEnabled)
            {
                _cursor.Stop();
                Log.Write("cursor: timer stopped (no parallax consumer)");
            }
        }

        private string BatteryPauseReason()
        {
            if (BatteryMode == "off") return null;
            bool onBattery = false;
            bool saverOn = false;
            string sim = Options.SimulatePower;
            if (!string.IsNullOrEmpty(sim))
            {
                string mode = sim.Trim().ToLowerInvariant();
                if (mode == "saver") { onBattery = true; saverOn = true; }
                else if (mode == "battery") { onBattery = true; saverOn = false; }
                else if (mode == "ac") { onBattery = false; saverOn = false; }
            }
            else
            {
                SYSTEM_POWER_STATUS ps;
                if (Native.TryGetPowerStatus(out ps))
                {
                    onBattery = ps.ACLineStatus == 0;
                    saverOn = (ps.SystemStatusFlag & 1) != 0;
                }
            }
            if (saverOn) return "省电模式";
            if (BatteryMode == "battery" && onBattery) return "电池供电";
            return null;
        }

        private static string NotifyStateName(int state)
        {
            switch (state)
            {
                case 1: return "QUNS_NOT_PRESENT";
                case 2: return "QUNS_BUSY";
                case 3: return "QUNS_RUNNING_D3D_FULL_SCREEN";
                case 4: return "QUNS_PRESENTATION_MODE";
                case 5: return "QUNS_ACCEPTS_NOTIFICATIONS";
                case 6: return "QUNS_QUIET_TIME";
                case 7: return "QUNS_APP";
                default: return "UNKNOWN";
            }
        }

        private void Evaluate()
        {
            if (Options.Preview) return;

            bool globalSuspend = UserPaused;
            string globalReason = UserPaused ? "user" : "none";
            int state = Native.NotificationState();

            if (!globalSuspend)
            {
                if (state == Native.QUNS_RUNNING_D3D_FULL_SCREEN && PauseOnFullscreen)
                {
                    globalSuspend = true;
                    globalReason = "全屏程序";
                }
                else if (state == Native.QUNS_NOT_PRESENT)
                {
                    globalSuspend = true;
                    globalReason = "锁屏";
                }
                else
                {
                    string powerReason = BatteryPauseReason();
                    if (powerReason != null)
                    {
                        globalSuspend = true;
                        globalReason = powerReason;
                    }
                }
            }

            RECT coverFrame = new RECT();
            bool hasCover = !globalSuspend && VideoLinkPolicy.ShouldApplyMaximizedCover(VideoCastActive, PauseOnMaximized) && GetMaximizedCoverFrame(out coverFrame);

            bool oldSuspended = _suspended;
            bool anySurfaceChanged = false;
            int suspendedCount = 0;
            foreach (Surface surface in _surfaces)
            {
                bool wantSuspend = globalSuspend || (hasCover && surface.Monitor != null && IsScreenCovered(surface.Monitor, coverFrame));
                string wantReason = globalSuspend ? globalReason : "被窗口遮住";
                if (wantSuspend)
                {
                    if (!surface.Suspended)
                    {
                        surface.Suspend(wantReason);
                        anySurfaceChanged = true;
                    }
                    suspendedCount++;
                }
                else
                {
                    if (surface.Suspended)
                    {
                        string prevReason = surface.SuspendReason;
                        surface.Resume("evaluate:" + (string.IsNullOrEmpty(prevReason) ? "none" : prevReason));
                        anySurfaceChanged = true;
                    }
                }
            }

            if (!_evalLogged || globalSuspend != _lastGlobalSuspend || globalReason != _lastGlobalReason
                || state != _lastNotifyState || anySurfaceChanged)
            {
                _evalLogged = true;
                _lastGlobalSuspend = globalSuspend;
                _lastGlobalReason = globalReason;
                _lastNotifyState = state;
                Log.Write("evaluate: globalSuspend=" + globalSuspend
                          + " source=" + globalReason
                          + " notifyState=" + state + "(" + NotifyStateName(state) + ")"
                          + " userPaused=" + UserPaused
                          + " hasCover=" + hasCover
                          + " surfaces=" + suspendedCount + "/" + _surfaces.Count);
            }

            // Music ignores a fullscreen game (that is the whole point of a music wallpaper) and
            // follows the lock screen only.
            if (Music.PausesOnLock && state == Native.QUNS_NOT_PRESENT) Music.Suspend();
            else Music.Unsuspend();
            if (Taskbar != null) Taskbar.SetLocked(state == Native.QUNS_NOT_PRESENT);
            if (DesktopShelf != null)
                DesktopShelf.OnFullscreenOrLock(state == Native.QUNS_NOT_PRESENT || state == Native.QUNS_RUNNING_D3D_FULL_SCREEN);
            if (DynamicIsland != null)
            {
                DynamicIsland.OnScreenLock(state == Native.QUNS_NOT_PRESENT);
                DynamicIsland.OnFullscreenOrLock(state == Native.QUNS_NOT_PRESENT || state == Native.QUNS_RUNNING_D3D_FULL_SCREEN);
            }
            if (DesktopWidgets != null)
                DesktopWidgets.OnFullscreenOrLock(state == Native.QUNS_NOT_PRESENT || state == Native.QUNS_RUNNING_D3D_FULL_SCREEN);
            if (DesktopPet != null)
                DesktopPet.OnFullscreenOrLock(state == Native.QUNS_NOT_PRESENT || state == Native.QUNS_RUNNING_D3D_FULL_SCREEN);
            if (Rhythm != null)
                Rhythm.OnFullscreenOrLock(state == Native.QUNS_NOT_PRESENT || state == Native.QUNS_RUNNING_D3D_FULL_SCREEN);

            bool nextSuspended = globalSuspend || (_surfaces.Count > 0 && suspendedCount == _surfaces.Count);
            string nextReason = globalSuspend ? globalReason : (nextSuspended ? "被窗口遮住" : "none");

            if (nextSuspended != oldSuspended || (nextSuspended && nextReason != SuspendReason))
            {
                _suspended = nextSuspended;
                SuspendReason = nextReason;
                Log.Write(nextSuspended ? "render off -> " + nextReason : "render on");
                // The overlay yields to the same fullscreen / lock-screen conditions.
                RefreshOverlay();
                RaiseStatus();
            }
            else if (anySurfaceChanged)
            {
                RaiseStatus();
            }

            if (anySurfaceChanged || nextSuspended != oldSuspended) SyncCursorTimer();
            SyncWallpaperAudio("evaluate");
        }

        /// <summary>
        /// Foreground window frame that can cover a monitor completely. Only maximized windows
        /// count: raw rectangle coverage alone produced false positives from the shell's
        /// invisible XAML islands.
        /// </summary>
        private bool GetMaximizedCoverFrame(out RECT frame)
        {
            frame = new RECT();
            IntPtr fg = Native.GetForegroundWindow();
            if (fg == IntPtr.Zero || fg == _host || fg == _progman) return false;
            if (!Native.IsWindowVisible(fg)) return false;
            if (Native.IsIconic(fg)) return false;
            if (!Native.IsZoomed(fg)) return false;

            string cls = Native.ClassOf(fg);
            if (cls == "WorkerW" || cls == "Progman" || cls == "Shell_TrayWnd") return false;

            uint pid;
            Native.GetWindowThreadProcessId(fg, out pid);
            if (pid == (uint)System.Diagnostics.Process.GetCurrentProcess().Id) return false;

            frame = Native.VisibleFrame(fg);
            return (long)frame.Width * frame.Height > 0;
        }

        private static bool IsScreenCovered(WF.Screen screen, RECT frame)
        {
            Rectangle b = screen.Bounds;
            int left = Math.Max(frame.Left, b.Left);
            int top = Math.Max(frame.Top, b.Top);
            int right = Math.Min(frame.Right, b.Right);
            int bottom = Math.Min(frame.Bottom, b.Bottom);
            if (right <= left || bottom <= top) return false;
            double covered = (double)(right - left) * (bottom - top) / ((double)b.Width * b.Height);
            return covered >= 0.92;
        }

        private void TrackCursor()
        {
            if (_suspended || _surfaces.Count == 0) return;
            POINT p;
            if (!Native.GetCursorPos(out p)) return;
            if (p.X == _lastCursor.X && p.Y == _lastCursor.Y) return;
            _lastCursor = p;

            Point point = new Point(p.X, p.Y);
            WF.Screen screen = WF.Screen.FromPoint(point);
            foreach (Surface surface in _surfaces)
            {
                if (surface.Monitor == null || surface.Monitor.DeviceName != screen.DeviceName) continue;
                Rectangle b = screen.Bounds;
                double nx = (p.X - (b.X + b.Width / 2.0)) / (b.Width / 2.0);
                double ny = (p.Y - (b.Y + b.Height / 2.0)) / (b.Height / 2.0);
                if (nx > 1) nx = 1; else if (nx < -1) nx = -1;
                if (ny > 1) ny = 1; else if (ny < -1) ny = -1;
                surface.SetParallax(nx, ny);
            }
        }

        // ---------------------------------------------------------------- diagnostics

        public string RenderState
        {
            get
            {
                if (VideoCastActive)
                {
                    if (UserPaused) return "影视投放已暂停";
                    if (_suspended) return "影视投放暂停 · " + SuspendReason;
                    return "影视投放中";
                }
                if (UserPaused) return "已暂停";
                if (_suspended) return "暂停中 · " + SuspendReason;
                return "运行中";
            }
        }

        public void Snapshot(string path)
        {
            if (_surfaces.Count == 0)
            {
                Log.Write("snapshot: no surface to capture");
                return;
            }
            for (int i = 0; i < _surfaces.Count; i++)
            {
                string target = i == 0 ? path : path.Replace(".png", "-" + i + ".png");
                _surfaces[i].SaveSnapshot(target);
            }
        }

        public void RaiseStatus()
        {
            if (StatusChanged != null) StatusChanged();
        }

        public void RaiseChanged()
        {
            if (Changed != null) Changed();
        }

        public void SetCoreLazy(bool lazy)
        {
            if (CoreLazy == lazy) return;
            CoreLazy = lazy;
            Config.Set("core_lazy", lazy);
            Config.Save();
            Log.Write("engine: perf core_lazy=" + (lazy ? "1" : "0"));
            if (!lazy) EnsureCoreStarted("setting");
            Changed();
        }

        public void EnsureCoreStarted(string reason)
        {
            if (_disposed || Core == null) return;
            Core.EnsureStarted(reason);
        }

        public void SyncReaderBridgeForCore()
        {
            if (_disposed || Core == null) return;
            if (Core.LazyStandby) return;
            lock (_readerBridgeGate)
            {
                if (_disposed || Core == null) return;
                if (Core.ReaderEnabled || Core.VideoEnabled)
                {
                    if (ReaderBridge == null)
                    {
                        ReaderBridge = new ReaderWebViewBridge(_dispatcher);
                        ReaderBridge.Start();
                    }
                    Core.WebViewFetchUrl = ReaderBridge.EndpointUrl;
                    Core.WebViewFetchToken = ReaderBridge.Token;
                }
                else
                {
                    Core.WebViewFetchUrl = "";
                    Core.WebViewFetchToken = "";
                    if (ReaderBridge != null)
                    {
                        ReaderBridge.Dispose();
                        ReaderBridge = null;
                    }
                }
            }
        }

        public void Dispose()
        {
            _disposed = true;
            VideoCastActive = false;
            _videoCastSpec = null;
            _videoCastSource = null;
            lock (_videoThumbGate)
            {
                _videoThumbQueue.Clear();
                _videoThumbQueued.Clear();
            }
            _housekeeping.Stop();
            _cursor.Stop();
            _thumbs.Stop();
            if (_watcher != null) _watcher.Dispose();
            if (Taskbar != null) Taskbar.Dispose();
            if (DesktopShelf != null) DesktopShelf.Dispose();
            if (DynamicIsland != null) DynamicIsland.Dispose();
            if (DesktopWidgets != null) DesktopWidgets.Dispose();
            if (DesktopPet != null) DesktopPet.Dispose();
            if (LyricTapper != null) LyricTapper.Dispose();
            if (Rhythm != null) Rhythm.Dispose();
            if (DesktopIcons != null) DesktopIcons.Dispose();
            if (Audio != null) Audio.Dispose();
            if (Core != null) Core.Dispose();
            lock (_readerBridgeGate)
            {
                if (ReaderBridge != null)
                {
                    ReaderBridge.Dispose();
                    ReaderBridge = null;
                }
            }
            if (Music != null) Music.Dispose();
            // 退出前先把歌词画布清空：注入式歌词是画在壁纸页面上的，进程一走没人重绘，
            // 最后一帧就留在桌面上（"残影"）。仅在确有歌词层时推一份空文档 + 给一帧时间。
            if (_desktopLyricsInjected || _overlay != null)
            {
                try
                {
                    ApplyLyricDoc(EmptyLyric());
                    System.Threading.Thread.Sleep(160);
                }
                catch (Exception ex) { Log.Write("engine: clear lyrics before exit failed: " + ex.Message); }
            }
            if (_overlay != null)
            {
                _overlay.Dispose();
                _overlay = null;
            }
            CloseSurfaces();
            if (_host != IntPtr.Zero)
            {
                Native.RedrawWindow(_host, IntPtr.Zero, IntPtr.Zero,
                    Native.RDW_INVALIDATE | Native.RDW_ALLCHILDREN | Native.RDW_UPDATENOW);
            }
        }
    }

    internal sealed class WallpaperPlayback
    {
        public double Speed = 1.0;
        public bool AudioOn = false;
        public int Volume = 50;
    }
}
