using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>§3.7 P1/P3 音游引擎控制面板命令、自定义谱面导入导出与跨模块联动。</summary>
    internal sealed partial class MainWindow
    {
        private void HookRhythmEvents()
        {
            if (_engine == null || _engine.Rhythm == null) return;
            _engine.Rhythm.RequestPreparePlay = delegate
            {
                PauseVideoForExternalAudio("rhythm");
                StopReaderTtsIfActive("rhythm");
            };
            _engine.Rhythm.Notice += delegate(string text, string level)
            {
                Toast(text, level);
            };
            _engine.Rhythm.Changed += delegate
            {
                SyncDynamicIslandRhythm();
                SendSettingsPatch();
            };
            _engine.Rhythm.HotkeySyncNeeded = SyncRhythmHotkey;
            _engine.Rhythm.RequestOpenMusicView = delegate { Raise(); SendOpenMusicTab(); };
            _engine.Rhythm.SetWallpaperProperty = delegate(string key, object value)
            {
                if (string.IsNullOrEmpty(key) || !_engine.SetProperty(key, value)) return false;
                SendPropertyState(key);
                return true;
            };

            if (_engine.Core != null)
            {
                _engine.Core.ReadyChanged += delegate
                {
                    if (_engine.Core != null && _engine.Core.Ready)
                    {
                        if (Dispatcher.CheckAccess()) _engine.Rhythm.OnSidecarReady();
                        else Dispatcher.BeginInvoke((Action)delegate { _engine.Rhythm.OnSidecarReady(); });
                    }
                };
            }

            MusicStateChanged += SyncRhythmTrackAndBus;
            SyncRhythmTrackAndBus();
            SyncDynamicIslandRhythm();
        }

        private void InitRhythmHotkeys(Hotkeys hotkeys)
        {
            if (hotkeys == null || _engine == null || _engine.Rhythm == null) return;
            hotkeys.SetRhythmToggleHotkey(_engine.Rhythm.Enabled ? _engine.Rhythm.Hotkey : "off");
        }

        private void SyncRhythmHotkey()
        {
            if (_hotkeys == null || _engine == null || _engine.Rhythm == null) return;
            _hotkeys.SetRhythmToggleHotkey(_engine.Rhythm.Enabled ? _engine.Rhythm.Hotkey : "off");
        }

        private void SyncDynamicIslandRhythm()
        {
            if (_engine == null || _engine.DynamicIsland == null || _engine.Rhythm == null) return;
            _engine.DynamicIsland.SetRhythmSnapshot(_engine.Rhythm.IslandSnapshot());
        }

        private void SyncRhythmTrackAndBus()
        {
            if (_engine == null) return;
            string source = _now != null ? (Str(_now, "source") ?? "") : "";
            string id = _now != null ? (Str(_now, "id") ?? "") : "";
            string trackKey = _now != null ? SongKey.TrackKey(_now) : "";
            string title = _now != null ? (Str(_now, "name") ?? "") : "";
            string artist = _now != null ? (Str(_now, "singer") ?? "") : "";
            double dur = _engine.Music.DurationMs > 0
                ? _engine.Music.DurationMs
                : (_now != null ? Num(_now, "durationMs") : 0.0);
            string localPath = source == "file" ? id : "";

            if (_engine.Rhythm != null)
            {
                _engine.Rhythm.OnTrackChanged(trackKey, title, artist, dur, localPath);
                _engine.Rhythm.OnMusicPlaybackChanged(_engine.Music.Playing);
            }

            if (_engine.EventBus != null)
            {
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["trackKey"] = trackKey;
                payload["title"] = title;
                payload["artist"] = artist;
                payload["playing"] = _engine.Music.Playing;
                payload["positionMs"] = _engine.Music.PositionMs;
                payload["durationMs"] = dur;
                _engine.EventBus.Publish(PluginEventBus.TopicMusicState, payload);
            }
        }

        private void SendOpenMusicTab()
        {
            if (!_uiReady) return;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "openMusicTab";
            Send(msg);
        }

        public void ToggleRhythmPlay(string origin)
        {
            if (_engine == null || _engine.Rhythm == null) return;
            string msg;
            bool ok = (!_engine.Rhythm.Enabled && _engine.Rhythm.IsCurrentWallpaperCapable())
                ? _engine.Rhythm.EnableAndEnterPlayMode(origin, out msg)
                : _engine.Rhythm.TogglePlayMode(origin, out msg);
            Toast(msg, ok ? "info" : "warn");
            SyncDynamicIslandRhythm();
            SendSettingsPatch();
        }

        private void RhythmCommand(Dictionary<string, object> message)
        {
            if (_engine == null || _engine.Rhythm == null) return;
            string action = (Str(message, "action") ?? "").Trim();
            string msg = "";
            bool ok = false;

            switch (action)
            {
                case "enableAndEnter":
                    _engine.EnsureCoreStarted("rhythm");
                    ok = _engine.Rhythm.EnableAndEnterPlayMode("panel", out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                case "applyAndEnter":
                {
                    string wpId = Str(message, "id");
                    if (!string.IsNullOrEmpty(wpId)) _engine.Apply(wpId, true);
                    _engine.EnsureCoreStarted("rhythm");
                    ok = _engine.Rhythm.EnableAndEnterPlayMode("panel", out msg);
                    Toast(msg, ok ? "info" : "warn");
                    SendStatus();
                    break;
                }
                case "togglePlay":
                    ok = _engine.Rhythm.TogglePlayMode("panel", out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                case "enter":
                    ok = _engine.Rhythm.EnterPlayMode("panel", out msg);
                    Toast(msg, ok ? "info" : "warn");
                    break;
                case "exit":
                    _engine.Rhythm.ExitPlayMode("panel");
                    Toast("已退出音游游玩模式", "info");
                    break;
                case "setEnabled":
                    msg = _engine.Rhythm.SetEnabled(Bool(message, "enabled"));
                    Toast(msg, "info");
                    break;
                case "setOffset":
                    _engine.Rhythm.SetOffsetMs(Int(message, "offsetMs"));
                    break;
                case "setDifficulty":
                    _engine.Rhythm.SetDifficulty(Str(message, "difficulty"));
                    break;
                case "setKeys":
                    _engine.Rhythm.SetKeys4k(Str(message, "keys"));
                    break;
                case "setStageMode":
                    _engine.Rhythm.SetStageMode(Str(message, "stageMode"));
                    break;
                case "setHotkey":
                    _engine.Rhythm.SetHotkey(Str(message, "hotkey"));
                    break;
                case "importChart":
                    ImportRhythmChart();
                    return;
                case "exportChart":
                    ExportRhythmChart();
                    return;
                default:
                    Log.Write("rhythm: unknown command action " + action);
                    return;
            }
            SyncDynamicIslandRhythm();
            SendSettingsPatch();
        }

        private void ImportRhythmChart()
        {
            if (!_engine.Rhythm.Enabled)
            {
                Toast("请先开启「音游引擎底座」再导入谱面", "warn");
                return;
            }
            if (_engine.Core == null || !_engine.Core.Ready)
            {
                Toast("边车尚未就绪，暂不能导入谱面", "warn");
                return;
            }

            using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
            {
                dialog.Title = "导入 Loom 音游自定义谱面 (.pwrhythm.json)";
                dialog.Filter = "Loom 音游谱面 (*.pwrhythm.json)|*.pwrhythm.json|JSON 文件 (*.json)|*.json|所有文件 (*.*)|*.*";
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;

                string picked = dialog.FileName;
                Dictionary<string, object> parsed;
                try
                {
                    FileInfo info = new FileInfo(picked);
                    if (info.Length > 2 * 1024 * 1024)
                    {
                        Toast("谱面文件过大（超过 2MB）", "warn");
                        return;
                    }
                    string raw = File.ReadAllText(picked, Encoding.UTF8);
                    parsed = _json.Deserialize<Dictionary<string, object>>(raw);
                }
                catch (Exception ex)
                {
                    Toast("读取谱面失败：" + ex.Message, "warn");
                    return;
                }

                if (parsed == null)
                {
                    Toast("谱面文件内容不是有效的 JSON 对象", "warn");
                    return;
                }

                string trackKey = _engine.Rhythm.TrackKey;
                if (string.IsNullOrEmpty(trackKey)) trackKey = Str(parsed, "trackKey") ?? "";
                if (string.IsNullOrEmpty(trackKey))
                {
                    Toast("请先播放一首歌（或确保谱面 JSON 含 trackKey）再导入", "warn");
                    return;
                }

                WallpaperProperties props = _engine.Properties;
                string modeId = Str(parsed, "modeId");
                if (string.IsNullOrEmpty(modeId))
                {
                    modeId = (props != null && props.Rhythm != null) ? props.Rhythm.ModeId : "4k-fall";
                }
                parsed["trackKey"] = trackKey;
                parsed["modeId"] = modeId;
                parsed["sourcePath"] = picked;

                _engine.Core.PostJson("/v1/rhythm/chart/save", parsed, 8000, delegate(Dictionary<string, object> json, string error)
                {
                    Dispatcher.BeginInvoke((Action)delegate
                    {
                        if (error != null || json == null)
                        {
                            Toast("导入谱面失败：" + (error ?? "边车未响应"), "warn");
                            return;
                        }
                        int count = Int(json, "notesCount");
                        _engine.Rhythm.ReloadChartIfActive();
                        Toast("已导入自定义谱面（" + count + " 个音符）", "info");
                    });
                });
            }
        }

        private void ExportRhythmChart()
        {
            if (!_engine.Rhythm.Enabled)
            {
                Toast("请先开启「音游引擎底座」再导出谱面", "warn");
                return;
            }
            if (_engine.Core == null || !_engine.Core.Ready)
            {
                Toast("边车尚未就绪，暂不能导出谱面", "warn");
                return;
            }

            WallpaperProperties props = _engine.Properties;
            string modeId = (props != null && props.Rhythm != null) ? props.Rhythm.ModeId : "4k-fall";
            int lanes = (props != null && props.Rhythm != null) ? props.Rhythm.Lanes : 4;

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["trackKey"] = _engine.Rhythm.TrackKey ?? "";
            body["modeId"] = modeId;
            body["difficulty"] = _engine.Rhythm.Difficulty;
            body["lanes"] = lanes;
            body["audioPath"] = _engine.Rhythm.TrackLocalPath ?? "";
            body["durationMs"] = Math.Round(_engine.Rhythm.TrackDurationMs);
            body["name"] = _engine.Rhythm.TrackTitle ?? "";

            string suggestedTitle = SafeFileName(_engine.Rhythm.TrackTitle);
            if (string.IsNullOrEmpty(suggestedTitle)) suggestedTitle = "rhythm-chart";

            _engine.Core.PostJson("/v1/rhythm/chart/export", body, 8000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null || json == null)
                    {
                        Toast("导出谱面失败：" + (error ?? "边车未响应"), "warn");
                        return;
                    }
                    string content = Str(json, "json");
                    if (string.IsNullOrEmpty(content))
                    {
                        Toast("当前没有可导出的谱面内容", "warn");
                        return;
                    }

                    using (WF.SaveFileDialog dialog = new WF.SaveFileDialog())
                    {
                        dialog.Title = "导出 Loom 音游谱面 (.pwrhythm.json)";
                        dialog.Filter = "Loom 音游谱面 (*.pwrhythm.json)|*.pwrhythm.json|JSON 文件 (*.json)|*.json|所有文件 (*.*)|*.*";
                        dialog.DefaultExt = "pwrhythm.json";
                        dialog.AddExtension = true;
                        dialog.FileName = suggestedTitle + ".pwrhythm.json";
                        if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;

                        try
                        {
                            File.WriteAllText(dialog.FileName, content, new UTF8Encoding(false));
                            Toast("已导出谱面：" + Path.GetFileName(dialog.FileName), "info");
                        }
                        catch (Exception ex)
                        {
                            Toast("写入谱面文件失败：" + ex.Message, "warn");
                        }
                    }
                });
            });
        }

        private static string SafeFileName(string raw)
        {
            string s = (raw ?? "").Trim();
            if (s.Length == 0) return "";
            char[] invalid = Path.GetInvalidFileNameChars();
            for (int i = 0; i < invalid.Length; i++) s = s.Replace(invalid[i], '_');
            return s;
        }
    }
}
