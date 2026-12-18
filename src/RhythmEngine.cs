using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// §3.7 P1 · 音游引擎宿主与游玩态调度中心。
    /// 默认关闭（rhythm_enabled=0）：零钩子、零窗口、零计时器、零建表。
    /// </summary>
    internal sealed class RhythmEngine : IDisposable
    {
        private readonly Dispatcher _dispatcher;
        private readonly Settings _config;
        private readonly PluginEventBus _bus;
        private readonly RhythmInputHook _hook;

        private bool _enabled;
        private bool _active;
        private int _offsetMs;
        private string _difficulty = "normal";
        private string _keys4k = "D,F,J,K";
        private string _stageMode = "desktop";
        private string _hotkey = "Alt+R";

        private bool _hidIconsOnEnter;
        private bool _liftedSurfaceOnEnter;
        private bool _tempClockActive;
        private RhythmStageWindow _stageWindow;
        private int _chartGen;

        private string _trackKey = "";
        private string _trackTitle = "";
        private string _trackArtist = "";
        private double _trackDurationMs;
        private string _trackLocalPath = "";
        private Dictionary<string, object> _lastChart;
        private int _lastCombo;
        private int _lastScore;
        private double _lastAcc = 100.0;
        private int _lastMilestoneCombo;
        private DateTime _lastJudgeBusUtc = DateTime.MinValue;
        private DateTime _lastIslandSyncUtc = DateTime.MinValue;
        private bool _musicPlaying;
        private bool _disposed;

        public Func<CoreSidecar> GetCore;
        public Func<WallpaperItem> GetCurrentWallpaper;
        public Func<WallpaperProperties> GetCurrentProperties;
        public Func<Surface> GetPrimarySurface;
        public Func<Audio> GetAudio;
        public Func<bool> GetUiMotion;
        public Func<Dictionary<string, object>> GetPropValues;
        public Func<bool> IsIconsVisible;
        public Func<bool> IsShelfActive;
        public Func<bool, string, bool> SetIconsVisible;
        public Action<int> SetTempClockHz;
        public Action ClearTempClockHz;
        public Action RequestPreparePlay;
        public Action RefreshWallpaperIfCapable;
        public Action<bool> SyncCoreFlag;
        public Action HotkeySyncNeeded;
        public Action RequestOpenMusicView;

        public event Action Changed;
        public event Action<string, string> Notice;

        public RhythmEngine(Dispatcher dispatcher, Settings config, PluginEventBus bus)
        {
            _dispatcher = dispatcher;
            _config = config;
            _bus = bus;
            _hook = new RhythmInputHook(dispatcher);
            _hook.KeyEdge += OnHookKeyEdge;
            _hook.EscapePressed += OnHookEscape;

            _enabled = config.GetBool("rhythm_enabled", false);
            _offsetMs = ClampOffset(config.GetInt("rhythm_offset_ms", 0));
            _difficulty = NormalizeDifficulty(config.Get("rhythm_difficulty", "normal"));
            _keys4k = NormalizeKeys4k(config.Get("rhythm_keys_4k", "D,F,J,K"));
            _stageMode = NormalizeStageMode(config.Get("rhythm_stage_mode", "desktop"));
            string hk = (config.Get("rhythm_hotkey", "Alt+R") ?? "Alt+R").Trim();
            _hotkey = hk.Length > 0 ? hk : "Alt+R";
        }

        public bool Enabled { get { return _enabled; } }
        public bool Active { get { return _active; } }
        public int OffsetMs { get { return _offsetMs; } }
        public string Difficulty { get { return _difficulty; } }
        public string Keys4k { get { return _keys4k; } }
        public string StageMode { get { return _stageMode; } }
        public string Hotkey { get { return _hotkey; } }
        public int LiveCombo { get { return _lastCombo; } }
        public int LiveScore { get { return _lastScore; } }
        public double LiveAcc { get { return _lastAcc; } }
        public string TrackKey { get { return _trackKey; } }
        public string TrackTitle { get { return _trackTitle; } }
        public string TrackLocalPath { get { return _trackLocalPath; } }
        public double TrackDurationMs { get { return _trackDurationMs; } }
        public Dictionary<string, object> LastChart { get { return _lastChart; } }

        public void ReloadChartIfActive()
        {
            if (_active) RequestChartAsync();
        }

        public bool IsCurrentWallpaperCapable()
        {
            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            return props != null && props.HasCapability("rhythm");
        }

        public static int ClampOffset(int ms)
        {
            if (ms < -200) return -200;
            if (ms > 200) return 200;
            return ms;
        }

        public static string NormalizeDifficulty(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "easy" || s == "hard") return s;
            return "normal";
        }

        public static string NormalizeStageMode(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "fullscreen") return "fullscreen";
            return "desktop";
        }

        public static string NormalizeKeys4k(string raw)
        {
            uint[] vks;
            string[] labels;
            RhythmInputHook.ParseKeyBindings(raw, 4, out vks, out labels);
            return string.Join(",", labels);
        }

        public string SetEnabled(bool enabled)
        {
            return SetEnabledInternal(enabled, true);
        }

        private string SetEnabledInternal(bool enabled, bool refreshWallpaper)
        {
            if (_enabled == enabled)
                return (enabled ? "音游引擎已启用" : "音游引擎已关闭（零开销）");

            _enabled = enabled;
            _config.Set("rhythm_enabled", enabled);
            _config.Save();

            if (SyncCoreFlag != null) SyncCoreFlag(enabled);

            if (enabled)
            {
                CoreSidecar core = GetCore != null ? GetCore() : null;
                if (core != null) core.EnsureStarted("rhythm");
            }
            if (!enabled && _active)
            {
                ExitPlayMode("disabled");
            }
            if (refreshWallpaper && enabled && IsCurrentWallpaperCapable() && RefreshWallpaperIfCapable != null)
            {
                RefreshWallpaperIfCapable();
            }

            SyncSidecarEnabled(enabled);
            if (HotkeySyncNeeded != null) HotkeySyncNeeded();
            if (IsCurrentWallpaperCapable()) PushStateToPage();
            RaiseChanged();
            Log.Write("rhythm: enabled=" + (enabled ? "1" : "0"));
            return enabled
                ? "已开启「音游引擎底座」（切换支持音游的壁纸后即可游玩）"
                : "已关闭「音游引擎底座」（零钩子、零建表、零额外开销）";
        }

        public bool EnableAndEnterPlayMode(string origin, out string message)
        {
            if (!_enabled)
            {
                SetEnabledInternal(true, false);
            }
            bool ok = EnterPlayMode(origin, out message);
            if (ok && !_musicPlaying)
            {
                message = "已开启并进入音游游玩（当前未放歌，需使用 Loom 内置音乐播放歌曲；按 Esc 退出）";
            }
            return ok;
        }

        public void OnMusicPlaybackChanged(bool playing)
        {
            if (_musicPlaying == playing) return;
            _musicPlaying = playing;
            if (IsCurrentWallpaperCapable()) PushStateToPage();
        }

        public void NotifyWallpaperChanged()
        {
            RaiseChanged();
            if (IsCurrentWallpaperCapable()) PushStateToPage();
        }

        public void SetOffsetMs(int ms)
        {
            int clamped = ClampOffset(ms);
            if (_offsetMs == clamped) return;
            _offsetMs = clamped;
            _config.Set("rhythm_offset_ms", clamped);
            _config.Save();
            if (_active) PushStateToPage();
            RaiseChanged();
        }

        public void SetDifficulty(string diff)
        {
            string norm = NormalizeDifficulty(diff);
            if (_difficulty == norm) return;
            _difficulty = norm;
            _config.Set("rhythm_difficulty", norm);
            _config.Save();
            if (_active) RequestChartAsync();
            RaiseChanged();
        }

        public void SetKeys4k(string keys)
        {
            string norm = NormalizeKeys4k(keys);
            if (_keys4k == norm) return;
            _keys4k = norm;
            _config.Set("rhythm_keys_4k", norm);
            _config.Save();
            if (_active)
            {
                InstallHookForCurrentMode();
                PushStateToPage();
            }
            RaiseChanged();
        }

        public void SetStageMode(string mode)
        {
            string norm = NormalizeStageMode(mode);
            if (_stageMode == norm) return;
            bool wasActive = _active;
            if (wasActive) ExitPlayMode("stage-mode-switch");
            _stageMode = norm;
            _config.Set("rhythm_stage_mode", norm);
            _config.Save();
            if (wasActive)
            {
                string msg;
                EnterPlayMode("stage-mode-switch", out msg);
            }
            RaiseChanged();
        }

        public void SetHotkey(string spec)
        {
            string clean = (spec ?? "").Trim();
            if (clean.Length == 0) clean = "off";
            _hotkey = clean;
            _config.Set("rhythm_hotkey", clean);
            _config.Save();
            if (HotkeySyncNeeded != null) HotkeySyncNeeded();
            RaiseChanged();
        }

        public bool TogglePlayMode(string origin, out string message)
        {
            if (_active)
            {
                ExitPlayMode(origin);
                message = "已退出音游游玩模式";
                return true;
            }
            return EnterPlayMode(origin, out message);
        }

        public bool EnterPlayMode(string origin, out string message)
        {
            if (!_enabled)
            {
                message = "请先在「桌面 → 组件」中开启「音游引擎底座」";
                return false;
            }
            if (_active)
            {
                message = "当前已在音游游玩模式中";
                return true;
            }
            WallpaperItem item = GetCurrentWallpaper != null ? GetCurrentWallpaper() : null;
            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            if (item == null || props == null || !props.HasCapability("rhythm"))
            {
                message = "当前壁纸未声明音游能力（wallpaper.json 需含 capabilities: [\"rhythm\"]）";
                return false;
            }

            if (RequestPreparePlay != null) RequestPreparePlay();

            _active = true;
            _lastCombo = 0;
            _lastScore = 0;
            _lastAcc = 100.0;
            _lastMilestoneCombo = 0;
            _lastChart = null;

            if (SetTempClockHz != null)
            {
                SetTempClockHz(60);
                _tempClockActive = true;
            }

            if (_stageMode == "fullscreen")
            {
                OpenStageWindow(item, props);
            }
            else
            {
                Surface surf = GetPrimarySurface != null ? GetPrimarySurface() : null;
                if (surf != null && surf.SetAboveIcons(true))
                {
                    _liftedSurfaceOnEnter = true;
                }
                bool shelfActive = IsShelfActive != null && IsShelfActive();
                bool iconsVis = IsIconsVisible != null && IsIconsVisible();
                if (!shelfActive && iconsVis && SetIconsVisible != null)
                {
                    if (SetIconsVisible(false, "rhythm"))
                        _hidIconsOnEnter = true;
                }
            }

            if (!InstallHookForCurrentMode())
            {
                Log.Write("rhythm: warning - keyboard hook failed to install; page click/fallback remains active");
            }

            PublishBusState();
            PushStateToPage();
            RequestChartAsync();
            RaiseChanged();

            message = "已进入音游游玩模式（按 Esc 或热键退出）";
            Log.Write("rhythm: enter play mode origin=" + (origin ?? "?") + " stage=" + _stageMode);
            return true;
        }

        public void ExitPlayMode(string origin)
        {
            if (!_active) return;
            _active = false;
            _chartGen++;

            _hook.Uninstall();

            if (_stageWindow != null)
            {
                try { _stageWindow.Dispose(); }
                catch (Exception) { }
                _stageWindow = null;
            }

            if (_liftedSurfaceOnEnter)
            {
                Surface surf = GetPrimarySurface != null ? GetPrimarySurface() : null;
                if (surf != null) surf.SetAboveIcons(false);
                _liftedSurfaceOnEnter = false;
            }

            if (_hidIconsOnEnter)
            {
                _hidIconsOnEnter = false;
                if (SetIconsVisible != null) SetIconsVisible(true, "rhythm-exit");
            }

            if (_tempClockActive)
            {
                _tempClockActive = false;
                if (ClearTempClockHz != null) ClearTempClockHz();
            }

            PushStateToPage();
            PublishBusState();
            RaiseChanged();
            Log.Write("rhythm: exit play mode origin=" + (origin ?? "?"));
        }

        public void OnFullscreenOrLock(bool active)
        {
            if (active && _active)
            {
                ExitPlayMode("fullscreen-or-lock");
            }
        }

        public void OnBossHide(bool hidden)
        {
            if (hidden && _active)
            {
                ExitPlayMode("boss-key");
            }
        }

        public void OnTrackChanged(string trackKey, string title, string artist, double durationMs, string localAudioPath)
        {
            string nextKey = trackKey ?? "";
            bool same = string.Equals(_trackKey, nextKey, StringComparison.Ordinal)
                && string.Equals(_trackTitle, title ?? "", StringComparison.Ordinal);
            _trackKey = nextKey;
            _trackTitle = title ?? "";
            _trackArtist = artist ?? "";
            _trackDurationMs = durationMs;
            _trackLocalPath = localAudioPath ?? "";
            if (_active && !same)
            {
                _lastCombo = 0;
                _lastScore = 0;
                _lastAcc = 100.0;
                _lastMilestoneCombo = 0;
                PushStateToPage();
                RequestChartAsync();
            }
            else if (!same && IsCurrentWallpaperCapable())
            {
                PushStateToPage();
            }
            RaiseChanged();
        }

        public void OnMusicTick(double positionMs, bool playing, double durationMs, Audio audio)
        {
            if (!_active || _disposed) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "rhythm-clock";
            msg["positionMs"] = Math.Round(positionMs, 2);
            msg["playing"] = playing;
            msg["durationMs"] = Math.Round(durationMs, 2);
            msg["hostMonoMs"] = Math.Round(Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency, 3);
            if (audio != null) audio.AddFields(msg, positionMs);
            PostToActiveTarget(msg);
        }

        public void OnPageReady()
        {
            if (!IsCurrentWallpaperCapable() && !_active) return;
            PushStateToPage();
            if (_active && _lastChart != null)
            {
                Dictionary<string, object> chartMsg = new Dictionary<string, object>(_lastChart);
                chartMsg["type"] = "rhythm-chart";
                PostToActiveTarget(chartMsg);
            }
        }

        public void OnPageMessage(string type, Dictionary<string, object> msg)
        {
            if (msg == null) return;
            if (type == "rhythm-enter")
            {
                string enterMsg;
                bool enterOk = EnableAndEnterPlayMode("wallpaper", out enterMsg);
                if (Notice != null && !string.IsNullOrEmpty(enterMsg))
                    Notice(enterMsg, enterOk ? "info" : "warn");
                return;
            }
            if (type == "rhythm-open-music")
            {
                Action openMusic = RequestOpenMusicView;
                if (openMusic != null) openMusic();
                return;
            }
            if (type == "rhythm-exit")
            {
                ExitPlayMode("page");
                return;
            }
            if (type == "rhythm-judge")
            {
                int combo = Int(msg, "combo");
                int score = Int(msg, "score");
                double acc = Num(msg, "acc", _lastAcc);
                _lastCombo = combo;
                _lastScore = score;
                _lastAcc = acc;

                DateTime now = DateTime.UtcNow;
                if ((now - _lastJudgeBusUtc).TotalMilliseconds >= 150.0)
                {
                    _lastJudgeBusUtc = now;
                    _bus.Publish(PluginEventBus.TopicRhythmJudge, msg);
                }
                if (combo >= 10 && combo % 10 == 0 && combo != _lastMilestoneCombo)
                {
                    _lastMilestoneCombo = combo;
                    Dictionary<string, object> comboPayload = new Dictionary<string, object>(msg);
                    comboPayload["milestone"] = combo;
                    _bus.Publish(PluginEventBus.TopicRhythmCombo, comboPayload);
                }
                if ((now - _lastIslandSyncUtc).TotalMilliseconds >= 250.0)
                {
                    _lastIslandSyncUtc = now;
                    RaiseChanged();
                }
                return;
            }
            if (type == "rhythm-result")
            {
                SaveResultToSidecar(msg);
                _bus.Publish(PluginEventBus.TopicRhythmResult, msg);
                int score = Int(msg, "score");
                int maxCombo = Int(msg, "maxCombo");
                string grade = Str(msg, "grade") ?? "C";
                if (Notice != null)
                    Notice(string.Format(CultureInfo.InvariantCulture, "音游结算：{0} 级 · {1} 分 · 最大连击 {2}", grade, score, maxCombo), "info");
                RaiseChanged();
            }
        }

        public void OnSidecarReady()
        {
            if (_enabled)
            {
                SyncSidecarEnabled(true);
                if (_active) RequestChartAsync();
            }
        }

        public Dictionary<string, object> PanelPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["enabled"] = _enabled;
            d["active"] = _active;
            d["capable"] = IsCurrentWallpaperCapable();
            d["offsetMs"] = _offsetMs;
            d["difficulty"] = _difficulty;
            d["keys4k"] = _keys4k;
            d["stageMode"] = _stageMode;
            d["hotkey"] = _hotkey;
            d["liveCombo"] = _lastCombo;
            d["liveScore"] = _lastScore;
            d["liveAcc"] = Math.Round(_lastAcc, 2);
            d["trackTitle"] = _trackTitle;
            return d;
        }

        public IslandRhythmSnapshot IslandSnapshot()
        {
            IslandRhythmSnapshot snap = new IslandRhythmSnapshot();
            snap.Enabled = _enabled;
            snap.Active = _active;
            snap.Capable = IsCurrentWallpaperCapable();
            snap.Combo = _lastCombo;
            snap.Score = _lastScore;
            snap.Acc = _lastAcc;
            snap.TrackTitle = _trackTitle;
            return snap;
        }

        private bool InstallHookForCurrentMode()
        {
            int lanes = 4;
            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            if (props != null && props.Rhythm != null) lanes = props.Rhythm.Lanes;
            uint[] vks;
            string[] labels;
            RhythmInputHook.ParseKeyBindings(_keys4k, lanes, out vks, out labels);
            return _hook.Install(vks, labels);
        }

        private void OnHookKeyEdge(int lane, uint vk, string keyName, bool isDown, double hostMonoMs)
        {
            if (!_active) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "rhythm-input";
            msg["action"] = isDown ? "down" : "up";
            msg["vk"] = (int)vk;
            msg["key"] = keyName;
            msg["lane"] = lane;
            msg["hostMonoMs"] = Math.Round(hostMonoMs, 3);
            PostToActiveTarget(msg);
        }

        private void OnHookEscape()
        {
            if (_active) ExitPlayMode("esc");
        }

        private void OpenStageWindow(WallpaperItem item, WallpaperProperties props)
        {
            if (_stageWindow != null)
            {
                try { _stageWindow.Dispose(); }
                catch (Exception) { }
                _stageWindow = null;
            }
            Audio audio = GetAudio != null ? GetAudio() : null;
            bool motion = GetUiMotion == null || GetUiMotion();
            Dictionary<string, object> propValues = GetPropValues != null ? GetPropValues() : null;
            _stageWindow = new RhythmStageWindow(
                item.MediaPath,
                audio,
                motion,
                propValues,
                OnPageMessage,
                OnPageReady);
            _stageWindow.Show();
        }

        private void PostToActiveTarget(Dictionary<string, object> payload)
        {
            if (_stageMode == "fullscreen" && _stageWindow != null)
            {
                _stageWindow.PostRhythmMessage(payload);
                return;
            }
            Surface surf = GetPrimarySurface != null ? GetPrimarySurface() : null;
            if (surf != null) surf.PostRhythmMessage(payload);
        }

        private void PushStateToPage()
        {
            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            int lanes = props != null && props.Rhythm != null ? props.Rhythm.Lanes : 4;
            uint[] vks;
            string[] labels;
            RhythmInputHook.ParseKeyBindings(_keys4k, lanes, out vks, out labels);

            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "rhythm-state";
            msg["enabled"] = _enabled;
            msg["active"] = _active;
            msg["musicPlaying"] = _musicPlaying;
            msg["hasTrack"] = !string.IsNullOrEmpty(_trackKey);
            msg["stageMode"] = _stageMode;
            msg["offsetMs"] = _offsetMs;
            msg["difficulty"] = _difficulty;
            msg["hotkey"] = _hotkey;
            msg["keys"] = labels;
            msg["trackKey"] = _trackKey;
            msg["title"] = _trackTitle;
            msg["artist"] = _trackArtist;
            msg["durationMs"] = Math.Round(_trackDurationMs, 1);
            msg["bpm"] = _lastChart != null ? Num(_lastChart, "bpm", 120.0) : 120.0;
            PostToActiveTarget(msg);
        }

        private void PublishBusState()
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["enabled"] = _enabled;
            msg["active"] = _active;
            msg["stageMode"] = _stageMode;
            msg["trackKey"] = _trackKey;
            msg["title"] = _trackTitle;
            _bus.Publish(PluginEventBus.TopicRhythmState, msg);
        }

        private void SyncSidecarEnabled(bool enabled)
        {
            CoreSidecar core = GetCore != null ? GetCore() : null;
            if (core == null || !core.Ready) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["enabled"] = enabled;
            core.PostJson("/v1/rhythm/enable", body, 4000, delegate(Dictionary<string, object> json, string err)
            {
                if (err != null) Log.Write("rhythm: sidecar sync failed: " + err);
            });
        }

        private void RequestChartAsync()
        {
            if (!_active) return;
            CoreSidecar core = GetCore != null ? GetCore() : null;
            if (core == null || !core.Ready)
            {
                PushFallbackFftChart();
                return;
            }
            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            string modeId = props != null && props.Rhythm != null ? props.Rhythm.ModeId : "4k-fall";
            int lanes = props != null && props.Rhythm != null ? props.Rhythm.Lanes : 4;

            int gen = ++_chartGen;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["trackKey"] = _trackKey;
            body["modeId"] = modeId;
            body["difficulty"] = _difficulty;
            body["lanes"] = lanes;
            body["audioPath"] = _trackLocalPath;
            body["durationMs"] = Math.Round(_trackDurationMs);

            core.PostJson("/v1/rhythm/chart", body, 6000, delegate(Dictionary<string, object> json, string err)
            {
                _dispatcher.BeginInvoke((Action)delegate
                {
                    if (!_active || gen != _chartGen) return;
                    if (err != null || json == null)
                    {
                        PushFallbackFftChart();
                        return;
                    }
                    object rawChart;
                    Dictionary<string, object> chart = json.TryGetValue("chart", out rawChart)
                        ? rawChart as Dictionary<string, object>
                        : null;
                    if (chart == null)
                    {
                        PushFallbackFftChart();
                        return;
                    }
                    _lastChart = chart;
                    Dictionary<string, object> chartMsg = new Dictionary<string, object>(chart);
                    chartMsg["type"] = "rhythm-chart";
                    PostToActiveTarget(chartMsg);
                    PushStateToPage();
                });
            });
        }

        private void PushFallbackFftChart()
        {
            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            int lanes = props != null && props.Rhythm != null ? props.Rhythm.Lanes : 4;
            Dictionary<string, object> chart = new Dictionary<string, object>();
            chart["chartId"] = "fft:" + (_trackKey.Length > 0 ? _trackKey : "standby");
            chart["source"] = "fft";
            chart["bpm"] = 120;
            chart["offsetMs"] = 0;
            chart["difficulty"] = _difficulty;
            chart["lanes"] = lanes;
            chart["chartHash"] = "fft";
            chart["notes"] = new object[0];
            _lastChart = chart;

            Dictionary<string, object> chartMsg = new Dictionary<string, object>(chart);
            chartMsg["type"] = "rhythm-chart";
            PostToActiveTarget(chartMsg);
        }

        private void SaveResultToSidecar(Dictionary<string, object> msg)
        {
            CoreSidecar core = GetCore != null ? GetCore() : null;
            if (core == null || !core.Ready) return;

            WallpaperProperties props = GetCurrentProperties != null ? GetCurrentProperties() : null;
            string defaultMode = props != null && props.Rhythm != null ? props.Rhythm.ModeId : "4k-fall";
            string tk = Str(msg, "trackKey");
            if (string.IsNullOrEmpty(tk)) tk = _trackKey;
            if (string.IsNullOrEmpty(tk)) tk = "standby";

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["trackKey"] = tk;
            body["modeId"] = Str(msg, "modeId") ?? defaultMode;
            body["chartHash"] = Str(msg, "chartHash") ?? (_lastChart != null ? (Str(_lastChart, "chartHash") ?? "fft") : "fft");
            body["score"] = Int(msg, "score");
            body["maxCombo"] = Int(msg, "maxCombo");
            body["acc"] = Num(msg, "acc", 0);
            body["grade"] = Str(msg, "grade") ?? "C";
            body["perfect"] = Int(msg, "perfect");
            body["good"] = Int(msg, "good");
            body["miss"] = Int(msg, "miss");
            body["completed"] = Bool(msg, "completed");

            core.PostJson("/v1/rhythm/score", body, 5000, delegate(Dictionary<string, object> json, string err)
            {
                if (err != null) Log.Write("rhythm: save score failed: " + err);
            });
        }

        private void RaiseChanged()
        {
            Action h = Changed;
            if (h != null) h();
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            return d.TryGetValue(key, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : null;
        }

        private static int Int(Dictionary<string, object> d, string key)
        {
            if (d == null) return 0;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return 0;
            double n;
            return double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out n)
                ? (int)Math.Round(n)
                : 0;
        }

        private static double Num(Dictionary<string, object> d, string key, double fallback)
        {
            if (d == null) return fallback;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            double n;
            return double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out n)
                ? n
                : fallback;
        }

        private static bool Bool(Dictionary<string, object> d, string key)
        {
            if (d == null) return false;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return false;
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
            return s == "true" || s == "1";
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            ExitPlayMode("dispose");
            _hook.Dispose();
        }

        /// <summary>独立全屏 Topmost 舞台窗（rhythm_stage_mode=fullscreen）。</summary>
        private sealed class RhythmStageWindow : Window, IDisposable
        {
            private readonly WebWallpaper _source;
            private bool _closed;

            public RhythmStageWindow(
                string mediaPath,
                Audio audio,
                bool motion,
                Dictionary<string, object> propValues,
                Action<string, Dictionary<string, object>> onMessage,
                Action onReady)
            {
                WindowStyle = WindowStyle.None;
                ResizeMode = ResizeMode.NoResize;
                ShowInTaskbar = false;
                Topmost = true;
                Background = Brushes.Black;

                WF.Screen screen = WF.Screen.PrimaryScreen;
                System.Drawing.Rectangle bounds = screen != null
                    ? screen.Bounds
                    : new System.Drawing.Rectangle(0, 0, (int)SystemParameters.PrimaryScreenWidth, (int)SystemParameters.PrimaryScreenHeight);

                double w = SystemParameters.PrimaryScreenWidth > 0 ? SystemParameters.PrimaryScreenWidth : bounds.Width;
                double h = SystemParameters.PrimaryScreenHeight > 0 ? SystemParameters.PrimaryScreenHeight : bounds.Height;
                Left = 0;
                Top = 0;
                Width = w;
                Height = h;

                _source = new WebWallpaper(mediaPath, w, h, bounds, null, false, null);
                _source.ClockHz = 60;
                _source.Audio = audio;
                _source.Motion = motion;
                _source.WebViewSuspend = false;
                _source.FreezeWatchdog = false;
                _source.SyncLayoutOnReady = false;
                _source.RhythmBridgeEnabled = true;
                _source.RhythmMessage = onMessage;
                _source.RhythmPageReady = delegate
                {
                    if (propValues != null) _source.SetProperties(propValues);
                    if (onReady != null) onReady();
                };

                Grid root = new Grid();
                root.Background = Brushes.Black;
                root.Children.Add(_source.Visual);
                Content = root;

                Loaded += delegate
                {
                    _source.Start();
                };
            }

            public void PostRhythmMessage(Dictionary<string, object> payload)
            {
                if (!_closed) _source.PostRhythmMessage(payload);
            }

            public void Dispose()
            {
                if (_closed) return;
                _closed = true;
                try { _source.Dispose(); } catch (Exception) { }
                try { Close(); } catch (Exception) { }
            }
        }
    }
}
