using System;
using System.Collections.Generic;

namespace PenguinWall
{
    /// <summary>§3.7 P1 音游引擎控制面板命令、跨模块联动与热键桥。</summary>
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

        public void ToggleRhythmPlay(string origin)
        {
            if (_engine == null || _engine.Rhythm == null) return;
            string msg;
            bool ok = _engine.Rhythm.TogglePlayMode(origin, out msg);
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
                default:
                    Log.Write("rhythm: unknown command action " + action);
                    return;
            }
            SyncDynamicIslandRhythm();
            SendSettingsPatch();
        }
    }
}
