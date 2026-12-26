using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Text;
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
        private readonly DesktopPetAudio _audio = new DesktopPetAudio();
        private readonly List<Dictionary<string, string>> _chatHistory = new List<Dictionary<string, string>>();
        private readonly double[] _barsBuf = new double[4];

        private List<PetSkinManifest> _skins = new List<PetSkinManifest>();
        private DesktopPetState _state = new DesktopPetState();
        private DesktopPetWindow _window;
        private FileSystemWatcher _skinWatcher;
        private DispatcherTimer _skinRescanTimer;
        private bool _chatBusy;

        private bool _enabled;
        private string _skinId = "default-penguin";
        private bool _clickThrough;
        private int _scale = 100;
        private bool _aiChatEnabled = true;
        private bool _gazeTracking = true;
        private bool _lipSync = true;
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
        public Func<bool> IsReaderTtsBusy
        {
            get { return _audio.IsReaderTtsBusy; }
            set { _audio.IsReaderTtsBusy = value; }
        }
        public Func<string> GetReaderVoiceName
        {
            get { return _audio.GetReaderVoiceName; }
            set { _audio.GetReaderVoiceName = value; }
        }
        public Func<int> GetReaderTtsRate
        {
            get { return _audio.GetReaderTtsRate; }
            set { _audio.GetReaderTtsRate = value; }
        }
        public Action<string, List<Dictionary<string, string>>, Dictionary<string, object>, Action<string, string>> AiChatExecutor;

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
            _audio.LipSyncChanged = delegate(double level, bool speaking)
            {
                DispatchUi(delegate
                {
                    if (_window != null) _window.PushLipSync(level, speaking);
                });
            };
        }

        public bool Enabled { get { return _enabled; } }
        public bool Running { get { return _window != null; } }
        public string SkinId { get { return _skinId; } }
        public bool ClickThrough { get { return _clickThrough; } }
        public int Scale { get { return _scale; } }
        public bool AiChatEnabled { get { return _aiChatEnabled; } }
        public bool GazeTracking { get { return _gazeTracking; } }
        public bool LipSync { get { return _lipSync; } }
        public string VoiceMode { get { return _voiceMode; } }
        public string Hotkey { get { return _hotkey; } }
        public int BusSubscriptionCount { get { return _busSubs.Count; } }
        public int ChatTurnCount { get { return _chatHistory.Count / 2; } }
        public bool ChatBusy { get { return _chatBusy; } }
        public DesktopPetAudio AudioSlot { get { return _audio; } }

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
            Configure(enabled, skinId, clickThrough, scale, aiChatEnabled, voiceMode, hotkey, motion, webViewSuspend, true, true);
        }

        public void Configure(
            bool enabled,
            string skinId,
            bool clickThrough,
            int scale,
            bool aiChatEnabled,
            string voiceMode,
            string hotkey,
            bool motion,
            bool webViewSuspend,
            bool gazeTracking,
            bool lipSync)
        {
            _enabled = enabled;
            _skinId = ResolveValidSkinId(skinId);
            _clickThrough = clickThrough;
            _scale = DesktopPetPolicy.ClampScale(scale);
            _aiChatEnabled = aiChatEnabled;
            _gazeTracking = gazeTracking;
            _lipSync = lipSync;
            _voiceMode = DesktopPetPolicy.NormalizeVoiceMode(voiceMode);
            string hk = (hotkey ?? "off").Trim();
            _hotkey = hk.Length > 0 ? hk : "off";
            _motion = motion;
            _webViewSuspend = webViewSuspend;
            _audio.SetMode(_voiceMode);

            if (!_enabled || _disposed)
            {
                TeardownRuntime();
                return;
            }
            EnsureRuntime();
            if (_window != null)
            {
                _window.SetAiChatEnabled(_aiChatEnabled);
                _window.SetGazeEnabled(_gazeTracking);
                _window.SetLipSyncEnabled(_lipSync);
            }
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
            if (!enabled)
            {
                _chatBusy = false;
                _chatHistory.Clear();
            }
            if (_config != null)
            {
                _config.Set("pet_ai_chat_enabled", enabled);
                _config.Save();
            }
            if (_window != null) _window.SetAiChatEnabled(enabled);
            RaiseChanged();
        }

        public void SetGazeTracking(bool enabled)
        {
            if (_gazeTracking == enabled) return;
            _gazeTracking = enabled;
            if (_config != null)
            {
                _config.Set("pet_gaze_tracking", enabled);
                _config.Save();
            }
            if (_window != null) _window.SetGazeEnabled(enabled);
            RaiseChanged();
        }

        public void SetLipSync(bool enabled)
        {
            if (_lipSync == enabled) return;
            _lipSync = enabled;
            if (_config != null)
            {
                _config.Set("pet_lip_sync", enabled);
                _config.Save();
            }
            if (_window != null) _window.SetLipSyncEnabled(enabled);
            RaiseChanged();
        }

        public void SetVoiceMode(string mode)
        {
            string norm = DesktopPetPolicy.NormalizeVoiceMode(mode);
            if (_voiceMode == norm) return;
            _voiceMode = norm;
            _audio.SetMode(norm);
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
            _audio.SetMuted(active || _bossHidden);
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
            string msg = "咕叽~ 好感度 +1（当前 " + _state.Affection + "）";
            if (_window != null)
            {
                _window.PushBubble(msg, "happy", "heart", 2200, 3400);
            }
            _audio.PlayCue("pat", CurrentSkinFolder());
            _audio.SpeakText("咕叽，摸摸头超舒服");
            RaiseChanged();
        }

        public void Feed()
        {
            _state.Affection += 3;
            SaveState();
            string msg = "啊呜！脆脆的小鱼干真香！好感度 +3 ♪";
            if (_window != null)
            {
                _window.PushBubble(msg, "happy", "fish", 2600, 3800);
            }
            _audio.PlayCue("feed", CurrentSkinFolder());
            _audio.SpeakText("啊呜，小鱼干真香");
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

        public bool ImportSkinFromFolder(string sourceDir, out string message)
        {
            return ImportSkinFromPath(sourceDir, out message);
        }

        public bool ImportSkinFromPath(string sourcePath, out string message)
        {
            string importedId;
            string error;
            if (!DesktopPetSkinImporter.ImportSkinFromPath(sourcePath, _petDir, out importedId, out error))
            {
                message = error;
                return false;
            }
            RefreshSkinsInternal();
            SetSkin(importedId);
            PetSkinManifest sm = FindSkin(importedId);
            string display = sm != null && sm.Name.Length > 0 ? sm.Name : importedId;
            message = "已导入并启用皮肤「" + display + "」";
            return true;
        }

        public void OpenChat()
        {
            if (!_enabled || _window == null) return;
            if (!_aiChatEnabled)
            {
                _window.PushBubble("AI 气泡对话已关闭，可在「桌面 → 组件」开启", "", "", 0, 3200);
                return;
            }
            _window.OpenChatInput();
        }

        public void ClearChatHistory()
        {
            _chatHistory.Clear();
            _chatBusy = false;
            if (_window != null)
            {
                _window.PushBubble("好哒，我们重新开始聊吧~", "happy", "heart", 1400, 2600);
            }
            RaiseChanged();
        }

        public string TestVoice()
        {
            if (_voiceMode == "off")
            {
                return "当前语音槽位为关闭（off），请先选择 sfx 或 tts";
            }
            if (_voiceMode == "sfx")
            {
                bool played = _audio.PlayCue("celebrate", CurrentSkinFolder());
                return played ? "已播放本地音效槽位试听（sfx）" : "本地音效播放跳过（静音或冷却中）";
            }
            bool spoken = _audio.SpeakText("咕叽，我是你的桌面企鹅小蓝，今天也要元气满满哦");
            return spoken ? "已触发离线语音槽位试听（tts）" : "离线语音跳过（阅读听书正忙或未就绪）";
        }

        public bool SendChat(string userText)
        {
            string clean = (userText ?? "").Trim();
            if (clean.Length == 0) return false;
            if (clean.Length > 200) clean = clean.Substring(0, 200);

            if (!_enabled)
            {
                if (Notice != null) Notice("请先启用企鹅桌宠后再发送对话", "warn");
                return false;
            }
            if (!_aiChatEnabled)
            {
                if (_window != null) _window.PushBubble("AI 对话已关闭，可在「桌面 → 组件」开启", "", "", 0, 3200);
                return false;
            }
            if (_chatBusy)
            {
                if (_window != null) _window.PushBubble("小企鹅还在想上一句呢，稍等一下~", "", "", 0, 2400);
                return false;
            }
            if (AiChatExecutor == null)
            {
                if (_window != null) _window.PushChatReply(false, "请先在 AI 工作台配置模型接口与密钥", false);
                return false;
            }

            _chatBusy = true;
            if (_window != null) _window.PushChatReply(true, "小企鹅正在思考…", true);
            RaiseChanged();

            List<Dictionary<string, string>> snapshot = SnapshotChatHistory();
            Dictionary<string, object> ctx = new Dictionary<string, object>();
            ctx["musicPlaying"] = _musicPlaying;
            ctx["musicTitle"] = _musicTitle;
            ctx["rhythmActive"] = _rhythmWatching;
            ctx["affection"] = _state != null ? _state.Affection : 0;

            AiChatExecutor(clean, snapshot, ctx, delegate(string reply, string error)
            {
                DispatchUi(delegate
                {
                    _chatBusy = false;
                    if (error == null && !string.IsNullOrEmpty(reply))
                    {
                        AppendChatTurn(clean, reply);
                        if (_window != null) _window.PushChatReply(true, reply, false);
                        _audio.PlayCue("chat", CurrentSkinFolder());
                        _audio.SpeakText(reply);
                    }
                    else
                    {
                        string failText = !string.IsNullOrEmpty(error) ? error : "小企鹅暂时连不上 AI，稍后再试~";
                        if (failText.Length > 60) failText = failText.Substring(0, 59) + "…";
                        if (_window != null) _window.PushChatReply(false, failText, false);
                    }
                    RaiseChanged();
                });
            });
            return true;
        }

        internal List<Dictionary<string, string>> SnapshotChatHistory()
        {
            List<Dictionary<string, string>> snapshot = new List<Dictionary<string, string>>();
            int start = Math.Max(0, _chatHistory.Count - 12);
            for (int i = start; i < _chatHistory.Count; i++)
            {
                Dictionary<string, string> row = new Dictionary<string, string>();
                row["role"] = _chatHistory[i]["role"];
                row["content"] = _chatHistory[i]["content"];
                snapshot.Add(row);
            }
            return snapshot;
        }

        internal void AppendChatTurn(string userText, string reply)
        {
            Dictionary<string, string> uMsg = new Dictionary<string, string>();
            uMsg["role"] = "user";
            uMsg["content"] = userText;
            Dictionary<string, string> aMsg = new Dictionary<string, string>();
            aMsg["role"] = "assistant";
            aMsg["content"] = reply;
            _chatHistory.Add(uMsg);
            _chatHistory.Add(aMsg);
            while (_chatHistory.Count > 12) _chatHistory.RemoveAt(0);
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
            d["gazeTracking"] = _gazeTracking;
            d["lipSync"] = _lipSync;
            PetSkinManifest activeSkin = FindSkin(_skinId);
            d["currentRenderer"] = activeSkin != null ? activeSkin.Renderer : "spritesheet";
            d["voiceMode"] = _voiceMode;
            d["hotkey"] = _hotkey;
            d["affection"] = _state != null ? _state.Affection : 0;
            d["rhythmWatching"] = _rhythmWatching;
            d["chatBusy"] = _chatBusy;
            d["chatTurns"] = _chatHistory.Count / 2;
            d["skinsDir"] = DesktopPetStore.DefaultSkinsDir(_petDir);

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
                win.ChatRequested += delegate(string text) { SendChat(text); };
                win.SetAiChatEnabled(_aiChatEnabled);
                win.SetGazeEnabled(_gazeTracking);
                win.SetLipSyncEnabled(_lipSync);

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
            StartSkinWatcher();
        }

        private void TeardownRuntime()
        {
            StopSkinWatcher();
            UnsubscribeBus();
            _rhythmWatching = false;
            _chatBusy = false;
            _cheerPolicy.Reset();
            _audio.Stop();
            if (_window != null)
            {
                try { _window.Dispose(); }
                catch (Exception) { }
                _window = null;
            }
        }

        private void StartSkinWatcher()
        {
            if (_skinWatcher != null || _disposed) return;
            string skinsRoot = DesktopPetStore.DefaultSkinsDir(_petDir);
            if (string.IsNullOrEmpty(skinsRoot) || !Directory.Exists(skinsRoot)) return;
            try
            {
                _skinWatcher = new FileSystemWatcher(skinsRoot);
                _skinWatcher.IncludeSubdirectories = true;
                _skinWatcher.NotifyFilter = NotifyFilters.DirectoryName | NotifyFilters.FileName | NotifyFilters.LastWrite;
                FileSystemEventHandler onFs = delegate { ScheduleSkinRescan(); };
                RenamedEventHandler onRen = delegate { ScheduleSkinRescan(); };
                _skinWatcher.Created += onFs;
                _skinWatcher.Changed += onFs;
                _skinWatcher.Deleted += onFs;
                _skinWatcher.Renamed += onRen;
                _skinWatcher.EnableRaisingEvents = true;
            }
            catch (Exception ex)
            {
                Log.Write("pet: skin watcher failed: " + ex.Message);
                StopSkinWatcher();
            }
        }

        private void StopSkinWatcher()
        {
            if (_skinRescanTimer != null)
            {
                _skinRescanTimer.Stop();
                _skinRescanTimer = null;
            }
            if (_skinWatcher != null)
            {
                try
                {
                    _skinWatcher.EnableRaisingEvents = false;
                    _skinWatcher.Dispose();
                }
                catch (Exception) { }
                _skinWatcher = null;
            }
        }

        private void ScheduleSkinRescan()
        {
            if (_disposed || !_enabled || _dispatcher == null) return;
            _dispatcher.BeginInvoke(new Action(delegate
            {
                if (_disposed || !_enabled) return;
                if (_skinRescanTimer == null)
                {
                    _skinRescanTimer = new DispatcherTimer(DispatcherPriority.Background, _dispatcher);
                    _skinRescanTimer.Interval = TimeSpan.FromMilliseconds(400);
                    _skinRescanTimer.Tick += delegate
                    {
                        _skinRescanTimer.Stop();
                        RescanSkins();
                    };
                }
                _skinRescanTimer.Stop();
                _skinRescanTimer.Start();
            }));
        }

        private string CurrentSkinFolder()
        {
            PetSkinManifest sm = FindSkin(_skinId);
            return sm != null ? sm.FolderPath : "";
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
                _audio.PlayCue("cheer", CurrentSkinFolder());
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
                _audio.PlayCue("cheer", CurrentSkinFolder());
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
            _audio.PlayCue(pose == "happy" ? "celebrate" : "cheer", CurrentSkinFolder());
            _audio.SpeakText(bubble);
        }

        private void OnBusBossHide(Dictionary<string, object> p)
        {
            bool hidden = Bool(p, "hidden");
            if (_bossHidden == hidden) return;
            _bossHidden = hidden;
            _audio.SetMuted(hidden || _fullscreenOrLocked);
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
            _audio.Dispose();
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
                if (DesktopPetPolicy.ClampScale(10) != 75 || DesktopPetPolicy.ClampScale(300) != 200)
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

                // 7. P3 Voice slot lazy init, WAV synthesis, skin hot import & chat 6-turn/gating checks
                using (DesktopPetAudio audio = new DesktopPetAudio())
                {
                    audio.SetMode("off");
                    if (audio.PlayCue("pat", goodSkinDir) || audio.SpeakText("测试") || audio.HasPlayerInstance || audio.HasSynthInstance)
                        failures.Add("DesktopPetAudio in off mode must stay lazy and return false");
                    byte[] wav = DesktopPetAudio.BuildCueWavBytes("pat");
                    if (wav == null || wav.Length <= 44 || Encoding.ASCII.GetString(wav, 0, 4) != "RIFF" || Encoding.ASCII.GetString(wav, 8, 4) != "WAVE")
                        failures.Add("BuildCueWavBytes failed RIFF/WAVE validation");
                    string cleanSpeech = DesktopPetAudio.SanitizeTextForSpeech("咕叽♪" + new string('啊', 80));
                    if (cleanSpeech.Length > 60 || cleanSpeech.IndexOf('♪') >= 0)
                        failures.Add("SanitizeTextForSpeech failed cap/strip");
                }

                string extGood = Path.Combine(tempDir, "ext-skin");
                Directory.CreateDirectory(Path.Combine(extGood, "sprites"));
                File.WriteAllBytes(Path.Combine(extGood, "sprites", "idle.png"), new byte[] { 0x89, 0x50, 0x4E, 0x47 });
                File.WriteAllText(Path.Combine(extGood, "skin.json"),
                    "{\"id\":\"imported-skin\",\"name\":\"Imported\",\"states\":{\"idle\":{\"sheet\":\"sprites/idle.png\",\"frames\":1,\"fps\":4}}}");
                string impId;
                string impErr;
                if (!DesktopPetStore.ImportSkinFolder(extGood, petDir, out impId, out impErr) || impId != "imported-skin")
                    failures.Add("ImportSkinFolder failed valid skin: " + impErr);
                if (DesktopPetStore.ImportSkinFolder(badSkinDir, petDir, out impId, out impErr))
                    failures.Add("ImportSkinFolder accepted unsafe traversal skin");

                using (DesktopPetHost chatHost = new DesktopPetHost(Dispatcher.CurrentDispatcher, cfg, bus, petDir, statePath))
                {
                    int execCount = 0;
                    chatHost.AiChatExecutor = delegate(string msg, List<Dictionary<string, string>> hist, Dictionary<string, object> ctx, Action<string, string> done)
                    {
                        execCount++;
                        done("收到：" + msg, null);
                    };
                    chatHost.Configure(false, "good-skin", false, 100, false, "off", "off", true, true);
                    if (chatHost.SendChat("你好") || execCount != 0)
                        failures.Add("SendChat must be blocked when disabled");

                    for (int t = 0; t < 8; t++)
                    {
                        chatHost.AppendChatTurn("第" + t + "句", "回复" + t);
                    }
                    List<Dictionary<string, string>> snap = chatHost.SnapshotChatHistory();
                    if (chatHost.ChatTurnCount != 6 || snap.Count != 12 || snap[0]["content"] != "第2句")
                        failures.Add("SendChat 6-turn history cap mismatch: turns=" + chatHost.ChatTurnCount + " snap=" + snap.Count);
                }

                // 8. Live2D (.model3.json), animated GIF/WebP, ZIP import, Zip-Slip rejection & CJK safe ID
                string cjkId = DesktopPetPolicy.BuildSafeSkinId("白猫 模型", "l2d");
                if (DesktopPetPolicy.SanitizeSkinId(cjkId).Length == 0 || !cjkId.StartsWith("l2d-", StringComparison.Ordinal))
                    failures.Add("BuildSafeSkinId failed for CJK name: " + cjkId);

                string extL2d = Path.Combine(tempDir, "ext-l2d");
                Directory.CreateDirectory(Path.Combine(extL2d, "tex"));
                string model3File = Path.Combine(extL2d, "白猫.model3.json");
                File.WriteAllBytes(Path.Combine(extL2d, "hero.moc3"), new byte[] { 0x4D, 0x4F, 0x43, 0x33 });
                File.WriteAllBytes(Path.Combine(extL2d, "tex", "t0.png"), new byte[] { 0x89, 0x50, 0x4E, 0x47 });
                File.WriteAllText(model3File,
                    "{\"Version\":3,\"FileReferences\":{\"Moc\":\"hero.moc3\",\"Textures\":[\"tex/t0.png\"],\"Motions\":{\"Idle\":[{\"File\":\"idle.motion3.json\"}],\"TapHead\":[{\"File\":\"tap.motion3.json\"}]}}}");
                string l2dId;
                string l2dErr;
                if (!DesktopPetSkinImporter.ImportSkinFromPath(model3File, petDir, out l2dId, out l2dErr))
                    failures.Add("ImportSkinFromPath failed for Live2D model3: " + l2dErr);

                string extGif = Path.Combine(tempDir, "bounce.gif");
                File.WriteAllBytes(extGif, new byte[] { 0x47, 0x49, 0x46, 0x38, 0x39, 0x61 });
                string gifId;
                string gifErr;
                if (!DesktopPetSkinImporter.ImportSkinFromPath(extGif, petDir, out gifId, out gifErr))
                    failures.Add("ImportSkinFromPath failed for GIF: " + gifErr);

                string goodZip = Path.Combine(tempDir, "sample-l2d.zip");
                using (FileStream zfs = new FileStream(goodZip, FileMode.Create, FileAccess.Write))
                using (ZipArchive za = new ZipArchive(zfs, ZipArchiveMode.Create))
                {
                    ZipArchiveEntry e1 = za.CreateEntry("MyCat/MyCat.model3.json");
                    using (StreamWriter sw = new StreamWriter(e1.Open(), new UTF8Encoding(false)))
                    {
                        sw.Write("{\"Version\":3,\"FileReferences\":{\"Moc\":\"cat.moc3\",\"Textures\":[\"cat.png\"]}}");
                    }
                    ZipArchiveEntry e2 = za.CreateEntry("MyCat/cat.moc3");
                    using (Stream s = e2.Open()) { s.Write(new byte[] { 0x4D, 0x4F, 0x43, 0x33 }, 0, 4); }
                    ZipArchiveEntry e3 = za.CreateEntry("MyCat/cat.png");
                    using (Stream s = e3.Open()) { s.Write(new byte[] { 0x89, 0x50, 0x4E, 0x47 }, 0, 4); }
                }
                string zipId;
                string zipErr;
                if (!DesktopPetSkinImporter.ImportSkinFromPath(goodZip, petDir, out zipId, out zipErr))
                    failures.Add("ImportSkinFromPath failed for valid Live2D zip: " + zipErr);

                string evilZip = Path.Combine(tempDir, "evil-slip.zip");
                using (FileStream zfs = new FileStream(evilZip, FileMode.Create, FileAccess.Write))
                using (ZipArchive za = new ZipArchive(zfs, ZipArchiveMode.Create))
                {
                    ZipArchiveEntry bad = za.CreateEntry("../../escape.png");
                    using (Stream s = bad.Open()) { s.Write(new byte[] { 1, 2, 3 }, 0, 3); }
                }
                string evilId;
                string evilErr;
                if (DesktopPetSkinImporter.ImportSkinFromPath(evilZip, petDir, out evilId, out evilErr))
                    failures.Add("ImportSkinFromPath accepted Zip-Slip archive");

                List<PetSkinManifest> allAfter = DesktopPetStore.DiscoverSkins(petDir);
                bool sawL2d = false;
                bool sawGif = false;
                bool sawZip = false;
                foreach (PetSkinManifest sm in allAfter)
                {
                    if (sm.Id == l2dId && sm.Renderer == "live2d" && sm.Name == "白猫") sawL2d = true;
                    if (sm.Id == gifId && sm.Renderer == "animated") sawGif = true;
                    if (sm.Id == zipId && sm.Renderer == "live2d") sawZip = true;
                }
                if (!sawL2d || !sawGif || !sawZip)
                    failures.Add("DiscoverSkins missing imported skins: l2d=" + sawL2d + " gif=" + sawGif + " zip=" + sawZip);

                // 9. OpenRig (rig.json) folder import, ZIP wrapper strip, preset inference & traversal rejection
                string extOrig = Path.Combine(tempDir, "ext-openrig");
                Directory.CreateDirectory(Path.Combine(extOrig, "assets", "layers"));
                File.WriteAllBytes(Path.Combine(extOrig, "assets", "layers", "head.png"), new byte[] { 0x89, 0x50, 0x4E, 0x47 });
                string origFile = Path.Combine(extOrig, "rig.json");
                File.WriteAllText(origFile,
                    "{\"schemaVersion\":\"0.4.0\",\"meta\":{\"name\":\"大肥鱼\",\"canvas\":{\"width\":512,\"height\":512}},\"assets\":{\"head\":{\"path\":\"assets/layers/head.png\",\"width\":64,\"height\":64}},\"parameters\":[],\"nodes\":[{\"id\":\"head\",\"type\":\"mesh\",\"name\":\"head\",\"assetId\":\"head\",\"position\":[0,0],\"pivot\":[0.5,0.5],\"rotation\":0,\"scale\":[1,1],\"opacity\":1,\"drawOrder\":0,\"visible\":true,\"blendMode\":\"normal\",\"zDepth\":0,\"parentId\":null,\"meshSpec\":{\"kind\":\"grid\",\"cols\":2,\"rows\":2}}],\"keyforms\":[],\"modifiers\":[],\"physics\":[],\"glue\":[],\"presets\":{\"default\":{},\"smile\":{\"ParamEyeLOpen\":0},\"wave\":{\"ParamAngleZ\":8},\"shy\":{\"ParamBlush\":1}}}");
                string origId;
                string origErr;
                if (!DesktopPetSkinImporter.ImportSkinFromPath(origFile, petDir, out origId, out origErr))
                    failures.Add("ImportSkinFromPath failed for OpenRig rig.json: " + origErr);

                string origZip = Path.Combine(tempDir, "sample-openrig.zip");
                using (FileStream zfs = new FileStream(origZip, FileMode.Create, FileAccess.Write))
                using (ZipArchive za = new ZipArchive(zfs, ZipArchiveMode.Create))
                {
                    ZipArchiveEntry r1 = za.CreateEntry("WrapperRig/rig.json");
                    using (StreamWriter sw = new StreamWriter(r1.Open(), new UTF8Encoding(false)))
                    {
                        sw.Write("{\"schemaVersion\":\"0.4.0\",\"meta\":{\"name\":\"ZipFish\",\"canvas\":{\"width\":512,\"height\":512}},\"assets\":{\"body\":{\"path\":\"assets/body.png\",\"width\":64,\"height\":64}},\"parameters\":[],\"nodes\":[{\"id\":\"body\",\"type\":\"mesh\",\"name\":\"body\",\"assetId\":\"body\",\"position\":[0,0],\"pivot\":[0.5,0.5],\"rotation\":0,\"scale\":[1,1],\"opacity\":1,\"drawOrder\":0,\"visible\":true,\"blendMode\":\"normal\",\"zDepth\":0,\"parentId\":null,\"meshSpec\":{\"kind\":\"grid\",\"cols\":2,\"rows\":2}}],\"keyforms\":[],\"modifiers\":[],\"physics\":[],\"glue\":[],\"presets\":{\"default\":{},\"smile\":{\"ParamMouthForm\":1},\"wave\":{\"ParamWave\":1}}}");
                    }
                    ZipArchiveEntry r2 = za.CreateEntry("WrapperRig/assets/body.png");
                    using (Stream s = r2.Open()) { s.Write(new byte[] { 0x89, 0x50, 0x4E, 0x47 }, 0, 4); }
                }
                string origZipId;
                string origZipErr;
                if (!DesktopPetSkinImporter.ImportSkinFromPath(origZip, petDir, out origZipId, out origZipErr))
                    failures.Add("ImportSkinFromPath failed for valid OpenRig zip: " + origZipErr);

                string badOrigDir = Path.Combine(tempDir, "bad-openrig");
                Directory.CreateDirectory(badOrigDir);
                string badOrigFile = Path.Combine(badOrigDir, "rig.json");
                File.WriteAllText(badOrigFile,
                    "{\"schemaVersion\":\"0.4.0\",\"meta\":{\"name\":\"Bad\"},\"assets\":{\"bad\":{\"path\":\"../escape.png\",\"width\":64,\"height\":64}},\"nodes\":[{\"id\":\"bad\",\"type\":\"mesh\"}]}");
                string badOrigId;
                string badOrigErr;
                if (DesktopPetSkinImporter.ImportSkinFromPath(badOrigFile, petDir, out badOrigId, out badOrigErr))
                    failures.Add("ImportSkinFromPath accepted traversal OpenRig rig.json");

                List<PetSkinManifest> allAfterOrig = DesktopPetStore.DiscoverSkins(petDir);
                bool sawOrig = false;
                bool sawOrigZip = false;
                foreach (PetSkinManifest sm in allAfterOrig)
                {
                    if (sm.Id == origId && sm.Renderer == "openrig" && sm.Name == "大肥鱼" && sm.OpenRigPath == "model/rig.json") sawOrig = true;
                    if (sm.Id == origZipId && sm.Renderer == "openrig" && sm.Name == "ZipFish") sawOrigZip = true;
                }
                if (!sawOrig || !sawOrigZip)
                    failures.Add("DiscoverSkins missing imported OpenRig skins: folder=" + sawOrig + " zip=" + sawOrigZip);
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
