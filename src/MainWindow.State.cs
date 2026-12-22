using System;
using System.Collections.Generic;
using System.Globalization;
using System.Windows;

namespace PenguinWall
{
    /// <summary>状态全量与增量推送、Payload 构造与消息解码辅助方法。</summary>
    internal sealed partial class MainWindow
    {
        // ---------------------------------------------------------------- pushes

        private void OnEngineChanged()
        {
            SendState();
            SendStatus();
        }

        private void OnStatusChanged()
        {
            SendStatus();
        }

        private void OnThumbReady(WallpaperItem item)
        {
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyState = true; _suppressedPushes++; return; }
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "thumb";
            message["id"] = item.Id;
            message["thumb"] = item.Thumb;
            Send(message);
        }


        public void SendState()
        {
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyState = true; _suppressedPushes++; return; }
            Send(BuildState());
        }

        public void SendSettingsPatch()
        {
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyState = true; _suppressedPushes++; return; }
            Dictionary<string, object> patch = new Dictionary<string, object>();
            patch["type"] = "statePatch";
            patch["current"] = _engine.CurrentId;
            patch["paused"] = _engine.UserPaused;
            patch["settings"] = BuildSettings();
            patch["status"] = BuildStatus();
            patch["core"] = CorePayload();
            Send(patch);
        }

        public void SendPlaylistPatch()
        {
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyState = true; _suppressedPushes++; return; }
            Dictionary<string, object> patch = new Dictionary<string, object>();
            patch["type"] = "statePatch";
            patch["playlist"] = BuildPlaylist();
            Send(patch);
        }

        public void SendLxPatch()
        {
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyState = true; _suppressedPushes++; return; }
            Dictionary<string, object> patch = new Dictionary<string, object>();
            patch["type"] = "statePatch";
            patch["lx"] = LxPayload();
            Send(patch);
        }

        public void SendStatus()
        {
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyStatus = true; _suppressedPushes++; return; }
            Send(BuildStatus());
        }

        private void Toast(string text, string level)
        {
            if (!_uiReady || _panelDormant)
            {
                if (level == "warn" && BackgroundNotify != null && !_options.NoDialog && !PanelAutomationActive())
                {
                    BackgroundNotify(text, true);
                }
                return;
            }
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "toast";
            message["text"] = text;
            message["level"] = level;
            Send(message);
        }

        /// <summary>Wallpaper Engine scenes were listed as "preview" wallpapers until M27; the
        /// saved one is not in the library any more, so the engine picked a playable replacement.
        /// Say so once - a silent jump to another wallpaper looks like a bug.</summary>
        private void NotifySceneFallback()
        {
            if (string.IsNullOrEmpty(_engine.SceneSwitchedFrom)) return;
            Log.Write("ui: scene fallback notice " + _engine.SceneSwitchedFrom);
            _engine.SceneSwitchedFrom = null;
            string now = _engine.Current == null ? "内置渐变" : "「" + _engine.Current.Title + "」";
            Toast("场景壁纸已不支持，已切换到" + now, "warn");
        }

        private void Send(Dictionary<string, object> message)
        {
            try
            {
                if (_web.CoreWebView2 == null) return;
                _web.CoreWebView2.PostWebMessageAsJson(_json.Serialize(message));
            }
            catch (Exception ex)
            {
                Log.Write("ui: send failed: " + ex.Message);
            }
        }

        private Dictionary<string, object> BuildStatus()
        {
            WallpaperItem current = _engine.Current;
            Dictionary<string, object> status = new Dictionary<string, object>();
            status["type"] = "status";
            status["attached"] = _engine.Attached;
            status["surfaces"] = _engine.SurfaceCount;
            status["render"] = _engine.RenderState;
            status["error"] = _engine.AttachError;
            status["paused"] = _engine.UserPaused;
            status["current"] = _engine.CurrentId;
            status["title"] = current == null ? null : current.Title;
            status["fps"] = _engine.Fps;
            status["maximized"] = WindowState == WindowState.Maximized;
            status["wallpaperAudioMuteReason"] = _engine.WallpaperAudioMuteReason;
            return status;
        }

        private Dictionary<string, object> BuildPlaylist()
        {
            Dictionary<string, object> playlist = new Dictionary<string, object>();
            playlist["enabled"] = _engine.Playlist.Enabled;
            playlist["shuffle"] = _engine.Playlist.Shuffle;
            playlist["interval"] = _engine.Playlist.IntervalSeconds;
            playlist["ids"] = _engine.Playlist.Ids.ToArray();
            return playlist;
        }

        private Dictionary<string, object> BuildSettings()
        {
            Dictionary<string, object> settings = new Dictionary<string, object>();
            settings["fps"] = _engine.Fps;
            settings["clockHz"] = _engine.ClockHz;       // M25: diagnostics, not on the settings page (§8.2)
            settings["musicTickMs"] = PanelTickMs();
            settings["pauseFullscreen"] = _engine.PauseOnFullscreen;
            settings["pauseMaximized"] = _engine.PauseOnMaximized;
            settings["pauseStopsMusic"] = _engine.PauseStopsMusic;
            string autoPath;
            string autoStatus = Settings.AutostartStatus(out autoPath);
            settings["autostart"] = (autoStatus == "ok");
            settings["autostartStatus"] = autoStatus;
            settings["autostartPath"] = autoPath ?? "";
            settings["mediaKeys"] = _hotkeys != null
                ? _hotkeys.Enabled
                : (!_options.NoMediaKeys && _engine.Config.GetBool("media_keys", true));
            settings["lyrics"] = _engine.LyricsEnabled;
            settings["lyricTopmost"] = _engine.LyricTopmost;
            settings["uiMotion"] = _engine.UiMotion;   // M34: the pause button's state (ini ui_motion)
            settings["windowTransparent"] = _windowTransparent;
            settings["windowAcrylic"] = _windowTransparent ? _windowAcrylicMode : "off";
            settings["windowLayered"] = _useLayered;
            settings["windowRound"] = _windowRound;
            settings["windowInset"] = _windowInset;
            string bgMode = NormalizePanelBgMode(_engine.Config.Get("panel_bg_mode", "none"));
            string bgPath = (_engine.Config.Get("panel_bg_path", "") ?? "").Trim();
            bool bgExists = !string.IsNullOrEmpty(bgPath) && System.IO.File.Exists(bgPath);
            int bgOpacity = ClampPanelBgOpacity(_engine.Config.GetInt("panel_bg_opacity", 65));
            bool bgVideo = _engine.Config.GetBool("panel_bg_video", false);
            settings["panelBgMode"] = bgMode;
            settings["panelBgPath"] = bgPath;
            settings["panelBgUrl"] = bgExists ? PathToUri(bgPath) : "";
            settings["panelBgMissing"] = (bgMode == "image" && !string.IsNullOrEmpty(bgPath) && !bgExists);
            settings["panelBgOpacity"] = bgOpacity;
            settings["panelBgVideo"] = bgVideo;
            settings["uiWallAccent"] = _engine.Config.GetBool("ui_wall_accent", true);
            settings["lyric"] = LyricPayload();
            settings["lyricQs"] = _lyricQs ?? "";
            settings["lyricSource"] = LyricSourceMode();
            settings["lyricManualIo"] = _engine.Config.GetBool("lyric_manual_io", true);
            settings["downloadEnabled"] = _engine.Config.GetBool("download_enabled", true);
            settings["localSiblingLyrics"] = _engine.Config.GetBool("local_sibling_lyrics", true);
            settings["lyricShadow"] = _engine.Config.GetBool("lyric_shadow", true);
            settings["lyricShadowStrength"] = _engine.Config.GetInt("lyric_shadow_strength", 70);
            settings["taskbarMode"] = _engine.Taskbar.Mode;
            settings["taskbarDynamic"] = _engine.Taskbar.Dynamic;
            settings["taskbarMaxMode"] = _engine.Taskbar.MaxMode;
            settings["taskbarTint"] = _engine.Taskbar.Tint;
            settings["desktopDblClick"] = _engine.DesktopIcons.DoubleClickHide;
            settings["desktopIconsHotkey"] = _hotkeys != null
                ? _hotkeys.DesktopIconsHotkey
                : (_engine.Config.Get("desktop_icons_hotkey", "off") ?? "off");
            settings["desktopIconsVisible"] = _engine.DesktopIcons.IconsVisible;
            settings["desktopIconsAvailable"] = _engine.DesktopIcons.Available;
            settings["iconLayoutAutoRestore"] = _engine.DesktopIcons.AutoRestoreOnTopologyChange;
            settings["iconSnapshots"] = _engine.DesktopIcons.PanelSnapshotsPayload();
            settings["desktopShelf"] = _engine.DesktopShelf.PanelPayload();
            settings["dynamicIsland"] = _engine.DynamicIsland.PanelPayload();
            settings["desktopWidgets"] = _engine.DesktopWidgets.PanelPayload();
            settings["rhythm"] = _engine.Rhythm != null ? _engine.Rhythm.PanelPayload() : new Dictionary<string, object>();
            settings["pet"] = _engine.DesktopPet != null ? _engine.DesktopPet.PanelPayload() : new Dictionary<string, object>();
            settings["lyricTapper"] = _engine.LyricTapper != null ? _engine.LyricTapper.PanelPayload() : new Dictionary<string, object>();
            settings["wallpaperAudioEnabled"] = _engine.WallpaperAudioEnabled;
            settings["wallpaperAudioMuteReason"] = _engine.WallpaperAudioMuteReason;
            settings["videoThumbs"] = _engine.VideoThumbsEnabled;
            settings["coreLazy"] = _engine.CoreLazy;
            settings["libraryWatch"] = _engine.LibraryWatchEnabled;
            settings["dragDropImport"] = _engine.Config.GetBool("drag_drop_import", true);
            settings["musicAccount"] = MusicAccountPayload();
            settings["videoEnabled"] = _engine.Config.GetBool("video_enabled", true);
            settings["videoSniff"] = _engine.Config.GetBool("video_sniff", true);
            settings["videoAdFilter"] = _engine.Config.GetBool("video_ad_filter", true);
            settings["videoPauseMusic"] = _engine.Config.GetBool("video_pause_music", true);
            settings["videoTrayPause"] = _engine.Config.GetBool("video_tray_pause", true);
            settings["videoCastEnabled"] = _engine.Config.GetBool("video_cast_enabled", true);
            settings["videoExternalPlayer"] = _engine.Config.Get("video_external_player", "") ?? "";
            settings["videoDanmakuApi"] = _engine.Config.Get("video_danmaku_api", "") ?? "";
            settings["videoAiAssist"] = _engine.Config.GetBool("video_ai_assist", true);
            settings["videoLink"] = VideoLinkPayload();
            settings["readerEnabled"] = _engine.Config.GetBool("reader_enabled", true);
            settings["readerCacheChapters"] = ClampReaderCacheChapters(_engine.Config.GetInt("reader_cache_chapters", 3));
            string ttsHttpTpl = (_engine.Config.Get("reader_tts_http", "") ?? "").Trim();
            settings["readerTtsHttp"] = ttsHttpTpl;
            settings["readerTtsEngine"] = ReaderAudioPolicy.NormalizeTtsEngine(_engine.Config.Get("reader_tts_engine", "sapi"), ttsHttpTpl);
            settings["readerMusicMode"] = ReaderAudioPolicy.NormalizeMusicMode(_engine.Config.Get("reader_music_mode", "pause"));
            settings["readerDuckVolume"] = ReaderAudioPolicy.ClampDuckVolume(_engine.Config.GetInt("reader_duck_volume", ReaderAudioPolicy.DefaultDuckVolumePercent));
            settings["readerTtsVoice"] = (_engine.Config.Get("reader_tts_voice", "") ?? "").Trim();
            settings["readerTtsRate"] = ReaderAudioPolicy.ClampTtsRate(_engine.Config.GetInt("reader_tts_rate", 0));
            int floatOp = ReaderFloatPolicy.ClampFloatOpacity(_engine.Config.GetInt("reader_float_opacity", ReaderFloatPolicy.DefaultFloatOpacity));
            settings["readerFloatOpacity"] = floatOp;
            settings["readerFloatLeaveDim"] = _engine.Config.GetBool("reader_float_leave_dim", true);
            settings["readerFloatLeaveOpacity"] = ReaderFloatPolicy.ClampLeaveOpacity(
                _engine.Config.GetInt("reader_float_leave_opacity", ReaderFloatPolicy.DefaultLeaveOpacity), floatOp);
            settings["readerFloatPureText"] = _engine.Config.GetBool("reader_float_pure_text", false);
            settings["readerIslandLine"] = _engine.Config.GetBool("reader_island_line", true);
            settings["readerBossHotkey"] = _hotkeys != null
                ? _hotkeys.ReaderBossHotkey : (_engine.Config.Get("reader_boss_hotkey", "off") ?? "off");
            settings["readerFloatHotkey"] = _hotkeys != null
                ? _hotkeys.ReaderFloatHotkey : (_engine.Config.Get("reader_float_hotkey", "off") ?? "off");
            settings["readerIslandHotkey"] = _hotkeys != null
                ? _hotkeys.ReaderIslandHotkey : (_engine.Config.Get("reader_island_hotkey", "off") ?? "off");
            settings["readerFloatVisible"] = IsReaderFloatVisible();
            settings["readerBossHidden"] = _readerBoss.Hidden;
            settings["navOrder"] = NormalizedNavOrder(_engine.Config.Get("nav_order", ""));
            settings["navHidden"] = NormalizedNavHidden(_engine.Config.Get("nav_hidden", ""));
            return settings;
        }

        private Dictionary<string, object> BuildState()
        {
            List<object> items = new List<object>();
            foreach (WallpaperItem item in _engine.Items)
            {
                WallpaperPlayback pb = _engine.GetWallpaperPlayback(item.Id);
                Dictionary<string, object> o = new Dictionary<string, object>();
                o["id"] = item.Id;
                o["title"] = item.Title;
                o["kind"] = item.Kind.ToString().ToLowerInvariant();
                o["kindLabel"] = item.KindLabel;
                o["ext"] = item.Extension;
                o["origin"] = item.Origin;
                o["w"] = item.Width;
                o["h"] = item.Height;
                o["size"] = item.SizeBytes / (1024.0 * 1024.0);
                o["thumb"] = item.Thumb;
                o["src"] = PathToUri(item.MediaPath);
                o["folder"] = item.Folder;
                o["speed"] = pb.Speed;
                o["audioOn"] = pb.AudioOn;
                o["volume"] = pb.Volume;
                o["capabilities"] = item.Capabilities ?? new string[0];
                if (item.RhythmMeta != null) o["rhythm"] = item.RhythmMeta;
                items.Add(o);
            }

            List<object> folders = new List<object>();
            foreach (LibraryFolder folder in _engine.Folders)
            {
                Dictionary<string, object> f = new Dictionary<string, object>();
                f["path"] = folder.Path;
                f["origin"] = folder.Origin;
                folders.Add(f);
            }

            Dictionary<string, object> state = new Dictionary<string, object>();
            state["type"] = "state";
            state["current"] = _engine.CurrentId;
            state["paused"] = _engine.UserPaused;
            state["items"] = items.ToArray();
            state["folders"] = folders.ToArray();
            state["playlist"] = BuildPlaylist();
            state["settings"] = BuildSettings();
            state["status"] = BuildStatus();
            state["music"] = MusicPayload();
            state["properties"] = PropertiesPayload();
            state["lx"] = LxPayload();
            state["core"] = CorePayload();
            return state;
        }

        private Dictionary<string, object> CorePayload()
        {
            Dictionary<string, object> info = new Dictionary<string, object>();
            CoreSidecar core = _engine.Core;
            info["ready"] = core != null && core.Ready;
            info["status"] = core != null ? (core.Status ?? "off") : "off";
            info["lazy"] = _engine.CoreLazy;
            info["baseUrl"] = core != null ? (core.BaseUrl ?? "") : "";
            info["token"] = core != null ? (core.Token ?? "") : "";
            info["videoSourcesFolder"] = CoreSidecar.VideoSourcesFolder;
            info["bookSourcesFolder"] = CoreSidecar.BookSourcesFolder;
            return info;
        }

        private void SendCoreInfo()
        {
            if (!_uiReady || _panelDormant) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "coreInfo";
            msg["core"] = CorePayload();
            Send(msg);
        }

        private static string PathToUri(string path)
        {
            try
            {
                return new Uri(path).AbsoluteUri;
            }
            catch (Exception) { return null; }
        }

        // ---------------------------------------------------------------- helpers

        private static string Str(Dictionary<string, object> message, string key)
        {
            object value;
            if (!message.TryGetValue(key, out value) || value == null) return null;
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        private static bool Bool(Dictionary<string, object> message, string key)
        {
            object value;
            if (!message.TryGetValue(key, out value) || value == null) return false;
            if (value is bool) return (bool)value;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            return text == "1" || text.Equals("true", StringComparison.OrdinalIgnoreCase);
        }

        private static double Num(Dictionary<string, object> message, string key)
        {
            object value;
            if (!message.TryGetValue(key, out value) || value == null) return 0;
            if (value is double) return (double)value;
            if (value is int) return (int)value;
            double parsed;
            return double.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }

        private static int Int(Dictionary<string, object> message, string key)
        {
            object value;
            if (!message.TryGetValue(key, out value) || value == null) return 0;
            int parsed;
            if (value is int) return (int)value;
            return int.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture),
                NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }

        private static string NormalizePanelBgMode(string raw)
        {
            string s = (raw ?? "none").Trim().ToLowerInvariant();
            if (s == "image" || s == "wallpaper" || s == "neon") return s;
            return "none";
        }

        private static int ClampPanelBgOpacity(int value)
        {
            return Math.Max(20, Math.Min(100, value));
        }
    }
}
