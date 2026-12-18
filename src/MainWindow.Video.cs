using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>影视播放器栏目（§3.5 V1/V2）与侧边栏 6 栏自定义配置桥接。</summary>
    internal sealed partial class MainWindow
    {
        private VideoSniffer _videoSniffer;
        private VideoDetachedMode _videoDetachedMode = VideoDetachedMode.None;
        private VideoMiniWindow _videoMiniWindow;
        private VideoPlaybackSpec _videoSpec;
        private bool _panelVideoPlaying;
        private bool _videoEpisodeSwitching;
        private bool _isWebFullScreen;
        private bool _hostFullScreenOwned;
        private System.Windows.WindowState _preFullscreenState;
        private System.Windows.Rect _preFullscreenBounds;
        private System.Windows.Thickness _preFullscreenResizeBorder;

        public event Action VideoStateChanged;

        public bool VideoDetachedActive { get { return _videoDetachedMode != VideoDetachedMode.None; } }
        public bool VideoCastActive { get { return _videoDetachedMode == VideoDetachedMode.Cast && _engine.VideoCastActive; } }
        public bool VideoDetachedPaused { get { return _videoSpec == null || _videoSpec.Paused; } }
        public bool VideoDetachedDanmakuOn { get { return _videoSpec == null || _videoSpec.DmOn; } }
        public string VideoIslandTitle
        {
            get
            {
                if (_videoSpec == null || string.IsNullOrEmpty(_videoSpec.Title)) return null;
                return string.IsNullOrEmpty(_videoSpec.EpisodeName)
                    ? _videoSpec.Title
                    : (_videoSpec.Title + " · " + _videoSpec.EpisodeName);
            }
        }

        private static readonly string[] DefaultNavOrder = new string[]
        {
            "library", "music", "video", "reader", "desktop", "ai"
        };

        private void HookVideoCoreEvents()
        {
            if (_engine.Core != null)
            {
                _engine.Core.ReadyChanged += delegate
                {
                    Action onReady = delegate
                    {
                        SendCoreInfo();
                        if (!_panelDormant)
                        {
                            SendMusicState();
                            SendLxPatch();
                        }
                    };
                    if (Dispatcher.CheckAccess()) onReady();
                    else Dispatcher.BeginInvoke(onReady);
                };
            }
            _engine.VideoCastExitedExternally += delegate
            {
                if (Dispatcher.CheckAccess()) HandleExternalCastExit();
                else Dispatcher.BeginInvoke(new Action(HandleExternalCastExit));
            };
            _engine.VideoCastStateReported += delegate(Dictionary<string, object> msg)
            {
                if (Dispatcher.CheckAccess()) OnDetachedVideoStateReported(VideoDetachedMode.Cast, msg);
                else Dispatcher.BeginInvoke(new Action(delegate { OnDetachedVideoStateReported(VideoDetachedMode.Cast, msg); }));
            };
            _engine.VideoCastEpisodeEnded += delegate
            {
                if (Dispatcher.CheckAccess()) OnDetachedVideoEnded(VideoDetachedMode.Cast);
                else Dispatcher.BeginInvoke(new Action(delegate { OnDetachedVideoEnded(VideoDetachedMode.Cast); }));
            };
            _engine.VideoCastPlaybackError += delegate(string err)
            {
                if (Dispatcher.CheckAccess()) Toast("桌面投放播放失败：" + err, "warn");
                else Dispatcher.BeginInvoke(new Action(delegate { Toast("桌面投放播放失败：" + err, "warn"); }));
            };
            PreviewKeyDown += OnVideoPreviewKeyDown;
        }

        private void OnVideoPreviewKeyDown(object sender, System.Windows.Input.KeyEventArgs e)
        {
            if (_isWebFullScreen && e.Key == System.Windows.Input.Key.Escape)
            {
                ExitWebFullScreenIfNeeded();
                e.Handled = true;
            }
        }

        private void InitVideoHotkeys(Hotkeys hotkeys)
        {
            if (hotkeys == null) return;
            hotkeys.SetVideoCastHotkey(_engine.Config.Get("video_cast_hotkey", "off"));
            hotkeys.SetVideoDanmakuHotkey(_engine.Config.Get("video_danmaku_hotkey", "off"));
        }

        private Dictionary<string, object> VideoLinkPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["mode"] = VideoLinkPolicy.ModeName(_videoDetachedMode);
            d["screenDevice"] = _engine.VideoCastScreenDevice ?? (_videoSpec != null ? (_videoSpec.ScreenDevice ?? "") : "");
            d["screens"] = _engine.GetMonitorsPayload().ToArray();
            d["title"] = _videoSpec != null ? (_videoSpec.Title ?? "") : "";
            d["episodeName"] = _videoSpec != null ? (_videoSpec.EpisodeName ?? "") : "";
            d["paused"] = VideoDetachedPaused;
            d["dmOn"] = VideoDetachedDanmakuOn;
            d["videoCastHotkey"] = _hotkeys != null ? _hotkeys.VideoCastHotkey : (_engine.Config.Get("video_cast_hotkey", "off") ?? "off");
            d["videoDanmakuHotkey"] = _hotkeys != null ? _hotkeys.VideoDanmakuHotkey : (_engine.Config.Get("video_danmaku_hotkey", "off") ?? "off");
            return d;
        }

        private void NotifyTrayHideForVideo()
        {
            if (!_uiReady || _panelDormant) return;
            bool trayPause = _engine.Config.GetBool("video_tray_pause", true);
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "panelTrayHide";
            msg["videoTrayPause"] = trayPause;
            msg["detachedMode"] = VideoLinkPolicy.ModeName(_videoDetachedMode);
            Send(msg);
        }

        private static string[] NormalizedNavOrder(object raw)
        {
            List<string> items = ParseNavTokens(raw);
            List<string> result = new List<string>();
            for (int i = 0; i < items.Count; i++)
            {
                if (IsValidNavId(items[i]) && !result.Contains(items[i])) result.Add(items[i]);
            }
            for (int i = 0; i < DefaultNavOrder.Length; i++)
            {
                if (!result.Contains(DefaultNavOrder[i])) result.Add(DefaultNavOrder[i]);
            }
            return result.ToArray();
        }

        private static string[] NormalizedNavHidden(object raw)
        {
            List<string> items = ParseNavTokens(raw);
            List<string> result = new List<string>();
            for (int i = 0; i < items.Count; i++)
            {
                if (IsValidNavId(items[i]) && !result.Contains(items[i])) result.Add(items[i]);
            }
            while (result.Count >= DefaultNavOrder.Length)
            {
                result.RemoveAt(result.Count - 1);
            }
            return result.ToArray();
        }

        private static List<string> ParseNavTokens(object raw)
        {
            List<string> tokens = new List<string>();
            if (raw == null) return tokens;
            string s = raw as string;
            if (s != null)
            {
                string[] parts = s.Split(',');
                for (int i = 0; i < parts.Length; i++)
                {
                    string t = parts[i].Trim().ToLowerInvariant();
                    if (t.Length > 0) tokens.Add(t);
                }
                return tokens;
            }
            IEnumerable seq = raw as IEnumerable;
            if (seq != null)
            {
                foreach (object item in seq)
                {
                    if (item == null) continue;
                    string t = Convert.ToString(item, CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
                    if (t.Length > 0) tokens.Add(t);
                }
            }
            return tokens;
        }

        private static bool IsValidNavId(string id)
        {
            for (int i = 0; i < DefaultNavOrder.Length; i++)
            {
                if (DefaultNavOrder[i] == id) return true;
            }
            return false;
        }

        private void ApplyVideoOrNavSetting(string key, Dictionary<string, object> message)
        {
            switch (key)
            {
                case "videoEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("video_enabled", on);
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.VideoEnabled = on;
                        _engine.SyncReaderBridgeForCore();
                        RestartCore();
                    }
                    Log.Write("video: video_enabled -> " + (on ? "1" : "0"));
                    Toast(on ? "已开启影视引擎（边车正在重载）" : "已关闭影视引擎（零后台进程与建表开销）", "info");
                    break;
                }
                case "videoAdFilter":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("video_ad_filter", on);
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.VideoAdFilter = on;
                        RestartCore();
                    }
                    Log.Write("video: video_ad_filter -> " + (on ? "1" : "0"));
                    break;
                }
                case "videoSniff":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("video_sniff", on);
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.VideoSniff = on;
                        RestartCore();
                    }
                    Log.Write("video: video_sniff -> " + (on ? "1" : "0"));
                    SendSettingsPatch();
                    break;
                }
                case "videoPauseMusic":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("video_pause_music", on);
                    _engine.Config.Save();
                    bool anyVideoPlaying = _panelVideoPlaying
                        || (_videoDetachedMode != VideoDetachedMode.None && _videoSpec != null && !_videoSpec.Paused);
                    ApplyVideoMusicExclusion(anyVideoPlaying);
                    Log.Write("video: video_pause_music -> " + (on ? "1" : "0"));
                    break;
                }
                case "videoTrayPause":
                    _engine.Config.Set("video_tray_pause", Bool(message, "value"));
                    _engine.Config.Save();
                    break;
                case "videoCastEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("video_cast_enabled", on);
                    _engine.Config.Save();
                    if (!on && _videoDetachedMode == VideoDetachedMode.Cast)
                    {
                        ExitVideoDetachedMode("setting");
                    }
                    else
                    {
                        SyncVideoLinkage();
                    }
                    Log.Write("video: video_cast_enabled -> " + (on ? "1" : "0"));
                    break;
                }
                case "videoCastHotkey":
                {
                    string raw = (Str(message, "value") ?? "").Trim();
                    string norm = (raw.Length == 0 || raw.Equals("off", StringComparison.OrdinalIgnoreCase)) ? "off" : raw;
                    if (norm != "off")
                    {
                        uint mod, vk;
                        if (!Hotkeys.ParseCombo(norm, out mod, out vk))
                        {
                            Toast("快捷键格式无效（示例 Ctrl+Alt+V，或留空/off 关闭）", "warn");
                            break;
                        }
                    }
                    _engine.Config.Set("video_cast_hotkey", norm);
                    _engine.Config.Save();
                    if (_hotkeys != null && !_hotkeys.SetVideoCastHotkey(norm))
                        Toast("全局快捷键注册失败：" + norm, "warn");
                    break;
                }
                case "videoDanmakuHotkey":
                {
                    string raw = (Str(message, "value") ?? "").Trim();
                    string norm = (raw.Length == 0 || raw.Equals("off", StringComparison.OrdinalIgnoreCase)) ? "off" : raw;
                    if (norm != "off")
                    {
                        uint mod, vk;
                        if (!Hotkeys.ParseCombo(norm, out mod, out vk))
                        {
                            Toast("快捷键格式无效（示例 Ctrl+Alt+D，或留空/off 关闭）", "warn");
                            break;
                        }
                    }
                    _engine.Config.Set("video_danmaku_hotkey", norm);
                    _engine.Config.Save();
                    if (_hotkeys != null && !_hotkeys.SetVideoDanmakuHotkey(norm))
                        Toast("全局快捷键注册失败：" + norm, "warn");
                    break;
                }
                case "videoExternalPlayer":
                {
                    string exePath = (Str(message, "value") ?? "").Trim();
                    _engine.Config.Set("video_external_player", exePath);
                    _engine.Config.Save();
                    Log.Write("video: video_external_player -> " + (exePath.Length > 0 ? Path.GetFileName(exePath) : "(cleared)"));
                    SendSettingsPatch();
                    break;
                }
                case "videoDanmakuApi":
                {
                    string api = (Str(message, "value") ?? "").Trim();
                    if (api.Length > 0)
                    {
                        Uri u;
                        if (!Uri.TryCreate(api, UriKind.Absolute, out u) || (u.Scheme != "http" && u.Scheme != "https"))
                        {
                            Toast("第三方弹幕接口仅支持 http/https 地址", "warn");
                            SendSettingsPatch();
                            break;
                        }
                    }
                    _engine.Config.Set("video_danmaku_api", api);
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.VideoDanmakuApi = api;
                        RestartCore();
                    }
                    Log.Write("video: video_danmaku_api -> " + (api.Length > 0 ? "configured" : "(cleared)"));
                    Toast(api.Length > 0 ? "已保存第三方弹幕接口（边车正在重载）" : "已清除第三方弹幕接口（零出网）", "info");
                    SendSettingsPatch();
                    break;
                }
                case "videoAiAssist":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("video_ai_assist", on);
                    _engine.Config.Save();
                    if (_engine.Core != null)
                    {
                        _engine.Core.VideoAiAssist = on;
                        RestartCore();
                    }
                    Log.Write("video: video_ai_assist -> " + (on ? "1" : "0"));
                    Toast(on ? "已启用写源 AI 辅助（边车正在重载）" : "已关闭写源 AI 辅助（video_ai_assist=0）", "info");
                    SendSettingsPatch();
                    break;
                }
                case "navOrder":
                {
                    object raw;
                    message.TryGetValue("value", out raw);
                    string[] order = NormalizedNavOrder(raw);
                    _engine.Config.Set("nav_order", string.Join(",", order));
                    _engine.Config.Save();
                    Log.Write("ui: nav_order -> " + string.Join(",", order));
                    break;
                }
                case "navHidden":
                {
                    object raw;
                    message.TryGetValue("value", out raw);
                    string[] hidden = NormalizedNavHidden(raw);
                    _engine.Config.Set("nav_hidden", string.Join(",", hidden));
                    _engine.Config.Save();
                    Log.Write("ui: nav_hidden -> " + string.Join(",", hidden));
                    break;
                }
            }
        }

        private void VideoCommand(Dictionary<string, object> message)
        {
            string action = Str(message, "action") ?? "";
            switch (action)
            {
                case "getCoreInfo":
                    _engine.EnsureCoreStarted("video");
                    SendCoreInfo();
                    return;

                case "setFullscreen":
                    SetWebFullScreen(Bool(message, "value"), true);
                    return;

                case "openSourcesFolder":
                    Directory.CreateDirectory(CoreSidecar.VideoSourcesFolder);
                    Native.OpenPath(CoreSidecar.VideoSourcesFolder);
                    return;

                case "importFile":
                    ImportVideoSourceFile(Str(message, "path"));
                    return;

                case "exportFile":
                    ExportVideoSourcesFile(Str(message, "json"));
                    return;

                case "loadSample":
                    LoadExampleVideoSourceTemplate();
                    return;

                case "sniff":
                    VideoSniffCommand(message);
                    return;

                case "cancelSniff":
                    if (_videoSniffer != null) _videoSniffer.CancelCurrent();
                    return;

                case "showSniffWindow":
                    if (_videoSniffer != null) _videoSniffer.ShowCurrentWindow();
                    return;

                case "pickExternalPlayer":
                    PickExternalVideoPlayer();
                    return;

                case "openExternalPlayer":
                    OpenInExternalVideoPlayer(Str(message, "sessionId"));
                    return;

                case "playbackState":
                    HandlePanelVideoPlaybackState(message);
                    return;

                case "openMini":
                    StartMiniVideo(message);
                    return;

                case "closeMini":
                    CloseMiniVideo("panel", Bool(message, "quiet"));
                    return;

                case "startCast":
                    StartDesktopVideoCast(message);
                    return;

                case "stopCast":
                    StopDesktopVideoCast("panel", Bool(message, "quiet"));
                    return;

                case "updateCastEpisode":
                    UpdateDetachedEpisode(message);
                    return;

                case "switchingEpisode":
                    BeginDetachedEpisodeSwitch(Str(message, "episodeName"), Int(message, "episodeIndex"), Num(message, "currentTime"));
                    return;

                case "updateOverlays":
                    UpdateDetachedOverlays(message);
                    return;

                case "control":
                    ControlDetachedVideo(message);
                    return;

                case "listScreens":
                    SendVideoScreens();
                    return;

                case "aiAssist":
                    HandleVideoAiAssist(message);
                    return;

                default:
                    Log.Write("ui: unknown video action '" + action + "'");
                    return;
            }
        }

        private void ImportVideoSourceFile(string explicitPath)
        {
            string picked = (explicitPath ?? "").Trim();
            if (string.IsNullOrEmpty(picked))
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "导入 Loom 影视源 JSON";
                    dialog.Filter = "影视源 JSON (*.json)|*.json|所有文件 (*.*)|*.*";
                    try
                    {
                        Directory.CreateDirectory(CoreSidecar.VideoSourcesFolder);
                        dialog.InitialDirectory = CoreSidecar.VideoSourcesFolder;
                    }
                    catch (Exception) { }
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                    picked = dialog.FileName;
                }
            }
            if (string.IsNullOrEmpty(picked) || !File.Exists(picked))
            {
                Toast("找不到所选影视源 JSON 文件", "warn");
                return;
            }
            string content;
            try
            {
                content = File.ReadAllText(picked, Encoding.UTF8);
            }
            catch (Exception ex)
            {
                Toast("读取影视源失败：" + ex.Message, "warn");
                return;
            }

            CoreSidecar core = _engine.Core;
            if (core == null || !core.Ready)
            {
                Toast("边车服务尚未就绪", "warn");
                return;
            }
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["content"] = content;
            core.PostJson("/v1/video/sources/import", req, 15000, delegate(Dictionary<string, object> res, string err)
            {
                Dispatcher.BeginInvoke(new Action(delegate
                {
                    if (err != null || res == null)
                    {
                        Toast("导入影视源失败：" + (err ?? "未知错误"), "warn");
                        return;
                    }
                    object cntObj;
                    int cnt = res.TryGetValue("importedCount", out cntObj) && cntObj != null
                        ? Convert.ToInt32(cntObj, CultureInfo.InvariantCulture) : 0;
                    Toast("已导入 " + cnt + " 个影视源", "info");
                    Dictionary<string, object> notify = new Dictionary<string, object>();
                    notify["type"] = "videoSourcesUpdated";
                    notify["sources"] = res.ContainsKey("sources") ? res["sources"] : null;
                    Send(notify);
                }));
            });
        }

        private void ExportVideoSourcesFile(string jsonText)
        {
            if (string.IsNullOrEmpty(jsonText))
            {
                CoreSidecar core = _engine.Core;
                if (core == null || !core.Ready)
                {
                    Toast("边车服务尚未就绪", "warn");
                    return;
                }
                core.GetJson("/v1/video/sources/export", delegate(Dictionary<string, object> res, string err)
                {
                    Dispatcher.BeginInvoke(new Action(delegate
                    {
                        if (err != null || res == null || !res.ContainsKey("sources"))
                        {
                            Toast("导出影视源失败：" + (err ?? "未知错误"), "warn");
                            return;
                        }
                        SaveExportedVideoJson(_json.Serialize(res["sources"]));
                    }));
                });
                return;
            }
            SaveExportedVideoJson(jsonText);
        }

        private void SaveExportedVideoJson(string jsonText)
        {
            using (WF.SaveFileDialog dialog = new WF.SaveFileDialog())
            {
                dialog.Title = "导出影视源备份";
                dialog.Filter = "JSON 文件 (*.json)|*.json";
                dialog.FileName = "penguin-video-sources.json";
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                try
                {
                    File.WriteAllText(dialog.FileName, jsonText ?? "[]", new UTF8Encoding(false));
                    Toast("已导出影视源备份：" + Path.GetFileName(dialog.FileName), "info");
                }
                catch (Exception ex)
                {
                    Toast("保存备份失败：" + ex.Message, "warn");
                }
            }
        }

        private void LoadExampleVideoSourceTemplate()
        {
            string samplePath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "docs", "samples", "example-video-source.json");
            if (!File.Exists(samplePath))
            {
                Toast("找不到示例模板：" + samplePath, "warn");
                return;
            }
            try
            {
                string content = File.ReadAllText(samplePath, Encoding.UTF8);
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "videoSample";
                msg["content"] = content;
                Send(msg);
            }
            catch (Exception ex)
            {
                Toast("读取示例模板失败：" + ex.Message, "warn");
            }
        }

        private void DisposeVideoSniffer()
        {
            if (_videoSniffer != null)
            {
                _videoSniffer.Dispose();
                _videoSniffer = null;
            }
            CloseMiniWindowOnly();
            if (_engine != null && _engine.VideoCastActive)
            {
                _engine.StopVideoCast("exit");
            }
            _videoDetachedMode = VideoDetachedMode.None;
        }

        // ---------------------------------------------------------------- §3.5 V3 独立小窗 / 桌面投放 / 互斥 / 遥控

        private void HandlePanelVideoPlaybackState(Dictionary<string, object> message)
        {
            bool playing = Bool(message, "playing");
            _panelVideoPlaying = playing;
            if (_videoDetachedMode == VideoDetachedMode.None)
            {
                if (message.ContainsKey("spec") && message["spec"] is Dictionary<string, object>)
                    _videoSpec = ParsePlaybackSpec(message["spec"] as Dictionary<string, object>, _videoSpec);
                ApplyVideoMusicExclusion(playing);
            }
        }

        private void OnMusicPlaybackStarted()
        {
            _engine.SetVideoSuppressLyrics(false);
            if (_engine.Config.GetBool("video_pause_music", true))
            {
                PauseVideoForExternalAudio("music");
            }
            OnMusicStartedForReaderTts();
        }

        private void PauseVideoForExternalAudio(string reason)
        {
            if (_panelVideoPlaying)
            {
                _panelVideoPlaying = false;
                SendVideoRemote("pause", null);
                Log.Write("video: paused panel playback due to " + (reason ?? "audio"));
            }
            if (_videoDetachedMode != VideoDetachedMode.None && _videoSpec != null && !_videoSpec.Paused)
            {
                _videoSpec.Paused = true;
                SendCommandToDetached("pause", null);
                SyncVideoLinkage();
                Log.Write("video: paused detached playback due to " + (reason ?? "audio"));
            }
        }

        private void ApplyVideoMusicExclusion(bool videoPlaying)
        {
            if (ReaderAudioPolicy.ShouldStopTtsOnVideoStart(videoPlaying))
            {
                StopReaderTtsIfActive("video");
            }
            bool pauseMusicOn = _engine.Config.GetBool("video_pause_music", true);
            if (VideoLinkPolicy.ShouldPauseMusicOnVideoPlay(pauseMusicOn, videoPlaying) && _engine.Music.Playing)
            {
                _engine.Music.Pause();
                Log.Write("video: paused music due to video_pause_music=1");
                SendMusicState();
            }
            bool suppress = VideoLinkPolicy.ShouldSuppressDesktopLyrics(pauseMusicOn, videoPlaying, _videoDetachedMode);
            _engine.SetVideoSuppressLyrics(suppress);
        }

        private void StartMiniVideo(Dictionary<string, object> message)
        {
            VideoPlaybackSpec spec = ParsePlaybackSpec(
                message.ContainsKey("spec") ? message["spec"] as Dictionary<string, object> : message,
                _videoSpec);
            if (string.IsNullOrEmpty(spec.ProxyUrl))
            {
                Toast("请先开始播放剧集再开启置顶小窗", "warn");
                return;
            }
            spec.Motion = _engine.UiMotion;
            spec.CastAllowed = _engine.Config.GetBool("video_cast_enabled", true);
            _videoSpec = spec;

            if (_engine.VideoCastActive)
                _engine.StopVideoCast("switch-to-mini");

            if (_videoMiniWindow == null)
            {
                _videoMiniWindow = new VideoMiniWindow(_engine.Config, spec);
                _videoMiniWindow.StateReported += delegate(Dictionary<string, object> st)
                {
                    OnDetachedVideoStateReported(VideoDetachedMode.Mini, st);
                };
                _videoMiniWindow.EpisodeEnded += delegate
                {
                    OnDetachedVideoEnded(VideoDetachedMode.Mini);
                };
                _videoMiniWindow.ActionRequested += OnMiniWindowAction;
                _videoMiniWindow.ClosedByUser += delegate
                {
                    CloseMiniVideo("window", false);
                };
                _videoMiniWindow.Show();
            }
            else
            {
                _videoMiniWindow.LoadSpec(spec);
                if (!_videoMiniWindow.IsVisible) _videoMiniWindow.Show();
            }

            _videoDetachedMode = VideoDetachedMode.Mini;
            _panelVideoPlaying = false;
            ApplyVideoMusicExclusion(!spec.Paused);
            SyncVideoLinkage();
            SendSettingsPatch();
            Log.Write("video: mini window opened (" + spec.Title + ")");
        }

        private void OnMiniWindowAction(string act, Dictionary<string, object> msg)
        {
            if (act == "close")
            {
                CloseMiniVideo("mini-btn", false);
                return;
            }
            if (act == "returnPanel")
            {
                CloseMiniVideo("return-panel", false);
                Raise();
                SendOpenVideoTab();
                return;
            }
            if (act == "switchCast")
            {
                if (_videoSpec != null)
                {
                    Dictionary<string, object> castMsg = new Dictionary<string, object>();
                    castMsg["spec"] = _videoSpec.ToJsonPayload();
                    StartDesktopVideoCast(castMsg);
                }
                return;
            }
            if (act == "prev")
            {
                PreviousVideoEpisode("mini");
                return;
            }
            if (act == "next")
            {
                NextVideoEpisode("mini");
                return;
            }
            if (act == "toggleDanmaku" && _videoSpec != null)
            {
                _videoSpec.DmOn = Bool(msg, "dmOn");
                SyncVideoLinkage();
            }
        }

        private void CloseMiniWindowOnly()
        {
            if (_videoMiniWindow != null)
            {
                VideoMiniWindow win = _videoMiniWindow;
                _videoMiniWindow = null;
                win.ForceClose();
            }
        }

        private void CloseMiniVideo(string reason, bool quiet)
        {
            if (_videoMiniWindow != null && _videoSpec != null)
            {
                _videoSpec.CurrentTime = _videoMiniWindow.CurrentTime;
                _videoSpec.Duration = _videoMiniWindow.Duration;
                _videoSpec.Paused = _videoMiniWindow.Paused;
                _videoSpec.DmOn = _videoMiniWindow.DmOn;
                _videoSpec.SubOn = _videoMiniWindow.SubOn;
                _videoSpec.Volume = _videoMiniWindow.Volume;
                _videoSpec.Muted = _videoMiniWindow.Muted;
            }
            _videoEpisodeSwitching = false;
            CloseMiniWindowOnly();
            if (_videoDetachedMode == VideoDetachedMode.Mini)
                _videoDetachedMode = VideoDetachedMode.None;

            ApplyVideoMusicExclusion(false);
            SyncVideoLinkage();
            if (!quiet) SendRestoreToPanel();
            SendSettingsPatch();
            SyncPanelActivity();
            Log.Write("video: mini window closed (" + (reason ?? "user") + ")");
        }

        private void StartDesktopVideoCast(Dictionary<string, object> message)
        {
            VideoPlaybackSpec spec = ParsePlaybackSpec(
                message.ContainsKey("spec") ? message["spec"] as Dictionary<string, object> : message,
                _videoSpec);
            if (string.IsNullOrEmpty(spec.ProxyUrl))
            {
                Toast("请先开始播放剧集再投放到桌面壁纸层", "warn");
                return;
            }
            CloseMiniWindowOnly();
            spec.Motion = _engine.UiMotion;
            _videoSpec = spec;

            string err;
            if (!_engine.StartVideoCast(spec, out err))
            {
                Toast(err ?? "桌面投放失败", "warn");
                return;
            }
            _videoDetachedMode = VideoDetachedMode.Cast;
            _panelVideoPlaying = false;
            ApplyVideoMusicExclusion(!spec.Paused);
            SyncVideoLinkage();
            SendSettingsPatch();
            Toast("已投放到桌面壁纸层（灵动岛、托盘与热键可遥控）", "info");
        }

        private void StopDesktopVideoCast(string reason, bool quiet)
        {
            VideoCastWallpaper active = _engine.ActiveVideoCast;
            if (active != null && _videoSpec != null)
            {
                _videoSpec.CurrentTime = active.CurrentTime;
                _videoSpec.Duration = active.Duration;
                _videoSpec.Paused = active.Paused;
                _videoSpec.DmOn = active.DmOn;
                _videoSpec.SubOn = active.SubOn;
                _videoSpec.Volume = active.Volume;
                _videoSpec.Muted = active.Muted;
            }
            _videoEpisodeSwitching = false;
            _engine.StopVideoCast(reason);
            if (_videoDetachedMode == VideoDetachedMode.Cast)
                _videoDetachedMode = VideoDetachedMode.None;
            ApplyVideoMusicExclusion(false);
            SyncVideoLinkage();
            if (!quiet) SendRestoreToPanel();
            SendSettingsPatch();
            SyncPanelActivity();
        }

        private void HandleExternalCastExit()
        {
            if (_videoDetachedMode != VideoDetachedMode.Cast) return;
            _videoEpisodeSwitching = false;
            _videoDetachedMode = VideoDetachedMode.None;
            ApplyVideoMusicExclusion(false);
            SyncVideoLinkage();
            SendRestoreToPanel();
            SendSettingsPatch();
            SyncPanelActivity();
        }

        private void BeginDetachedEpisodeSwitch(string epName, int epIndex, double startSec)
        {
            if (_videoDetachedMode == VideoDetachedMode.None) return;
            _videoEpisodeSwitching = true;
            if (_videoSpec == null) _videoSpec = new VideoPlaybackSpec();
            _videoSpec.CurrentTime = Math.Max(0.0, startSec);
            _videoSpec.Duration = 0.0;
            if (!string.IsNullOrEmpty(epName)) _videoSpec.EpisodeName = epName;
            if (epIndex >= 0) _videoSpec.EpisodeIndex = epIndex;
            SendCommandToDetached("prepareSwitch", null);
            SyncVideoLinkage();
            if (_engine != null && _engine.DynamicIsland != null && _engine.DynamicIsland.Enabled)
            {
                _engine.DynamicIsland.OnVideoProgress(_videoSpec.CurrentTime * 1000.0, 0.0, false);
            }
        }

        private void UpdateDetachedEpisode(Dictionary<string, object> message)
        {
            if (_videoDetachedMode == VideoDetachedMode.None) return;
            _videoEpisodeSwitching = false;
            Dictionary<string, object> raw = message.ContainsKey("spec")
                ? message["spec"] as Dictionary<string, object>
                : message;
            VideoPlaybackSpec prev = _videoSpec;
            VideoPlaybackSpec spec = ParsePlaybackSpec(raw, _videoSpec);
            bool changedEpisode = prev == null
                || !string.Equals(prev.ProxyUrl, spec.ProxyUrl, StringComparison.Ordinal)
                || !string.Equals(prev.SessionId, spec.SessionId, StringComparison.Ordinal)
                || prev.EpisodeIndex != spec.EpisodeIndex
                || !string.Equals(prev.EpisodeName, spec.EpisodeName, StringComparison.Ordinal);
            if (raw == null || !raw.ContainsKey("currentTime")) spec.CurrentTime = 0.0;
            if (raw == null || !raw.ContainsKey("duration") || changedEpisode)
            {
                double rawDur = raw != null && raw.ContainsKey("duration") ? Num(raw, "duration") : 0.0;
                spec.Duration = (!changedEpisode && rawDur > 0.0) ? rawDur : 0.0;
            }
            spec.Motion = _engine.UiMotion;
            spec.CastAllowed = _engine.Config.GetBool("video_cast_enabled", true);
            _videoSpec = spec;
            if (_videoDetachedMode == VideoDetachedMode.Cast)
                _engine.UpdateVideoCast(spec);
            else if (_videoDetachedMode == VideoDetachedMode.Mini && _videoMiniWindow != null)
                _videoMiniWindow.LoadSpec(spec);
            ApplyVideoMusicExclusion(!spec.Paused);
            SyncVideoLinkage();
            if (_engine != null && _engine.DynamicIsland != null && _engine.DynamicIsland.Enabled)
            {
                _engine.DynamicIsland.OnVideoProgress(spec.CurrentTime * 1000.0, spec.Duration * 1000.0, !spec.Paused);
            }
        }

        private void UpdateDetachedOverlays(Dictionary<string, object> message)
        {
            if (_videoDetachedMode == VideoDetachedMode.None) return;
            Dictionary<string, object> overlays = message.ContainsKey("overlays")
                ? message["overlays"] as Dictionary<string, object>
                : message;
            if (overlays == null) return;
            if (_videoSpec != null)
            {
                if (overlays.ContainsKey("subOn")) _videoSpec.SubOn = Bool(overlays, "subOn");
                if (overlays.ContainsKey("subFontSize")) _videoSpec.SubFontSize = Int(overlays, "subFontSize");
                if (overlays.ContainsKey("subOffsetSec")) _videoSpec.SubOffsetSec = Num(overlays, "subOffsetSec");
                if (overlays.ContainsKey("subCues")) _videoSpec.SubCues = ToObjectArray(overlays["subCues"]);
                if (overlays.ContainsKey("dmOn")) _videoSpec.DmOn = Bool(overlays, "dmOn");
                if (overlays.ContainsKey("dmOpacity")) _videoSpec.DmOpacity = Num(overlays, "dmOpacity");
                if (overlays.ContainsKey("dmFontSize")) _videoSpec.DmFontSize = Int(overlays, "dmFontSize");
                if (overlays.ContainsKey("dmArea")) _videoSpec.DmArea = Num(overlays, "dmArea");
                if (overlays.ContainsKey("dmItems")) _videoSpec.DmItems = ToObjectArray(overlays["dmItems"]);
            }
            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["overlays"] = overlays;
            SendCommandToDetached("updateOverlays", extra);
            SyncVideoLinkage();
        }

        private void ControlDetachedVideo(Dictionary<string, object> message)
        {
            string act = Str(message, "ctrlAction") ?? Str(message, "ctrl") ?? "";
            if (string.IsNullOrEmpty(act)) return;
            Dictionary<string, object> extra = new Dictionary<string, object>();
            if (message.ContainsKey("value")) extra["value"] = message["value"];
            if (message.ContainsKey("time")) extra["time"] = message["time"];
            SendCommandToDetached(act, extra);
        }

        private void SendCommandToDetached(string action, Dictionary<string, object> extra)
        {
            if (_videoDetachedMode == VideoDetachedMode.Cast && _engine.ActiveVideoCast != null)
                _engine.ActiveVideoCast.SendCommand(action, extra);
            else if (_videoDetachedMode == VideoDetachedMode.Mini && _videoMiniWindow != null)
                _videoMiniWindow.SendCommand(action, extra);
        }

        private void OnDetachedVideoStateReported(VideoDetachedMode mode, Dictionary<string, object> msg)
        {
            if (_videoDetachedMode != mode || msg == null || _videoEpisodeSwitching) return;
            bool prevPaused = _videoSpec == null || _videoSpec.Paused;
            bool prevDm = _videoSpec == null || _videoSpec.DmOn;
            if (_videoSpec == null) _videoSpec = new VideoPlaybackSpec();

            if (msg.ContainsKey("currentTime")) _videoSpec.CurrentTime = Num(msg, "currentTime");
            if (msg.ContainsKey("duration")) _videoSpec.Duration = Num(msg, "duration");
            if (msg.ContainsKey("paused")) _videoSpec.Paused = Bool(msg, "paused");
            if (msg.ContainsKey("dmOn")) _videoSpec.DmOn = Bool(msg, "dmOn");
            if (msg.ContainsKey("subOn")) _videoSpec.SubOn = Bool(msg, "subOn");
            if (msg.ContainsKey("volume")) _videoSpec.Volume = VideoLinkPolicy.ClampVolume(Int(msg, "volume"));
            if (msg.ContainsKey("muted")) _videoSpec.Muted = Bool(msg, "muted");

            if (_engine.DynamicIsland != null && _engine.DynamicIsland.Enabled)
            {
                _engine.DynamicIsland.OnVideoProgress(
                    _videoSpec.CurrentTime * 1000.0,
                    _videoSpec.Duration * 1000.0,
                    !_videoSpec.Paused);
            }

            if (prevPaused != _videoSpec.Paused)
                ApplyVideoMusicExclusion(!_videoSpec.Paused);

            if (prevPaused != _videoSpec.Paused || prevDm != _videoSpec.DmOn)
                SyncVideoLinkage();

            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["currentTime"] = _videoSpec.CurrentTime;
            extra["duration"] = _videoSpec.Duration;
            extra["paused"] = _videoSpec.Paused;
            extra["dmOn"] = _videoSpec.DmOn;
            extra["subOn"] = _videoSpec.SubOn;
            extra["volume"] = _videoSpec.Volume;
            extra["muted"] = _videoSpec.Muted;
            SendVideoRemote("detachedProgress", extra);
        }

        private void OnDetachedVideoEnded(VideoDetachedMode mode)
        {
            if (_videoDetachedMode != mode) return;
            Log.Write("video: detached episode ended (" + VideoLinkPolicy.ModeName(mode) + ")");
            SendVideoRemote("detachedEnded", null);
        }

        public void ToggleVideoPlayback(string origin)
        {
            if (_videoDetachedMode != VideoDetachedMode.None)
            {
                SendCommandToDetached("toggle", null);
                Log.Write("video: " + origin + " toggle detached playback");
                return;
            }
            SendVideoRemote("toggle", null);
            Log.Write("video: " + origin + " toggle panel playback");
        }

        public void NextVideoEpisode(string origin)
        {
            if (_videoDetachedMode != VideoDetachedMode.None && _videoSpec != null
                && (_videoSpec.EpisodeCount <= 0 || _videoSpec.EpisodeIndex + 1 < _videoSpec.EpisodeCount))
            {
                BeginDetachedEpisodeSwitch(null, -1, 0.0);
            }
            SendVideoRemote("nextEpisode", null);
            Log.Write("video: " + origin + " next episode");
        }

        public void PreviousVideoEpisode(string origin)
        {
            if (_videoDetachedMode != VideoDetachedMode.None && _videoSpec != null && _videoSpec.EpisodeIndex > 0)
            {
                BeginDetachedEpisodeSwitch(null, -1, 0.0);
            }
            SendVideoRemote("prevEpisode", null);
            Log.Write("video: " + origin + " previous episode");
        }

        public void ToggleVideoDanmaku(string origin)
        {
            bool next = _videoSpec == null ? false : !_videoSpec.DmOn;
            if (_videoSpec != null) _videoSpec.DmOn = next;
            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["value"] = next;
            if (_videoDetachedMode != VideoDetachedMode.None)
                SendCommandToDetached("setDanmaku", extra);
            SendVideoRemote("setDanmaku", extra);
            SyncVideoLinkage();
            Log.Write("video: " + origin + " danmaku -> " + (next ? "on" : "off"));
        }

        public void ExitVideoDetachedMode(string origin)
        {
            if (_videoDetachedMode == VideoDetachedMode.Cast)
                StopDesktopVideoCast(origin, false);
            else if (_videoDetachedMode == VideoDetachedMode.Mini)
                CloseMiniVideo(origin, false);
        }

        public void SeekVideoPlayback(double seconds, string origin)
        {
            if (double.IsNaN(seconds) || double.IsInfinity(seconds)) return;
            double clamped = Math.Max(0.0, seconds);
            if (_videoSpec != null && _videoSpec.Duration > 0.0 && clamped > _videoSpec.Duration)
                clamped = _videoSpec.Duration;
            if (_videoSpec != null)
                _videoSpec.CurrentTime = clamped;

            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["time"] = clamped;
            if (_videoDetachedMode != VideoDetachedMode.None)
            {
                SendCommandToDetached("seek", extra);
                double dur = _videoSpec != null ? _videoSpec.Duration : 0.0;
                bool playing = _videoSpec != null && !_videoSpec.Paused;
                if (_engine != null && _engine.DynamicIsland != null && _engine.DynamicIsland.Enabled)
                {
                    _engine.DynamicIsland.OnVideoProgress(clamped * 1000.0, dur * 1000.0, playing);
                }
                Dictionary<string, object> prog = new Dictionary<string, object>();
                prog["currentTime"] = clamped;
                prog["duration"] = dur;
                prog["paused"] = !playing;
                if (_videoSpec != null)
                {
                    prog["dmOn"] = _videoSpec.DmOn;
                    prog["subOn"] = _videoSpec.SubOn;
                    prog["volume"] = _videoSpec.Volume;
                    prog["muted"] = _videoSpec.Muted;
                }
                SendVideoRemote("detachedProgress", prog);
                Log.Write("video: " + origin + " seek detached -> " + clamped.ToString("0.0", CultureInfo.InvariantCulture) + "s");
                return;
            }
            SendVideoRemote("seek", extra);
            Log.Write("video: " + origin + " seek panel -> " + clamped.ToString("0.0", CultureInfo.InvariantCulture) + "s");
        }

        private void DispatchHotkey(int id)
        {
            switch (id)
            {
                case Hotkeys.IdPlayPause:
                    if (VideoLinkPolicy.ShouldRouteMediaKeysToVideo(_videoDetachedMode, _panelVideoPlaying, _engine.Music.Playing))
                        ToggleVideoPlayback("hotkey");
                    else
                        ToggleMusic("hotkey");
                    break;
                case Hotkeys.IdNext:
                    if (VideoLinkPolicy.ShouldRouteMediaKeysToVideo(_videoDetachedMode, _panelVideoPlaying, _engine.Music.Playing))
                        NextVideoEpisode("hotkey");
                    else
                        NextTrack("hotkey");
                    break;
                case Hotkeys.IdPrevious:
                    if (VideoLinkPolicy.ShouldRouteMediaKeysToVideo(_videoDetachedMode, _panelVideoPlaying, _engine.Music.Playing))
                        PreviousVideoEpisode("hotkey");
                    else
                        PreviousTrack("hotkey");
                    break;
                case Hotkeys.IdDesktopIcons:
                    ToggleDesktopIcons("hotkey");
                    break;
                case Hotkeys.IdReaderBossKey:
                    ToggleReaderBossKey("hotkey");
                    break;
                case Hotkeys.IdReaderFloatToggle:
                    ToggleReaderFloatWindow("hotkey");
                    break;
                case Hotkeys.IdReaderIslandToggle:
                    ToggleReaderIslandLine("hotkey");
                    break;
                case Hotkeys.IdVideoCastToggle:
                    if (_videoDetachedMode == VideoDetachedMode.Cast)
                        ExitVideoDetachedMode("hotkey");
                    else
                        SendVideoRemote("requestStartCast", null);
                    break;
                case Hotkeys.IdVideoDanmakuToggle:
                    ToggleVideoDanmaku("hotkey");
                    break;
                case Hotkeys.IdRhythmToggle:
                    ToggleRhythmPlay("hotkey");
                    break;
                case Hotkeys.IdPetToggle:
                    TogglePetHotkey("hotkey");
                    break;
            }
        }

        private void SyncVideoLinkage()
        {
            if (_engine != null && _engine.DynamicIsland != null)
            {
                IslandVideoSnapshot snap = new IslandVideoSnapshot();
                snap.Active = VideoLinkPolicy.ShouldShowVideoInIsland(_videoDetachedMode);
                snap.Mode = _videoDetachedMode;
                if (_videoSpec != null)
                {
                    snap.Title = _videoSpec.Title ?? "";
                    snap.EpisodeName = _videoSpec.EpisodeName ?? "";
                    snap.CoverUrl = _videoSpec.CoverUrl ?? "";
                    snap.Playing = !_videoSpec.Paused;
                    snap.DanmakuOn = _videoSpec.DmOn;
                    snap.PositionMs = _videoSpec.CurrentTime * 1000.0;
                    snap.DurationMs = _videoSpec.Duration * 1000.0;
                }
                _engine.DynamicIsland.SetVideoSnapshot(snap);
            }
            if (VideoStateChanged != null) VideoStateChanged();
            if (_uiReady)
            {
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "videoLinkState";
                msg["link"] = VideoLinkPayload();
                Send(msg);
            }
        }

        private void SendVideoScreens()
        {
            if (!_uiReady) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "videoScreens";
            msg["screens"] = _engine.GetMonitorsPayload().ToArray();
            Send(msg);
        }

        private void SendRestoreToPanel()
        {
            Dictionary<string, object> extra = new Dictionary<string, object>();
            if (_videoSpec != null)
            {
                extra["currentTime"] = _videoSpec.CurrentTime;
                extra["paused"] = _videoSpec.Paused;
                extra["dmOn"] = _videoSpec.DmOn;
                extra["subOn"] = _videoSpec.SubOn;
                extra["volume"] = _videoSpec.Volume;
                extra["muted"] = _videoSpec.Muted;
            }
            SendVideoRemote("restoreFromDetached", extra);
        }

        private void SendVideoRemote(string action, Dictionary<string, object> extra)
        {
            if (!_uiReady || _web == null || _web.CoreWebView2 == null) return;
            Dictionary<string, object> msg = extra != null
                ? new Dictionary<string, object>(extra)
                : new Dictionary<string, object>();
            msg["type"] = "videoRemote";
            msg["action"] = action;
            Send(msg);
        }

        private void SendOpenVideoTab()
        {
            if (!_uiReady) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "openVideoTab";
            Send(msg);
        }

        private static VideoPlaybackSpec ParsePlaybackSpec(Dictionary<string, object> raw, VideoPlaybackSpec fallback)
        {
            VideoPlaybackSpec s = fallback != null ? fallback.Clone() : new VideoPlaybackSpec();
            if (raw == null) return s;
            if (raw.ContainsKey("proxyUrl")) s.ProxyUrl = Str(raw, "proxyUrl") ?? "";
            if (raw.ContainsKey("sessionId")) s.SessionId = Str(raw, "sessionId") ?? "";
            if (raw.ContainsKey("isHls")) s.IsHls = Bool(raw, "isHls");
            if (raw.ContainsKey("sourceId")) s.SourceId = Str(raw, "sourceId") ?? "";
            if (raw.ContainsKey("detailId")) s.DetailId = Str(raw, "detailId") ?? "";
            if (raw.ContainsKey("title")) s.Title = Str(raw, "title") ?? "";
            if (raw.ContainsKey("episodeName")) s.EpisodeName = Str(raw, "episodeName") ?? "";
            if (raw.ContainsKey("coverUrl")) s.CoverUrl = Str(raw, "coverUrl") ?? "";
            if (raw.ContainsKey("lineIndex")) s.LineIndex = Int(raw, "lineIndex");
            if (raw.ContainsKey("episodeIndex")) s.EpisodeIndex = Int(raw, "episodeIndex");
            if (raw.ContainsKey("episodeCount")) s.EpisodeCount = Int(raw, "episodeCount");
            if (raw.ContainsKey("currentTime")) s.CurrentTime = Math.Max(0.0, Num(raw, "currentTime"));
            if (raw.ContainsKey("duration")) s.Duration = Math.Max(0.0, Num(raw, "duration"));
            if (raw.ContainsKey("paused")) s.Paused = Bool(raw, "paused");
            if (raw.ContainsKey("volume")) s.Volume = VideoLinkPolicy.ClampVolume(Int(raw, "volume"));
            if (raw.ContainsKey("muted")) s.Muted = Bool(raw, "muted");
            if (raw.ContainsKey("rate")) s.Rate = VideoLinkPolicy.ClampRate(Num(raw, "rate"));
            if (raw.ContainsKey("aspect")) s.Aspect = VideoLinkPolicy.NormalizeAspect(Str(raw, "aspect"));
            if (raw.ContainsKey("subOn")) s.SubOn = Bool(raw, "subOn");
            if (raw.ContainsKey("subFontSize")) s.SubFontSize = Math.Max(12, Math.Min(40, Int(raw, "subFontSize")));
            if (raw.ContainsKey("subOffsetSec")) s.SubOffsetSec = Num(raw, "subOffsetSec");
            if (raw.ContainsKey("subCues")) s.SubCues = ToObjectArray(raw["subCues"]);
            if (raw.ContainsKey("dmOn")) s.DmOn = Bool(raw, "dmOn");
            if (raw.ContainsKey("dmOpacity")) s.DmOpacity = Num(raw, "dmOpacity");
            if (raw.ContainsKey("dmFontSize")) s.DmFontSize = Int(raw, "dmFontSize");
            if (raw.ContainsKey("dmArea")) s.DmArea = Num(raw, "dmArea");
            if (raw.ContainsKey("dmItems")) s.DmItems = ToObjectArray(raw["dmItems"]);
            if (raw.ContainsKey("screenDevice")) s.ScreenDevice = Str(raw, "screenDevice") ?? "";
            return s;
        }

        private static object[] ToObjectArray(object value)
        {
            if (value == null) return new object[0];
            object[] arr = value as object[];
            if (arr != null) return arr;
            IList list = value as IList;
            if (list == null) return new object[0];
            object[] copy = new object[list.Count];
            list.CopyTo(copy, 0);
            return copy;
        }

        private async void VideoSniffCommand(Dictionary<string, object> message)
        {
            string reqId = Str(message, "reqId") ?? "";
            if (!_engine.Config.GetBool("video_enabled", true) || !_engine.Config.GetBool("video_sniff", true))
            {
                SendVideoSniffResult(new VideoSniffResult
                {
                    ReqId = reqId,
                    Ok = false,
                    Error = "已关闭网页嗅探（video_sniff=0）"
                });
                return;
            }

            if (_videoSniffer == null)
            {
                _videoSniffer = new VideoSniffer(Dispatcher);
                _videoSniffer.InteractivePromoted += OnVideoSniffPromoted;
            }

            VideoSniffRequest req = new VideoSniffRequest();
            req.ReqId = reqId;
            req.SourceId = Str(message, "sourceId") ?? "";
            req.PageUrl = Str(message, "pageUrl") ?? "";
            req.Match = Str(message, "match") ?? "";
            req.Interactive = Bool(message, "interactive");
            req.TimeoutMs = Int(message, "timeoutMs");
            if (req.TimeoutMs <= 0) req.TimeoutMs = req.Interactive ? 120000 : 15000;

            object rawAllowed;
            if (message.TryGetValue("allowedHosts", out rawAllowed) && rawAllowed is IEnumerable && !(rawAllowed is string))
            {
                foreach (object item in (IEnumerable)rawAllowed)
                {
                    if (item == null) continue;
                    string s = Convert.ToString(item, CultureInfo.InvariantCulture).Trim();
                    if (s.Length > 0) req.AllowedHosts.Add(s);
                }
            }

            object rawHeaders;
            if (message.TryGetValue("headers", out rawHeaders) && rawHeaders is IDictionary)
            {
                foreach (DictionaryEntry kv in (IDictionary)rawHeaders)
                {
                    if (kv.Key == null || kv.Value == null) continue;
                    string k = Convert.ToString(kv.Key, CultureInfo.InvariantCulture).Trim();
                    string v = Convert.ToString(kv.Value, CultureInfo.InvariantCulture);
                    if (k.Length > 0) req.Headers[k] = v;
                }
            }

            VideoSniffResult res = await _videoSniffer.SniffAsync(req);
            if (string.IsNullOrEmpty(res.ReqId)) res.ReqId = reqId;
            SendVideoSniffResult(res);
        }

        private void SendVideoSniffResult(VideoSniffResult res)
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "videoSniffResult";
            msg["reqId"] = res.ReqId ?? "";
            msg["ok"] = res.Ok;
            msg["url"] = res.Url ?? "";
            msg["contentType"] = res.ContentType ?? "";
            msg["headers"] = res.Headers ?? new Dictionary<string, string>();
            msg["error"] = res.Error ?? "";
            msg["blockedHost"] = res.BlockedHost ?? "";
            msg["challengeRequired"] = res.ChallengeRequired;
            Send(msg);
        }

        private void OnVideoSniffPromoted(string reqId, string reason)
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "videoSniffPromoted";
            msg["reqId"] = reqId ?? "";
            msg["reason"] = reason ?? "";
            Send(msg);
        }

        private void PickExternalVideoPlayer()
        {
            using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
            {
                dialog.Title = "选择外部播放器（如 PotPlayer / MPV）";
                dialog.Filter = "可执行程序 (*.exe)|*.exe";
                string cur = (_engine.Config.Get("video_external_player", "") ?? "").Trim();
                if (!string.IsNullOrEmpty(cur))
                {
                    try
                    {
                        string dir = Path.GetDirectoryName(cur);
                        if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
                            dialog.InitialDirectory = dir;
                    }
                    catch (Exception) { }
                }
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                string picked = (dialog.FileName ?? "").Trim();
                if (string.IsNullOrEmpty(picked)) return;
                _engine.Config.Set("video_external_player", picked);
                _engine.Config.Save();
                Log.Write("video: picked external player " + Path.GetFileName(picked));
                Toast("已设置外部播放器：" + Path.GetFileName(picked), "info");
                SendSettingsPatch();
            }
        }

        private void OpenInExternalVideoPlayer(string sessionId)
        {
            string exe = (_engine.Config.Get("video_external_player", "") ?? "").Trim();
            if (string.IsNullOrEmpty(exe) || !File.Exists(exe) ||
                !exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                Toast("外部播放器路径无效，请先在设置页选择 PotPlayer 或 MPV", "warn");
                return;
            }
            string sid = (sessionId ?? "").Trim();
            if (string.IsNullOrEmpty(sid))
            {
                Toast("当前还没有可导出的播放会话", "warn");
                return;
            }
            CoreSidecar core = _engine.Core;
            if (core == null || !core.Ready)
            {
                Toast("边车服务尚未就绪", "warn");
                return;
            }
            core.GetJson("/v1/video/external-info?sid=" + Uri.EscapeDataString(sid),
                delegate(Dictionary<string, object> res, string err)
                {
                    Dispatcher.BeginInvoke(new Action(delegate
                    {
                        if (err != null || res == null)
                        {
                            Toast("获取真实播放地址失败：" + (err ?? "未知错误"), "warn");
                            return;
                        }
                        string streamUrl = Str(res, "url") ?? "";
                        if (string.IsNullOrEmpty(streamUrl))
                        {
                            Toast("未能提取到有效流地址", "warn");
                            return;
                        }
                        Dictionary<string, string> hdrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                        object rawH;
                        if (res.TryGetValue("headers", out rawH) && rawH is IDictionary)
                        {
                            foreach (DictionaryEntry kv in (IDictionary)rawH)
                            {
                                if (kv.Key == null || kv.Value == null) continue;
                                string k = Convert.ToString(kv.Key, CultureInfo.InvariantCulture).Trim();
                                string v = Convert.ToString(kv.Value, CultureInfo.InvariantCulture).Trim();
                                if (k.Length > 0 && v.Length > 0) hdrs[k] = v;
                            }
                        }
                        try
                        {
                            string args = BuildExternalPlayerArgs(exe, streamUrl, hdrs);
                            ProcessStartInfo psi = new ProcessStartInfo(exe, args);
                            psi.UseShellExecute = false;
                            Process.Start(psi);
                            Log.Write("video: launched external player " + Path.GetFileName(exe));
                            Toast("已拉起外部播放器：" + Path.GetFileName(exe), "info");
                        }
                        catch (Exception ex)
                        {
                            Log.Write("video: external player failed " + ex.Message);
                            Toast("拉起外部播放器失败：" + ex.Message, "warn");
                        }
                    }));
                });
        }

        private static string QuoteCmdArg(string value)
        {
            string s = (value ?? "").Replace("\"", "\\\"");
            return "\"" + s + "\"";
        }

        public static string BuildExternalPlayerArgs(string exePath, string streamUrl, IDictionary<string, string> headers)
        {
            string baseName = Path.GetFileName(exePath ?? "").ToLowerInvariant();
            string referer = "";
            string ua = "";
            List<string> extra = new List<string>();
            if (headers != null)
            {
                foreach (KeyValuePair<string, string> kv in headers)
                {
                    if (string.IsNullOrEmpty(kv.Key) || string.IsNullOrEmpty(kv.Value)) continue;
                    string kl = kv.Key.ToLowerInvariant();
                    if (kl == "referer") referer = kv.Value;
                    else if (kl == "user-agent") ua = kv.Value;
                    else extra.Add(kv.Key + ": " + kv.Value);
                }
            }

            List<string> args = new List<string>();
            if (baseName.Contains("mpv"))
            {
                if (!string.IsNullOrEmpty(referer)) args.Add(QuoteCmdArg("--referrer=" + referer));
                if (!string.IsNullOrEmpty(ua)) args.Add(QuoteCmdArg("--user-agent=" + ua));
                if (extra.Count > 0) args.Add(QuoteCmdArg("--http-header-fields=" + string.Join(",", extra.ToArray())));
                args.Add(QuoteCmdArg(streamUrl));
                return string.Join(" ", args.ToArray());
            }

            if (baseName.Contains("potplayer"))
            {
                List<string> lines = new List<string>();
                if (!string.IsNullOrEmpty(referer)) lines.Add("Referer: " + referer);
                if (!string.IsNullOrEmpty(ua)) lines.Add("User-Agent: " + ua);
                for (int i = 0; i < extra.Count; i++) lines.Add(extra[i]);
                args.Add(QuoteCmdArg(streamUrl));
                if (lines.Count > 0) args.Add(QuoteCmdArg("/headers=" + string.Join("\\r\\n", lines.ToArray())));
                return string.Join(" ", args.ToArray());
            }

            return QuoteCmdArg(streamUrl);
        }

        private void SendVideoFullscreenState(bool active)
        {
            if (!_uiReady) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "videoFullscreenState";
            msg["active"] = active;
            Send(msg);
        }

        private void OnContainsFullScreenElementChanged(object sender, object e)
        {
            if (_hostFullScreenOwned) return;
            Microsoft.Web.WebView2.Core.CoreWebView2 core = _web == null ? null : _web.CoreWebView2;
            if (core == null) return;
            SetWebFullScreen(core.ContainsFullScreenElement, false);
        }

        private void SetWebFullScreen(bool fs, bool fromHostCmd)
        {
            try
            {
                if (fs)
                {
                    _hostFullScreenOwned = fromHostCmd;
                    if (_isWebFullScreen)
                    {
                        SendVideoFullscreenState(true);
                        return;
                    }
                    if (_boundsTimer != null) _boundsTimer.Stop();
                    System.Windows.Shell.WindowChrome chrome = System.Windows.Shell.WindowChrome.GetWindowChrome(this);
                    _preFullscreenState = WindowState;
                    _preFullscreenBounds = WindowState == System.Windows.WindowState.Normal
                        ? new System.Windows.Rect(Left, Top, ActualWidth, ActualHeight)
                        : RestoreBounds;
                    _preFullscreenResizeBorder = chrome != null ? chrome.ResizeBorderThickness : new System.Windows.Thickness(8);
                    _isWebFullScreen = true;

                    if (chrome != null) chrome.ResizeBorderThickness = new System.Windows.Thickness(0);

                    IntPtr hwnd = new System.Windows.Interop.WindowInteropHelper(this).Handle;
                    WF.Screen scr = hwnd != IntPtr.Zero ? WF.Screen.FromHandle(hwnd) : WF.Screen.PrimaryScreen;
                    System.Drawing.Rectangle b = scr.Bounds;

                    System.Windows.Interop.HwndSource src = System.Windows.PresentationSource.FromVisual(this) as System.Windows.Interop.HwndSource;
                    System.Windows.Media.Matrix m = (src != null && src.CompositionTarget != null)
                        ? src.CompositionTarget.TransformFromDevice
                        : System.Windows.Media.Matrix.Identity;
                    System.Windows.Point tl = m.Transform(new System.Windows.Point(b.Left, b.Top));
                    System.Windows.Point br = m.Transform(new System.Windows.Point(b.Right, b.Bottom));

                    if (WindowState == System.Windows.WindowState.Maximized) WindowState = System.Windows.WindowState.Normal;
                    Left = tl.X;
                    Top = tl.Y;
                    Width = Math.Max(320, br.X - tl.X);
                    Height = Math.Max(240, br.Y - tl.Y);
                    if (hwnd != IntPtr.Zero)
                    {
                        Native.SetWindowPos(hwnd, Native.HWND_TOP, b.Left, b.Top, b.Width, b.Height, Native.SWP_FRAMECHANGED | Native.SWP_SHOWWINDOW);
                        Dispatcher.BeginInvoke(System.Windows.Threading.DispatcherPriority.Loaded, new Action(delegate
                        {
                            if (_isWebFullScreen && hwnd != IntPtr.Zero)
                                Native.SetWindowPos(hwnd, Native.HWND_TOP, b.Left, b.Top, b.Width, b.Height, Native.SWP_FRAMECHANGED | Native.SWP_SHOWWINDOW);
                        }));
                    }
                    ApplyWindowShape("fullscreen");
                    Activate();
                    if (_webElement != null) _webElement.Focus();
                    Log.Write("video: fullscreen enter (" + (fromHostCmd ? "host" : "dom") + ") " + b.Width + "x" + b.Height);
                    SendVideoFullscreenState(true);
                }
                else
                {
                    RestoreFromWebFullScreen();
                }
            }
            catch (Exception ex)
            {
                Log.Write("video: fullscreen toggle failed: " + ex.Message);
            }
        }

        private void RestoreFromWebFullScreen()
        {
            _hostFullScreenOwned = false;
            if (!_isWebFullScreen) return;
            _isWebFullScreen = false;
            try
            {
                System.Windows.Shell.WindowChrome chrome = System.Windows.Shell.WindowChrome.GetWindowChrome(this);
                if (chrome != null) chrome.ResizeBorderThickness = _preFullscreenResizeBorder;
                if (!double.IsNaN(_preFullscreenBounds.Left) && !double.IsInfinity(_preFullscreenBounds.Left)
                    && !double.IsNaN(_preFullscreenBounds.Top) && !double.IsInfinity(_preFullscreenBounds.Top)
                    && _preFullscreenBounds.Width >= MinWidth && _preFullscreenBounds.Height >= MinHeight)
                {
                    Left = _preFullscreenBounds.Left;
                    Top = _preFullscreenBounds.Top;
                    Width = _preFullscreenBounds.Width;
                    Height = _preFullscreenBounds.Height;
                }
                WindowState = _preFullscreenState == System.Windows.WindowState.Minimized
                    ? System.Windows.WindowState.Normal
                    : _preFullscreenState;
                ApplyWindowShape("exit-fullscreen");
                Log.Write("video: fullscreen exit");
                SendVideoFullscreenState(false);
            }
            catch (Exception ex)
            {
                Log.Write("video: exit fullscreen failed: " + ex.Message);
            }
        }

        private void ExitWebFullScreenIfNeeded()
        {
            if (!_isWebFullScreen) return;
            bool wasHostOwned = _hostFullScreenOwned;
            if (!wasHostOwned)
            {
                try
                {
                    if (_web != null && _web.CoreWebView2 != null)
                        _web.CoreWebView2.ExecuteScriptAsync("if(document.fullscreenElement&&document.exitFullscreen)document.exitFullscreen();");
                }
                catch (Exception) { }
            }
            RestoreFromWebFullScreen();
        }
    }
}
