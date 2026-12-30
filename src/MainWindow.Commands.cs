using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Interop;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>面板命令路由、设置变更与播放列表配置。</summary>
    internal sealed partial class MainWindow
    {
        private void HandleCommand(string cmd, Dictionary<string, object> message)
        {
            switch (cmd)
            {
                case "ready":
                    _uiReady = true;
                    SendState();
                    SendStatus();
                    SendMusicState();
                    SendLyricDoc();
                    StartMusicTimer();
                    _engine.EnsureThumbnails();
                    NotifySceneFallback();
                    LogPanelGeometry();
                    PushLyricThumbs();   // M20：已拍好的缩略图补推给刚就绪的面板
                    SyncPanelActivity();
                    SendPanelFocus(IsVisible && WindowState != WindowState.Minimized && IsActive);
                    break;

                case "log":
                    Log.Write("ui: " + Str(message, "text"));
                    break;

                case "apply":
                    _engine.Apply(Str(message, "id"), true);
                    break;

                case "probe":
                {
                    // The panel asked what this video actually is (M28). One ffprobe run per file,
                    // cached in the kernel; the answer also fills the size fields the scan left at 0.
                    WallpaperItem target = _engine.Find(Str(message, "id"));
                    if (target == null || target.Kind != WallpaperKind.Video) break;
                    MediaFacts facts = MediaProbe.Get(target.MediaPath, _engine.Config);
                    if (facts != null && facts.Known)
                    {
                        target.Width = facts.Width;
                        target.Height = facts.Height;
                    }
                    Dictionary<string, object> reply = new Dictionary<string, object>();
                    reply["type"] = "probe";
                    reply["id"] = target.Id;
                    reply["w"] = target.Width;
                    reply["h"] = target.Height;
                    reply["known"] = facts != null && facts.Known;
                    reply["codec"] = facts == null ? null : facts.Codec;
                    reply["codecLabel"] = facts == null ? null : facts.Short;
                    reply["durationMs"] = facts == null ? 0 : (int)facts.DurationMs;
                    reply["audio"] = facts == null ? null : facts.AudioCodec;
                    reply["container"] = facts == null ? null : facts.Container;
                    reply["damage"] = facts == null ? null : facts.Damage;
                    Send(reply);
                    break;
                }

                case "setProperty":
                {
                    string key = Str(message, "key");
                    object value;
                    if (!message.TryGetValue("value", out value)) value = null;
                    if (_engine.SetProperty(key, value)) SendPropertyState(key);
                    else Toast("这个参数不收这个值：" + key, "warn");
                    break;
                }

                case "setWallpaperPlayback":
                    SetWallpaperPlaybackCommand(message);
                    break;

                case "next":
                    _engine.Next();
                    break;

                case "prev":
                    _engine.Previous();
                    break;

                case "pause":
                    _engine.SetPaused(Bool(message, "value"));
                    break;

                case "rescan":
                    _engine.Rescan(true);
                    _engine.EnsureThumbnails();
                    SendState();
                    Toast("已重新扫描壁纸库", "info");
                    break;

                case "retryAttach":
                    _engine.RetryAttach();
                    SendStatus();
                    break;

                case "desktopIconsToggle":
                    ToggleDesktopIcons("panel");
                    break;

                case "shelf":
                    ShelfCommand(message);
                    break;

                case "island":
                    IslandCommand(message);
                    break;

                case "widgets":
                    WidgetsCommand(message);
                    break;

                case "rhythm":
                    RhythmCommand(message);
                    break;

                case "pet":
                    PetCommand(message);
                    break;

                case "lyricTapper":
                    LyricTapperCommand(message);
                    break;

                case "iconSnapshotSave":
                {
                    IconSnapshot created;
                    string msg;
                    bool ok = _engine.DesktopIcons.SaveSnapshot(Str(message, "name"), out created, out msg);
                    Toast(msg, ok ? "info" : "warn");
                    SendSettingsPatch();
                    break;
                }

                case "iconSnapshotRestore":
                {
                    int moved, total;
                    string msg;
                    bool ok = _engine.DesktopIcons.RestoreSnapshot(Str(message, "id"), out moved, out total, out msg);
                    Toast(msg, ok ? "info" : "warn");
                    SendSettingsPatch();
                    break;
                }

                case "iconSnapshotDelete":
                {
                    string msg;
                    bool ok = _engine.DesktopIcons.DeleteSnapshot(Str(message, "id"), out msg);
                    Toast(msg, ok ? "info" : "warn");
                    SendSettingsPatch();
                    break;
                }

                case "setting":
                    Setting(Str(message, "key"), message);
                    break;

                case "panelBgPick":
                    PickPanelBg(Str(message, "path"));
                    break;

                case "panelBgClear":
                    _engine.Config.Set("panel_bg_path", "");
                    _engine.Config.Set("panel_bg_mode", "none");
                    _engine.Config.Save();
                    Log.Write("ui: panel_bg cleared");
                    Toast("已清除相框背景，恢复纯透明模式", "info");
                    SendSettingsPatch();
                    break;

                case "autostartRepair":
                {
                    string autoErr;
                    if (Settings.SetAutostart(true, out autoErr))
                        Toast("开机自启路径已修复并指向当前程序", "info");
                    else
                        Toast("修复开机自启失败：" + (autoErr ?? "注册表写入被拒绝"), "warn");
                    SendSettingsPatch();
                    break;
                }

                case "playlist":
                    Playlist(message);
                    break;

                case "music":
                    _engine.EnsureCoreStarted("music");
                    MusicCommand(message);
                    break;

                case "musicAccount":
                    _engine.EnsureCoreStarted("music-account");
                    MusicAccountCommand(message);
                    break;

                case "video":
                    VideoCommand(message);
                    break;

                case "videoSniff":
                    VideoSniffCommand(message);
                    break;

                case "reader":
                    ReaderCommand(message);
                    break;

                case "addFolder":
                    AddFolder();
                    break;

                case "lx":
                    LxCommand(message);
                    break;

                // 歌词换源：value 为空=按默认，"off"=只平台，"auto"=要求走汽水，其它=汽水 id/链接。
                case "lyricSource": {
                    _lyricQs = (Str(message, "value") ?? "").Trim();
                    if (_lyricQs.Length == 0) _lyricQs = null;
                    string src = Str(_now, "source"), tid = Str(_now, "id");
                    Log.Write("lyric: source -> " + (_lyricQs ?? "default"));
                    SendSettingsPatch();       // 芯片的高亮要跟着变，否则点了像没反应
                    if (!string.IsNullOrEmpty(src) && !string.IsNullOrEmpty(tid)) ResolveLyrics(src, tid);
                    break;
                }

                // 默认歌词源：auto = 平台优先（有网易云逐字就用）；lrc = 只平台；qs = 总是试汽水。
                case "lyricSourceDefault": {
                    string mode = (Str(message, "value") ?? "auto").Trim().ToLowerInvariant();
                    if (mode != "lrc" && mode != "qs") mode = "auto";
                    _engine.Config.Set("lyric_source", mode);
                    _engine.Config.Save();
                    _lyricQs = null;               // 单曲选择让位给新的默认值
                    Log.Write("lyric: default source -> " + mode);
                    SendSettingsPatch();
                    ResolveLyricsForCurrent();
                    break;
                }

                // 手动指定用哪个平台放这首歌（同名同歌手才切）。
                case "playSource":
                    _engine.EnsureCoreStarted("music");
                    ManualSwitchSource((Str(message, "value") ?? "").Trim());
                    break;

                case "lyricPick":
                    PickLyricLayer(Str(message, "path"));
                    break;

                case "lyricTemplate":
                    NewLyricLayerFromTemplate();
                    break;

                case "lyricExport":
                    _engine.EnsureCoreStarted("lyric-export");
                    ExportCurrentLyric(Str(message, "format"));
                    break;

                case "lyricManualImport":
                    _engine.EnsureCoreStarted("lyric-import");
                    ImportManualLyric(Str(message, "path"));
                    break;

                case "lyricManualReset":
                    _engine.EnsureCoreStarted("lyric-reset");
                    ResetManualLyric();
                    break;

                case "musicDownload":
                    _engine.EnsureCoreStarted("download");
                    StartAudioDownload(message);
                    break;

                case "musicDownloadCancel":
                    CancelAudioDownload();
                    break;

                // 动画库视图（M18）：绑定 / 解绑 / 设默认 / 改名 / 移除 / 导入 / 整理 / 打开文件夹。
                case "libraryBind":
                    BindLibraryEntry(Str(message, "id"), Str(message, "trackKey"));
                    break;

                case "libraryUnbind":
                    UnbindLibraryEntry(Str(message, "id"), Str(message, "trackKey"));
                    break;

                case "libraryDefault":
                    SetLibraryDefault(Str(message, "id"));
                    break;

                case "libraryRename":
                    RenameLibraryEntry(Str(message, "id"), Str(message, "name"));
                    break;

                case "libraryRemove":
                    RemoveLibraryEntry(Str(message, "id"));
                    break;

                case "libraryImport":
                    ImportLibraryEntry(Str(message, "path"));
                    break;

                case "libraryRebuild":
                    RebuildLibrary();
                    break;

                case "libraryOpenFolder":
                    Native.OpenPath(LyricFolder());
                    break;

                case "libraryRegenerate":
                    _engine.EnsureCoreStarted("llm");
                    // 和「生成并应用」一样：按下去这一刻格子里的接口/模型/密钥就是想要的（M19）。
                    if (message.ContainsKey("provider") || message.ContainsKey("base")
                        || message.ContainsKey("model") || message.ContainsKey("key")
                        || message.ContainsKey("hint"))
                        SaveLlmConfig(message, false);
                    RegenerateForEntry(Str(message, "id"));
                    break;

                // M29 C1 · 画像三件事里的两件：手改（只改元数据，不重写动画）与重新分析（重跑 Pass 1）。
                case "libraryMoodSet":
                    SetLibraryMood(Str(message, "id"),
                        message.ContainsKey("mood") ? message["mood"] as Dictionary<string, object> : null);
                    break;

                case "libraryMoodReanalyse":
                    ReanalyseLibraryMood(Str(message, "id"));
                    break;

                case "llmConfig":
                    SaveLlmConfig(message, false);
                    break;

                case "lyricAi":
                    _engine.EnsureCoreStarted("llm");
                    SaveLlmConfig(message, true);
                    break;

                case "lyricMoodTemplate":
                    _engine.EnsureCoreStarted("llm");
                    GenerateMoodTemplateAnimation(Str(message, "songName"), Str(message, "songSinger"));
                    break;

                // 面板上每一格各自落盘（M16）：服务商 / 模型 / 接口 / 密钥 / 额外要求。
                case "llmProvider":
                case "llmModel":
                case "llmMoodModel":
                case "llmBase":
                case "llmKey":
                case "llmHint":
                    SaveLlmConfig(message, false);
                    break;

                case "llmKeyClear":
                    if (_llm.ClearKey(_llm.Active))
                    {
                        _llmNote = "密钥已清除（" + _llm.Describe() + "），下次生成前要重新填";
                        Log.Write("llm: key cleared for " + _llm.Active);
                        Toast(_llmNote, "info");
                    }
                    else
                    {
                        // m33：密钥库写失败时不许假装「已清除」——密钥其实还在盘上。
                        _llmNote = "密钥没删掉：密钥库写不进去（原因见日志），密钥还在";
                        Log.Write("llm: key clear failed for " + _llm.Active + " (vault write failed)");
                        Toast(_llmNote, "warn");
                    }
                    SendSettingsPatch();
                    break;

                case "llmModels":
                    _engine.EnsureCoreStarted("llm");
                    if (message.ContainsKey("provider") || message.ContainsKey("base")
                        || message.ContainsKey("model") || message.ContainsKey("moodModel")
                        || message.ContainsKey("key"))
                        SaveLlmConfig(message, false);
                    RefreshLlmModels();
                    break;

                case "llmTest":
                    _engine.EnsureCoreStarted("llm");
                    if (message.ContainsKey("provider") || message.ContainsKey("base")
                        || message.ContainsKey("model") || message.ContainsKey("moodModel")
                        || message.ContainsKey("key"))
                        SaveLlmConfig(message, false);
                    TestLlmConnection();
                    break;

                case "openFolder":
                    Native.OpenPath(Str(message, "path"));
                    break;

                case "openWallpapers":
                    Native.OpenPath(Library.DefaultFolder());
                    break;

                case "openLog":
                    Native.OpenPath(Log.Path);
                    break;

                case "quit":
                    Application.Current.Shutdown();
                    break;

                case "drag":
                    // The title bar is HTML, so start the system move loop by hand.
                    Native.ReleaseCapture();
                    Native.SendMessage(new WindowInteropHelper(this).Handle, Native.WM_NCLBUTTONDOWN,
                        new IntPtr(Native.HTCAPTION), IntPtr.Zero);
                    break;

                case "min":
                case "minimize":
                    // the panel's window buttons send data-win="min" / "max"
                    WindowState = WindowState.Minimized;
                    break;

                case "max":
                case "maximize":
                    WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
                    SendStatus();
                    break;

                case "close":
                    NotifyTrayHideForVideo();
                    Hide();
                    Log.Write("ui: panel hidden to tray; music and wallpaper keep running");
                    Toast("窗口已收进托盘，壁纸继续在桌面上运行。要完全退出请右键托盘图标。", "info");
                    SyncPanelActivity();
                    break;
            }
        }


        private void Setting(string key, Dictionary<string, object> message)
        {
            switch (key)
            {
                case "fps":
                    _engine.SetFps(Int(message, "value"));
                    break;

                // M25: ini-only knobs (no settings-page UI, plan §8.2); the protocol exists for
                // diagnostics and for a runtime change without a restart.
                case "clockHz":
                    _engine.SetClockHz(Int(message, "value"));
                    break;

                case "musicTickMs":
                    SetMusicTickMs(Int(message, "value"));
                    break;

                case "pauseFullscreen":
                    _engine.SetPauseRules(Bool(message, "value"), _engine.PauseOnMaximized);
                    break;

                case "pauseMaximized":
                    _engine.SetPauseRules(_engine.PauseOnFullscreen, Bool(message, "value"));
                    break;

                case "pauseStopsMusic":
                {
                    bool stop = Bool(message, "value");
                    _engine.SetPauseStopsMusic(stop);
                    Toast(stop ? "暂停壁纸时会同步暂停音乐" : "暂停壁纸时不再影响音乐播放", "info");
                    break;
                }

                case "taskbarMode":
                    _engine.SetTaskbarMode(Str(message, "value"));
                    break;

                case "taskbarDynamic":
                    _engine.SetTaskbarDynamic(Bool(message, "value"));
                    break;

                case "taskbarMaxMode":
                    _engine.SetTaskbarMaxMode(Str(message, "value"));
                    break;

                case "taskbarTint":
                    _engine.SetTaskbarTint(Str(message, "value"));
                    break;

                case "desktopDblClick":
                    _engine.SetDesktopDblClick(Bool(message, "value"));
                    break;

                case "desktopIconsHotkey":
                {
                    string raw = (Str(message, "value") ?? "").Trim();
                    string normalized = (raw.Length == 0 || raw.Equals("off", StringComparison.OrdinalIgnoreCase))
                        ? "off" : raw;
                    if (normalized != "off")
                    {
                        uint mod, vk;
                        if (!Hotkeys.ParseCombo(normalized, out mod, out vk))
                        {
                            Toast("快捷键格式无效（示例 Ctrl+Alt+H，或留空/off 关闭）", "warn");
                            break;
                        }
                    }
                    _engine.Config.Set("desktop_icons_hotkey", normalized);
                    _engine.Config.Save();
                    bool ok = _hotkeys == null || _hotkeys.SetDesktopIconsHotkey(normalized);
                    if (!ok) Toast("全局快捷键注册失败（可能被其他程序占用）：" + normalized, "warn");
                    else Toast(normalized == "off" ? "已关闭桌面图标快捷键" : "桌面图标快捷键已设为 " + normalized, "info");
                    break;
                }

                case "iconLayoutAutoRestore":
                    _engine.SetIconLayoutAutoRestore(Bool(message, "value"));
                    break;

                case "desktopShelfEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.SetDesktopShelfEnabled(on);
                    Toast(on ? "已开启桌面玻璃分类收纳" : "已关闭桌面玻璃分类收纳", "info");
                    break;
                }

                case "desktopShelfLocked":
                {
                    bool locked = Bool(message, "value");
                    _engine.SetDesktopShelfLocked(locked);
                    Toast(locked ? "已锁定玻璃入口位置" : "已解锁玻璃入口，可自由拖动", "info");
                    break;
                }

                case "desktopShelfMoodAccent":
                    _engine.SetDesktopShelfMoodAccent(Bool(message, "value"));
                    break;

                case "desktopShelfOpacity":
                    _engine.SetDesktopShelfOpacity(Int(message, "value"));
                    break;

                case "dynamicIslandEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.SetDynamicIslandEnabled(on);
                    Toast(on ? "已开启顶部玻璃灵动岛" : "已关闭顶部玻璃灵动岛", "info");
                    break;
                }

                case "dynamicIslandMoodAccent":
                    _engine.SetDynamicIslandMoodAccent(Bool(message, "value"));
                    break;

                case "dynamicIslandOpacity":
                    _engine.SetDynamicIslandOpacity(Int(message, "value"));
                    break;

                case "dynamicIslandAutoSliver":
                    _engine.SetDynamicIslandAutoSliver(Bool(message, "value"));
                    break;

                case "dynamicIslandHoverExpand":
                    _engine.SetDynamicIslandHoverExpand(Bool(message, "value"));
                    break;

                case "dynamicIslandNotifyEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.SetDynamicIslandNotifyEnabled(on);
                    Toast(on ? "已开启灵动岛微信/消息提醒监听" : "已关闭灵动岛消息提醒监听（零钩子零开销）", "info");
                    break;
                }

                case "dynamicIslandNotifyPrivacy":
                    _engine.SetDynamicIslandNotifyPrivacy(Bool(message, "value"));
                    break;

                case "dynamicIslandNotifyScope":
                    _engine.SetDynamicIslandNotifyScope(Str(message, "value"));
                    break;

                case "dynamicIslandNotifyFullscreen":
                    _engine.SetDynamicIslandNotifyInFullscreen(Bool(message, "value"));
                    break;

                case "desktopWidgetsEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.SetDesktopWidgetsEnabled(on);
                    Toast(on ? "已开启桌面组件宿主" : "已关闭桌面组件宿主（零进程零开销）", "info");
                    break;
                }

                case "desktopWidgetsLocked":
                    _engine.SetDesktopWidgetsLocked(Bool(message, "value"));
                    break;

                case "desktopWidgetsMoodAccent":
                    _engine.SetDesktopWidgetsMoodAccent(Bool(message, "value"));
                    break;

                case "desktopWidgetsOpacity":
                    _engine.SetDesktopWidgetsOpacity(Int(message, "value"));
                    break;

                case "rhythmEnabled":
                {
                    bool on = Bool(message, "value");
                    string rMsg = _engine.Rhythm.SetEnabled(on);
                    Toast(rMsg, "info");
                    break;
                }

                case "rhythmOffsetMs":
                    _engine.Rhythm.SetOffsetMs(Int(message, "value"));
                    break;

                case "rhythmDifficulty":
                    _engine.Rhythm.SetDifficulty(Str(message, "value"));
                    break;

                case "rhythmKeys4k":
                    _engine.Rhythm.SetKeys4k(Str(message, "value"));
                    break;

                case "rhythmStageMode":
                    _engine.Rhythm.SetStageMode(Str(message, "value"));
                    break;

                case "rhythmHotkey":
                    _engine.Rhythm.SetHotkey(Str(message, "value"));
                    break;

                case "petEnabled":
                {
                    string pMsg = _engine.DesktopPet.SetEnabled(Bool(message, "value"));
                    Toast(pMsg, "info");
                    break;
                }

                case "petSkin":
                    _engine.DesktopPet.SetSkin(Str(message, "value"));
                    break;

                case "petScale":
                    _engine.DesktopPet.SetScale(Int(message, "value"));
                    break;

                case "petClickThrough":
                    _engine.DesktopPet.SetClickThrough(Bool(message, "value"));
                    break;

                case "petAiChatEnabled":
                    _engine.DesktopPet.SetAiChatEnabled(Bool(message, "value"));
                    break;

                case "petGazeTracking":
                    _engine.DesktopPet.SetGazeTracking(Bool(message, "value"));
                    break;

                case "petLipSync":
                    _engine.DesktopPet.SetLipSync(Bool(message, "value"));
                    break;

                case "petVoiceMode":
                    _engine.DesktopPet.SetVoiceMode(Str(message, "value"));
                    break;

                case "petHotkey":
                    _engine.DesktopPet.SetHotkey(Str(message, "value"));
                    break;

                case "autostart":
                {
                    bool want = Bool(message, "value");
                    string autoErr;
                    bool ok = Settings.SetAutostart(want, out autoErr);
                    if (ok)
                        Toast(want ? "已设为开机自启" : "已取消开机自启", "info");
                    else
                        Toast((want ? "设置开机自启失败：" : "取消开机自启失败：") + (autoErr ?? "注册表写入失败"), "warn");
                    break;
                }

                case "mediaKeys":
                    bool keys = Bool(message, "value");
                    _engine.Config.Set("media_keys", keys);
                    _engine.Config.Save();
                    if (_hotkeys != null) _hotkeys.SetEnabled(keys);
                    Toast(keys ? "媒体键现在由 Loom（织境）接管" : "媒体键已还给系统和别的播放器", "info");
                    break;

                case "lyrics":
                    _engine.SetLyrics(Bool(message, "value"));
                    if (_engine.LyricsEnabled) ResolveLyricsForCurrent();
                    Toast(_engine.LyricsEnabled
                        ? "桌面歌词：开（正在放的歌会马上补上歌词）"
                        : "桌面歌词：关（壁纸页面不再注入歌词层）", "info");
                    break;

                case "lyricTopmost":
                    _engine.SetLyricTopmost(Bool(message, "value"));
                    NotifyLyricTopmost();
                    break;

                // M34: the visible "pause animations" button (WCAG 2.2.2). Writes ini ui_motion,
                // separate from audio_reactive (that one kills the whole audio reaction).
                case "uiMotion":
                    bool motion = Bool(message, "value");
                    _engine.SetUiMotion(motion);
                    Toast(motion
                        ? "动画已恢复（系统「减弱动态效果」开着时仍保持静止）"
                        : "动画已暂停（桌面歌词动效与面板动画；音乐播放不受影响）", "info");
                    break;

                // 歌词阴影：开关 + 强度（0–100）。改完重挂一次歌词层，立刻生效。
                case "lyricShadow": {
                    if (message.ContainsKey("on")) _engine.Config.Set("lyric_shadow", Bool(message, "on"));
                    if (message.ContainsKey("strength"))
                    {
                        int strength = Math.Max(0, Math.Min(100, (int)Num(message, "strength")));
                        _engine.Config.Set("lyric_shadow_strength", strength);
                    }
                    _engine.Config.Save();
                    _engine.SetLyricLayer(_engine.Config.Get("lyric_layer", null));
                    Log.Write("lyric: shadow on=" + _engine.Config.GetBool("lyric_shadow", true)
                              + " strength=" + _engine.Config.GetInt("lyric_shadow_strength", 70));
                    break;
                }

                case "lyricRenderer":
                    // "builtin" 之外的都要求先选文件，走 lyricPick。
                    if ((Str(message, "value") ?? "") == "builtin")
                    {
                        // 内置 = 没有默认动画：库里的 defaultId 一起清掉，不然下一首歌又会挑回它。
                        UseDefaultRenderer("", "builtin");
                        Toast("歌词渲染器：内置（默认动画已清掉）", "info");
                    }
                    break;

                case "llmCompactRef":
                    _engine.Config.Set("llm_compact_ref", Bool(message, "value"));
                    _engine.Config.Save();
                    break;

                case "lyricKeepVersions":
                    _engine.Config.Set("lyric_keep_versions", Bool(message, "value"));
                    _engine.Config.Save();
                    break;

                case "panelBgMode":
                {
                    string mode = NormalizePanelBgMode(Str(message, "value"));
                    _engine.Config.Set("panel_bg_mode", mode);
                    _engine.Config.Save();
                    Log.Write("ui: panel_bg_mode -> " + mode);
                    break;
                }

                case "panelBgOpacity":
                {
                    int op = ClampPanelBgOpacity(Int(message, "value"));
                    _engine.Config.Set("panel_bg_opacity", op);
                    _engine.Config.Save();
                    break;
                }

                case "panelBgVideo":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("panel_bg_video", on);
                    _engine.Config.Save();
                    Log.Write("ui: panel_bg_video -> " + (on ? "1" : "0"));
                    break;
                }

                case "coreLazy":
                    _engine.SetCoreLazy(Bool(message, "value"));
                    break;

                case "musicAccountEnabled":
                {
                    bool on = Bool(message, "value");
                    _engine.Config.Set("music_account_enabled", on);
                    _engine.Config.Save();
                    if (!on)
                    {
                        ResetAllAccountSyncStates();
                        if (_engine.Core != null && _engine.Core.Ready)
                            ClearAllSidecarAccountSessionsAsync(_engine.Core);
                    }
                    Log.Write("music-account: enabled -> " + (on ? "1" : "0"));
                    Toast(on ? "已开启官方账号直连" : "已关闭官方账号直连（不发起账号网络请求）", "info");
                    break;
                }

                case "musicAccountPriority":
                {
                    string mode = (Str(message, "value") ?? "account_first").Trim().ToLowerInvariant();
                    if (mode != "lx_first" && mode != "account_only") mode = "account_first";
                    _engine.Config.Set("music_account_priority", mode);
                    _engine.Config.Save();
                    Log.Write("music-account: priority -> " + mode);
                    break;
                }

                case "musicAccountQuality":
                {
                    string level = (Str(message, "value") ?? "exhigh").Trim().ToLowerInvariant();
                    if (level != "standard" && level != "lossless" && level != "hires") level = "exhigh";
                    _engine.Config.Set("music_account_quality", level);
                    _engine.Config.Save();
                    Log.Write("music-account: quality -> " + level);
                    break;
                }

                case "videoEnabled":
                case "videoSniff":
                case "videoAdFilter":
                case "videoPauseMusic":
                case "videoTrayPause":
                case "videoCastEnabled":
                case "videoExternalPlayer":
                case "videoDanmakuApi":
                case "videoAiAssist":
                case "videoCastHotkey":
                case "videoDanmakuHotkey":
                case "navOrder":
                case "navHidden":
                    ApplyVideoOrNavSetting(key, message);
                    break;

                case "readerEnabled":
                case "readerCacheChapters":
                case "readerTtsEngine":
                case "readerTtsHttp":
                case "readerMusicMode":
                case "readerDuckVolume":
                case "readerTtsVoice":
                case "readerTtsRate":
                case "readerFloatOpacity":
                case "readerFloatLeaveDim":
                case "readerFloatLeaveOpacity":
                case "readerFloatPureText":
                case "readerIslandLine":
                case "readerBossHotkey":
                case "readerFloatHotkey":
                case "readerIslandHotkey":
                    ApplyReaderSetting(key, message);
                    break;
            }
            SendSettingsPatch();
        }

        private void Playlist(Dictionary<string, object> message)
        {
            List<string> ids = new List<string>();
            object raw;
            if (message.TryGetValue("ids", out raw) && raw != null && !(raw is string))
            {
                System.Collections.IEnumerable sequence = raw as System.Collections.IEnumerable;
                if (sequence != null)
                {
                    foreach (object id in sequence)
                        if (id != null) ids.Add(Convert.ToString(id, CultureInfo.InvariantCulture));
                }
            }

            Log.Write("ui: playlist ids=" + ids.Count);
            _engine.SavePlaylist(
                Bool(message, "enabled"),
                Bool(message, "shuffle"),
                Int(message, "interval"),
                ids);
            SendPlaylistPatch();
        }


        private void AddFolder()
        {
            using (WF.FolderBrowserDialog dialog = new WF.FolderBrowserDialog())
            {
                dialog.Description = "选一个放壁纸的文件夹（里面可以是图片、视频、HTML 或 WE 工程）";
                dialog.ShowNewFolderButton = true;
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;

                string path = dialog.SelectedPath;
                AddFolderPath(path);
                _engine.RefreshFolders();
                _engine.EnsureThumbnails();
                SendState();
                Toast("已加入文件夹：" + path, "info");
            }
        }

        private void PickPanelBg(string explicitPath)
        {
            string picked = (explicitPath ?? "").Trim();
            if (string.IsNullOrEmpty(picked))
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "选择透明相框背景图片";
                    dialog.Filter = "图片文件 (*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp)|*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp|所有文件 (*.*)|*.*";
                    try
                    {
                        string current = (_engine.Config.Get("panel_bg_path", "") ?? "").Trim();
                        string dir = string.IsNullOrEmpty(current) ? null : Path.GetDirectoryName(current);
                        if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
                            dialog.InitialDirectory = dir;
                        else
                        {
                            string pics = Environment.GetFolderPath(Environment.SpecialFolder.MyPictures);
                            if (!string.IsNullOrEmpty(pics) && Directory.Exists(pics)) dialog.InitialDirectory = pics;
                        }
                    }
                    catch (Exception) { }
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                    picked = dialog.FileName;
                }
            }
            if (string.IsNullOrEmpty(picked) || !File.Exists(picked))
            {
                Toast("找不到所选图片文件", "warn");
                return;
            }
            _engine.Config.Set("panel_bg_path", picked);
            _engine.Config.Set("panel_bg_mode", "image");
            _engine.Config.Save();
            Log.Write("ui: panel_bg_path -> " + picked);
            Toast("已应用透明相框背景：" + Path.GetFileName(picked), "info");
            SendSettingsPatch();
        }
    }
}
