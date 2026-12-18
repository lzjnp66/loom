using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>阅读栏目（§3.6 R1/R2）内核命令、本地书路径选择、书源导入导出与离线 TTS / 音频联动。</summary>
    internal sealed partial class MainWindow
    {
        private ReaderTtsEngine _readerTts;
        private bool _httpTtsPlaying;
        private readonly ReaderLiveSnapshot _readerLive = new ReaderLiveSnapshot();
        private readonly ReaderBossKeyState _readerBoss = new ReaderBossKeyState();
        private ReaderFloatWindow _readerFloat;

        private bool IsReaderFloatVisible()
        {
            return _readerFloat != null && _readerFloat.IsVisible;
        }

        private void InitReaderHotkeys(Hotkeys hotkeys)
        {
            if (hotkeys == null) return;
            hotkeys.SetReaderBossHotkey(_engine.Config.Get("reader_boss_hotkey", "off"));
            hotkeys.SetReaderFloatHotkey(_engine.Config.Get("reader_float_hotkey", "off"));
            hotkeys.SetReaderIslandHotkey(_engine.Config.Get("reader_island_hotkey", "off"));
            if (_engine.DynamicIsland != null)
            {
                _engine.DynamicIsland.SetReaderLineEnabled(_engine.Config.GetBool("reader_island_line", true));
            }
        }

        private bool IsAnyReaderTtsPlaying()
        {
            return _httpTtsPlaying || (_readerTts != null && _readerTts.IsPlaying);
        }

        private ReaderTtsEngine EnsureReaderTts()
        {
            if (_readerTts != null) return _readerTts;
            _readerTts = new ReaderTtsEngine(Dispatcher);
            _readerTts.StateChanged += delegate
            {
                if (_readerTts == null) return;
                ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                SendReaderTtsState();
                SyncReaderOutputs();
            };
            _readerTts.ChapterEnded += delegate
            {
                ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "readerTtsChapterEnded";
                Send(msg);
            };
            return _readerTts;
        }

        private void SendReaderTtsState()
        {
            if (!_uiReady || _panelDormant || _readerTts == null) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "readerTtsState";
            msg["state"] = _readerTts.BuildStatePayload();
            Send(msg);
        }

        private void ApplyReaderTtsAudioLinkage(bool ttsPlaying)
        {
            if (ttsPlaying)
            {
                if (ReaderAudioPolicy.ShouldPauseVideoOnTtsStart(true))
                {
                    PauseVideoForExternalAudio("reader-tts");
                }
            }

            string mode = ReaderAudioPolicy.NormalizeMusicMode(_engine.Config.Get("reader_music_mode", "pause"));
            string action = ReaderAudioPolicy.ComputeMusicAction(mode, ttsPlaying);
            if (action == "pause")
            {
                _engine.Music.ClearDuck();
                if (_engine.Music.Playing)
                {
                    _engine.Music.Pause();
                    Log.Write("reader: paused music due to reader_music_mode=pause");
                    SendMusicState();
                }
            }
            else if (action == "duck")
            {
                int duck = ReaderAudioPolicy.ClampDuckVolume(
                    _engine.Config.GetInt("reader_duck_volume", ReaderAudioPolicy.DefaultDuckVolumePercent));
                _engine.Music.SetDuckVolumePercent(duck);
            }
            else if (action == "restore")
            {
                _engine.Music.ClearDuck();
            }
            else
            {
                _engine.Music.ClearDuck();
            }
        }

        public void StopReaderTtsIfActive(string reason)
        {
            bool wasActive = false;
            if (_readerTts != null && _readerTts.IsActive)
            {
                _readerTts.Stop(reason ?? "video");
                wasActive = true;
            }
            if (_httpTtsPlaying)
            {
                _httpTtsPlaying = false;
                wasActive = true;
                Dictionary<string, object> stopMsg = new Dictionary<string, object>();
                stopMsg["type"] = "readerTtsStop";
                stopMsg["reason"] = reason ?? "video";
                Send(stopMsg);
            }
            if (wasActive)
            {
                ApplyReaderTtsAudioLinkage(false);
            }
        }

        private void OnMusicStartedForReaderTts()
        {
            string mode = ReaderAudioPolicy.NormalizeMusicMode(_engine.Config.Get("reader_music_mode", "pause"));
            if (mode == "pause")
            {
                StopReaderTtsIfActive("music");
            }
            else if (mode == "duck" && IsAnyReaderTtsPlaying())
            {
                int duck = ReaderAudioPolicy.ClampDuckVolume(
                    _engine.Config.GetInt("reader_duck_volume", ReaderAudioPolicy.DefaultDuckVolumePercent));
                _engine.Music.SetDuckVolumePercent(duck);
            }
        }

        private void DisposeReaderTts()
        {
            _httpTtsPlaying = false;
            if (_readerTts != null)
            {
                _readerTts.Dispose();
                _readerTts = null;
            }
            if (_readerFloat != null)
            {
                _readerFloat.ForceClose();
                _readerFloat = null;
            }
            if (_engine != null && _engine.Music != null)
            {
                _engine.Music.ClearDuck();
            }
        }

        private void ApplyReaderSetting(string key, Dictionary<string, object> message)
        {
            switch (key)
            {
                case "readerEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("reader_enabled", on);
                    _engine.Config.Save();
                    if (!on) StopReaderTtsIfActive("reader-disabled");
                    if (_engine.Core != null)
                    {
                        _engine.Core.ReaderEnabled = on;
                        _engine.SyncReaderBridgeForCore();
                        RestartCore();
                    }
                    Log.Write("reader: reader_enabled -> " + (on ? "1" : "0"));
                    Toast(on ? "已开启阅读引擎（边车正在重载）" : "已关闭阅读引擎（零后台进程与建表开销）", "info");
                    break;
                }
                case "readerCacheChapters":
                {
                    int val = ClampReaderCacheChapters(Int(message, "value"));
                    _engine.Config.Set("reader_cache_chapters", val);
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.ReaderCacheChapters = val;
                        RestartCore();
                    }
                    Log.Write("reader: reader_cache_chapters -> " + val.ToString(CultureInfo.InvariantCulture));
                    Toast("自动预缓存章节数已设为 " + val.ToString(CultureInfo.InvariantCulture) + " 章（边车正在重载）", "info");
                    break;
                }
                case "readerTtsEngine":
                {
                    string httpTpl = _engine.Config.Get("reader_tts_http", "") ?? "";
                    string req = (Str(message, "value") ?? "sapi").Trim().ToLowerInvariant();
                    if (req == "http" && !ReaderAudioPolicy.IsValidHttpTtsTemplate(httpTpl))
                    {
                        Toast("请先填写有效的自定义 HTTP TTS 接口地址（http/https）", "warn");
                        break;
                    }
                    string norm = ReaderAudioPolicy.NormalizeTtsEngine(req, httpTpl);
                    _engine.Config.Set("reader_tts_engine", norm);
                    _engine.Config.Save();
                    StopReaderTtsIfActive("engine-switch");
                    Log.Write("reader: reader_tts_engine -> " + norm);
                    break;
                }
                case "readerTtsHttp":
                {
                    string raw = (Str(message, "value") ?? "").Trim();
                    if (raw.Length > 0 && !ReaderAudioPolicy.IsValidHttpTtsTemplate(raw))
                    {
                        Toast("自定义 HTTP TTS 接口仅支持 http:// 或 https:// 地址", "warn");
                        break;
                    }
                    _engine.Config.Set("reader_tts_http", raw);
                    if (raw.Length == 0 && string.Equals(_engine.Config.Get("reader_tts_engine", "sapi"), "http", StringComparison.OrdinalIgnoreCase))
                    {
                        _engine.Config.Set("reader_tts_engine", "sapi");
                        StopReaderTtsIfActive("http-cleared");
                    }
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.ReaderTtsHttp = raw;
                        RestartCore();
                    }
                    Log.Write("reader: reader_tts_http -> " + (raw.Length > 0 ? "configured" : "(cleared)"));
                    Toast(raw.Length > 0 ? "已保存自定义 HTTP TTS 接口（边车正在重载）" : "已清除 HTTP TTS 接口（零隐式外连）", "info");
                    break;
                }
                case "readerMusicMode":
                {
                    string mode = ReaderAudioPolicy.NormalizeMusicMode(Str(message, "value"));
                    _engine.Config.Set("reader_music_mode", mode);
                    _engine.Config.Save();
                    ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    Log.Write("reader: reader_music_mode -> " + mode);
                    break;
                }
                case "readerDuckVolume":
                {
                    int val = ReaderAudioPolicy.ClampDuckVolume(Int(message, "value"));
                    _engine.Config.Set("reader_duck_volume", val);
                    _engine.Config.Save();
                    if (IsAnyReaderTtsPlaying() && ReaderAudioPolicy.NormalizeMusicMode(_engine.Config.Get("reader_music_mode", "pause")) == "duck")
                    {
                        _engine.Music.SetDuckVolumePercent(val);
                    }
                    Log.Write("reader: reader_duck_volume -> " + val.ToString(CultureInfo.InvariantCulture));
                    break;
                }
                case "readerTtsVoice":
                {
                    string voice = (Str(message, "value") ?? "").Trim();
                    _engine.Config.Set("reader_tts_voice", voice);
                    _engine.Config.Save();
                    if (_readerTts != null) _readerTts.SetVoice(voice);
                    break;
                }
                case "readerTtsRate":
                {
                    int rate = ReaderAudioPolicy.ClampTtsRate(Int(message, "value"));
                    _engine.Config.Set("reader_tts_rate", rate);
                    _engine.Config.Save();
                    if (_readerTts != null) _readerTts.SetRate(rate);
                    break;
                }
                case "readerFloatOpacity":
                {
                    int val = ReaderFloatPolicy.ClampFloatOpacity(Int(message, "value"));
                    _engine.Config.Set("reader_float_opacity", val);
                    _engine.Config.Save();
                    ApplyReaderFloatConfig();
                    break;
                }
                case "readerFloatLeaveDim":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("reader_float_leave_dim", on);
                    _engine.Config.Save();
                    ApplyReaderFloatConfig();
                    break;
                }
                case "readerFloatLeaveOpacity":
                {
                    int active = ReaderFloatPolicy.ClampFloatOpacity(_engine.Config.GetInt("reader_float_opacity", ReaderFloatPolicy.DefaultFloatOpacity));
                    int val = ReaderFloatPolicy.ClampLeaveOpacity(Int(message, "value"), active);
                    _engine.Config.Set("reader_float_leave_opacity", val);
                    _engine.Config.Save();
                    ApplyReaderFloatConfig();
                    break;
                }
                case "readerFloatPureText":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("reader_float_pure_text", on);
                    _engine.Config.Save();
                    ApplyReaderFloatConfig();
                    break;
                }
                case "readerIslandLine":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("reader_island_line", on);
                    _engine.Config.Save();
                    if (_engine.DynamicIsland != null) _engine.DynamicIsland.SetReaderLineEnabled(on);
                    SyncReaderOutputs();
                    break;
                }
                case "readerBossHotkey":
                    ApplyReaderHotkeySetting("reader_boss_hotkey", Str(message, "value"), delegate(string spec)
                    {
                        return _hotkeys == null || _hotkeys.SetReaderBossHotkey(spec);
                    });
                    break;
                case "readerFloatHotkey":
                    ApplyReaderHotkeySetting("reader_float_hotkey", Str(message, "value"), delegate(string spec)
                    {
                        return _hotkeys == null || _hotkeys.SetReaderFloatHotkey(spec);
                    });
                    break;
                case "readerIslandHotkey":
                    ApplyReaderHotkeySetting("reader_island_hotkey", Str(message, "value"), delegate(string spec)
                    {
                        return _hotkeys == null || _hotkeys.SetReaderIslandHotkey(spec);
                    });
                    break;
            }
        }

        private void ApplyReaderHotkeySetting(string configKey, string rawSpec, Func<string, bool> applier)
        {
            string raw = (rawSpec ?? "").Trim();
            string norm = (raw.Length == 0 || raw.Equals("off", StringComparison.OrdinalIgnoreCase)) ? "off" : raw;
            if (norm != "off")
            {
                uint mod, vk;
                if (!Hotkeys.ParseCombo(norm, out mod, out vk))
                {
                    Toast("快捷键格式无效（示例 Alt+Q，或留空/off 关闭）", "warn");
                    return;
                }
            }
            _engine.Config.Set(configKey, norm);
            _engine.Config.Save();
            if (applier != null && !applier(norm))
            {
                Toast("全局快捷键注册失败（可能被其他程序占用）：" + norm, "warn");
            }
        }

        private static int ClampReaderCacheChapters(int val)
        {
            if (val < 0) return 0;
            if (val > 20) return 20;
            return val;
        }

        private void ReaderCommand(Dictionary<string, object> message)
        {
            string action = Str(message, "action") ?? "";
            switch (action)
            {
                case "getCoreInfo":
                    _engine.EnsureCoreStarted("reader");
                    SendCoreInfo();
                    return;

                case "openSourcesFolder":
                    Directory.CreateDirectory(CoreSidecar.BookSourcesFolder);
                    Native.OpenPath(CoreSidecar.BookSourcesFolder);
                    return;

                case "pickLocalBook":
                    PickLocalBooks();
                    return;

                case "importSourceFile":
                    PickReaderSourceFile(Str(message, "path"));
                    return;

                case "exportSourceFile":
                    ExportReaderSourcesFile(Str(message, "json"));
                    return;

                case "importReplaceFile":
                    ImportReaderReplaceFile(Str(message, "path"));
                    return;

                case "loadSample":
                    LoadExampleBookSourceTemplate();
                    return;

                case "aiAssist":
                    HandleReaderAiAssist(message);
                    return;

                case "ttsVoices":
                {
                    ReaderTtsEngine tts = EnsureReaderTts();
                    Dictionary<string, object> payload = tts.GetVoicesPayload();
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "readerTtsVoices";
                    msg["voices"] = payload["voices"];
                    msg["hasZhVoice"] = payload["hasZhVoice"];
                    msg["error"] = payload["error"];
                    Send(msg);
                    return;
                }

                case "ttsStart":
                {
                    if (!_engine.Config.GetBool("reader_enabled", true))
                    {
                        Toast("阅读引擎已关闭（reader_enabled=0）", "warn");
                        return;
                    }
                    List<string> paras = new List<string>();
                    object rawParas;
                    if (message.TryGetValue("paragraphs", out rawParas) && rawParas is IEnumerable && !(rawParas is string))
                    {
                        foreach (object item in (IEnumerable)rawParas)
                        {
                            string s = item == null ? "" : Convert.ToString(item, CultureInfo.InvariantCulture).Trim();
                            if (s.Length > 0) paras.Add(s);
                        }
                    }
                    _httpTtsPlaying = false;
                    ReaderTtsEngine tts = EnsureReaderTts();
                    int rate = message.ContainsKey("rate")
                        ? ReaderAudioPolicy.ClampTtsRate(Int(message, "rate"))
                        : ReaderAudioPolicy.ClampTtsRate(_engine.Config.GetInt("reader_tts_rate", 0));
                    string voice = message.ContainsKey("voice")
                        ? (Str(message, "voice") ?? "").Trim()
                        : (_engine.Config.Get("reader_tts_voice", "") ?? "").Trim();
                    tts.Start(
                        Str(message, "bookId") ?? "",
                        Int(message, "chapterIndex"),
                        Str(message, "chapterTitle") ?? "",
                        paras,
                        Int(message, "startParagraph"),
                        rate,
                        voice);
                    ApplyReaderTtsAudioLinkage(true);
                    return;
                }

                case "ttsPause":
                    if (_readerTts != null) _readerTts.Pause();
                    ApplyReaderTtsAudioLinkage(false);
                    return;

                case "ttsResume":
                    if (_readerTts != null)
                    {
                        _readerTts.Resume();
                        ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    }
                    return;

                case "ttsStop":
                    StopReaderTtsIfActive("user");
                    return;

                case "ttsPrev":
                    if (_readerTts != null)
                    {
                        _readerTts.PrevParagraph();
                        ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    }
                    return;

                case "ttsNext":
                    if (_readerTts != null)
                    {
                        _readerTts.NextParagraph();
                        ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    }
                    return;

                case "ttsJump":
                    if (_readerTts != null)
                    {
                        _readerTts.JumpParagraph(Int(message, "index"));
                        ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    }
                    return;

                case "ttsRate":
                {
                    int rate = ReaderAudioPolicy.ClampTtsRate(Int(message, "value"));
                    _engine.Config.Set("reader_tts_rate", rate);
                    _engine.Config.Save();
                    if (_readerTts != null) _readerTts.SetRate(rate);
                    SendSettingsPatch();
                    return;
                }

                case "ttsVoice":
                {
                    string voice = (Str(message, "value") ?? "").Trim();
                    _engine.Config.Set("reader_tts_voice", voice);
                    _engine.Config.Save();
                    if (_readerTts != null) _readerTts.SetVoice(voice);
                    SendSettingsPatch();
                    return;
                }

                case "ttsSleep":
                    if (_readerTts != null) _readerTts.SetSleepMinutes(Int(message, "minutes"));
                    return;

                case "ttsHttpState":
                {
                    bool playing = Bool(message, "playing");
                    _httpTtsPlaying = playing;
                    if (playing && _readerTts != null && _readerTts.IsActive)
                    {
                        _readerTts.Stop("switch-to-http");
                    }
                    ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    SyncReaderOutputs();
                    return;
                }

                case "syncLive":
                    ApplyReaderLiveSyncMessage(message);
                    return;

                case "toggleFloat":
                    ToggleReaderFloatWindow("panel");
                    return;

                case "openFloat":
                    ShowReaderFloatWindow();
                    return;

                case "closeFloat":
                    HideReaderFloatWindow();
                    return;

                case "toggleIslandLine":
                    ToggleReaderIslandLine("panel");
                    return;

                case "toggleBossKey":
                    ToggleReaderBossKey("panel");
                    return;

                case "openLocalPdfExternal":
                {
                    string pdfPath = (Str(message, "path") ?? "").Trim();
                    if (string.IsNullOrEmpty(pdfPath) || !File.Exists(pdfPath)
                        || !string.Equals(Path.GetExtension(pdfPath), ".pdf", StringComparison.OrdinalIgnoreCase))
                    {
                        Toast("找不到有效的本地 PDF 文件", "warn");
                        return;
                    }
                    Native.OpenPath(pdfPath);
                    return;
                }

                default:
                    Log.Write("ui: unknown reader action '" + action + "'");
                    return;
            }
        }

        private void ApplyReaderLiveSyncMessage(Dictionary<string, object> message)
        {
            bool active = Bool(message, "active");
            _readerLive.Active = active;
            if (!active)
            {
                _readerLive.BookId = "";
                _readerLive.BookName = "";
                _readerLive.ChapterIndex = 0;
                _readerLive.ChapterCount = 0;
                _readerLive.ChapterTitle = "";
                _readerLive.Content = "";
                _readerLive.Lines = new string[0];
                _readerLive.LineIndex = 0;
                _readerLive.ScrollRatio = 0.0;
                SyncReaderOutputs();
                return;
            }

            string prevBook = _readerLive.BookId;
            int prevCh = _readerLive.ChapterIndex;
            _readerLive.BookId = Str(message, "bookId") ?? "";
            _readerLive.BookName = Str(message, "bookName") ?? "";
            _readerLive.ChapterIndex = Int(message, "chapterIndex");
            _readerLive.ChapterCount = Math.Max(1, Int(message, "chapterCount"));
            _readerLive.ChapterTitle = Str(message, "chapterTitle") ?? "";
            string content = Str(message, "content") ?? "";
            double ratio = Num(message, "scrollRatio");
            if (ratio < 0.0) ratio = 0.0;
            if (ratio > 1.0) ratio = 1.0;
            _readerLive.ScrollRatio = ratio;

            if (!string.Equals(prevBook, _readerLive.BookId, StringComparison.Ordinal)
                || prevCh != _readerLive.ChapterIndex
                || !string.Equals(_readerLive.Content, content, StringComparison.Ordinal))
            {
                _readerLive.Content = content;
                _readerLive.Lines = ReaderFloatPolicy.SplitContentToMicroLines(content, 30);
            }

            if (_readerLive.Lines.Length > 0)
            {
                int idx = (int)Math.Round(ratio * Math.Max(0, _readerLive.Lines.Length - 1));
                _readerLive.LineIndex = Math.Max(0, Math.Min(_readerLive.Lines.Length - 1, idx));
            }
            else
            {
                _readerLive.LineIndex = 0;
            }
            SyncReaderOutputs();
        }

        private ReaderFloatWindow EnsureReaderFloatWindow()
        {
            if (_readerFloat != null) return _readerFloat;
            _readerFloat = new ReaderFloatWindow(_engine.Config, false);
            _readerFloat.WebViewSuspend = _engine.WebViewSuspend;
            _readerFloat.ActionRequested += OnReaderFloatAction;
            _readerFloat.ClosedByUser += delegate
            {
                SendSettingsPatch();
            };
            ApplyReaderFloatConfig();
            return _readerFloat;
        }

        private void ApplyReaderFloatConfig()
        {
            if (_readerFloat == null) return;
            int activeOp = ReaderFloatPolicy.ClampFloatOpacity(
                _engine.Config.GetInt("reader_float_opacity", ReaderFloatPolicy.DefaultFloatOpacity));
            bool leaveDim = _engine.Config.GetBool("reader_float_leave_dim", true);
            int leaveOp = ReaderFloatPolicy.ClampLeaveOpacity(
                _engine.Config.GetInt("reader_float_leave_opacity", ReaderFloatPolicy.DefaultLeaveOpacity), activeOp);
            bool pureText = _engine.Config.GetBool("reader_float_pure_text", false);
            _readerFloat.ApplySettings(activeOp, leaveOp, leaveDim, pureText, "#5CE1E6");
        }

        private void ShowReaderFloatWindow()
        {
            if (!_engine.Config.GetBool("reader_enabled", true))
            {
                Toast("阅读引擎已关闭（reader_enabled=0）", "warn");
                return;
            }
            if (_readerBoss.Hidden)
            {
                _readerBoss.ExitRestore();
                if (_engine.DynamicIsland != null) _engine.DynamicIsland.SetReaderBossHidden(false);
                if (_engine.Rhythm != null) _engine.Rhythm.OnBossHide(false);
                if (_engine.EventBus != null)
                {
                    Dictionary<string, object> bp = new Dictionary<string, object>();
                    bp["hidden"] = false;
                    _engine.EventBus.Publish(PluginEventBus.TopicBossHide, bp);
                }
                if (_engine.DesktopWidgets != null) _engine.DesktopWidgets.SetWidgetBossHidden("reader", false);
            }
            ReaderFloatWindow win = EnsureReaderFloatWindow();
            ApplyReaderFloatConfig();
            win.UpdateSnapshot(_readerLive);
            win.ShowFromBoss();
            SendSettingsPatch();
        }

        private void HideReaderFloatWindow()
        {
            if (_readerFloat != null) _readerFloat.HideForBoss();
            SendSettingsPatch();
        }

        public void ToggleReaderFloatWindow(string origin)
        {
            if (IsReaderFloatVisible()) HideReaderFloatWindow();
            else ShowReaderFloatWindow();
            Log.Write("reader: float window -> " + (IsReaderFloatVisible() ? "show" : "hide") + " (" + origin + ")");
        }

        public void ToggleReaderIslandLine(string origin)
        {
            bool cur = _engine.Config.GetBool("reader_island_line", true);
            bool next = !cur;
            _engine.Config.Set("reader_island_line", next);
            _engine.Config.Save();
            if (_engine.DynamicIsland != null) _engine.DynamicIsland.SetReaderLineEnabled(next);
            SyncReaderOutputs();
            SendSettingsPatch();
            Toast(next ? "已开启灵动岛单行微读" : "已关闭灵动岛单行微读", "info");
            Log.Write("reader: island line -> " + (next ? "1" : "0") + " (" + origin + ")");
        }

        public void ToggleReaderBossKey(string origin)
        {
            if (!_readerBoss.Hidden)
            {
                bool hadFloat = IsReaderFloatVisible();
                bool hadIsland = _engine.DynamicIsland != null && _engine.DynamicIsland.ReaderLineEnabled && _readerLive.Active;
                bool hadWidget = _engine.DesktopWidgets != null && _engine.DesktopWidgets.IsWidgetVisibleForBoss("reader");
                bool hadTts = IsAnyReaderTtsPlaying();

                ReaderBossRestoreSnapshot snap = _readerBoss.EnterHide(hadFloat, hadIsland, hadWidget, hadTts);
                if (!snap.Changed) return;

                if (_readerFloat != null) _readerFloat.HideForBoss();
                if (_engine.DynamicIsland != null) _engine.DynamicIsland.SetReaderBossHidden(true);
                if (_engine.DesktopWidgets != null) _engine.DesktopWidgets.SetWidgetBossHidden("reader", true);
                if (_engine.Rhythm != null) _engine.Rhythm.OnBossHide(true);
                if (_engine.EventBus != null)
                {
                    Dictionary<string, object> bp = new Dictionary<string, object>();
                    bp["hidden"] = true;
                    _engine.EventBus.Publish(PluginEventBus.TopicBossHide, bp);
                }

                if (hadTts)
                {
                    if (_readerTts != null && _readerTts.IsPlaying)
                    {
                        _readerTts.Pause();
                        ApplyReaderTtsAudioLinkage(false);
                    }
                    else if (_httpTtsPlaying)
                    {
                        _httpTtsPlaying = false;
                        ApplyReaderTtsAudioLinkage(false);
                        SendReaderRemote("bossPauseTts", null);
                    }
                }
                Log.Write("reader: boss key hide (" + origin + ")");
            }
            else
            {
                ReaderBossRestoreSnapshot restore = _readerBoss.ExitRestore();
                if (!restore.Changed) return;

                if (_engine.DynamicIsland != null) _engine.DynamicIsland.SetReaderBossHidden(false);
                if (_engine.Rhythm != null) _engine.Rhythm.OnBossHide(false);
                if (_engine.EventBus != null)
                {
                    Dictionary<string, object> bp = new Dictionary<string, object>();
                    bp["hidden"] = false;
                    _engine.EventBus.Publish(PluginEventBus.TopicBossHide, bp);
                }
                if (restore.RestoreReaderWidget && _engine.DesktopWidgets != null)
                {
                    _engine.DesktopWidgets.SetWidgetBossHidden("reader", false);
                }
                if (restore.RestoreFloat)
                {
                    ReaderFloatWindow win = EnsureReaderFloatWindow();
                    win.UpdateSnapshot(_readerLive);
                    win.ShowFromBoss();
                }
                if (restore.RestoreTts)
                {
                    if (_readerTts != null && _readerTts.IsPaused)
                    {
                        _readerTts.Resume();
                        ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                    }
                    else
                    {
                        SendReaderRemote("bossResumeTts", null);
                    }
                }
                Log.Write("reader: boss key restore (" + origin + ")");
            }
            SyncReaderOutputs();
            SendSettingsPatch();
        }

        private void OnReaderFloatAction(string action, Dictionary<string, object> payload)
        {
            switch (action)
            {
                case "prevChapter":
                    SendReaderRemote("prevChapter", null);
                    break;
                case "nextChapter":
                    SendReaderRemote("nextChapter", null);
                    break;
                case "togglePure":
                {
                    bool next = !_engine.Config.GetBool("reader_float_pure_text", false);
                    _engine.Config.Set("reader_float_pure_text", next);
                    _engine.Config.Save();
                    ApplyReaderFloatConfig();
                    SendSettingsPatch();
                    break;
                }
                case "setOpacity":
                {
                    int val = ReaderFloatPolicy.ClampFloatOpacity(Int(payload, "value"));
                    _engine.Config.Set("reader_float_opacity", val);
                    _engine.Config.Save();
                    ApplyReaderFloatConfig();
                    SendSettingsPatch();
                    break;
                }
                case "openPanel":
                    Raise();
                    Dictionary<string, object> tabMsg = new Dictionary<string, object>();
                    tabMsg["type"] = "openReaderTab";
                    Send(tabMsg);
                    break;
                case "close":
                    HideReaderFloatWindow();
                    break;
            }
        }

        private void StepReaderMicroLine(int delta)
        {
            if (!_readerLive.Active)
            {
                Toast("请先在「阅读」栏打开小说", "info");
                return;
            }
            if (_readerLive.Lines == null || _readerLive.Lines.Length == 0)
            {
                SendReaderRemote(delta > 0 ? "nextChapter" : "prevChapter", null);
                return;
            }
            int nextIdx = _readerLive.LineIndex + delta;
            if (nextIdx < 0)
            {
                _readerLive.LineIndex = 0;
                SendReaderRemote("prevChapter", null);
                return;
            }
            if (nextIdx >= _readerLive.Lines.Length)
            {
                _readerLive.LineIndex = _readerLive.Lines.Length - 1;
                SendReaderRemote("nextChapter", null);
                return;
            }
            _readerLive.LineIndex = nextIdx;
            if (_readerLive.Lines.Length > 1)
                _readerLive.ScrollRatio = (double)nextIdx / (_readerLive.Lines.Length - 1);
            SyncReaderOutputs();
        }

        private void HandleIslandReaderTtsToggle()
        {
            if (_readerTts != null && _readerTts.IsActive)
            {
                if (_readerTts.IsPlaying)
                {
                    _readerTts.Pause();
                    ApplyReaderTtsAudioLinkage(false);
                }
                else
                {
                    _readerTts.Resume();
                    ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                }
                SyncReaderOutputs();
                return;
            }
            SendReaderRemote("ttsToggle", null);
        }

        private void HandleIslandReaderTtsPrev()
        {
            if (_readerTts != null && _readerTts.IsActive)
            {
                _readerTts.PrevParagraph();
                ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                SyncReaderOutputs();
                return;
            }
            SendReaderRemote("ttsPrev", null);
        }

        private void HandleIslandReaderTtsNext()
        {
            if (_readerTts != null && _readerTts.IsActive)
            {
                _readerTts.NextParagraph();
                ApplyReaderTtsAudioLinkage(IsAnyReaderTtsPlaying());
                SyncReaderOutputs();
                return;
            }
            SendReaderRemote("ttsNext", null);
        }

        private void HandleIslandReaderTtsSleepCycle()
        {
            if (_readerTts != null && _readerTts.IsActive)
            {
                int nextMins = ReaderFloatPolicy.NextSleepMinutes(_readerLive.TtsSleepMinutes);
                _readerLive.TtsSleepMinutes = nextMins;
                _readerTts.SetSleepMinutes(nextMins);
                SyncReaderOutputs();
                return;
            }
            SendReaderRemote("ttsSleepCycle", null);
        }

        private void HandleReaderWidgetAction(string action)
        {
            switch (action)
            {
                case "prevPage":
                    StepReaderMicroLine(-3);
                    break;
                case "nextPage":
                    StepReaderMicroLine(3);
                    break;
                case "prevChapter":
                    SendReaderRemote("prevChapter", null);
                    break;
                case "nextChapter":
                    SendReaderRemote("nextChapter", null);
                    break;
                case "openReader":
                {
                    Raise();
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "openReaderTab";
                    Send(msg);
                    break;
                }
                case "toggleFloat":
                    ToggleReaderFloatWindow("widget");
                    break;
            }
        }

        private void SendReaderRemote(string action, Dictionary<string, object> extra)
        {
            Dictionary<string, object> msg = extra != null
                ? new Dictionary<string, object>(extra)
                : new Dictionary<string, object>();
            msg["type"] = "readerRemoteAction";
            msg["action"] = action;
            Send(msg);
        }

        private void SyncReaderOutputs()
        {
            _readerLive.TtsPlaying = IsAnyReaderTtsPlaying();
            _readerLive.TtsPaused = _readerTts != null && _readerTts.IsPaused;
            _readerLive.TtsActive = _readerLive.TtsPlaying || _readerLive.TtsPaused || _httpTtsPlaying;

            if (_readerFloat != null)
            {
                _readerFloat.UpdateSnapshot(_readerLive);
            }
            if (_engine != null && _engine.DynamicIsland != null)
            {
                IslandReaderSnapshot irs = new IslandReaderSnapshot();
                irs.Enabled = _engine.Config.GetBool("reader_island_line", true);
                irs.BossHidden = _readerBoss.Hidden;
                irs.Active = _readerLive.Active;
                irs.BookName = _readerLive.BookName;
                irs.ChapterTitle = _readerLive.ChapterTitle;
                irs.CurrentLine = _readerLive.CurrentLine;
                irs.LineIndex = _readerLive.LineIndex;
                irs.LineCount = _readerLive.Lines != null ? _readerLive.Lines.Length : 0;
                irs.TtsActive = _readerLive.TtsActive;
                irs.TtsPlaying = _readerLive.TtsPlaying;
                irs.TtsPaused = _readerLive.TtsPaused;
                irs.TtsSleepMinutes = _readerLive.TtsSleepMinutes;
                _engine.DynamicIsland.SetReaderSnapshot(irs);
            }
            if (_engine != null && _engine.DesktopWidgets != null)
            {
                WidgetReaderSnapshot wrs = new WidgetReaderSnapshot();
                wrs.Active = _readerLive.Active;
                wrs.BookId = _readerLive.BookId;
                wrs.BookName = _readerLive.BookName;
                wrs.ChapterTitle = _readerLive.ChapterTitle;
                wrs.ChapterIndex = _readerLive.ChapterIndex;
                wrs.ChapterCount = _readerLive.ChapterCount;
                wrs.Excerpt = _readerLive.Excerpt;
                wrs.LineIndex = _readerLive.LineIndex;
                wrs.LineCount = _readerLive.Lines != null ? _readerLive.Lines.Length : 0;
                wrs.ProgressText = _readerLive.ProgressText;
                wrs.TtsPlaying = _readerLive.TtsPlaying;
                _engine.DesktopWidgets.SetReaderSnapshot(wrs);
            }
        }

        private void PickLocalBooks()
        {
            using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
            {
                dialog.Title = "导入本地电子书（仅保存路径引用，不复制原文件）";
                dialog.Filter = "电子书文件 (*.txt;*.epub;*.md;*.markdown;*.pdf)|*.txt;*.epub;*.md;*.markdown;*.pdf|所有文件 (*.*)|*.*";
                dialog.Multiselect = true;
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                string[] files = dialog.FileNames;
                if (files == null || files.Length == 0) return;

                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "readerPickedBooks";
                msg["paths"] = files;
                Send(msg);
            }
        }

        private void PickReaderSourceFile(string explicitPath)
        {
            string picked = (explicitPath ?? "").Trim();
            if (string.IsNullOrEmpty(picked))
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "选择 Loom 书源 / Legado 书源 JSON";
                    dialog.Filter = "书源 JSON (*.json)|*.json|所有文件 (*.*)|*.*";
                    try
                    {
                        Directory.CreateDirectory(CoreSidecar.BookSourcesFolder);
                        dialog.InitialDirectory = CoreSidecar.BookSourcesFolder;
                    }
                    catch (Exception) { }
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                    picked = dialog.FileName;
                }
            }
            if (string.IsNullOrEmpty(picked) || !File.Exists(picked))
            {
                Toast("找不到所选书源 JSON 文件", "warn");
                return;
            }
            try
            {
                string content = File.ReadAllText(picked, Encoding.UTF8);
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "readerImportText";
                msg["content"] = content;
                Send(msg);
            }
            catch (Exception ex)
            {
                Toast("读取书源文件失败：" + ex.Message, "warn");
            }
        }

        private void ExportReaderSourcesFile(string jsonText)
        {
            if (string.IsNullOrEmpty(jsonText))
            {
                CoreSidecar core = _engine.Core;
                if (core == null || !core.Ready)
                {
                    Toast("边车服务尚未就绪", "warn");
                    return;
                }
                core.GetJson("/v1/reader/sources/export", delegate(Dictionary<string, object> res, string err)
                {
                    Dispatcher.BeginInvoke(new Action(delegate
                    {
                        if (err != null || res == null || !res.ContainsKey("sources"))
                        {
                            Toast("导出书源失败：" + (err ?? "未知错误"), "warn");
                            return;
                        }
                        SaveExportedReaderJson(_json.Serialize(res["sources"]));
                    }));
                });
                return;
            }
            SaveExportedReaderJson(jsonText);
        }

        private void SaveExportedReaderJson(string jsonText)
        {
            using (WF.SaveFileDialog dialog = new WF.SaveFileDialog())
            {
                dialog.Title = "导出书源备份";
                dialog.Filter = "JSON 文件 (*.json)|*.json";
                dialog.FileName = "penguin-book-sources.json";
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                try
                {
                    File.WriteAllText(dialog.FileName, jsonText ?? "[]", new UTF8Encoding(false));
                    Toast("已导出书源备份：" + Path.GetFileName(dialog.FileName), "info");
                }
                catch (Exception ex)
                {
                    Toast("保存书源备份失败：" + ex.Message, "warn");
                }
            }
        }

        private void ImportReaderReplaceFile(string explicitPath)
        {
            string picked = (explicitPath ?? "").Trim();
            if (string.IsNullOrEmpty(picked))
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "导入 Legado 正文替换规则 JSON";
                    dialog.Filter = "替换规则 JSON (*.json)|*.json|所有文件 (*.*)|*.*";
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                    picked = dialog.FileName;
                }
            }
            if (string.IsNullOrEmpty(picked) || !File.Exists(picked))
            {
                Toast("找不到所选替换规则文件", "warn");
                return;
            }
            string content;
            try
            {
                content = File.ReadAllText(picked, Encoding.UTF8);
            }
            catch (Exception ex)
            {
                Toast("读取替换规则失败：" + ex.Message, "warn");
                return;
            }

            CoreSidecar core = _engine.Core;
            if (core == null || !core.Ready)
            {
                Toast("边车服务尚未就绪", "warn");
                return;
            }
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["action"] = "import";
            req["content"] = content;
            core.PostJson("/v1/reader/replace-rules", req, 15000, delegate(Dictionary<string, object> res, string err)
            {
                Dispatcher.BeginInvoke(new Action(delegate
                {
                    if (err != null || res == null)
                    {
                        Toast("导入净化规则失败：" + (err ?? "未知错误"), "warn");
                        return;
                    }
                    object cntObj;
                    int cnt = res.TryGetValue("importedCount", out cntObj) && cntObj != null
                        ? Convert.ToInt32(cntObj, CultureInfo.InvariantCulture) : 0;
                    Toast("已导入 " + cnt + " 条正文净化规则", "info");
                    Dictionary<string, object> notify = new Dictionary<string, object>();
                    notify["type"] = "readerReplaceUpdated";
                    notify["rules"] = res.ContainsKey("rules") ? res["rules"] : null;
                    Send(notify);
                }));
            });
        }

        private void LoadExampleBookSourceTemplate()
        {
            string samplePath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "docs", "samples", "example-book-source.json");
            if (!File.Exists(samplePath))
            {
                Toast("找不到书源示例模板：" + samplePath, "warn");
                return;
            }
            try
            {
                string content = File.ReadAllText(samplePath, Encoding.UTF8);
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "readerSample";
                msg["content"] = content;
                Send(msg);
            }
            catch (Exception ex)
            {
                Toast("读取书源示例模板失败：" + ex.Message, "warn");
            }
        }

        private static bool IsReaderBookFile(string path)
        {
            string ext = (Path.GetExtension(path) ?? "").ToLowerInvariant();
            return ext == ".txt" || ext == ".epub" || ext == ".md" || ext == ".markdown" || ext == ".pdf";
        }
    }
}
