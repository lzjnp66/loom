using System;
using System.Collections.Generic;
using System.IO;
using System.Windows;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>§3.4B 顶部玻璃灵动岛与文件中转搁板命令处理。</summary>
    internal sealed partial class MainWindow
    {
        private void HookDynamicIslandEvents()
        {
            if (_engine == null || _engine.DynamicIsland == null) return;
            _engine.DynamicIsland.RequestOpenPanel += delegate(string target)
            {
                Raise();
                if (target == "island" || target == "shelf")
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = target == "island" ? "openDesktopIslandTab" : "openDesktopShelfTab";
                    Send(msg);
                }
                else if (target == "video")
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "openVideoTab";
                    Send(msg);
                }
                else if (target == "reader")
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "openReaderTab";
                    Send(msg);
                }
            };
            _engine.DynamicIsland.RequestPlayPause += delegate { ToggleMusic("island"); };
            _engine.DynamicIsland.RequestPrevTrack += delegate { PreviousTrack("island"); };
            _engine.DynamicIsland.RequestNextTrack += delegate { NextTrack("island"); };
            _engine.DynamicIsland.RequestVideoPlayPause += delegate { ToggleVideoPlayback("island"); };
            _engine.DynamicIsland.RequestVideoPrevEpisode += delegate { PreviousVideoEpisode("island"); };
            _engine.DynamicIsland.RequestVideoNextEpisode += delegate { NextVideoEpisode("island"); };
            _engine.DynamicIsland.RequestVideoToggleDanmaku += delegate { ToggleVideoDanmaku("island"); };
            _engine.DynamicIsland.RequestVideoExitCast += delegate { ExitVideoDetachedMode("island"); };
            _engine.DynamicIsland.RequestVideoSeek += delegate(double sec) { SeekVideoPlayback(sec, "island"); };
            _engine.DynamicIsland.RequestReaderPrevLine += delegate { StepReaderMicroLine(-1); };
            _engine.DynamicIsland.RequestReaderNextLine += delegate { StepReaderMicroLine(1); };
            _engine.DynamicIsland.RequestReaderTtsToggle += delegate { HandleIslandReaderTtsToggle(); };
            _engine.DynamicIsland.RequestReaderTtsPrev += delegate { HandleIslandReaderTtsPrev(); };
            _engine.DynamicIsland.RequestReaderTtsNext += delegate { HandleIslandReaderTtsNext(); };
            _engine.DynamicIsland.RequestReaderTtsSleepCycle += delegate { HandleIslandReaderTtsSleepCycle(); };
            _engine.DynamicIsland.RequestRhythmToggle += delegate { ToggleRhythmPlay("island"); };
            _engine.DynamicIsland.RequestToggleDesktopIcons += delegate { ToggleDesktopIcons("island"); };
            _engine.DynamicIsland.RequestOpenShelfGroup += delegate(string gid)
            {
                if (_engine.DesktopShelf != null && _engine.DesktopShelf.Enabled)
                {
                    string msg;
                    if (!_engine.DesktopShelf.PreviewGroup(gid, out msg))
                        Toast(msg, "warn");
                }
                else
                {
                    Raise();
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "openDesktopShelfTab";
                    Send(msg);
                    Toast("请先开启「玻璃分类收纳」以从桌面快速展开分组", "info");
                }
            };
            _engine.DynamicIsland.RequestOpenShelfHub += delegate(Rect anchor)
            {
                if (_engine.DesktopShelf != null && _engine.DesktopShelf.Enabled)
                {
                    _engine.DesktopShelf.OpenHubFromAnchor(anchor);
                }
                else
                {
                    Raise();
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["type"] = "openDesktopShelfTab";
                    Send(msg);
                    Toast("请先开启「玻璃分类收纳」以展开分类扇区", "info");
                }
            };
            _engine.DynamicIsland.RequestAddQuickApps += delegate { PromptAddQuickApps(); };
            _engine.DynamicIsland.Notice += delegate(string text, string level)
            {
                Toast(text, level);
            };
            MusicStateChanged += SyncDynamicIslandMusic;
            SyncDynamicIslandMusic();
        }

        private void SyncDynamicIslandMusic()
        {
            if (_engine == null || _engine.DynamicIsland == null) return;
            bool hasTrack = _now != null || _engine.Music.IsOpen;
            string title = _now != null ? (Str(_now, "name") ?? "") : "";
            string singer = _now != null ? (Str(_now, "singer") ?? "") : "";
            string coverUrl = _now != null ? (Str(_now, "pic") ?? "") : "";
            double dur = _engine.Music.DurationMs > 0
                ? _engine.Music.DurationMs
                : (_now != null ? Num(_now, "durationMs") : 0.0);
            _engine.DynamicIsland.SetMusicSnapshot(
                title, singer, coverUrl, _engine.Music.Playing, hasTrack, _engine.Music.PositionMs, dur);
        }

        private void PromptAddQuickApps()
        {
            if (_engine == null || _engine.DynamicIsland == null) return;
            using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
            {
                dialog.Title = "选择要加入顶部灵动岛「常用应用」的程序、快捷方式或文件";
                dialog.Multiselect = true;
                dialog.DereferenceLinks = false;
                dialog.Filter = "应用程序与快捷方式 (*.exe;*.lnk;*.url)|*.exe;*.lnk;*.url|所有文件 (*.*)|*.*";
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                if (!string.IsNullOrEmpty(desktop) && Directory.Exists(desktop))
                    dialog.InitialDirectory = desktop;
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                int added;
                string msg;
                bool ok = _engine.DynamicIsland.AddQuickApps(dialog.FileNames, out added, out msg);
                Toast(msg, ok ? "info" : "warn");
                SendSettingsPatch();
            }
        }

        private void IslandCommand(Dictionary<string, object> message)
        {
            if (_engine == null || _engine.DynamicIsland == null) return;
            string action = (Str(message, "action") ?? "").Trim();
            string msg = "";
            bool ok = false;

            switch (action)
            {
                case "expand":
                {
                    ok = _engine.DynamicIsland.ToggleExpandPreview(out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "testNotify":
                {
                    ok = _engine.DynamicIsland.TriggerTestNotification(out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "addFiles":
                {
                    string[] paths = null;
                    object rawPaths;
                    if (message.TryGetValue("paths", out rawPaths) && rawPaths != null)
                    {
                        System.Collections.IEnumerable seq = rawPaths as System.Collections.IEnumerable;
                        if (seq != null && !(rawPaths is string))
                        {
                            List<string> list = new List<string>();
                            foreach (object o in seq)
                            {
                                if (o != null) list.Add(Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture));
                            }
                            paths = list.ToArray();
                        }
                    }
                    if (paths == null || paths.Length == 0)
                    {
                        using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                        {
                            dialog.Title = "选择要加入顶部灵动岛中转搁板的文件（仅引用，不移动原文件）";
                            dialog.Multiselect = true;
                            dialog.Filter = "所有文件 (*.*)|*.*";
                            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                            if (!string.IsNullOrEmpty(desktop) && Directory.Exists(desktop))
                                dialog.InitialDirectory = desktop;
                            if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                            paths = dialog.FileNames;
                        }
                    }
                    int added;
                    ok = _engine.DynamicIsland.AddStashFiles(paths, out added, out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "removeFile":
                {
                    ok = _engine.DynamicIsland.RemoveStashFile(Str(message, "path"), out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "clearStash":
                {
                    ok = _engine.DynamicIsland.ClearStash(out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "addQuickApps":
                {
                    string[] paths = null;
                    object rawPaths;
                    if (message.TryGetValue("paths", out rawPaths) && rawPaths != null)
                    {
                        System.Collections.IEnumerable seq = rawPaths as System.Collections.IEnumerable;
                        if (seq != null && !(rawPaths is string))
                        {
                            List<string> list = new List<string>();
                            foreach (object o in seq)
                            {
                                if (o != null) list.Add(Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture));
                            }
                            paths = list.ToArray();
                        }
                    }
                    if (paths == null || paths.Length == 0)
                    {
                        PromptAddQuickApps();
                        return;
                    }
                    int added;
                    ok = _engine.DynamicIsland.AddQuickApps(paths, out added, out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "removeQuickApp":
                {
                    ok = _engine.DynamicIsland.RemoveQuickApp(Str(message, "path"), out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "moveQuickApp":
                {
                    int delta = (int)Num(message, "delta");
                    if (delta == 0) delta = -1;
                    ok = _engine.DynamicIsland.MoveQuickApp(Str(message, "path"), delta, out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "resetQuickApps":
                {
                    ok = _engine.DynamicIsland.ResetQuickApps(out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                }
                case "openFile":
                {
                    string path = (Str(message, "path") ?? "").Trim();
                    if (File.Exists(path) || Directory.Exists(path)) Native.OpenPath(path);
                    else Toast("原文件当前不存在或已移动", "warn");
                    return;
                }
                case "revealFile":
                {
                    string path = (Str(message, "path") ?? "").Trim();
                    if (File.Exists(path) || Directory.Exists(path)) Native.RevealInExplorer(path);
                    else Toast("原文件当前不存在或已移动", "warn");
                    return;
                }
                default:
                    Log.Write("island: unknown action " + action);
                    return;
            }
            SendSettingsPatch();
        }
    }
}
