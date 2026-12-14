using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// §3.4C Desktop Widget Plugin Host manager.
    /// Zero overhead when disabled (zero windows, zero WebView2 processes).
    /// </summary>
    internal sealed class DesktopWidgetHost : IDisposable
    {
        private readonly Dispatcher _dispatcher;
        private readonly string _widgetsDir;
        private readonly string _storePath;
        private readonly Dictionary<string, DesktopWidgetWindow> _windows =
            new Dictionary<string, DesktopWidgetWindow>(StringComparer.OrdinalIgnoreCase);
        private readonly double[] _barsBuf = new double[4];

        private List<WidgetManifest> _manifests = new List<WidgetManifest>();
        private Dictionary<string, WidgetInstanceState> _states =
            new Dictionary<string, WidgetInstanceState>(StringComparer.OrdinalIgnoreCase);
        private WidgetMusicSnapshot _music = new WidgetMusicSnapshot();
        private WidgetReaderSnapshot _reader = new WidgetReaderSnapshot();
        private readonly HashSet<string> _bossHiddenWidgets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private string _moodHex = "";
        private string _wallpaperHex = "";
        private string _fallbackCoverPath = "";
        private long _fallbackCoverTicks;
        private string _fallbackCoverDataUri = "";

        private bool _fullscreenOrLocked;
        private bool _skipDesktopBind;
        private bool _disposed;
        private DateTime _lastTickUtc = DateTime.MinValue;
        private bool _lastTickWasPlaying;

        public event Action Changed;
        public event Action<string, string> Notice;
        public event Action<bool> LockChangedFromWidget;
        public event Action RequestOpenPanel;
        public event Action RequestPlayPause;
        public event Action RequestPrevTrack;
        public event Action RequestNextTrack;
        public event Action<double> RequestSeek;
        public event Action<string> RequestReaderAction;

        public Func<string, bool> ExternalEnabledCheck;
        public Func<string, bool> ExternalRunningCheck;
        public Func<string, bool, string> ExternalToggleHandler;

        public DesktopWidgetHost(Dispatcher dispatcher, string widgetsDir, string storePath)
        {
            _dispatcher = dispatcher;
            _widgetsDir = widgetsDir;
            _storePath = storePath;
            _states = DesktopWidgetStore.LoadState(storePath);
            Opacity = DesktopWidgetPolicy.DefaultOpacity;
            MoodAccent = true;
            Motion = true;
            WebViewSuspend = true;
            RefreshManifestsInternal();
        }

        public bool Enabled { get; private set; }
        public bool Locked { get; private set; }
        public bool MoodAccent { get; private set; }
        public int Opacity { get; private set; }
        public bool Motion { get; private set; }
        public bool WebViewSuspend { get; private set; }

        public string WidgetsDir
        {
            get { return _widgetsDir; }
        }

        public void Configure(
            bool enabled,
            bool locked,
            bool moodAccent,
            int opacity,
            bool webViewSuspend,
            bool skipDesktopBind)
        {
            _skipDesktopBind = skipDesktopBind;
            Enabled = enabled;
            Locked = locked;
            MoodAccent = moodAccent;
            Opacity = DesktopWidgetPolicy.ClampOpacity(opacity);
            WebViewSuspend = webViewSuspend;

            if (!Enabled || _disposed)
            {
                DestroyAllWindows();
                return;
            }
            RefreshManifestsInternal();
            SyncWindows();
        }

        public void SetEnabled(bool enabled)
        {
            if (Enabled == enabled) return;
            Enabled = enabled;
            if (!Enabled)
            {
                DestroyAllWindows();
                Log.Write("widgets: disabled (zero windows)");
            }
            else
            {
                RefreshManifestsInternal();
                SyncWindows();
                Log.Write("widgets: enabled discovered=" + _manifests.Count + " active=" + _windows.Count);
            }
            RaiseChanged();
        }

        public void SetLocked(bool locked)
        {
            if (Locked == locked) return;
            Locked = locked;
            if (Enabled) PushThemeAll();
            RaiseChanged();
        }

        public void SetMoodAccent(bool moodAccent)
        {
            if (MoodAccent == moodAccent) return;
            MoodAccent = moodAccent;
            if (Enabled) PushThemeAll();
            RaiseChanged();
        }

        public void SetOpacity(int opacity)
        {
            int clamped = DesktopWidgetPolicy.ClampOpacity(opacity);
            if (Opacity == clamped) return;
            Opacity = clamped;
            if (Enabled) PushThemeAll();
            RaiseChanged();
        }

        public void SetMotion(bool motion)
        {
            if (Motion == motion) return;
            Motion = motion;
            if (Enabled) PushThemeAll();
        }

        public void SetWebViewSuspend(bool webViewSuspend)
        {
            WebViewSuspend = webViewSuspend;
            foreach (DesktopWidgetWindow w in _windows.Values)
            {
                w.WebViewSuspend = webViewSuspend;
            }
        }

        public void SetMoodColor(string hex)
        {
            _moodHex = hex ?? "";
            if (Enabled && MoodAccent) PushThemeAll();
        }

        public void SetWallpaperColor(string hex)
        {
            _wallpaperHex = hex ?? "";
            if (Enabled && MoodAccent) PushThemeAll();
        }

        public void SetFallbackCoverPath(string path)
        {
            string clean = (path ?? "").Trim();
            if (clean.Length == 0 || !File.Exists(clean))
            {
                if (_fallbackCoverPath.Length > 0 || _fallbackCoverDataUri.Length > 0)
                {
                    _fallbackCoverPath = "";
                    _fallbackCoverTicks = 0;
                    _fallbackCoverDataUri = "";
                    _music.FallbackCoverDataUri = "";
                    if (Enabled) PushMusicAll();
                }
                return;
            }

            long ticks = 0;
            try { ticks = File.GetLastWriteTimeUtc(clean).Ticks; }
            catch (Exception) { }

            if (string.Equals(_fallbackCoverPath, clean, StringComparison.OrdinalIgnoreCase) && _fallbackCoverTicks == ticks)
                return;

            _fallbackCoverPath = clean;
            _fallbackCoverTicks = ticks;
            _fallbackCoverDataUri = EncodeFallbackCoverDataUri(clean);
            _music.FallbackCoverDataUri = _fallbackCoverDataUri;
            if (Enabled) PushMusicAll();
        }

        public void SetMusicSnapshot(
            string title,
            string subtitle,
            string coverUrl,
            bool playing,
            bool hasTrack,
            double positionMs,
            double durationMs)
        {
            _music.Title = title ?? "";
            _music.Subtitle = subtitle ?? "";
            _music.CoverUrl = coverUrl ?? "";
            _music.FallbackCoverDataUri = _fallbackCoverDataUri;
            _music.Playing = playing;
            _music.HasTrack = hasTrack;
            _music.PositionMs = positionMs;
            _music.DurationMs = durationMs;
            if (Enabled) PushMusicAll();
        }

        public void SetReaderSnapshot(WidgetReaderSnapshot reader)
        {
            _reader = reader ?? new WidgetReaderSnapshot();
            if (Enabled) PushReaderAll();
        }

        public bool IsWidgetVisibleForBoss(string id)
        {
            string clean = DesktopWidgetPolicy.SanitizeId(id);
            if (clean.Length == 0 || !Enabled || _disposed) return false;
            DesktopWidgetWindow win;
            if (!_windows.TryGetValue(clean, out win)) return false;
            return !_bossHiddenWidgets.Contains(clean);
        }

        public void SetWidgetBossHidden(string id, bool hidden)
        {
            string clean = DesktopWidgetPolicy.SanitizeId(id);
            if (clean.Length == 0) return;
            if (hidden) _bossHiddenWidgets.Add(clean);
            else _bossHiddenWidgets.Remove(clean);
            if (!Enabled || _disposed) return;
            DesktopWidgetWindow win;
            if (_windows.TryGetValue(clean, out win))
            {
                bool vis = !hidden && !_fullscreenOrLocked;
                win.SetHostVisible(vis, hidden ? "boss-key" : "boss-restore");
            }
        }

        public void OnMusicTick(double positionMs, bool playing, double durationMs, Audio audio)
        {
            if (!Enabled || _disposed || _fullscreenOrLocked || _windows.Count == 0) return;

            _music.PositionMs = positionMs;
            _music.DurationMs = durationMs;
            _music.Playing = playing;

            if (!playing)
            {
                if (_lastTickWasPlaying)
                {
                    _lastTickWasPlaying = false;
                    for (int i = 0; i < 4; i++) _barsBuf[i] = 0.0;
                    foreach (DesktopWidgetWindow w in _windows.Values)
                    {
                        w.PushTick(positionMs, false, durationMs, _barsBuf);
                    }
                }
                return;
            }

            DateTime utcNow = DateTime.UtcNow;
            if ((utcNow - _lastTickUtc).TotalMilliseconds < 120.0) return;
            _lastTickUtc = utcNow;
            _lastTickWasPlaying = true;

            bool gotAudio = audio != null && audio.TryGetBars(positionMs, _barsBuf);
            if (!gotAudio)
            {
                double t = positionMs * 0.0042;
                for (int i = 0; i < 4; i++)
                {
                    double wave = 0.30 + 0.24 * Math.Sin(t + i * 1.1) + 0.12 * Math.Cos(t * 1.6 + i * 0.8);
                    if (wave < 0.16) wave = 0.16;
                    if (wave > 0.84) wave = 0.84;
                    _barsBuf[i] = wave;
                }
            }

            foreach (DesktopWidgetWindow w in _windows.Values)
            {
                w.PushTick(positionMs, true, durationMs, _barsBuf);
            }
        }

        public void OnFullscreenOrLock(bool active)
        {
            if (_fullscreenOrLocked == active) return;
            _fullscreenOrLocked = active;
            if (!Enabled || _disposed) return;
            foreach (KeyValuePair<string, DesktopWidgetWindow> kv in _windows)
            {
                bool vis = !active && !_bossHiddenWidgets.Contains(kv.Key);
                kv.Value.SetHostVisible(vis, active ? "fullscreen-or-lock" : "resume");
            }
        }

        public void RebindOwners()
        {
            if (!Enabled || _skipDesktopBind || _fullscreenOrLocked || _disposed) return;
            foreach (DesktopWidgetWindow w in _windows.Values)
            {
                w.BindDesktopOwner();
            }
        }

        public bool Rescan(out int count, out string message)
        {
            List<WidgetManifest> prev = _manifests;
            Dictionary<string, long> prevRevs = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
            foreach (WidgetManifest pm in prev) prevRevs[pm.Id] = pm.Revision;

            RefreshManifestsInternal();
            count = _manifests.Count;

            if (Enabled)
            {
                SyncWindows();
                foreach (WidgetManifest m in _manifests)
                {
                    DesktopWidgetWindow w;
                    long oldRev;
                    if (_windows.TryGetValue(m.Id, out w) && prevRevs.TryGetValue(m.Id, out oldRev) && oldRev != m.Revision)
                    {
                        w.Reload(m);
                    }
                }
            }

            message = count > 0
                ? "已扫描 widgets 目录，发现 " + count + " 个桌面组件"
                : "widgets 目录暂未发现有效组件（需含 widget.json）";
            Log.Write("widgets: rescan count=" + count);
            RaiseChanged();
            return true;
        }

        public bool SetWidgetEnabled(string id, bool enabled, out string message)
        {
            WidgetManifest m = FindManifest(id);
            if (m == null)
            {
                message = "未找到指定的桌面组件";
                return false;
            }
            if (!string.Equals(m.Kind, "widget", StringComparison.OrdinalIgnoreCase) && ExternalToggleHandler != null)
            {
                message = ExternalToggleHandler(m.Id, enabled) ?? ((enabled ? "已开启" : "已关闭") + "「" + m.Name + "」");
                Log.Write("widgets: external toggle " + m.Id + " -> " + (enabled ? "1" : "0"));
                RaiseChanged();
                return true;
            }
            WidgetInstanceState st = EnsureState(m);
            st.Enabled = enabled;
            SaveState();
            if (Enabled) SyncWindows();
            message = (enabled ? "已开启" : "已关闭") + "桌面组件「" + m.Name + "」"
                + (!enabled && _windows.Count == 0 ? "（当前无运行组件，零额外开销）" : "");
            Log.Write("widgets: toggle " + m.Id + " -> " + (enabled ? "1" : "0"));
            RaiseChanged();
            return true;
        }

        public bool SetWidgetScale(string id, int scale, out string message)
        {
            WidgetManifest m = FindManifest(id);
            if (m == null)
            {
                message = "未找到指定的桌面组件";
                return false;
            }
            WidgetInstanceState st = EnsureState(m);
            st.Scale = DesktopWidgetPolicy.ClampScale(scale);
            SaveState();
            DesktopWidgetWindow w;
            if (Enabled && _windows.TryGetValue(m.Id, out w))
            {
                w.SetScale(st.Scale);
                st.X = w.Left;
                st.Y = w.Top;
                st.HasPosition = true;
                SaveState();
            }
            message = "已将「" + m.Name + "」缩放设为 " + st.Scale + "%";
            RaiseChanged();
            return true;
        }

        public bool SetWidgetPinned(string id, bool pinned, out string message)
        {
            WidgetManifest m = FindManifest(id);
            if (m == null)
            {
                message = "未找到指定的桌面组件";
                return false;
            }
            WidgetInstanceState st = EnsureState(m);
            st.Pinned = pinned;
            SaveState();
            DesktopWidgetWindow w;
            if (Enabled && _windows.TryGetValue(m.Id, out w))
            {
                w.SetPinned(pinned);
            }
            message = pinned
                ? "已置顶「" + m.Name + "」（悬浮在普通窗口之上）"
                : "已恢复「" + m.Name + "」为桌面层（免疫 Win+D，普通窗口可遮挡）";
            RaiseChanged();
            return true;
        }

        public bool ResetWidgetPosition(string id, out string message)
        {
            WidgetManifest m = FindManifest(id);
            if (m == null)
            {
                message = "未找到指定的桌面组件";
                return false;
            }
            WidgetInstanceState st = EnsureState(m);
            int slot = Math.Max(0, _manifests.IndexOf(m));
            double factor = st.Scale / 100.0;
            double w = Math.Max(m.MinWidth, Math.Round(m.Width * factor));
            double h = Math.Max(m.MinHeight, Math.Round(m.Height * factor));
            Point pt = DesktopWidgetPolicy.ComputeDefaultPosition(
                SystemParameters.WorkArea, w, h, m.Anchor, m.OffsetX, m.OffsetY, slot);
            st.X = pt.X;
            st.Y = pt.Y;
            st.HasPosition = true;
            SaveState();

            DesktopWidgetWindow win;
            if (Enabled && _windows.TryGetValue(m.Id, out win))
            {
                win.SetPosition(pt.X, pt.Y);
            }
            message = "已重置「" + m.Name + "」到默认位置";
            RaiseChanged();
            return true;
        }

        public bool ReloadWidget(string id, out string message)
        {
            RefreshManifestsInternal();
            WidgetManifest m = FindManifest(id);
            if (m == null)
            {
                if (Enabled) SyncWindows();
                message = "未找到指定的桌面组件";
                return false;
            }
            DesktopWidgetWindow win;
            if (Enabled && _windows.TryGetValue(m.Id, out win))
            {
                win.Reload(m);
                message = "已重新加载组件「" + m.Name + "」";
            }
            else
            {
                message = "已刷新组件「" + m.Name + "」清单（当前未开启运行）";
            }
            RaiseChanged();
            return true;
        }

        public Dictionary<string, object> PanelPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["enabled"] = Enabled;
            d["locked"] = Locked;
            d["moodAccent"] = MoodAccent;
            d["opacity"] = Opacity;
            d["widgetsDir"] = _widgetsDir ?? "";
            d["activeCount"] = _windows.Count;
            d["totalCount"] = _manifests.Count;

            List<object> list = new List<object>();
            for (int i = 0; i < _manifests.Count; i++)
            {
                WidgetManifest m = _manifests[i];
                WidgetInstanceState st = EnsureState(m);
                bool isWidgetKind = string.Equals(m.Kind, "widget", StringComparison.OrdinalIgnoreCase);
                DesktopWidgetWindow win = null;
                bool running = isWidgetKind
                    ? (Enabled && _windows.TryGetValue(m.Id, out win))
                    : (ExternalRunningCheck != null && ExternalRunningCheck(m.Id));
                bool itemEnabled = isWidgetKind
                    ? st.Enabled
                    : (ExternalEnabledCheck != null ? ExternalEnabledCheck(m.Id) : st.Enabled);

                Dictionary<string, object> item = new Dictionary<string, object>();
                item["id"] = m.Id;
                item["kind"] = m.Kind;
                item["name"] = m.Name;
                item["version"] = m.Version;
                item["author"] = m.Author;
                item["description"] = m.Description;
                item["width"] = m.Width;
                item["height"] = m.Height;

                List<string> caps = new List<string>(m.Capabilities);
                caps.Sort(StringComparer.OrdinalIgnoreCase);
                item["capabilities"] = caps.ToArray();

                item["enabled"] = itemEnabled;
                item["running"] = running;
                item["scale"] = st.Scale;
                item["pinned"] = st.Pinned;
                item["x"] = Math.Round(running && win != null ? win.Left : st.X, 0);
                item["y"] = Math.Round(running && win != null ? win.Top : st.Y, 0);
                item["folderPath"] = m.FolderPath;
                list.Add(item);
            }
            d["widgets"] = list.ToArray();
            return d;
        }

        private void RefreshManifestsInternal()
        {
            _manifests = DesktopWidgetStore.Discover(_widgetsDir);
            for (int i = 0; i < _manifests.Count; i++)
            {
                EnsureState(_manifests[i], i);
            }
        }

        private WidgetManifest FindManifest(string id)
        {
            string clean = DesktopWidgetPolicy.SanitizeId(id);
            if (clean.Length == 0) return null;
            foreach (WidgetManifest m in _manifests)
            {
                if (string.Equals(m.Id, clean, StringComparison.OrdinalIgnoreCase)) return m;
            }
            return null;
        }

        private WidgetInstanceState EnsureState(WidgetManifest m)
        {
            int idx = _manifests.IndexOf(m);
            return EnsureState(m, idx >= 0 ? idx : 0);
        }

        private WidgetInstanceState EnsureState(WidgetManifest m, int slotIndex)
        {
            WidgetInstanceState st;
            if (!_states.TryGetValue(m.Id, out st) || st == null)
            {
                st = new WidgetInstanceState();
                st.Enabled = m.DefaultEnabled;
                st.Scale = 100;
                st.Pinned = false;
                Point pt = DesktopWidgetPolicy.ComputeDefaultPosition(
                    SystemParameters.WorkArea, m.Width, m.Height, m.Anchor, m.OffsetX, m.OffsetY, slotIndex);
                st.X = pt.X;
                st.Y = pt.Y;
                st.HasPosition = false;
                _states[m.Id] = st;
            }
            return st;
        }

        private void SyncWindows()
        {
            if (_disposed) return;
            if (!Enabled)
            {
                DestroyAllWindows();
                return;
            }

            Dictionary<string, WidgetManifest> activeWanted =
                new Dictionary<string, WidgetManifest>(StringComparer.OrdinalIgnoreCase);
            foreach (WidgetManifest m in _manifests)
            {
                if (!string.Equals(m.Kind, "widget", StringComparison.OrdinalIgnoreCase)) continue;
                WidgetInstanceState st = EnsureState(m);
                if (st.Enabled) activeWanted[m.Id] = m;
            }

            List<string> toClose = new List<string>();
            foreach (string id in _windows.Keys)
            {
                if (!activeWanted.ContainsKey(id)) toClose.Add(id);
            }
            foreach (string id in toClose)
            {
                DesktopWidgetWindow w = _windows[id];
                _windows.Remove(id);
                w.Dispose();
            }

            string accentHex = ResolveAccentHex();
            foreach (WidgetManifest m in _manifests)
            {
                if (!activeWanted.ContainsKey(m.Id)) continue;
                WidgetInstanceState st = EnsureState(m);
                DesktopWidgetWindow win;
                if (!_windows.TryGetValue(m.Id, out win))
                {
                    win = CreateWindow(m, st);
                    _windows[m.Id] = win;
                    bool bossHidden = _bossHiddenWidgets.Contains(m.Id);
                    if (_fullscreenOrLocked || bossHidden)
                    {
                        win.SetHostVisible(false, bossHidden ? "boss-key" : "fullscreen-or-lock");
                    }
                    else
                    {
                        win.Show();
                    }
                }
                win.PushTheme(accentHex, Opacity, Motion, Locked, st.Scale, st.Pinned);
                win.PushMusic(_music);
                win.PushReader(_reader);
            }
        }

        private DesktopWidgetWindow CreateWindow(WidgetManifest m, WidgetInstanceState st)
        {
            DesktopWidgetWindow win = new DesktopWidgetWindow(m, st, _widgetsDir, _skipDesktopBind, WebViewSuspend);
            win.Moved += delegate(string wid, double x, double y)
            {
                WidgetInstanceState cur;
                if (_states.TryGetValue(wid, out cur))
                {
                    cur.X = x;
                    cur.Y = y;
                    cur.HasPosition = true;
                    SaveState();
                }
            };
            win.PinRequested += delegate(string wid, bool pinned)
            {
                string msg;
                if (SetWidgetPinned(wid, pinned, out msg) && Notice != null) Notice(msg, "info");
            };
            win.LockToggleRequested += delegate(bool locked)
            {
                if (LockChangedFromWidget != null) LockChangedFromWidget(locked);
                else SetLocked(locked);
                if (Notice != null) Notice(locked ? "已锁定全部桌面组件位置" : "已解锁桌面组件拖动", "info");
            };
            win.ResetPositionRequested += delegate(string wid)
            {
                string msg;
                if (ResetWidgetPosition(wid, out msg) && Notice != null) Notice(msg, "info");
            };
            win.ReloadRequested += delegate(string wid)
            {
                string msg;
                if (ReloadWidget(wid, out msg) && Notice != null) Notice(msg, "info");
            };
            win.DisableWidgetRequested += delegate(string wid)
            {
                string msg;
                if (SetWidgetEnabled(wid, false, out msg) && Notice != null) Notice(msg, "info");
            };
            win.OpenPanelRequested += delegate
            {
                if (RequestOpenPanel != null) RequestOpenPanel();
            };
            win.PlayPauseRequested += delegate
            {
                if (RequestPlayPause != null) RequestPlayPause();
            };
            win.PrevRequested += delegate
            {
                if (RequestPrevTrack != null) RequestPrevTrack();
            };
            win.NextRequested += delegate
            {
                if (RequestNextTrack != null) RequestNextTrack();
            };
            win.SeekRequested += delegate(double posMs)
            {
                if (RequestSeek != null) RequestSeek(posMs);
            };
            win.ReaderActionRequested += delegate(string action)
            {
                if (RequestReaderAction != null) RequestReaderAction(action);
            };
            return win;
        }

        private void PushThemeAll()
        {
            string accentHex = ResolveAccentHex();
            foreach (KeyValuePair<string, DesktopWidgetWindow> kv in _windows)
            {
                WidgetInstanceState st;
                if (!_states.TryGetValue(kv.Key, out st)) continue;
                kv.Value.PushTheme(accentHex, Opacity, Motion, Locked, st.Scale, st.Pinned);
            }
        }

        private void PushMusicAll()
        {
            foreach (DesktopWidgetWindow win in _windows.Values)
            {
                win.PushMusic(_music);
            }
        }

        private void PushReaderAll()
        {
            foreach (DesktopWidgetWindow win in _windows.Values)
            {
                win.PushReader(_reader);
            }
        }

        private string ResolveAccentHex()
        {
            if (!MoodAccent) return "#5CE1E6";
            if (IsHexColor(_moodHex)) return _moodHex;
            if (IsHexColor(_wallpaperHex)) return _wallpaperHex;
            return "#5CE1E6";
        }

        private static bool IsHexColor(string hex)
        {
            if (string.IsNullOrEmpty(hex) || hex.Length != 7 || hex[0] != '#') return false;
            for (int i = 1; i < 7; i++)
            {
                char c = hex[i];
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!ok) return false;
            }
            return true;
        }

        private static string EncodeFallbackCoverDataUri(string imagePath)
        {
            try
            {
                BitmapImage bmp = new BitmapImage();
                bmp.BeginInit();
                bmp.CacheOption = BitmapCacheOption.OnLoad;
                bmp.DecodePixelWidth = 192;
                bmp.UriSource = new Uri(imagePath);
                bmp.EndInit();
                bmp.Freeze();

                JpegBitmapEncoder encoder = new JpegBitmapEncoder();
                encoder.QualityLevel = 80;
                encoder.Frames.Add(BitmapFrame.Create(bmp));
                using (MemoryStream ms = new MemoryStream())
                {
                    encoder.Save(ms);
                    return "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
                }
            }
            catch (Exception)
            {
                return "";
            }
        }

        private void DestroyAllWindows()
        {
            if (_windows.Count == 0) return;
            foreach (DesktopWidgetWindow win in _windows.Values)
            {
                win.Dispose();
            }
            _windows.Clear();
        }

        private void SaveState()
        {
            DesktopWidgetStore.SaveState(_storePath, _states);
        }

        private void RaiseChanged()
        {
            if (Changed != null) Changed();
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            DestroyAllWindows();
        }
    }

    internal static class DesktopWidgetSelfTest
    {
        public static int Run()
        {
            List<string> failures = new List<string>();
            string tempDir = Path.Combine(Path.GetTempPath(), "pw-widgets-selftest-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            try
            {
                if (DesktopWidgetPolicy.ClampOpacity(5) != 25 || DesktopWidgetPolicy.ClampOpacity(120) != 95)
                    failures.Add("ClampOpacity out of range");
                if (DesktopWidgetPolicy.ClampScale(20) != 75 || DesktopWidgetPolicy.ClampScale(300) != 150)
                    failures.Add("ClampScale out of range");
                if (DesktopWidgetPolicy.SanitizeId("Vinyl-Record_1") != "vinyl-record_1")
                    failures.Add("SanitizeId valid mismatch");
                if (DesktopWidgetPolicy.SanitizeId("../evil") != "" || DesktopWidgetPolicy.SanitizeId("a b") != "")
                    failures.Add("SanitizeId failed to reject invalid ids");

                Directory.CreateDirectory(tempDir);
                string goodDir = Path.Combine(tempDir, "demo-clock");
                Directory.CreateDirectory(goodDir);
                File.WriteAllText(Path.Combine(goodDir, "index.html"), "<!DOCTYPE html><html><body>ok</body></html>");
                File.WriteAllText(Path.Combine(goodDir, "widget.json"),
                    "{\"id\":\"demo-clock\",\"name\":\"Demo\",\"entry\":\"index.html\",\"width\":260,\"height\":140,\"capabilities\":[\"Clock\",\"MUSIC\"]}");

                string badDir = Path.Combine(tempDir, "bad-escape");
                Directory.CreateDirectory(badDir);
                File.WriteAllText(Path.Combine(tempDir, "escape.html"), "<!DOCTYPE html><html></html>");
                File.WriteAllText(Path.Combine(badDir, "widget.json"),
                    "{\"id\":\"bad-escape\",\"name\":\"Bad\",\"entry\":\"../escape.html\",\"width\":200,\"height\":120}");

                string ignored;
                if (DesktopWidgetPolicy.IsSafeEntryPath(badDir, "../escape.html", out ignored))
                    failures.Add("IsSafeEntryPath accepted parent traversal");
                if (DesktopWidgetPolicy.IsSafeEntryPath(badDir, "C:\\Windows\\win.html", out ignored))
                    failures.Add("IsSafeEntryPath accepted absolute path");
                if (DesktopWidgetPolicy.IsSafeEntryPath(goodDir, "script.js", out ignored))
                    failures.Add("IsSafeEntryPath accepted non-html entry");
                if (!DesktopWidgetPolicy.IsSafeEntryPath(goodDir, "index.html", out ignored))
                    failures.Add("IsSafeEntryPath rejected valid index.html");

                List<WidgetManifest> discovered = DesktopWidgetStore.Discover(tempDir);
                if (discovered.Count != 1 || discovered[0].Id != "demo-clock")
                    failures.Add("Discover count/id mismatch: " + discovered.Count);
                else if (!discovered[0].Capabilities.Contains("clock") || !discovered[0].Capabilities.Contains("music"))
                    failures.Add("Capabilities normalization failed");

                Rect wa = new Rect(0, 0, 1920, 1040);
                Point defPt = DesktopWidgetPolicy.ComputeDefaultPosition(wa, 316, 176, "bottom-right", 28, 36, 0);
                if (defPt.X < 8 || defPt.Y < 8 || defPt.X + 316 > wa.Right - 8 || defPt.Y + 176 > wa.Bottom - 8)
                    failures.Add("ComputeDefaultPosition out of workArea");

                Point clampedPt = DesktopWidgetPolicy.ClampPosition(-200, 9999, 316, 176, wa);
                if (clampedPt.X != 8 || clampedPt.Y != wa.Bottom - 176 - 8)
                    failures.Add("ClampPosition mismatch: " + clampedPt.X + "," + clampedPt.Y);

                string statePath = Path.Combine(tempDir, "desktop-widgets.json");
                Dictionary<string, WidgetInstanceState> saveMap =
                    new Dictionary<string, WidgetInstanceState>(StringComparer.OrdinalIgnoreCase);
                WidgetInstanceState st = new WidgetInstanceState();
                st.Enabled = true;
                st.HasPosition = true;
                st.X = 123;
                st.Y = 456;
                st.Scale = 125;
                st.Pinned = true;
                saveMap["demo-clock"] = st;
                if (!DesktopWidgetStore.SaveState(statePath, saveMap))
                    failures.Add("SaveState returned false");
                if (File.Exists(statePath + ".tmp"))
                    failures.Add("SaveState left .tmp file behind");

                Dictionary<string, WidgetInstanceState> loaded = DesktopWidgetStore.LoadState(statePath);
                WidgetInstanceState roundTrip;
                if (!loaded.TryGetValue("demo-clock", out roundTrip) || !roundTrip.Enabled || !roundTrip.Pinned || roundTrip.Scale != 125 || roundTrip.X != 123 || roundTrip.Y != 456)
                    failures.Add("LoadState round-trip mismatch");

                string realWidgetsDir = DesktopWidgetStore.DefaultWidgetsDir();
                string vinylJson = Path.Combine(realWidgetsDir, "vinyl-record", "widget.json");
                if (File.Exists(vinylJson))
                {
                    List<WidgetManifest> realDiscovered = DesktopWidgetStore.Discover(realWidgetsDir);
                    WidgetManifest vinyl = null;
                    foreach (WidgetManifest rm in realDiscovered)
                    {
                        if (string.Equals(rm.Id, "vinyl-record", StringComparison.OrdinalIgnoreCase))
                        {
                            vinyl = rm;
                            break;
                        }
                    }
                    if (vinyl == null)
                    {
                        failures.Add("Real vinyl-record widget failed discovery");
                    }
                    else
                    {
                        if (!vinyl.Capabilities.Contains("music")
                            || !vinyl.Capabilities.Contains("musiccontrol")
                            || !vinyl.Capabilities.Contains("mood")
                            || !vinyl.Capabilities.Contains("motion"))
                            failures.Add("Real vinyl-record missing expected capabilities");
                    }
                }
            }
            catch (Exception ex)
            {
                failures.Add("Exception: " + ex.Message);
            }
            finally
            {
                try
                {
                    if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true);
                }
                catch (Exception) { }
            }

            if (failures.Count > 0)
            {
                foreach (string f in failures) Console.WriteLine("WIDGETS_SELFTEST FAIL: " + f);
                return 1;
            }
            Console.WriteLine("WIDGETS_SELFTEST PASS");
            return 0;
        }
    }
}
