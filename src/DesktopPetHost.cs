using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// §3.7 P2 企鹅伴侣桌宠宿主管理器：
    /// 默认关闭（pet_enabled=0）即零窗口、零 WebView2、零计时器、零事件订阅。
    /// </summary>
    internal sealed class DesktopPetHost : IDisposable
    {
        private readonly Dispatcher _dispatcher;
        private readonly Settings _config;
        private readonly PluginEventBus _bus;
        private readonly string _petDir;
        private readonly string _storePath;
        private readonly List<IDisposable> _busSubs = new List<IDisposable>();
        private readonly PetCheerPolicy _cheerPolicy = new PetCheerPolicy();
        private readonly double[] _barsBuf = new double[4];

        private List<PetSkinManifest> _skins = new List<PetSkinManifest>();
        private DesktopPetState _state = new DesktopPetState();
        private DesktopPetWindow _window;

        private bool _enabled;
        private string _skinId = "default-penguin";
        private bool _clickThrough;
        private int _scale = 100;
        private bool _aiChatEnabled = true;
        private string _voiceMode = "off";
        private string _hotkey = "off";
        private bool _motion = true;
        private bool _webViewSuspend = true;

        private string _moodHex = "";
        private string _wallpaperHex = "";
        private bool _fullscreenOrLocked;
        private bool _bossHidden;
        private bool _rhythmWatching;
        private bool _musicPlaying;
        private string _musicTitle = "";
        private DateTime _lastTickUtc = DateTime.MinValue;
        private bool _lastTickWasPlaying;
        private bool _disposed;

        public event Action Changed;
        public event Action<string, string> Notice;
        public event Action RequestOpenPanel;
        public Action HotkeySyncNeeded;

        public DesktopPetHost(
            Dispatcher dispatcher,
            Settings config,
            PluginEventBus bus,
            string petDir,
            string storePath)
        {
            _dispatcher = dispatcher;
            _config = config;
            _bus = bus;
            _petDir = petDir;
            _storePath = storePath;

            _state = DesktopPetStore.LoadState(storePath);
            RefreshSkinsInternal();
        }

        public bool Enabled { get { return _enabled; } }
        public bool Running { get { return _window != null; } }
        public string SkinId { get { return _skinId; } }
        public bool ClickThrough { get { return _clickThrough; } }
        public int Scale { get { return _scale; } }
        public bool AiChatEnabled { get { return _aiChatEnabled; } }
        public string VoiceMode { get { return _voiceMode; } }
        public string Hotkey { get { return _hotkey; } }
        public int BusSubscriptionCount { get { return _busSubs.Count; } }

        public void Configure(
            bool enabled,
            string skinId,
            bool clickThrough,
            int scale,
            bool aiChatEnabled,
            string voiceMode,
            string hotkey,
            bool motion,
            bool webViewSuspend)
        {
            _enabled = enabled;
            _skinId = ResolveValidSkinId(skinId);
            _clickThrough = clickThrough;
            _scale = DesktopPetPolicy.ClampScale(scale);
            _aiChatEnabled = aiChatEnabled;
            _voiceMode = DesktopPetPolicy.NormalizeVoiceMode(voiceMode);
            string hk = (hotkey ?? "off").Trim();
            _hotkey = hk.Length > 0 ? hk : "off";
            _motion = motion;
            _webViewSuspend = webViewSuspend;

            if (!_enabled || _disposed)
            {
                TeardownRuntime();
                return;
            }
            EnsureRuntime();
        }

        public string SetEnabled(bool enabled)
        {
            if (_enabled == enabled)
                return enabled ? "企鹅伴侣桌宠运行中" : "企鹅伴侣桌宠已关闭（零开销）";

            _enabled = enabled;
            if (_config != null)
            {
                _config.Set("pet_enabled", enabled);
                _config.Save();
            }

            if (!enabled)
            {
                TeardownRuntime();
            }
            else
            {
                RefreshSkinsInternal();
                _skinId = ResolveValidSkinId(_skinId);
                EnsureRuntime();
            }

            if (HotkeySyncNeeded != null) HotkeySyncNeeded();
            RaiseChanged();
            Log.Write("pet: enabled=" + (enabled ? "1" : "0"));
            return enabled
                ? "已召唤「企鹅伴侣桌宠」（支持拖拽、摸头与音游应援）"
                : "已关闭「企鹅伴侣桌宠」（零窗口、零 WebView2、零额外开销）";
        }

        public void SetSkin(string skinId)
        {
            string resolved = ResolveValidSkinId(skinId);
            if (string.Equals(_skinId, resolved, StringComparison.OrdinalIgnoreCase)) return;
            _skinId = resolved;
            _state.LastSkin = resolved;
            SaveState();
            if (_config != null)
            {
                _config.Set("pet_skin", resolved);
                _config.Save();
            }
            if (_window != null)
            {
                _window.SetSkin(FindSkin(resolved));
            }
            RaiseChanged();
        }

        public void SetScale(int scale)
        {
            int clamped = DesktopPetPolicy.ClampScale(scale);
            if (_scale == clamped) return;
            _scale = clamped;
            if (_config != null)
            {
                _config.Set("pet_scale", clamped);
                _config.Save();
            }
            if (_window != null) _window.SetScale(clamped);
            RaiseChanged();
        }

        public void SetClickThrough(bool clickThrough)
        {
            if (_clickThrough == clickThrough) return;
            _clickThrough = clickThrough;
            if (_config != null)
            {
                _config.Set("pet_click_through", clickThrough);
                _config.Save();
            }
            if (_window != null) _window.SetClickThroughLocked(clickThrough);
            RaiseChanged();
        }

        public void SetAiChatEnabled(bool enabled)
        {
            if (_aiChatEnabled == enabled) return;
            _aiChatEnabled = enabled;
            if (_config != null)
            {
                _config.Set("pet_ai_chat_enabled", enabled);
                _config.Save();
            }
            RaiseChanged();
        }

        public void SetVoiceMode(string mode)
        {
            string norm = DesktopPetPolicy.NormalizeVoiceMode(mode);
            if (_voiceMode == norm) return;
            _voiceMode = norm;
            if (_config != null)
            {
                _config.Set("pet_voice_mode", norm);
                _config.Save();
            }
            RaiseChanged();
        }

        public void SetHotkey(string spec)
        {
            string clean = (spec ?? "").Trim();
            if (clean.Length == 0) clean = "off";
            _hotkey = clean;
            if (_config != null)
            {
                _config.Set("pet_hotkey", clean);
                _config.Save();
            }
            if (HotkeySyncNeeded != null) HotkeySyncNeeded();
            RaiseChanged();
        }

        public void SetMotion(bool motion)
        {
            _motion = motion;
            if (_window != null) _window.PushTheme(ResolveAccentHex(), _motion);
        }

        public void SetWebViewSuspend(bool webViewSuspend)
        {
            _webViewSuspend = webViewSuspend;
            if (_window != null) _window.WebViewSuspend = webViewSuspend;
        }

        public void SetMoodColor(string hex)
        {
            _moodHex = hex ?? "";
            if (_window != null) _window.PushTheme(ResolveAccentHex(), _motion);
        }

        public void SetWallpaperColor(string hex)
        {
            _wallpaperHex = hex ?? "";
            if (_window != null) _window.PushTheme(ResolveAccentHex(), _motion);
        }

        public void OnMusicTick(double positionMs, bool playing, double durationMs, Audio audio)
        {
            if (!_enabled || _disposed || _fullscreenOrLocked || _bossHidden || _window == null) return;

            if (!playing)
            {
                if (_lastTickWasPlaying)
                {
                    _lastTickWasPlaying = false;
                    _window.PushMusicTick(false, 0.0, 0.0);
                }
                return;
            }

            DateTime utcNow = DateTime.UtcNow;
            if ((utcNow - _lastTickUtc).TotalMilliseconds < 120.0) return;
            _lastTickUtc = utcNow;
            _lastTickWasPlaying = true;

            double energy = 0.0;
            double beat = 0.0;
            bool gotAudio = audio != null && audio.TryGetBars(positionMs, _barsBuf);
            if (gotAudio)
            {
                energy = (_barsBuf[0] + _barsBuf[1] + _barsBuf[2] + _barsBuf[3]) * 0.25;
                beat = _barsBuf[0] > 0.65 ? _barsBuf[0] : 0.0;
            }
            else
            {
                double t = positionMs * 0.0055;
                energy = 0.35 + 0.22 * Math.Sin(t);
                beat = Math.Sin(t * 2.0) > 0.85 ? 0.75 : 0.0;
            }
            _window.PushMusicTick(true, energy, beat);
        }

        public void OnFullscreenOrLock(bool active)
        {
            if (_fullscreenOrLocked == active) return;
            _fullscreenOrLocked = active;
            if (_window != null)
            {
                bool vis = !active && !_bossHidden;
                _window.SetHostVisible(vis, active ? "fullscreen-or-lock" : "resume");
            }
        }

        public void Pat()
        {
            _state.Affection++;
            SaveState();
            if (_window != null)
            {
                _window.PushBubble("咕叽~ 好感度 +1（当前 " + _state.Affection + "）", "happy", "heart", 2200, 3400);
            }
            RaiseChanged();
        }

        public void Feed()
        {
            _state.Affection += 3;
            SaveState();
            if (_window != null)
            {
                _window.PushBubble("啊呜！脆脆的小鱼干真香！好感度 +3 ♪", "happy", "fish", 2600, 3800);
            }
            RaiseChanged();
        }

        public void ResetPosition()
        {
            if (_window != null) _window.ResetToTaskbar();
            if (Notice != null) Notice("已将企鹅桌宠归位到任务栏上方", "info");
        }

        public void Reload()
        {
            RefreshSkinsInternal();
            _skinId = ResolveValidSkinId(_skinId);
            if (_window != null)
            {
                _window.SetSkin(FindSkin(_skinId));
                _window.Reload();
            }
            RaiseChanged();
        }

        public int RescanSkins()
        {
            RefreshSkinsInternal();
            _skinId = ResolveValidSkinId(_skinId);
            if (_window != null) _window.SetSkin(FindSkin(_skinId));
            RaiseChanged();
            return _skins.Count;
        }

        public Dictionary<string, object> PanelPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["enabled"] = _enabled;
            d["running"] = _window != null;
            d["skin"] = _skinId;
            d["scale"] = _scale;
            d["clickThrough"] = _clickThrough;
            d["aiChatEnabled"] = _aiChatEnabled;
            d["voiceMode"] = _voiceMode;
            d["hotkey"] = _hotkey;
            d["affection"] = _state != null ? _state.Affection : 0;
            d["rhythmWatching"] = _rhythmWatching;

            List<object> skinItems = new List<object>();
            for (int i = 0; i < _skins.Count; i++)
            {
                PetSkinManifest sm = _skins[i];
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["id"] = sm.Id;
                item["name"] = sm.Name;
                item["renderer"] = sm.Renderer;
                skinItems.Add(item);
            }
            d["skins"] = skinItems.ToArray();
            return d;
        }

        private void EnsureRuntime()
        {
            if (_disposed) return;
            EnsureBusSubscriptions();
            if (_window == null)
            {
                PetSkinManifest skin = FindSkin(_skinId);
                DesktopPetWindow win = new DesktopPetWindow(
                    _petDir,
                    skin,
                    _state,
                    _scale,
                    _clickThrough,
                    _motion,
                    _webViewSuspend,
                    ResolveAccentHex());
                win.PositionCommitted += delegate(double x, double y)
                {
                    _state.X = x;
                    _state.Y = y;
                    _state.HasPosition = true;
                    SaveState();
                };
                win.ClickThroughToggleRequested += delegate(bool locked)
                {
                    SetClickThrough(locked);
                    if (Notice != null) Notice(locked ? "企鹅桌宠已锁定鼠标穿透" : "企鹅桌宠已恢复实体交互", "info");
                };
                win.ResetPositionRequested += delegate { ResetPosition(); };
                win.ReloadRequested += delegate { Reload(); };
                win.OpenPanelRequested += delegate { if (RequestOpenPanel != null) RequestOpenPanel(); };
                win.DisablePetRequested += delegate
                {
                    string msg = SetEnabled(false);
                    if (Notice != null) Notice(msg, "info");
                };
                win.PatRequested += delegate { Pat(); };
                win.FeedRequested += delegate { Feed(); };

                _window = win;
                if (_fullscreenOrLocked || _bossHidden)
                {
                    _window.SetHostVisible(false, _bossHidden ? "boss-key" : "fullscreen-or-lock");
                }
                else
                {
                    _window.Show();
                }
                _window.PushMusicState(_musicPlaying, _musicTitle);
            }
        }

        private void TeardownRuntime()
        {
            UnsubscribeBus();
            _rhythmWatching = false;
            _cheerPolicy.Reset();
            if (_window != null)
            {
                try { _window.Dispose(); }
                catch (Exception) { }
                _window = null;
            }
        }

        private void EnsureBusSubscriptions()
        {
            if (_bus == null || _busSubs.Count > 0) return;

            _busSubs.Add(_bus.Subscribe(PluginEventBus.TopicMusicState, delegate(string topic, Dictionary<string, object> p)
            {
                DispatchUi(delegate { OnBusMusicState(p); });
            }));
            _busSubs.Add(_bus.Subscribe(PluginEventBus.TopicRhythmState, delegate(string topic, Dictionary<string, object> p)
            {
                DispatchUi(delegate { OnBusRhythmState(p); });
            }));
            _busSubs.Add(_bus.Subscribe(PluginEventBus.TopicRhythmJudge, delegate(string topic, Dictionary<string, object> p)
            {
                DispatchUi(delegate { OnBusRhythmJudge(p); });
            }));
            _busSubs.Add(_bus.Subscribe(PluginEventBus.TopicRhythmCombo, delegate(string topic, Dictionary<string, object> p)
            {
                DispatchUi(delegate { OnBusRhythmCombo(p); });
            }));
            _busSubs.Add(_bus.Subscribe(PluginEventBus.TopicRhythmResult, delegate(string topic, Dictionary<string, object> p)
            {
                DispatchUi(delegate { OnBusRhythmResult(p); });
            }));
            _busSubs.Add(_bus.Subscribe(PluginEventBus.TopicBossHide, delegate(string topic, Dictionary<string, object> p)
            {
                DispatchUi(delegate { OnBusBossHide(p); });
            }));
        }

        private void UnsubscribeBus()
        {
            for (int i = 0; i < _busSubs.Count; i++)
            {
                try { _busSubs[i].Dispose(); }
                catch (Exception) { }
            }
            _busSubs.Clear();
        }

        private void DispatchUi(Action act)
        {
            if (_disposed || !_enabled) return;
            if (_dispatcher == null || _dispatcher.CheckAccess()) act();
            else _dispatcher.BeginInvoke(act);
        }

        private void OnBusMusicState(Dictionary<string, object> p)
        {
            _musicPlaying = Bool(p, "playing");
            _musicTitle = Str(p, "title") ?? "";
            if (_window != null) _window.PushMusicState(_musicPlaying, _musicTitle);
        }

        private void OnBusRhythmState(Dictionary<string, object> p)
        {
            bool active = Bool(p, "active");
            _rhythmWatching = active;
            _cheerPolicy.Reset();
            if (_window != null)
            {
                _window.MoveToRhythmEdge(active);
                string title = Str(p, "title") ?? "";
                string bubble = active
                    ? (title.Length > 0 ? "《" + title + "》开打！我在边上给你加油~" : "音游开始啦！冲呀~")
                    : "";
                _window.PushRhythmEvent(active, active ? "cheer" : (_musicPlaying ? "listen" : "idle"), bubble, active ? "star" : "", active ? 2200 : 0);
            }
            RaiseChanged();
        }

        private void OnBusRhythmJudge(Dictionary<string, object> p)
        {
            if (!_rhythmWatching || _window == null) return;
            string judge = Str(p, "judge") ?? "";
            int combo = Int(p, "combo");
            string bubble;
            if (_cheerPolicy.EvaluateJudge(DateTime.UtcNow, judge, combo, out bubble))
            {
                _window.PushRhythmEvent(true, "cheer", bubble, "star", 2200);
            }
        }

        private void OnBusRhythmCombo(Dictionary<string, object> p)
        {
            if (!_rhythmWatching || _window == null) return;
            int milestone = Int(p, "milestone");
            if (milestone <= 0) milestone = Int(p, "combo");
            string bubble;
            if (_cheerPolicy.EvaluateComboMilestone(DateTime.UtcNow, milestone, out bubble))
            {
                _window.PushRhythmEvent(true, "cheer", bubble, "star", 2200);
            }
        }

        private void OnBusRhythmResult(Dictionary<string, object> p)
        {
            if (_window == null) return;
            string grade = Str(p, "grade") ?? "C";
            int score = Int(p, "score");
            int maxCombo = Int(p, "maxCombo");
            string pose;
            string bubble;
            PetCheerPolicy.EvaluateResult(grade, score, maxCombo, out pose, out bubble);
            _window.PushRhythmEvent(_rhythmWatching, pose, bubble, pose == "happy" ? "heart" : "star", 3600);
        }

        private void OnBusBossHide(Dictionary<string, object> p)
        {
            bool hidden = Bool(p, "hidden");
            if (_bossHidden == hidden) return;
            _bossHidden = hidden;
            if (_window != null)
            {
                bool vis = !hidden && !_fullscreenOrLocked;
                _window.SetHostVisible(vis, hidden ? "boss-key" : "boss-restore");
            }
        }

        private void RefreshSkinsInternal()
        {
            _skins = DesktopPetStore.DiscoverSkins(_petDir);
        }

        private string ResolveValidSkinId(string wanted)
        {
            string clean = DesktopPetPolicy.SanitizeSkinId(wanted);
            if (clean.Length > 0 && FindSkin(clean) != null) return clean;
            if (_skins.Count > 0) return _skins[0].Id;
            return "default-penguin";
        }

        private PetSkinManifest FindSkin(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            for (int i = 0; i < _skins.Count; i++)
            {
                if (string.Equals(_skins[i].Id, id, StringComparison.OrdinalIgnoreCase))
                    return _skins[i];
            }
            return null;
        }

        private string ResolveAccentHex()
        {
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

        private void SaveState()
        {
            DesktopPetStore.SaveState(_storePath, _state);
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
            TeardownRuntime();
        }
    }

    internal static class DesktopPetSelfTest
    {
        public static int Run()
        {
            List<string> failures = new List<string>();
            string tempDir = Path.Combine(Path.GetTempPath(), "pw-pet-selftest-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            try
            {
                // 1. Scale / voice / skin ID policy
                if (DesktopPetPolicy.ClampScale(10) != 75 || DesktopPetPolicy.ClampScale(300) != 150)
                    failures.Add("ClampScale out of bounds");
                if (DesktopPetPolicy.NormalizeVoiceMode("TTS") != "tts" || DesktopPetPolicy.NormalizeVoiceMode("bad") != "off")
                    failures.Add("NormalizeVoiceMode mismatch");
                if (DesktopPetPolicy.SanitizeSkinId("Default-Penguin_1") != "default-penguin_1")
                    failures.Add("SanitizeSkinId valid mismatch");
                if (DesktopPetPolicy.SanitizeSkinId("../evil") != "" || DesktopPetPolicy.SanitizeSkinId("a b") != "")
                    failures.Add("SanitizeSkinId failed to reject invalid id");

                // 2. Skin asset path traversal checks & discovery
                Directory.CreateDirectory(tempDir);
                string petDir = Path.Combine(tempDir, "penguin-pet");
                string goodSkinDir = Path.Combine(petDir, "skins", "good-skin");
                string badSkinDir = Path.Combine(petDir, "skins", "bad-skin");
                Directory.CreateDirectory(Path.Combine(goodSkinDir, "sprites"));
                Directory.CreateDirectory(badSkinDir);

                File.WriteAllBytes(Path.Combine(goodSkinDir, "sprites", "idle.png"), new byte[] { 0x89, 0x50, 0x4E, 0x47 });
                File.WriteAllText(Path.Combine(goodSkinDir, "skin.json"),
                    "{\"id\":\"good-skin\",\"name\":\"Good\",\"renderer\":\"spritesheet\",\"states\":{\"idle\":{\"sheet\":\"sprites/idle.png\",\"frames\":1,\"fps\":4}}}");

                File.WriteAllBytes(Path.Combine(tempDir, "escape.png"), new byte[] { 0x89, 0x50, 0x4E, 0x47 });
                File.WriteAllText(Path.Combine(badSkinDir, "skin.json"),
                    "{\"id\":\"bad-skin\",\"name\":\"Bad\",\"states\":{\"idle\":{\"sheet\":\"../../../escape.png\",\"frames\":1,\"fps\":4}}}");

                string ignored;
                if (DesktopPetPolicy.IsSafeSkinAssetPath(badSkinDir, "../escape.png", out ignored))
                    failures.Add("IsSafeSkinAssetPath accepted parent traversal");
                if (DesktopPetPolicy.IsSafeSkinAssetPath(badSkinDir, "C:\\Windows\\win.png", out ignored))
                    failures.Add("IsSafeSkinAssetPath accepted rooted path");
                if (DesktopPetPolicy.IsSafeSkinAssetPath(goodSkinDir, "https://example.com/a.png", out ignored))
                    failures.Add("IsSafeSkinAssetPath accepted URL");
                if (DesktopPetPolicy.IsSafeSkinAssetPath(goodSkinDir, "sprites/evil.js", out ignored))
                    failures.Add("IsSafeSkinAssetPath accepted .js asset");
                if (!DesktopPetPolicy.IsSafeSkinAssetPath(goodSkinDir, "sprites/idle.png", out ignored))
                    failures.Add("IsSafeSkinAssetPath rejected valid sprites/idle.png");

                List<PetSkinManifest> discovered = DesktopPetStore.DiscoverSkins(petDir);
                if (discovered.Count != 1 || discovered[0].Id != "good-skin")
                    failures.Add("DiscoverSkins count/id mismatch: " + discovered.Count);

                // Verify real shipped default-penguin skin if present
                string realPetDir = DesktopPetStore.DefaultPetDir();
                if (Directory.Exists(DesktopPetStore.DefaultSkinsDir(realPetDir)))
                {
                    List<PetSkinManifest> realSkins = DesktopPetStore.DiscoverSkins(realPetDir);
                    bool foundDefault = false;
                    foreach (PetSkinManifest rm in realSkins)
                    {
                        if (string.Equals(rm.Id, "default-penguin", StringComparison.OrdinalIgnoreCase))
                        {
                            foundDefault = rm.States.ContainsKey("idle")
                                && rm.States.ContainsKey("walk")
                                && rm.States.ContainsKey("listen")
                                && rm.States.ContainsKey("cheer")
                                && rm.States.ContainsKey("happy")
                                && rm.States.ContainsKey("drag");
                            break;
                        }
                    }
                    if (!foundDefault) failures.Add("Real default-penguin skin failed discovery or missing states");
                }

                // 3. Atomic desktop-pet.json state round-trip
                string statePath = Path.Combine(tempDir, "desktop-pet.json");
                DesktopPetState st = new DesktopPetState();
                st.HasPosition = true;
                st.X = 1120.5;
                st.Y = 760.0;
                st.Affection = 9;
                st.LastSkin = "good-skin";
                if (!DesktopPetStore.SaveState(statePath, st))
                    failures.Add("DesktopPetStore.SaveState returned false");
                if (File.Exists(statePath + ".tmp"))
                    failures.Add("DesktopPetStore.SaveState left .tmp behind");
                DesktopPetState loaded = DesktopPetStore.LoadState(statePath);
                if (!loaded.HasPosition || loaded.X != 1120.5 || loaded.Y != 760.0 || loaded.Affection != 9 || loaded.LastSkin != "good-skin")
                    failures.Add("DesktopPetStore.LoadState round-trip mismatch");

                // 4. Dynamic WS_EX_TRANSPARENT policy + real WPF HWND toggle + zero residual window
                Rect hitBox = new Rect(46, 98, 148, 168);
                Rect bubble = new Rect(14, 8, 212, 56);
                if (!DesktopPetPolicy.ShouldEnableClickThrough(true, true, true))
                    failures.Add("Click-through lock must always enable WS_EX_TRANSPARENT");
                if (!DesktopPetPolicy.ShouldEnableClickThrough(false, false, false))
                    failures.Add("Cursor away from window must enable WS_EX_TRANSPARENT");
                if (!DesktopPetPolicy.ShouldEnableClickThrough(false, true,
                    DesktopPetPolicy.IsPointInInteractiveRegion(10, 10, hitBox, bubble, false)))
                    failures.Add("Transparent empty margin must enable WS_EX_TRANSPARENT");
                if (DesktopPetPolicy.ShouldEnableClickThrough(false, true,
                    DesktopPetPolicy.IsPointInInteractiveRegion(100, 160, hitBox, bubble, false)))
                    failures.Add("Penguin body hitBox must disable WS_EX_TRANSPARENT");
                if (DesktopPetPolicy.ShouldEnableClickThrough(false, true,
                    DesktopPetPolicy.IsPointInInteractiveRegion(60, 24, hitBox, bubble, true)))
                    failures.Add("Visible bubble must disable WS_EX_TRANSPARENT");

                DesktopPetWindow testWin = new DesktopPetWindow(
                    petDir,
                    discovered.Count > 0 ? discovered[0] : null,
                    loaded,
                    100,
                    false,
                    true,
                    true,
                    "#5CE1E6");
                testWin.Left = -20000;
                testWin.Top = -20000;
                IntPtr hwnd = new WindowInteropHelper(testWin).EnsureHandle();
                if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd))
                {
                    failures.Add("DesktopPetWindow failed to create HWND");
                }
                else
                {
                    int exInit = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                    if ((exInit & Native.WS_EX_TRANSPARENT) == 0 || (exInit & Native.WS_EX_NOACTIVATE) == 0)
                        failures.Add("DesktopPetWindow missing initial WS_EX_TRANSPARENT or WS_EX_NOACTIVATE");

                    testWin.ApplyClickThroughBit(false);
                    int exInteractive = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                    if ((exInteractive & Native.WS_EX_TRANSPARENT) != 0 || testWin.IsClickThroughApplied)
                        failures.Add("DesktopPetWindow failed to clear WS_EX_TRANSPARENT for hitBox");

                    testWin.ApplyClickThroughBit(true);
                    int exThrough = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                    if ((exThrough & Native.WS_EX_TRANSPARENT) == 0 || !testWin.IsClickThroughApplied)
                        failures.Add("DesktopPetWindow failed to restore WS_EX_TRANSPARENT");
                }
                testWin.Dispose();
                if (hwnd != IntPtr.Zero && Native.IsWindow(hwnd))
                    failures.Add("DesktopPetWindow left residual HWND after Dispose()");

                // 5. Physics gravity & taskbar snap
                Rect wa = new Rect(0, 0, 1920, 1040);
                PetPhysicsState phys = new PetPhysicsState();
                phys.X = 900;
                phys.Y = 300;
                phys.Vx = 280;
                phys.Vy = -120;
                phys.Width = 240;
                phys.Height = 280;
                phys.Active = true;
                for (int step = 0; step < 300 && phys.Active; step++)
                {
                    DesktopPetPolicy.StepPhysics(phys, 0.016, wa);
                }
                if (phys.Active || !phys.Grounded || Math.Abs(phys.Y - (wa.Bottom - phys.Height)) > 0.5)
                    failures.Add("Physics failed to snap to taskbar bottom and stop timer");

                // 6. Cheer cooldown >= 2.5s & zero-overhead disabled host
                PetCheerPolicy cheer = new PetCheerPolicy();
                DateTime t0 = new DateTime(2026, 12, 14, 12, 0, 0, DateTimeKind.Utc);
                string cheerBubble;
                bool fired1 = cheer.EvaluateComboMilestone(t0, 10, out cheerBubble);
                bool blocked = cheer.EvaluateComboMilestone(t0.AddMilliseconds(1500), 20, out cheerBubble);
                bool fired2 = cheer.EvaluateComboMilestone(t0.AddMilliseconds(2600), 30, out cheerBubble);
                if (!fired1 || blocked || !fired2)
                    failures.Add("PetCheerPolicy 2.5s cooldown check failed");

                PluginEventBus bus = new PluginEventBus();
                Settings cfg = Settings.Load(Path.Combine(tempDir, "test.ini"));
                using (DesktopPetHost host = new DesktopPetHost(Dispatcher.CurrentDispatcher, cfg, bus, petDir, statePath))
                {
                    host.Configure(false, "good-skin", false, 100, true, "off", "off", true, true);
                    if (host.Running || host.BusSubscriptionCount != 0)
                        failures.Add("Disabled DesktopPetHost must keep zero window and zero bus subscriptions");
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
                foreach (string f in failures) Console.WriteLine("PET_SELFTEST FAIL: " + f);
                return 1;
            }
            Console.WriteLine("PET_SELFTEST PASS");
            return 0;
        }
    }
}
