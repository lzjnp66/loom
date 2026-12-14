using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// §3.4B Top Glass Dynamic Island & Temporary File Stash manager.
    /// Zero overhead when disabled (zero windows, zero WinEvent hooks, zero timers).
    /// </summary>
    internal sealed class DynamicIsland : IDisposable
    {
        private readonly Dispatcher _dispatcher;
        private readonly string _storePath;
        private readonly List<IntPtr> _hooks = new List<IntPtr>();
        private readonly double[] _barsBuf = new double[4];

        private IslandStoreState _storeState;
        private List<string> _stash;
        private List<string> _quickApps;
        private bool _quickAppsCustomized;
        private List<string> _autoQuickItems = new List<string>();
        private DynamicIslandWindow _window;
        private Native.WinEventDelegate _winEventDelegate;
        private DispatcherTimer _evalDebounce;

        private IslandMusicSnapshot _music = new IslandMusicSnapshot();
        private IslandVideoSnapshot _video = new IslandVideoSnapshot();
        private IslandReaderSnapshot _reader = new IslandReaderSnapshot();
        private IslandRhythmSnapshot _rhythm = new IslandRhythmSnapshot();
        private List<IslandQuickGroup> _groups = new List<IslandQuickGroup>();
        private IslandNotificationMonitor _notifyMonitor;
        private IslandNotification _activeNotification;
        private string _moodHex = "";
        private string _wallpaperHex = "";
        private bool _desktopIconsVisible = true;
        private bool _fullscreenOrLocked;
        private bool _screenLocked;
        private bool _primaryMaximized;
        private bool _borderlessFullscreen;
        private bool _expandedRequested;
        private bool _disposed;

        private DateTime _lastTickUtc = DateTime.MinValue;
        private string _lastClockText = "";
        private bool _lastBarsActive;

        public event Action Changed;
        public event Action<string, string> Notice;
        public event Action<string> RequestOpenPanel;
        public event Action RequestPlayPause;
        public event Action RequestPrevTrack;
        public event Action RequestNextTrack;
        public event Action RequestVideoPlayPause;
        public event Action RequestVideoPrevEpisode;
        public event Action RequestVideoNextEpisode;
        public event Action RequestVideoToggleDanmaku;
        public event Action RequestVideoExitCast;
        public event Action<double> RequestVideoSeek;
        public event Action RequestReaderPrevLine;
        public event Action RequestReaderNextLine;
        public event Action RequestReaderTtsToggle;
        public event Action RequestReaderTtsPrev;
        public event Action RequestReaderTtsNext;
        public event Action RequestReaderTtsSleepCycle;
        public event Action RequestRhythmToggle;
        public event Action RequestToggleDesktopIcons;
        public event Action<string> RequestOpenShelfGroup;
        public event Action<Rect> RequestOpenShelfHub;
        public event Action RequestAddQuickApps;

        public DynamicIsland(Dispatcher dispatcher, string storePath)
        {
            _dispatcher = dispatcher;
            _storePath = storePath;
            _storeState = DynamicIslandStore.LoadState(storePath);
            _stash = _storeState.Stash;
            _quickApps = _storeState.QuickApps;
            _quickAppsCustomized = _storeState.QuickAppsCustomized;
            Opacity = 78;
            MoodAccent = true;
            AutoSliver = true;
            HoverExpand = true;
            Motion = true;
            NotifyEnabled = false;
            NotifyPrivacy = true;
            NotifyScope = "chat";
            NotifyInFullscreen = true;
        }

        public bool Enabled { get; private set; }
        public bool MoodAccent { get; private set; }
        public int Opacity { get; private set; }
        public bool AutoSliver { get; private set; }
        public bool HoverExpand { get; private set; }
        public bool Motion { get; private set; }
        public bool NotifyEnabled { get; private set; }
        public bool NotifyPrivacy { get; private set; }
        public string NotifyScope { get; private set; }
        public bool NotifyInFullscreen { get; private set; }
        public bool ReaderLineEnabled { get { return _reader.Enabled; } }
        public bool ReaderBossHidden { get { return _reader.BossHidden; } }

        public IslandVisualMode CurrentMode
        {
            get
            {
                bool peek = _window != null && _window.NotifyPeekActive;
                return DynamicIslandPolicy.ComputeEffectiveModeWithAlert(
                    Enabled,
                    _fullscreenOrLocked || _borderlessFullscreen,
                    _screenLocked,
                    AutoSliver,
                    _primaryMaximized,
                    _expandedRequested,
                    peek,
                    NotifyInFullscreen);
            }
        }

        public void Configure(bool enabled, bool moodAccent, int opacity, bool autoSliver, bool hoverExpand)
        {
            Configure(enabled, moodAccent, opacity, autoSliver, hoverExpand, NotifyEnabled, NotifyPrivacy, NotifyScope, NotifyInFullscreen);
        }

        public void Configure(
            bool enabled,
            bool moodAccent,
            int opacity,
            bool autoSliver,
            bool hoverExpand,
            bool notifyEnabled,
            bool notifyPrivacy,
            string notifyScope)
        {
            Configure(enabled, moodAccent, opacity, autoSliver, hoverExpand, notifyEnabled, notifyPrivacy, notifyScope, NotifyInFullscreen);
        }

        public void Configure(
            bool enabled,
            bool moodAccent,
            int opacity,
            bool autoSliver,
            bool hoverExpand,
            bool notifyEnabled,
            bool notifyPrivacy,
            string notifyScope,
            bool notifyInFullscreen)
        {
            Enabled = enabled;
            MoodAccent = moodAccent;
            Opacity = DynamicIslandPolicy.ClampOpacity(opacity);
            AutoSliver = autoSliver;
            HoverExpand = hoverExpand;
            NotifyEnabled = notifyEnabled;
            NotifyPrivacy = notifyPrivacy;
            NotifyScope = IslandNotifyPolicy.NormalizeScope(notifyScope);
            NotifyInFullscreen = notifyInFullscreen;

            if (!Enabled || _disposed)
            {
                DestroyRuntime();
                return;
            }
            EnsureRuntime();
            if (_window != null) _window.SetAllowNotifyInFullscreen(NotifyInFullscreen);
            SyncNotificationMonitor();
            EvaluatePrimaryWindowState();
            SyncWindowAll();
        }

        public void SetEnabled(bool enabled)
        {
            if (Enabled == enabled) return;
            Enabled = enabled;
            if (!Enabled)
            {
                DestroyRuntime();
                Log.Write("island: disabled (zero windows/hooks)");
            }
            else
            {
                EnsureRuntime();
                SyncNotificationMonitor();
                EvaluatePrimaryWindowState();
                SyncWindowAll();
                Log.Write("island: enabled stash=" + _stash.Count);
            }
            RaiseChanged();
        }

        public void SetMoodAccent(bool moodAccent)
        {
            if (MoodAccent == moodAccent) return;
            MoodAccent = moodAccent;
            if (Enabled && _window != null) _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);
            RaiseChanged();
        }

        public void SetOpacity(int opacity)
        {
            int clamped = DynamicIslandPolicy.ClampOpacity(opacity);
            if (Opacity == clamped) return;
            Opacity = clamped;
            if (Enabled && _window != null) _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);
            RaiseChanged();
        }

        public void SetAutoSliver(bool autoSliver)
        {
            if (AutoSliver == autoSliver) return;
            AutoSliver = autoSliver;
            if (Enabled)
            {
                EvaluatePrimaryWindowState();
                SyncMode();
            }
            RaiseChanged();
        }

        public void SetHoverExpand(bool hoverExpand)
        {
            if (HoverExpand == hoverExpand) return;
            HoverExpand = hoverExpand;
            if (Enabled && _window != null) _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);
            RaiseChanged();
        }

        public void SetMotion(bool motion)
        {
            if (Motion == motion) return;
            Motion = motion;
            if (Enabled && _window != null) _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);
        }

        public void SetNotifyEnabled(bool on)
        {
            if (NotifyEnabled == on) return;
            NotifyEnabled = on;
            if (Enabled && !_disposed) SyncNotificationMonitor();
            RaiseChanged();
        }

        public void SetNotifyPrivacy(bool on)
        {
            if (NotifyPrivacy == on) return;
            NotifyPrivacy = on;
            if (Enabled && _window != null && _activeNotification != null)
            {
                _window.ShowNotification(_activeNotification, NotifyPrivacy);
            }
            RaiseChanged();
        }

        public void SetNotifyScope(string scope)
        {
            string norm = IslandNotifyPolicy.NormalizeScope(scope);
            if (string.Equals(NotifyScope, norm, StringComparison.Ordinal)) return;
            NotifyScope = norm;
            if (_notifyMonitor != null) _notifyMonitor.Scope = norm;
            RaiseChanged();
        }

        public void SetNotifyInFullscreen(bool on)
        {
            if (NotifyInFullscreen == on) return;
            NotifyInFullscreen = on;
            if (_window != null) _window.SetAllowNotifyInFullscreen(on);
            if (Enabled) SyncMode();
            RaiseChanged();
        }

        public void SetMoodColor(string hex)
        {
            _moodHex = hex ?? "";
            if (Enabled && MoodAccent && _window != null)
                _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);
        }

        public void SetWallpaperColor(string hex)
        {
            _wallpaperHex = hex ?? "";
            if (Enabled && MoodAccent && _window != null)
                _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);
        }

        public void SetFallbackCoverPath(string path)
        {
            _music.FallbackCoverPath = path ?? "";
            if (Enabled && _window != null) _window.UpdateMusic(_music);
        }

        public void SetMusicSnapshot(string title, string subtitle, string coverUrl, bool playing, bool hasTrack,
            double positionMs, double durationMs)
        {
            _music.Title = title ?? "";
            _music.Subtitle = subtitle ?? "";
            _music.CoverUrl = coverUrl ?? "";
            _music.Playing = playing;
            _music.HasTrack = hasTrack;
            _music.PositionMs = positionMs;
            _music.DurationMs = durationMs;
            if (Enabled && _window != null) _window.UpdateMusic(_music);
        }

        public void SetVideoSnapshot(IslandVideoSnapshot video)
        {
            _video = video ?? new IslandVideoSnapshot();
            if (Enabled && _window != null) _window.UpdateVideo(_video);
        }

        public void SetReaderLineEnabled(bool enabled)
        {
            _reader.Enabled = enabled;
            if (Enabled && _window != null) _window.UpdateReader(_reader);
        }

        public void SetReaderBossHidden(bool hidden)
        {
            _reader.BossHidden = hidden;
            if (Enabled && _window != null) _window.UpdateReader(_reader);
        }

        public void SetReaderSnapshot(IslandReaderSnapshot reader)
        {
            bool keepEnabled = _reader != null ? _reader.Enabled : true;
            bool keepBoss = _reader != null && _reader.BossHidden;
            _reader = reader ?? new IslandReaderSnapshot();
            _reader.Enabled = keepEnabled;
            _reader.BossHidden = keepBoss;
            if (Enabled && _window != null) _window.UpdateReader(_reader);
        }

        public void SetRhythmSnapshot(IslandRhythmSnapshot rhythm)
        {
            _rhythm = rhythm ?? new IslandRhythmSnapshot();
            if (Enabled && _window != null) _window.UpdateRhythm(_rhythm);
        }

        public void OnVideoProgress(double positionMs, double durationMs, bool playing)
        {
            if (_video == null || !_video.Active) return;
            _video.PositionMs = positionMs;
            _video.DurationMs = durationMs;
            _video.Playing = playing;
            if (!Enabled || _disposed || _window == null) return;
            if (CurrentMode == IslandVisualMode.Hidden) return;
            if (!playing)
            {
                if (_lastBarsActive)
                {
                    _lastBarsActive = false;
                    for (int i = 0; i < 4; i++) _barsBuf[i] = 0.22;
                    _window.UpdateProgressAndBars(positionMs, durationMs, _barsBuf, false);
                }
                else
                {
                    _window.UpdateProgressAndBars(positionMs, durationMs, _barsBuf, false);
                }
                return;
            }
            _lastBarsActive = true;
            double t = positionMs * 0.004;
            for (int i = 0; i < 4; i++)
            {
                double wave = 0.30 + 0.22 * Math.Sin(t + i * 1.1);
                if (wave < 0.18) wave = 0.18;
                if (wave > 0.80) wave = 0.80;
                _barsBuf[i] = wave;
            }
            _window.UpdateProgressAndBars(positionMs, durationMs, _barsBuf, true);
        }

        public void SetDesktopIconsVisible(bool visible)
        {
            _desktopIconsVisible = visible;
            if (Enabled && _window != null) _window.UpdateDesktopIconsVisible(visible);
        }

        public void SetShelfGroups(List<IslandQuickGroup> groups)
        {
            _groups = groups ?? new List<IslandQuickGroup>();
            if (Enabled && _window != null) _window.UpdateQuickGroups(_groups);
        }

        public void SetQuickItems(List<string> items)
        {
            _autoQuickItems = items ?? new List<string>();
            if (!_quickAppsCustomized && Enabled && _window != null)
            {
                _window.UpdateQuickItems(_autoQuickItems);
            }
        }

        private List<string> EffectiveQuickItems()
        {
            return _quickAppsCustomized ? _quickApps : _autoQuickItems;
        }

        private void EnsureQuickAppsMaterialized()
        {
            if (_quickAppsCustomized) return;
            _quickApps.Clear();
            List<string> dummy;
            DynamicIslandStore.AddQuickApps(_quickApps, _autoQuickItems, out dummy);
            _quickAppsCustomized = true;
            _storeState.QuickAppsCustomized = true;
        }

        public bool AddQuickApps(string[] paths, out int added, out string message)
        {
            added = 0;
            if (paths == null || paths.Length == 0)
            {
                message = "没有可添加的常用应用";
                return false;
            }
            EnsureQuickAppsMaterialized();
            List<string> addedPaths;
            added = DynamicIslandStore.AddQuickApps(_quickApps, paths, out addedPaths);
            if (added > 0)
            {
                SaveStore();
                if (Enabled && _window != null) _window.UpdateQuickItems(EffectiveQuickItems());
                message = "已添加 " + added + " 项到常用应用（纯路径引用）";
                Log.Write("island: quickApps added=" + added + " total=" + _quickApps.Count);
                RaiseChanged();
                return true;
            }
            message = "所选项目已在常用应用中或已达上限（" + DynamicIslandStore.MaxQuickApps + " 项）";
            return false;
        }

        public bool RemoveQuickApp(string path, out string message)
        {
            EnsureQuickAppsMaterialized();
            if (DynamicIslandStore.RemoveQuickApp(_quickApps, path))
            {
                SaveStore();
                if (Enabled && _window != null) _window.UpdateQuickItems(EffectiveQuickItems());
                message = "已从常用应用移出（原文件未删除）";
                RaiseChanged();
                return true;
            }
            message = "常用应用中未找到该项目";
            return false;
        }

        public bool MoveQuickApp(string path, int delta, out string message)
        {
            EnsureQuickAppsMaterialized();
            if (DynamicIslandStore.MoveQuickApp(_quickApps, path, delta))
            {
                SaveStore();
                if (Enabled && _window != null) _window.UpdateQuickItems(EffectiveQuickItems());
                message = "已调整常用应用顺序";
                RaiseChanged();
                return true;
            }
            message = delta < 0 ? "已在最前位置" : "已在最后位置";
            return false;
        }

        public bool ResetQuickApps(out string message)
        {
            _quickAppsCustomized = false;
            _storeState.QuickAppsCustomized = false;
            _quickApps.Clear();
            SaveStore();
            if (Enabled && _window != null) _window.UpdateQuickItems(EffectiveQuickItems());
            message = "已恢复自动同步玻璃收纳里的常用应用";
            RaiseChanged();
            return true;
        }

        public bool TriggerTestNotification(out string message)
        {
            if (!Enabled || _window == null)
            {
                message = "请先开启「启用顶部玻璃灵动岛」再预览消息提醒";
                return false;
            }
            bool inFullscreen = _fullscreenOrLocked || _borderlessFullscreen;
            if (_screenLocked || (inFullscreen && !NotifyInFullscreen))
            {
                message = "当前处于锁屏或全屏禁止弹出状态，灵动岛已自动隐藏";
                return false;
            }

            IslandNotification sample = new IslandNotification();
            sample.Id = "test-" + Guid.NewGuid().ToString("N");
            sample.AppKey = "wechat";
            sample.AppName = "微信";
            sample.AccentHex = "#07C160";
            sample.Sender = "文件传输助手";
            sample.Preview = "测试提醒：收到一条新消息（隐私模式可隐藏正文）";
            sample.ProcessName = "WeChat";
            sample.ReceivedAtUtc = DateTime.UtcNow;
            sample.UnreadCount = 1;

            _activeNotification = sample;
            _window.ShowNotification(sample, NotifyPrivacy);
            if (!NotifyEnabled)
            {
                message = "已预览微信提醒样式（注意：上方「微信 / 聊天消息提醒」开关尚未开启，开启后才会接收真实消息）";
            }
            else
            {
                message = NotifyPrivacy
                    ? "已在灵动岛弹出微信提醒示例（当前隐私保护已开启，正文已隐藏）"
                    : "已在灵动岛弹出微信提醒示例";
            }
            RaiseChanged();
            return true;
        }

        public void OpenActiveNotification()
        {
            IslandNotification cur = _activeNotification;
            DismissNotification();
            if (cur == null) return;
            if (_notifyMonitor != null) _notifyMonitor.ActivateSource(cur);
        }

        public void DismissNotification()
        {
            _activeNotification = null;
            if (_notifyMonitor != null) _notifyMonitor.ResetUnread();
            if (_window != null) _window.ClearNotification();
            RaiseChanged();
        }

        public void OnFullscreenOrLock(bool active)
        {
            if (_fullscreenOrLocked == active) return;
            _fullscreenOrLocked = active;
            if (Enabled) SyncMode();
        }

        public void OnScreenLock(bool locked)
        {
            if (_screenLocked == locked) return;
            _screenLocked = locked;
            if (Enabled) SyncMode();
        }

        public void RefreshClock()
        {
            if (!Enabled || _disposed || _window == null) return;
            _window.SyncWorkArea(SystemParameters.WorkArea);

            DateTime now = DateTime.Now;
            string hhmm = now.ToString("HH:mm", CultureInfo.InvariantCulture);
            if (!string.Equals(hhmm, _lastClockText, StringComparison.Ordinal))
            {
                _lastClockText = hhmm;
                _window.UpdateClock(hhmm, now.ToString("MM/dd", CultureInfo.InvariantCulture));
            }

            if (EvaluatePrimaryWindowState()) SyncMode();
        }

        public void OnMusicTick(double positionMs, bool playing, double durationMs, Audio audio)
        {
            if (!Enabled || _disposed || _window == null) return;
            if (_video != null && _video.Active) return;
            if (CurrentMode == IslandVisualMode.Hidden) return;

            _music.PositionMs = positionMs;
            _music.DurationMs = durationMs;
            _music.Playing = playing;

            if (!playing)
            {
                if (_lastBarsActive)
                {
                    _lastBarsActive = false;
                    for (int i = 0; i < 4; i++) _barsBuf[i] = 0.22;
                    _window.UpdateProgressAndBars(positionMs, durationMs, _barsBuf, false);
                }
                return;
            }

            DateTime utcNow = DateTime.UtcNow;
            if ((utcNow - _lastTickUtc).TotalMilliseconds < 50.0) return;
            _lastTickUtc = utcNow;
            _lastBarsActive = true;

            bool gotAudio = audio != null && audio.TryGetBars(positionMs, _barsBuf);
            if (!gotAudio)
            {
                double t = positionMs * 0.0045;
                for (int i = 0; i < 4; i++)
                {
                    double wave = 0.34 + 0.28 * Math.Sin(t + i * 1.15) + 0.14 * Math.Cos(t * 1.7 + i * 0.7);
                    if (wave < 0.18) wave = 0.18;
                    if (wave > 0.88) wave = 0.88;
                    _barsBuf[i] = wave;
                }
            }
            _window.UpdateProgressAndBars(positionMs, durationMs, _barsBuf, true);
        }

        public bool ToggleExpandPreview(out string message)
        {
            if (!Enabled || _window == null)
            {
                message = "请先开启「启用顶部玻璃灵动岛」再预览展开大岛";
                return false;
            }
            if (_fullscreenOrLocked || _borderlessFullscreen)
            {
                message = "当前处于全屏或锁屏隐身状态，灵动岛已自动隐藏";
                return false;
            }
            if (_window.VisualMode == IslandVisualMode.Expanded)
            {
                _window.CollapseNow();
                message = "已收起顶部灵动岛";
            }
            else
            {
                _window.RequestExpand(true);
                message = "已展开顶部灵动岛（含音乐控制、快捷收纳与文件中转搁板）";
            }
            RaiseChanged();
            return true;
        }

        public bool AddStashFiles(string[] paths, out int added, out string message)
        {
            added = 0;
            if (paths == null || paths.Length == 0)
            {
                message = "没有可加入中转搁板的文件";
                return false;
            }
            List<string> addedPaths;
            added = DynamicIslandStore.MergePaths(_stash, paths, out addedPaths);
            if (added > 0)
            {
                SaveStore();
                if (Enabled && _window != null) _window.UpdateStash(_stash);
                message = "已暂存 " + added + " 项到中转搁板（纯路径引用，原文件未移动）";
                Log.Write("island: stash added=" + added + " total=" + _stash.Count);
                RaiseChanged();
                return true;
            }
            message = "所选项目已在中转搁板中";
            return false;
        }

        public bool RemoveStashFile(string path, out string message)
        {
            if (DynamicIslandStore.RemovePath(_stash, path))
            {
                SaveStore();
                if (Enabled && _window != null) _window.UpdateStash(_stash);
                message = "已移出中转搁板（原文件未删除）";
                RaiseChanged();
                return true;
            }
            message = "中转搁板未找到该项目";
            return false;
        }

        public bool ClearStash(out string message)
        {
            if (_stash.Count == 0)
            {
                message = "中转搁板已经是空的";
                return false;
            }
            int count = _stash.Count;
            _stash.Clear();
            SaveStore();
            if (Enabled && _window != null) _window.UpdateStash(_stash);
            message = "已清空中转搁板 " + count + " 项引用（磁盘原文件未动）";
            Log.Write("island: stash cleared count=" + count);
            RaiseChanged();
            return true;
        }

        public Dictionary<string, object> PanelPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["enabled"] = Enabled;
            d["moodAccent"] = MoodAccent;
            d["opacity"] = Opacity;
            d["autoSliver"] = AutoSliver;
            d["hoverExpand"] = HoverExpand;
            d["mode"] = DynamicIslandPolicy.ModeName(CurrentMode);
            d["notifyEnabled"] = NotifyEnabled;
            d["notifyPrivacy"] = NotifyPrivacy;
            d["notifyScope"] = NotifyScope;
            d["notifyInFullscreen"] = NotifyInFullscreen;
            d["hasNotification"] = _activeNotification != null;
            d["stashCount"] = _stash.Count;

            List<string> effQuick = EffectiveQuickItems();
            d["quickAppsCustomized"] = _quickAppsCustomized;
            d["quickAppsCount"] = effQuick.Count;
            List<object> quickList = new List<object>();
            foreach (string qp in effQuick)
            {
                bool qExists = File.Exists(qp) || Directory.Exists(qp);
                Dictionary<string, object> qItem = new Dictionary<string, object>();
                qItem["path"] = qp;
                qItem["name"] = ShelfTheme.ShortLabel(qp);
                qItem["isDir"] = Directory.Exists(qp);
                qItem["exists"] = qExists;
                quickList.Add(qItem);
            }
            d["quickApps"] = quickList.ToArray();

            List<object> list = new List<object>();
            foreach (string p in _stash)
            {
                bool exists = File.Exists(p) || Directory.Exists(p);
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["path"] = p;
                item["name"] = ShelfTheme.ShortLabel(p);
                item["isDir"] = Directory.Exists(p);
                item["exists"] = exists;
                list.Add(item);
            }
            d["stash"] = list.ToArray();
            return d;
        }

        private void EnsureRuntime()
        {
            if (_disposed) return;

            if (_evalDebounce == null)
            {
                _evalDebounce = new DispatcherTimer(DispatcherPriority.Background, _dispatcher);
                _evalDebounce.Interval = TimeSpan.FromMilliseconds(120);
                _evalDebounce.Tick += delegate
                {
                    _evalDebounce.Stop();
                    if (Enabled && !_disposed && EvaluatePrimaryWindowState()) SyncMode();
                };
            }

            if (_hooks.Count == 0)
            {
                _winEventDelegate = OnWinEvent;
                uint flags = Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS;
                IntPtr h1 = Native.SetWinEventHook(Native.EVENT_SYSTEM_FOREGROUND, Native.EVENT_SYSTEM_FOREGROUND,
                    IntPtr.Zero, _winEventDelegate, 0, 0, flags);
                IntPtr h2 = Native.SetWinEventHook(Native.EVENT_SYSTEM_MOVESIZEEND, Native.EVENT_SYSTEM_MOVESIZEEND,
                    IntPtr.Zero, _winEventDelegate, 0, 0, flags);
                IntPtr h3 = Native.SetWinEventHook(Native.EVENT_SYSTEM_MINIMIZESTART, Native.EVENT_SYSTEM_MINIMIZEEND,
                    IntPtr.Zero, _winEventDelegate, 0, 0, flags);
                if (h1 != IntPtr.Zero) _hooks.Add(h1);
                if (h2 != IntPtr.Zero) _hooks.Add(h2);
                if (h3 != IntPtr.Zero) _hooks.Add(h3);
            }

            if (_window == null)
            {
                _window = new DynamicIslandWindow();
                _window.ExpandStateChanged += delegate
                {
                    if (_window != null) _expandedRequested = _window.ExpandedRequested;
                };
                _window.FilesDropped += delegate(string[] files)
                {
                    int added;
                    string msg;
                    AddStashFiles(files, out added, out msg);
                    if (Notice != null) Notice(msg, added > 0 ? "info" : "warn");
                };
                _window.RemoveStashRequested += delegate(string path)
                {
                    string msg;
                    RemoveStashFile(path, out msg);
                    if (Notice != null) Notice(msg, "info");
                };
                _window.ClearStashRequested += delegate
                {
                    string msg;
                    ClearStash(out msg);
                    if (Notice != null) Notice(msg, "info");
                };
                _window.AddQuickAppsRequested += delegate
                {
                    if (RequestAddQuickApps != null) RequestAddQuickApps();
                };
                _window.QuickAppsDropped += delegate(string[] paths)
                {
                    int added;
                    string msg;
                    AddQuickApps(paths, out added, out msg);
                    if (Notice != null) Notice(msg, added > 0 ? "info" : "warn");
                };
                _window.RemoveQuickAppRequested += delegate(string path)
                {
                    string msg;
                    RemoveQuickApp(path, out msg);
                    if (Notice != null) Notice(msg, "info");
                };
                _window.MoveQuickAppRequested += delegate(string path, int delta)
                {
                    string msg;
                    MoveQuickApp(path, delta, out msg);
                    if (Notice != null) Notice(msg, "info");
                };
                _window.PlayPauseRequested += delegate { if (RequestPlayPause != null) RequestPlayPause(); };
                _window.PrevTrackRequested += delegate { if (RequestPrevTrack != null) RequestPrevTrack(); };
                _window.NextTrackRequested += delegate { if (RequestNextTrack != null) RequestNextTrack(); };
                _window.VideoPlayPauseRequested += delegate { if (RequestVideoPlayPause != null) RequestVideoPlayPause(); };
                _window.VideoPrevEpisodeRequested += delegate { if (RequestVideoPrevEpisode != null) RequestVideoPrevEpisode(); };
                _window.VideoNextEpisodeRequested += delegate { if (RequestVideoNextEpisode != null) RequestVideoNextEpisode(); };
                _window.VideoToggleDanmakuRequested += delegate { if (RequestVideoToggleDanmaku != null) RequestVideoToggleDanmaku(); };
                _window.VideoExitCastRequested += delegate { if (RequestVideoExitCast != null) RequestVideoExitCast(); };
                _window.VideoSeekRequested += delegate(double sec) { if (RequestVideoSeek != null) RequestVideoSeek(sec); };
                _window.ReaderPrevLineRequested += delegate { if (RequestReaderPrevLine != null) RequestReaderPrevLine(); };
                _window.ReaderNextLineRequested += delegate { if (RequestReaderNextLine != null) RequestReaderNextLine(); };
                _window.ReaderTtsToggleRequested += delegate { if (RequestReaderTtsToggle != null) RequestReaderTtsToggle(); };
                _window.ReaderTtsPrevRequested += delegate { if (RequestReaderTtsPrev != null) RequestReaderTtsPrev(); };
                _window.ReaderTtsNextRequested += delegate { if (RequestReaderTtsNext != null) RequestReaderTtsNext(); };
                _window.ReaderTtsSleepCycleRequested += delegate { if (RequestReaderTtsSleepCycle != null) RequestReaderTtsSleepCycle(); };
                _window.RhythmToggleRequested += delegate { if (RequestRhythmToggle != null) RequestRhythmToggle(); };
                _window.ToggleIconsRequested += delegate { if (RequestToggleDesktopIcons != null) RequestToggleDesktopIcons(); };
                _window.OpenShelfGroupRequested += delegate(string gid) { if (RequestOpenShelfGroup != null) RequestOpenShelfGroup(gid); };
                _window.OpenShelfHubRequested += delegate(Rect anchor) { if (RequestOpenShelfHub != null) RequestOpenShelfHub(anchor); };
                _window.OpenPanelRequested += delegate(string tab) { if (RequestOpenPanel != null) RequestOpenPanel(tab); };
                _window.Notice += delegate(string text, string lvl) { if (Notice != null) Notice(text, lvl); };
                _window.ShellHookFlash += delegate(IntPtr hwnd)
                {
                    if (_notifyMonitor != null && Enabled && NotifyEnabled)
                        _notifyMonitor.HandleShellHookFlash(hwnd);
                };
                _window.NotificationClicked += delegate { OpenActiveNotification(); };
                _window.NotificationDismissed += delegate { DismissNotification(); };
            }
        }

        private void SyncNotificationMonitor()
        {
            bool active = Enabled && NotifyEnabled && !_disposed;
            if (!active)
            {
                _activeNotification = null;
                if (_notifyMonitor != null)
                {
                    _notifyMonitor.Stop();
                    _notifyMonitor.Dispose();
                    _notifyMonitor = null;
                }
                if (_window != null)
                {
                    _window.SetShellHookEnabled(false);
                    _window.ClearNotification();
                }
                return;
            }

            if (_notifyMonitor == null)
            {
                _notifyMonitor = new IslandNotificationMonitor(_dispatcher);
                _notifyMonitor.NotificationArrived += OnNotificationArrived;
            }
            _notifyMonitor.Scope = NotifyScope;
            if (!_notifyMonitor.IsRunning) _notifyMonitor.Start();
            if (_window != null) _window.SetShellHookEnabled(true);
        }

        private void OnNotificationArrived(IslandNotification n)
        {
            if (!Enabled || !NotifyEnabled || _disposed || n == null) return;
            if (_screenLocked) return;
            bool inFullscreen = _fullscreenOrLocked || _borderlessFullscreen;
            if (inFullscreen && !NotifyInFullscreen) return;
            _activeNotification = n;
            if (_window != null) _window.ShowNotification(n, NotifyPrivacy);
            RaiseChanged();
        }

        private void DestroyRuntime()
        {
            _expandedRequested = false;
            _lastBarsActive = false;
            _activeNotification = null;
            if (_notifyMonitor != null)
            {
                _notifyMonitor.Stop();
                _notifyMonitor.Dispose();
                _notifyMonitor = null;
            }
            if (_evalDebounce != null)
            {
                _evalDebounce.Stop();
                _evalDebounce = null;
            }
            if (_hooks.Count > 0)
            {
                foreach (IntPtr h in _hooks)
                {
                    try { Native.UnhookWinEvent(h); }
                    catch (Exception) { }
                }
                _hooks.Clear();
                _winEventDelegate = null;
            }
            if (_window != null)
            {
                try { _window.Close(); }
                catch (Exception) { }
                _window = null;
            }
        }

        private void OnWinEvent(IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
            int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            if (!Enabled || _disposed || _evalDebounce == null) return;
            _dispatcher.BeginInvoke((Action)delegate
            {
                if (!Enabled || _disposed || _evalDebounce == null) return;
                _evalDebounce.Stop();
                _evalDebounce.Start();
            });
        }

        private bool EvaluatePrimaryWindowState()
        {
            bool nextMax = false;
            bool nextBorderless = false;

            try
            {
                IntPtr fg = Native.GetForegroundWindow();
                IntPtr islandHwnd = _window != null ? new WindowInteropHelper(_window).Handle : IntPtr.Zero;
                if (fg != IntPtr.Zero && fg != islandHwnd && Native.IsWindowVisible(fg) && !Native.IsIconic(fg))
                {
                    string cls = Native.ClassOf(fg);
                    if (cls != "WorkerW" && cls != "Progman"
                        && cls != "Shell_TrayWnd" && cls != "Shell_SecondaryTrayWnd")
                    {
                        WF.Screen primary = WF.Screen.PrimaryScreen;
                        if (primary != null)
                        {
                            RECT frame = Native.VisibleFrame(fg);
                            if (DynamicIslandPolicy.IsBorderlessFullscreenRect(frame, primary.Bounds))
                            {
                                nextBorderless = true;
                            }
                            else if (Native.IsZoomed(fg) && DynamicIslandPolicy.IsMaximizedCoverRect(frame, primary.Bounds))
                            {
                                nextMax = true;
                            }
                        }
                    }
                }
            }
            catch (Exception) { }

            if (nextMax == _primaryMaximized && nextBorderless == _borderlessFullscreen) return false;
            _primaryMaximized = nextMax;
            _borderlessFullscreen = nextBorderless;
            return true;
        }

        private void SyncWindowAll()
        {
            if (_window == null) return;
            _window.SyncWorkArea(SystemParameters.WorkArea);
            _window.ApplyAppearance(ResolveAccentColor(), Opacity, Motion, HoverExpand);

            DateTime now = DateTime.Now;
            _lastClockText = now.ToString("HH:mm", CultureInfo.InvariantCulture);
            _window.UpdateClock(_lastClockText, now.ToString("MM/dd", CultureInfo.InvariantCulture));
            _window.UpdateDesktopIconsVisible(_desktopIconsVisible);
            _window.UpdateQuickGroups(_groups);
            _window.UpdateQuickItems(EffectiveQuickItems());
            _window.UpdateStash(_stash);
            _window.UpdateMusic(_music);
            _window.UpdateVideo(_video);
            _window.UpdateReader(_reader);
            _window.UpdateRhythm(_rhythm);
            _window.SetAllowNotifyInFullscreen(NotifyInFullscreen);
            SyncMode();
        }

        private void SyncMode()
        {
            if (_window == null) return;
            bool fs = _fullscreenOrLocked || _borderlessFullscreen;
            bool peek = _window.NotifyPeekActive;
            IslandVisualMode baseMode = DynamicIslandPolicy.ComputeBaseMode(Enabled, fs || _screenLocked, AutoSliver, _primaryMaximized);
            IslandVisualMode effective = DynamicIslandPolicy.ComputeEffectiveModeWithAlert(
                Enabled, fs, _screenLocked, AutoSliver, _primaryMaximized, _expandedRequested, peek, NotifyInFullscreen);
            if (effective == IslandVisualMode.Hidden) _expandedRequested = false;
            _window.SetModes(baseMode, effective);
        }

        private Color ResolveAccentColor()
        {
            if (!MoodAccent) return Color.FromRgb(92, 225, 230);
            if (!string.IsNullOrEmpty(_moodHex)) return ShelfTheme.ParseAccent(_moodHex);
            if (!string.IsNullOrEmpty(_wallpaperHex)) return ShelfTheme.ParseAccent(_wallpaperHex);
            return Color.FromRgb(92, 225, 230);
        }

        private void SaveStore()
        {
            _storeState.Stash = _stash;
            _storeState.QuickApps = _quickApps;
            _storeState.QuickAppsCustomized = _quickAppsCustomized;
            DynamicIslandStore.SaveState(_storePath, _storeState);
        }

        private void RaiseChanged()
        {
            if (Changed != null) Changed();
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            DestroyRuntime();
        }
    }

    internal static class DynamicIslandSelfTest
    {
        public static int Run()
        {
            int checks = 0;
            int failures = 0;
            Action<bool, string> check = delegate(bool ok, string label)
            {
                checks++;
                if (!ok) failures++;
                Console.WriteLine((ok ? "PASS " : "FAIL ") + label);
            };

            // 1. ClampOpacity & Sliver dimensions
            check(DynamicIslandPolicy.ClampOpacity(10) == 25
                  && DynamicIslandPolicy.ClampOpacity(78) == 78
                  && DynamicIslandPolicy.ClampOpacity(120) == 95,
                "ClampOpacity clamps to [25, 95]");
            check(DynamicIslandPolicy.SliverHeight >= 8.0 && DynamicIslandPolicy.SliverHeight <= 12.0,
                "SliverHeight stays inside 8-12px anti-tab-occlusion band (" + DynamicIslandPolicy.SliverHeight + "px)");

            // 2. Three-state mode matrix
            check(DynamicIslandPolicy.ComputeBaseMode(false, false, true, true) == IslandVisualMode.Hidden,
                "Disabled island computes Hidden");
            check(DynamicIslandPolicy.ComputeEffectiveMode(true, true, true, false, true) == IslandVisualMode.Hidden,
                "Fullscreen or lock forces Hidden even when expanded");
            check(DynamicIslandPolicy.ComputeBaseMode(true, false, true, true) == IslandVisualMode.Sliver,
                "Maximized window + autoSliver -> Sliver");
            check(DynamicIslandPolicy.ComputeBaseMode(true, false, false, true) == IslandVisualMode.Compact,
                "Maximized window + !autoSliver -> Compact");
            check(DynamicIslandPolicy.ComputeBaseMode(true, false, true, false) == IslandVisualMode.Compact,
                "Normal desktop -> Compact");
            check(DynamicIslandPolicy.ComputeEffectiveMode(true, false, true, true, true) == IslandVisualMode.Expanded,
                "Expanded request promotes Sliver/Compact to Expanded");
            check(DynamicIslandPolicy.ComputeEffectiveModeWithAlert(true, true, false, true, false, false, true, true) == IslandVisualMode.Compact
                  && DynamicIslandPolicy.ComputeEffectiveModeWithAlert(true, true, false, true, false, false, true, false) == IslandVisualMode.Hidden
                  && DynamicIslandPolicy.ComputeEffectiveModeWithAlert(true, true, true, true, false, false, true, true) == IslandVisualMode.Hidden,
                "ComputeEffectiveModeWithAlert allows fullscreen alert pop-over while staying hidden on screen lock");

            // 3. Stage geometry & rect classifiers
            Point pt = DynamicIslandPolicy.ComputeStageTopLeft(new Rect(0, 0, 1920, 1040), 540, 324);
            check(Math.Abs(pt.X - 690.0) < 0.1 && Math.Abs(pt.Y - 0.0) < 0.1,
                "ComputeStageTopLeft centers horizontally at top edge");

            System.Drawing.Rectangle scr = new System.Drawing.Rectangle(0, 0, 1920, 1080);
            RECT fsRect = new RECT { Left = 0, Top = 0, Right = 1920, Bottom = 1080 };
            RECT maxRect = new RECT { Left = 0, Top = 0, Right = 1920, Bottom = 1040 };
            check(DynamicIslandPolicy.IsBorderlessFullscreenRect(fsRect, scr)
                  && !DynamicIslandPolicy.IsBorderlessFullscreenRect(maxRect, scr),
                "IsBorderlessFullscreenRect distinguishes fullscreen from taskbar-aware maximized");
            check(DynamicIslandPolicy.IsMaximizedCoverRect(maxRect, scr),
                "IsMaximizedCoverRect detects maximized window covering primary screen");

            // 4. Non-destructive store roundtrip in isolated temp directory
            string tempDir = Path.Combine(Path.GetTempPath(), "penguin-island-selftest-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(tempDir);
                string storePath = Path.Combine(tempDir, "island-stash.json");
                check(DynamicIslandStore.Load(storePath).Count == 0 && !File.Exists(storePath),
                    "DynamicIslandStore.Load missing file returns empty without creating file");

                string f1 = Path.Combine(tempDir, "draft.txt");
                string f2 = Path.Combine(tempDir, "clip.mp4");
                File.WriteAllText(f1, "hello");
                File.WriteAllText(f2, "video");

                List<string> stash = new List<string>();
                List<string> addedPaths;
                int added = DynamicIslandStore.MergePaths(stash, new string[] { f1, f2, f1.ToUpperInvariant(), "" }, out addedPaths);
                check(added == 2 && stash.Count == 2 && string.Equals(stash[0], f1, StringComparison.OrdinalIgnoreCase),
                    "MergePaths deduplicates case-insensitively and preserves order");

                check(DynamicIslandStore.Save(storePath, stash) && File.Exists(storePath) && !File.Exists(storePath + ".tmp"),
                    "DynamicIslandStore.Save writes atomically without leaving .tmp");
                List<string> loaded = DynamicIslandStore.Load(storePath);
                check(loaded.Count == 2 && string.Equals(loaded[1], f2, StringComparison.OrdinalIgnoreCase),
                    "DynamicIslandStore.Load roundtrip matches saved paths");

                string[] existing = DynamicIslandStore.FilterExistingPaths(new string[] { f1, Path.Combine(tempDir, "missing.png"), f2 });
                check(existing.Length == 2, "FilterExistingPaths keeps only existing paths");

                check(DynamicIslandStore.RemovePath(loaded, f1.ToUpperInvariant()) && loaded.Count == 1,
                    "RemovePath removes reference case-insensitively");

                IslandStoreState st = new IslandStoreState();
                st.Stash = loaded;
                st.QuickAppsCustomized = true;
                List<string> qAdded;
                DynamicIslandStore.AddQuickApps(st.QuickApps, new string[] { f1, f2, f1.ToUpperInvariant() }, out qAdded);
                check(qAdded.Count == 2 && st.QuickApps.Count == 2,
                    "AddQuickApps appends unique quick apps");
                check(DynamicIslandStore.MoveQuickApp(st.QuickApps, f2, -1) && string.Equals(st.QuickApps[0], f2, StringComparison.OrdinalIgnoreCase),
                    "MoveQuickApp reorders quick apps cleanly");
                check(DynamicIslandStore.SaveState(storePath, st),
                    "DynamicIslandStore.SaveState persists stash and quick apps atomically");
                IslandStoreState reloaded = DynamicIslandStore.LoadState(storePath);
                check(reloaded.QuickAppsCustomized && reloaded.QuickApps.Count == 2 && reloaded.Stash.Count == 1
                      && string.Equals(reloaded.QuickApps[0], f2, StringComparison.OrdinalIgnoreCase),
                    "DynamicIslandStore.LoadState roundtrips quickApps and stash");
                check(DynamicIslandStore.RemoveQuickApp(reloaded.QuickApps, f2) && reloaded.QuickApps.Count == 1,
                    "RemoveQuickApp removes quick app case-insensitively");
                check(File.Exists(f1) && File.Exists(f2),
                    "Store operations never move or delete original files on disk");
            }
            finally
            {
                try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true); }
                catch (Exception) { }
            }

            // 5. BUG-006 Notification classification, scope filter, privacy mode, and deduplication
            string appKey, appName, accentHex;
            IslandNotifyPolicy.ClassifyApp("WeChat", "微信", "", out appKey, out appName, out accentHex);
            check(appKey == "wechat" && appName == "微信" && accentHex == "#07C160"
                  && IslandNotifyPolicy.IsChatApp(appKey),
                "IslandNotifyPolicy classifies WeChat accurately");

            IslandNotifyPolicy.ClassifyApp("Weixin", "", "", out appKey, out appName, out accentHex);
            string wxAppExKey, wxAppExName, wxAppExHex;
            IslandNotifyPolicy.ClassifyApp("WeChatAppEx", "", "", out wxAppExKey, out wxAppExName, out wxAppExHex);
            check(appKey == "wechat" && wxAppExKey == "other" && !IslandNotifyPolicy.IsChatApp(wxAppExKey),
                "IslandNotifyPolicy treats Weixin as wechat while excluding WeChatAppEx helper");

            check(IslandNotifyPolicy.HasUnreadTitleHint("微信 (2)")
                  && IslandNotifyPolicy.HasUnreadTitleHint("微信 - 3条新消息")
                  && !IslandNotifyPolicy.HasUnreadTitleHint("微信"),
                "IslandNotifyPolicy.HasUnreadTitleHint detects unread counters without false positives");

            DateTime t0 = new DateTime(2026, 12, 5, 12, 0, 0, DateTimeKind.Utc);
            check(IslandNotifyPolicy.IsChatAudioRisingEdge(false, t0.AddSeconds(-2.0), DateTime.MinValue, t0)
                  && !IslandNotifyPolicy.IsChatAudioRisingEdge(true, t0.AddSeconds(-2.0), DateTime.MinValue, t0)
                  && !IslandNotifyPolicy.IsChatAudioRisingEdge(false, t0.AddSeconds(-2.0), t0.AddSeconds(-1.5), t0),
                "IslandNotifyPolicy.IsChatAudioRisingEdge catches new chime and throttles calls/bursts");

            IslandNotifyPolicy.ClassifyApp("explorer", "系统更新", "Windows 更新", out appKey, out appName, out accentHex);
            check(appKey == "other"
                  && !IslandNotifyPolicy.ShouldAccept(appKey, "chat")
                  && IslandNotifyPolicy.ShouldAccept(appKey, "all"),
                "IslandNotifyPolicy scope='chat' filters non-chat apps while scope='all' accepts them");

            IslandNotification sample = new IslandNotification
            {
                AppKey = "wechat",
                AppName = "微信",
                Sender = "张三",
                Preview = "晚上一起吃饭吗？",
                UnreadCount = 2
            };
            string hlPriv, dtPriv, hlFull, dtFull;
            IslandNotifyPolicy.FormatDisplay(sample, true, out hlPriv, out dtPriv);
            IslandNotifyPolicy.FormatDisplay(sample, false, out hlFull, out dtFull);
            check(hlPriv == "微信 (2)" && dtPriv.IndexOf("张三", StringComparison.Ordinal) < 0 && dtPriv.IndexOf("吃饭", StringComparison.Ordinal) < 0
                  && hlFull.IndexOf("张三", StringComparison.Ordinal) >= 0 && dtFull.IndexOf("吃饭", StringComparison.Ordinal) >= 0,
                "IslandNotifyPolicy privacy mode hides sender and body while non-privacy shows preview");

            check(IslandNotifyPolicy.IsDuplicate("wechat|a|b", t0, "wechat|a|b", t0.AddSeconds(1.5))
                  && !IslandNotifyPolicy.IsDuplicate("wechat|a|b", t0, "wechat|a|b", t0.AddSeconds(4.0)),
                "IslandNotifyPolicy deduplicates rapid duplicate bursts within 2.5s window");

            // 6. BUG-011 Out-of-process launch path normalization, quoting, and double-click debounce
            string lnkPath = @"C:\Users\11520\OneDrive\桌面\A绘世启动器.exe - 快捷方式 (2).lnk";
            check(Native.NormalizeLaunchPath("  \"" + lnkPath + "\\\"  ") == lnkPath
                  && Native.NormalizeLaunchPath(@"C:\") == @"C:\"
                  && Native.NormalizeLaunchPath("c:") == @"c:\"
                  && Native.NormalizeLaunchPath("https://example.com/a?x=1") == "https://example.com/a?x=1",
                "Native.NormalizeLaunchPath cleans quotes, trailing slashes, drive roots, and URIs");
            check(Native.FormatExplorerPathArgument(lnkPath) == "\"" + lnkPath + "\""
                  && Native.FormatExplorerPathArgument(@"C:\") == @"C:\",
                "Native.FormatExplorerPathArgument safely quotes CJK/spaces/parens without breaking drive roots");
            check(Native.IsDuplicateOpenWithinWindow(lnkPath, 1000, lnkPath.ToUpperInvariant(), 1200)
                  && !Native.IsDuplicateOpenWithinWindow(lnkPath, 1000, lnkPath, 1000 + Native.OpenDebounceMs)
                  && !Native.IsDuplicateOpenWithinWindow(lnkPath, 1000, @"C:\Other\app.lnk", 1100),
                "Native.IsDuplicateOpenWithinWindow throttles rapid duplicate launches within debounce window");

            // 7. BUG-018 Dynamic Island video seek math & time formatting
            check(Math.Abs(DynamicIslandPolicy.ComputeSeekRatio(-10.0, 200.0) - 0.0) < 0.001
                  && Math.Abs(DynamicIslandPolicy.ComputeSeekRatio(100.0, 200.0) - 0.5) < 0.001
                  && Math.Abs(DynamicIslandPolicy.ComputeSeekRatio(300.0, 200.0) - 1.0) < 0.001,
                "DynamicIslandPolicy.ComputeSeekRatio clamps to [0, 1]");
            check(Math.Abs(DynamicIslandPolicy.ComputeSeekSeconds(150.0, 300.0, 1200.0) - 600.0) < 0.001
                  && Math.Abs(DynamicIslandPolicy.ComputeSeekSeconds(50.0, 0.0, 1200.0) - 0.0) < 0.001,
                "DynamicIslandPolicy.ComputeSeekSeconds computes target seconds safely");
            check(DynamicIslandPolicy.FormatMediaTime(-5.0) == "00:00"
                  && DynamicIslandPolicy.FormatMediaTime(125.0) == "02:05"
                  && DynamicIslandPolicy.FormatMediaTime(3661.0) == "1:01:01",
                "DynamicIslandPolicy.FormatMediaTime formats mm:ss and h:mm:ss cleanly");

            Console.WriteLine("SUMMARY " + (checks - failures) + "/" + checks + " passed");
            return failures == 0 ? 0 : 1;
        }
    }
}
