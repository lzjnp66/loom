using System;
using System.Collections.Generic;
using System.IO;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    internal sealed partial class MainWindow
    {
        private bool _tapperPreviewApplying;
        private bool _tapperPreviewActive;
        private Dictionary<string, object> _tapperFormalBackup;
        private string _tapperTrackKey = "";

        private void HookLyricTapperEvents()
        {
            if (_engine == null || _engine.LyricTapper == null) return;
            LyricTapperHost tapper = _engine.LyricTapper;

            MusicStateChanged += SyncLyricTapperTrack;
            if (_engine.Audio != null) _engine.Audio.AnalysisReady += SyncLyricTapperEnvelope;

            tapper.Changed += delegate
            {
                SendSettingsPatch();
            };
            tapper.Notice += delegate(string text, string level)
            {
                Toast(text, level);
            };
            tapper.Opened += OnTapperOpened;
            tapper.Closed += delegate
            {
                _tapperPreviewActive = false;
                _tapperPreviewApplying = false;
                SendMusicState();
                SendSettingsPatch();
            };
            tapper.RequestPlayPause += delegate { _engine.Music.Toggle(); SendMusicState(); };
            tapper.RequestPlay += delegate { _engine.Music.Play(); SendMusicState(); };
            tapper.RequestPause += delegate { _engine.Music.Pause(); SendMusicState(); };
            tapper.RequestPrev += delegate { AdvanceQueue(-1, false, "tapper"); };
            tapper.RequestNext += delegate { AdvanceQueue(1, false, "tapper"); };
            tapper.RequestSeek += delegate(double posMs)
            {
                _engine.Music.Seek(posMs);
                SendMusicState();
            };
            tapper.RequestSetSpeed += delegate(double spd)
            {
                double applied = _engine.Music.SetSpeedRatio(spd);
                SendMusicState();
                Dictionary<string, object> extra = new Dictionary<string, object>();
                extra["speed"] = Math.Round(applied, 3);
                _engine.LyricTapper.PushResult("setSpeed", true, extra);
            };
            tapper.RequestPreviewDoc += ApplyTapperPreviewDoc;
            tapper.RequestRestorePreview += RestoreTapperPreviewDoc;
            tapper.RequestSaveManual += SaveTapperManual;
            tapper.RequestSaveDraft += delegate(Dictionary<string, object> msg) { SaveTapperDraft(msg, false); };
            tapper.RequestDirtyDraftFlush += delegate(Dictionary<string, object> msg) { SaveTapperDraft(msg, true); };
            tapper.RequestDeleteDraft += DeleteTapperDraft;
            tapper.RequestResetManual += ResetTapperManual;
            tapper.RequestExport += ExportTapperLyric;
            tapper.RequestImportTextFile += ImportTapperTextFile;
        }

        private void LyricTapperCommand(Dictionary<string, object> message)
        {
            if (_engine == null || _engine.LyricTapper == null) return;
            string action = (Str(message, "action") ?? "open").Trim().ToLowerInvariant();
            if (action == "close")
            {
                _engine.LyricTapper.Close("panel");
                SendSettingsPatch();
                return;
            }
            if (action == "toggle")
            {
                if (!_engine.LyricTapper.Running) _engine.EnsureCoreStarted("lyric-tapper");
                _engine.LyricTapper.Toggle("panel");
                SendSettingsPatch();
                return;
            }
            _engine.EnsureCoreStarted("lyric-tapper");
            _engine.LyricTapper.Open("panel");
            SendSettingsPatch();
        }

        private string CurrentTrackKeyForTapper()
        {
            if (_now == null) return "";
            string src = Str(_now, "source") ?? "";
            string id = Str(_now, "id") ?? "";
            if (string.IsNullOrEmpty(src) || string.IsNullOrEmpty(id)) return "";
            return src + ":" + id;
        }

        private void OnTapperOpened()
        {
            if (_engine == null || _engine.LyricTapper == null || !_engine.LyricTapper.Running) return;
            _tapperTrackKey = CurrentTrackKeyForTapper();
            Dictionary<string, object> formal = _panelLyric ?? _engine.LyricDoc ?? Engine.EmptyLyric();
            _tapperFormalBackup = formal;
            Dictionary<string, object> env = _engine.Audio != null
                ? _engine.Audio.BuildEnvelopePayload(900)
                : new Dictionary<string, object>();

            _engine.LyricTapper.PushInitSnapshot(
                _now,
                _engine.Music.Playing,
                _engine.Music.PositionMs,
                _engine.Music.DurationMs,
                _engine.Music.SpeedRatio,
                formal,
                env);

            if (_now != null)
            {
                FetchTapperDraft(Str(_now, "source"), Str(_now, "id"));
            }
        }

        private void SyncLyricTapperTrack()
        {
            if (_engine == null || _engine.LyricTapper == null) return;
            string nextKey = CurrentTrackKeyForTapper();
            bool switched = !string.Equals(nextKey, _tapperTrackKey, StringComparison.OrdinalIgnoreCase);
            if (switched)
            {
                if (_engine.LyricTapper.Running)
                {
                    Dictionary<string, object> dirty = _engine.LyricTapper.TakeDirtyDraft();
                    if (dirty != null) SaveTapperDraft(dirty, true);
                }
                if (Math.Abs(_engine.Music.SpeedRatio - 1.0) > 0.001)
                {
                    _engine.Music.SetSpeedRatio(1.0);
                }
                if (_tapperPreviewActive)
                {
                    _tapperPreviewActive = false;
                    _engine.LyricTapper.MarkPreviewActive(false);
                }
                _tapperFormalBackup = null;
                _tapperTrackKey = nextKey;
            }

            if (!_engine.LyricTapper.Running) return;
            _engine.LyricTapper.PushTrack(
                _now,
                _engine.Music.Playing,
                _engine.Music.PositionMs,
                _engine.Music.DurationMs,
                _engine.Music.SpeedRatio);

            if (switched)
            {
                SyncLyricTapperEnvelope();
                if (_now != null) FetchTapperDraft(Str(_now, "source"), Str(_now, "id"));
            }
        }

        private void SyncLyricTapperFormalLyric()
        {
            if (_tapperPreviewApplying) return;
            Dictionary<string, object> formal = _panelLyric ?? _engine.LyricDoc ?? Engine.EmptyLyric();
            _tapperFormalBackup = formal;
            if (_engine != null && _engine.LyricTapper != null && _engine.LyricTapper.Running)
            {
                _engine.LyricTapper.PushFormalLyric(CurrentTrackKeyForTapper(), formal);
            }
        }

        private void SyncLyricTapperEnvelope()
        {
            if (_engine == null || _engine.LyricTapper == null || !_engine.LyricTapper.Running) return;
            if (_engine.Audio == null) return;
            _engine.LyricTapper.PushEnvelope(_engine.Audio.BuildEnvelopePayload(900));
        }

        private void ApplyTapperPreviewDoc(Dictionary<string, object> doc)
        {
            if (_engine == null || doc == null) return;
            if (!_tapperPreviewActive)
            {
                _tapperFormalBackup = _panelLyric ?? _engine.LyricDoc ?? Engine.EmptyLyric();
            }
            _tapperPreviewActive = true;
            _tapperPreviewApplying = true;
            try
            {
                _engine.ApplyLyricDoc(doc);
            }
            finally
            {
                _tapperPreviewApplying = false;
            }
        }

        private void RestoreTapperPreviewDoc()
        {
            if (_engine == null) return;
            if (!_tapperPreviewActive) return;
            _tapperPreviewActive = false;
            _tapperPreviewApplying = true;
            try
            {
                _engine.ApplyLyricDoc(_tapperFormalBackup ?? Engine.EmptyLyric());
            }
            finally
            {
                _tapperPreviewApplying = false;
            }
        }

        private void FetchTapperDraft(string source, string id)
        {
            CoreSidecar core = _engine != null ? _engine.Core : null;
            if (core == null || string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id)) return;
            string reqKey = source + ":" + id;
            string path = "/v1/lyric/draft?source=" + Uri.EscapeDataString(source) + "&id=" + Uri.EscapeDataString(id);
            core.GetJson(path, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (_engine == null || _engine.LyricTapper == null || !_engine.LyricTapper.Running) return;
                    if (error != null || json == null) return;
                    object rawDraft;
                    Dictionary<string, object> draft = json.TryGetValue("draft", out rawDraft)
                        ? rawDraft as Dictionary<string, object> : null;
                    long updatedAt = 0;
                    object rawTs;
                    if (json.TryGetValue("updatedAt", out rawTs) && rawTs != null)
                    {
                        try { updatedAt = Convert.ToInt64(rawTs); }
                        catch (Exception) { updatedAt = 0; }
                    }
                    _engine.LyricTapper.PushDraft(reqKey, draft, updatedAt);
                });
            });
        }

        private void SaveTapperManual(Dictionary<string, object> msg)
        {
            if (!LyricManualIoEnabled())
            {
                PushTapperResult("saveManual", false, "歌词导入导出已关闭（lyric_manual_io=0）", null);
                return;
            }
            CoreSidecar core = _engine != null ? _engine.Core : null;
            if (core == null)
            {
                PushTapperResult("saveManual", false, "边车（node）未就绪", null);
                return;
            }
            string source = Str(msg, "source") ?? Str(_now, "source") ?? "";
            string id = Str(msg, "id") ?? Str(_now, "id") ?? "";
            string title = Str(msg, "title") ?? Str(_now, "name") ?? id;
            object rawDoc;
            Dictionary<string, object> doc = (msg != null && msg.TryGetValue("doc", out rawDoc))
                ? rawDoc as Dictionary<string, object> : null;

            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id) || doc == null)
            {
                PushTapperResult("saveManual", false, "缺少曲目信息或歌词文档", null);
                return;
            }

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["source"] = source;
            body["id"] = id;
            body["title"] = title;
            body["doc"] = doc;
            body["format"] = "yrc";
            body["clearDraft"] = true;

            core.PostJson("/v1/lyric/manual", body, 15000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null || json == null)
                    {
                        Log.Write("tapper: saveManual failed: " + (error ?? "empty response"));
                        PushTapperResult("saveManual", false, error ?? "保存失败", null);
                        Toast("保存手工逐字歌词失败：" + (error ?? "格式校验未通过"), "warn");
                        return;
                    }
                    object rawSaved;
                    Dictionary<string, object> savedDoc = json.TryGetValue("doc", out rawSaved)
                        ? rawSaved as Dictionary<string, object> : doc;
                    int lines = Int(json, "lines");
                    if (_engine.LyricTapper != null)
                    {
                        _engine.LyricTapper.ClearDirtyDraftMirror();
                        _engine.LyricTapper.MarkPreviewActive(false);
                    }
                    if (TrackIfCurrent(source, id) != null)
                    {
                        _lyricQs = null;
                        _panelLyric = savedDoc;
                        _tapperFormalBackup = savedDoc;
                        _tapperPreviewActive = false;
                        _tapperPreviewApplying = true;
                        try { _engine.ApplyLyricDoc(savedDoc); }
                        finally { _tapperPreviewApplying = false; }
                        SendLyricDoc();
                        SendState();
                    }
                    Dictionary<string, object> extra = new Dictionary<string, object>();
                    extra["lines"] = lines;
                    extra["doc"] = savedDoc;
                    extra["message"] = "已保存并应用（" + lines + " 行，永久优先）";
                    if (_engine.LyricTapper != null) _engine.LyricTapper.PushResult("saveManual", true, extra);
                    Toast("已保存手工逐字歌词（" + lines + " 行），永久优先", "info");
                });
            });
        }

        private void SaveTapperDraft(Dictionary<string, object> msg, bool silent)
        {
            if (!LyricManualIoEnabled() || msg == null) return;
            CoreSidecar core = _engine != null ? _engine.Core : null;
            if (core == null)
            {
                if (!silent) PushTapperResult("saveDraft", false, "边车（node）未就绪", null);
                return;
            }
            string source = Str(msg, "source") ?? Str(_now, "source") ?? "";
            string id = Str(msg, "id") ?? Str(_now, "id") ?? "";
            string title = Str(msg, "title") ?? Str(_now, "name") ?? id;
            object rawDraft;
            Dictionary<string, object> draft = msg.TryGetValue("draft", out rawDraft)
                ? rawDraft as Dictionary<string, object> : null;
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id) || draft == null)
            {
                if (!silent) PushTapperResult("saveDraft", false, "缺少草稿内容", null);
                return;
            }

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["source"] = source;
            body["id"] = id;
            body["title"] = title;
            body["draft"] = draft;

            core.PostJson("/v1/lyric/draft", body, 15000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null || json == null)
                    {
                        Log.Write("tapper: saveDraft failed: " + (error ?? "empty"));
                        if (!silent) PushTapperResult("saveDraft", false, error ?? "草稿保存失败", null);
                        return;
                    }
                    if (_engine.LyricTapper != null) _engine.LyricTapper.ClearDirtyDraftMirror();
                    if (!silent)
                    {
                        Dictionary<string, object> extra = new Dictionary<string, object>();
                        object ts;
                        if (json.TryGetValue("updatedAt", out ts)) extra["updatedAt"] = ts;
                        extra["message"] = "草稿已暂存";
                        if (_engine.LyricTapper != null) _engine.LyricTapper.PushResult("saveDraft", true, extra);
                    }
                });
            });
        }

        private void DeleteTapperDraft(string source, string id)
        {
            if (!LyricManualIoEnabled()) return;
            CoreSidecar core = _engine != null ? _engine.Core : null;
            if (core == null || string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id)) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["source"] = source;
            body["id"] = id;
            core.PostJson("/v1/lyric/draft/delete", body, 10000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (_engine.LyricTapper != null)
                    {
                        _engine.LyricTapper.ClearDirtyDraftMirror();
                        _engine.LyricTapper.PushResult("deleteDraft", error == null, null);
                    }
                });
            });
        }

        private void ResetTapperManual(string source, string id)
        {
            if (!LyricManualIoEnabled())
            {
                PushTapperResult("resetManual", false, "歌词导入导出已关闭（lyric_manual_io=0）", null);
                return;
            }
            CoreSidecar core = _engine != null ? _engine.Core : null;
            string s = !string.IsNullOrEmpty(source) ? source : (Str(_now, "source") ?? "");
            string tid = !string.IsNullOrEmpty(id) ? id : (Str(_now, "id") ?? "");
            if (core == null || string.IsNullOrEmpty(s) || string.IsNullOrEmpty(tid)) return;

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["source"] = s;
            body["id"] = tid;
            core.PostJson("/v1/lyric/manual/reset", body, 15000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null)
                    {
                        PushTapperResult("resetManual", false, error, null);
                        Toast("恢复自动歌词失败：" + error, "warn");
                        return;
                    }
                    _tapperPreviewActive = false;
                    if (_engine.LyricTapper != null)
                    {
                        _engine.LyricTapper.MarkPreviewActive(false);
                        _engine.LyricTapper.ClearDirtyDraftMirror();
                    }
                    if (TrackIfCurrent(s, tid) != null)
                    {
                        _lyricQs = null;
                        SendState();
                        ResolveLyrics(s, tid);
                    }
                    PushTapperResult("resetManual", true, "已恢复自动歌词", null);
                    Toast("已恢复自动歌词", "info");
                });
            });
        }

        private void ExportTapperLyric(string rawFormat, Dictionary<string, object> editingDoc)
        {
            if (!LyricManualIoEnabled())
            {
                PushTapperResult("export", false, "歌词导入导出已关闭（lyric_manual_io=0）", null);
                Toast("歌词导入导出已关闭（lyric_manual_io=0）", "warn");
                return;
            }
            CoreSidecar core = _engine != null ? _engine.Core : null;
            if (core == null)
            {
                PushTapperResult("export", false, "边车（node）未就绪", null);
                return;
            }
            string format = NormalizeExportFormat(rawFormat);
            if (format == null)
            {
                PushTapperResult("export", false, "不支持的导出格式", null);
                return;
            }
            Dictionary<string, object> track = _now;
            Dictionary<string, object> doc = (editingDoc != null && HasLyricLines(editingDoc))
                ? editingDoc
                : (_panelLyric ?? _engine.LyricDoc);
            if (doc == null || !HasLyricLines(doc))
            {
                PushTapperResult("export", false, "当前没有可导出的歌词", null);
                return;
            }

            Dictionary<string, object> meta = new Dictionary<string, object>();
            if (track != null)
            {
                meta["name"] = Str(track, "name") ?? "";
                meta["singer"] = Str(track, "singer") ?? "";
                meta["album"] = Str(track, "album") ?? "";
            }
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["source"] = track == null ? "" : (Str(track, "source") ?? "");
            body["id"] = track == null ? "" : (Str(track, "id") ?? "");
            body["format"] = format;
            body["meta"] = meta;
            body["doc"] = doc;

            string suggested = DefaultExportFileName(track);
            core.PostJson("/v1/lyric/export", body, 15000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null || json == null)
                    {
                        PushTapperResult("export", false, error ?? "导出失败", null);
                        Toast("导出歌词失败：" + (error ?? "边车没有应答"), "warn");
                        return;
                    }
                    string content = Str(json, "content");
                    if (string.IsNullOrEmpty(content))
                    {
                        PushTapperResult("export", false, "导出内容为空", null);
                        return;
                    }
                    SaveExportedLyricFile(format, suggested, content);
                    PushTapperResult("export", true, "已弹出保存对话框", null);
                });
            });
        }

        private void ImportTapperTextFile()
        {
            try
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "导入歌词或纯文本（.txt / .lrc / .yrc / .krc / .vtt / .json）";
                    dialog.Filter = "歌词与文本 (*.txt;*.lrc;*.yrc;*.krc;*.vtt;*.json)|*.txt;*.lrc;*.yrc;*.krc;*.vtt;*.json|所有文件 (*.*)|*.*";
                    string initialDir = InitialLyricDir("lyric_import_dir");
                    if (!string.IsNullOrEmpty(initialDir)) dialog.InitialDirectory = initialDir;
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;

                    string picked = dialog.FileName;
                    FileInfo info = new FileInfo(picked);
                    if (info.Length > 2 * 1024 * 1024)
                    {
                        PushTapperResult("importTextFile", false, "文件超过 2 MB", null);
                        return;
                    }
                    byte[] bytes = File.ReadAllBytes(picked);
                    string content = LocalLyrics.DecodeTextBytes(bytes);
                    RememberLyricDir("lyric_import_dir", Path.GetDirectoryName(picked));
                    string hint = LocalLyrics.FormatHintFromPath(picked) ?? "";
                    if (_engine.LyricTapper != null)
                    {
                        _engine.LyricTapper.PushImportedText(Path.GetFileName(picked), hint, content);
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Write("tapper: import text failed: " + ex.Message);
                PushTapperResult("importTextFile", false, ex.Message, null);
            }
        }

        private void PushTapperResult(string action, bool ok, string message, Dictionary<string, object> extra)
        {
            if (_engine == null || _engine.LyricTapper == null || !_engine.LyricTapper.Running) return;
            Dictionary<string, object> d = extra != null
                ? new Dictionary<string, object>(extra)
                : new Dictionary<string, object>();
            if (!string.IsNullOrEmpty(message)) d["message"] = message;
            _engine.LyricTapper.PushResult(action, ok, d);
        }
    }
}
