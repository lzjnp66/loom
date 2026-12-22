using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// Pure policy helpers for the interactive Lyric Tapper tool window.
    /// Zero WPF window dependency so --tapper-selftest runs cleanly without UI.
    /// </summary>
    internal static class LyricTapperPolicy
    {
        public const int DefaultWidth = 960;
        public const int DefaultHeight = 620;
        public const int MinWidth = 720;
        public const int MinHeight = 480;
        public const int DefaultLatencyMs = -60;
        public const int MinLatencyMs = -250;
        public const int MaxLatencyMs = 150;
        public const double MinSpeed = 0.5;
        public const double MaxSpeed = 1.25;

        public static int ClampLatencyMs(int value)
        {
            if (value < MinLatencyMs) return MinLatencyMs;
            if (value > MaxLatencyMs) return MaxLatencyMs;
            return value;
        }

        public static double ClampSpeedRatio(double ratio)
        {
            if (double.IsNaN(ratio) || double.IsInfinity(ratio)) return 1.0;
            if (ratio < MinSpeed) return MinSpeed;
            if (ratio > MaxSpeed) return MaxSpeed;
            return ratio;
        }

        public static string NormalizeTapMode(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "split") return "split";
            return "hold";
        }

        public static Rect ClampBounds(double left, double top, double width, double height, Rect workArea)
        {
            double maxW = workArea.Width > MinWidth ? workArea.Width : MinWidth;
            double maxH = workArea.Height > MinHeight ? workArea.Height : MinHeight;

            double w = double.IsNaN(width) || double.IsInfinity(width) ? DefaultWidth : width;
            double h = double.IsNaN(height) || double.IsInfinity(height) ? DefaultHeight : height;
            if (w < MinWidth) w = MinWidth;
            if (h < MinHeight) h = MinHeight;
            if (w > maxW) w = maxW;
            if (h > maxH) h = maxH;

            double minX = workArea.Left;
            double minY = workArea.Top;
            double maxX = Math.Max(minX, workArea.Right - w);
            double maxY = Math.Max(minY, workArea.Bottom - h);

            double x = left;
            double y = top;
            if (double.IsNaN(x) || double.IsInfinity(x))
                x = workArea.Left + (workArea.Width - w) * 0.5;
            if (double.IsNaN(y) || double.IsInfinity(y))
                y = workArea.Top + (workArea.Height - h) * 0.5;

            if (x < minX) x = minX;
            if (x > maxX) x = maxX;
            if (y < minY) y = minY;
            if (y > maxY) y = maxY;

            return new Rect(Math.Round(x), Math.Round(y), Math.Round(w), Math.Round(h));
        }
    }

    /// <summary>
    /// Host lifecycle controller for widgets/lyric-tapper/ (kind: "tool").
    /// Zero memory/window/WebView2 overhead when closed.
    /// </summary>
    internal sealed class LyricTapperHost : IDisposable
    {
        private readonly Dispatcher _dispatcher;
        private readonly Settings _config;
        private readonly string _widgetsDir;
        private LyricTapperWindow _window;
        private bool _previewActive;
        private bool _motion = true;
        private string _accentHex = "#5CE1E6";
        private bool _disposed;

        public Action<int> SetTempClockHz;
        public Action ClearTempClockHz;
        public Action ResetSpeed;

        public event Action Changed;
        public event Action<string, string> Notice;
        public event Action Opened;
        public event Action Closed;
        public event Action RequestPlayPause;
        public event Action RequestPlay;
        public event Action RequestPause;
        public event Action<double> RequestSeek;
        public event Action<double> RequestSetSpeed;
        public event Action RequestPrev;
        public event Action RequestNext;
        public event Action<Dictionary<string, object>> RequestPreviewDoc;
        public event Action RequestRestorePreview;
        public event Action<Dictionary<string, object>> RequestSaveManual;
        public event Action<Dictionary<string, object>> RequestSaveDraft;
        public event Action<Dictionary<string, object>> RequestDirtyDraftFlush;
        public event Action<string, string> RequestDeleteDraft;
        public event Action<string, string> RequestResetManual;
        public event Action<string, Dictionary<string, object>> RequestExport;
        public event Action RequestImportTextFile;

        public LyricTapperHost(Dispatcher dispatcher, Settings config, string widgetsDir)
        {
            _dispatcher = dispatcher;
            _config = config;
            _widgetsDir = widgetsDir ?? "";
        }

        public bool Enabled
        {
            get { return _config == null || _config.GetBool("lyric_tapper_enabled", true); }
        }

        public bool Running
        {
            get { return _window != null && !_disposed; }
        }

        public int LatencyMs
        {
            get
            {
                if (_config == null) return LyricTapperPolicy.DefaultLatencyMs;
                return LyricTapperPolicy.ClampLatencyMs(_config.GetInt("lyric_tapper_latency_ms", LyricTapperPolicy.DefaultLatencyMs));
            }
        }

        public string TapMode
        {
            get
            {
                if (_config == null) return "hold";
                return LyricTapperPolicy.NormalizeTapMode(_config.Get("lyric_tapper_tap_mode", "hold"));
            }
        }

        public bool Topmost
        {
            get { return _config == null || _config.GetBool("lyric_tapper_topmost", true); }
        }

        public string Open(string origin)
        {
            if (_disposed) return "打歌台已释放";
            if (!Enabled)
            {
                string offMsg = "打歌台已关闭（lyric_tapper_enabled=0）";
                RaiseNotice(offMsg, "warn");
                return offMsg;
            }
            if (_window != null)
            {
                _window.BringToFront();
                return "已唤起歌词打歌台";
            }

            string entryPath = Path.Combine(Path.Combine(_widgetsDir, "lyric-tapper"), "index.html");
            if (!File.Exists(entryPath))
            {
                string missingMsg = "未找到打歌台页面文件：widgets\\lyric-tapper\\index.html";
                Log.Write("tapper: missing entry " + entryPath);
                RaiseNotice(missingMsg, "warn");
                return missingMsg;
            }

            _previewActive = false;
            _window = new LyricTapperWindow(_config, _widgetsDir, Topmost, _accentHex, _motion);
            _window.CommandReceived += OnWindowCommand;
            _window.PageReady += delegate
            {
                Action opened = Opened;
                if (opened != null) opened();
            };
            _window.ClosedByUser += delegate
            {
                Close("window-closed");
            };

            if (SetTempClockHz != null) SetTempClockHz(60);
            _window.Show();
            _window.BringToFront();
            Log.Write("tapper: opened origin=" + (origin ?? "?"));
            RaiseChanged();
            return "已打开歌词打歌台";
        }

        public string Close(string reason)
        {
            if (_window == null) return "歌词打歌台未打开";
            LyricTapperWindow win = _window;
            _window = null;

            Dictionary<string, object> dirty = null;
            try { dirty = win.TakeDirtyDraft(); }
            catch (Exception) { }
            if (dirty != null)
            {
                Action<Dictionary<string, object>> flush = RequestDirtyDraftFlush;
                if (flush != null) flush(dirty);
            }

            try { win.Dispose(); }
            catch (Exception ex) { Log.Write("tapper: window dispose failed: " + ex.Message); }

            if (ResetSpeed != null)
            {
                try { ResetSpeed(); }
                catch (Exception) { }
            }
            if (ClearTempClockHz != null)
            {
                try { ClearTempClockHz(); }
                catch (Exception) { }
            }
            if (_previewActive)
            {
                _previewActive = false;
                Action restore = RequestRestorePreview;
                if (restore != null) restore();
            }

            Log.Write("tapper: closed reason=" + (reason ?? "?"));
            Action closed = Closed;
            if (closed != null) closed();
            RaiseChanged();
            return "已关闭歌词打歌台（已恢复 1.0x 倍速）";
        }

        public string Toggle(string origin)
        {
            return Running ? Close(origin) : Open(origin);
        }

        public void MarkPreviewActive(bool active)
        {
            _previewActive = active;
        }

        public void ClearDirtyDraftMirror()
        {
            if (_window != null) _window.ClearDirtyDraft();
        }

        public Dictionary<string, object> TakeDirtyDraft()
        {
            if (_window == null) return null;
            return _window.TakeDirtyDraft();
        }

        public void SetMotion(bool on)
        {
            _motion = on;
            if (_window != null) _window.PushTheme(_accentHex, _motion);
        }

        public void SetMoodColor(string hex)
        {
            if (string.IsNullOrEmpty(hex) || hex.Length != 7 || hex[0] != '#') return;
            _accentHex = hex;
            if (_window != null) _window.PushTheme(_accentHex, _motion);
        }

        public void OnMusicTick(double positionMs, bool playing, double durationMs, double speed, Audio audio)
        {
            if (_window == null || _disposed) return;
            _window.PushTick(positionMs, playing, durationMs, speed, audio);
        }

        public void PushInitSnapshot(
            Dictionary<string, object> track,
            bool playing,
            double positionMs,
            double durationMs,
            double speed,
            Dictionary<string, object> formalDoc,
            Dictionary<string, object> envelope)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "tapperInit";
            payload["track"] = track;
            payload["playing"] = playing;
            payload["positionMs"] = Math.Round(positionMs, 1);
            payload["durationMs"] = Math.Round(durationMs, 1);
            payload["speed"] = Math.Round(LyricTapperPolicy.ClampSpeedRatio(speed), 3);
            payload["doc"] = formalDoc;
            payload["envelope"] = envelope;
            payload["prefs"] = PrefsPayload();
            payload["accent"] = _accentHex;
            payload["motion"] = _motion ? 1 : 0;
            _window.PostMessage(payload);
        }

        public void PushTrack(Dictionary<string, object> track, bool playing, double positionMs, double durationMs, double speed)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "tapperTrack";
            payload["track"] = track;
            payload["playing"] = playing;
            payload["positionMs"] = Math.Round(positionMs, 1);
            payload["durationMs"] = Math.Round(durationMs, 1);
            payload["speed"] = Math.Round(LyricTapperPolicy.ClampSpeedRatio(speed), 3);
            _window.PostMessage(payload);
        }

        public void PushFormalLyric(string trackKey, Dictionary<string, object> doc)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "tapperFormalLyric";
            payload["trackKey"] = trackKey ?? "";
            payload["doc"] = doc;
            _window.PostMessage(payload);
        }

        public void PushDraft(string trackKey, Dictionary<string, object> draft, long updatedAt)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "tapperDraft";
            payload["trackKey"] = trackKey ?? "";
            payload["draft"] = draft;
            payload["updatedAt"] = updatedAt;
            _window.PostMessage(payload);
        }

        public void PushEnvelope(Dictionary<string, object> envelope)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "tapperEnvelope";
            payload["envelope"] = envelope;
            _window.PostMessage(payload);
        }

        public void PushImportedText(string fileName, string formatHint, string content)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "tapperImportedText";
            payload["fileName"] = fileName ?? "";
            payload["formatHint"] = formatHint ?? "";
            payload["content"] = content ?? "";
            _window.PostMessage(payload);
        }

        public void PushResult(string action, bool ok, Dictionary<string, object> extra)
        {
            if (_window == null) return;
            Dictionary<string, object> payload = extra != null
                ? new Dictionary<string, object>(extra)
                : new Dictionary<string, object>();
            payload["type"] = "tapperResult";
            payload["action"] = action ?? "";
            payload["ok"] = ok;
            _window.PostMessage(payload);
        }

        public Dictionary<string, object> PrefsPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["latencyMs"] = LatencyMs;
            d["tapMode"] = TapMode;
            d["topmost"] = Topmost;
            return d;
        }

        public Dictionary<string, object> PanelPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["enabled"] = Enabled;
            d["running"] = Running;
            d["latencyMs"] = LatencyMs;
            d["tapMode"] = TapMode;
            d["topmost"] = Topmost;
            return d;
        }

        private void OnWindowCommand(string cmd, Dictionary<string, object> msg)
        {
            if (_disposed) return;
            switch (cmd)
            {
                case "close":
                    Close("ui-button");
                    break;
                case "playPause":
                    if (RequestPlayPause != null) RequestPlayPause();
                    break;
                case "play":
                    if (RequestPlay != null) RequestPlay();
                    break;
                case "pause":
                    if (RequestPause != null) RequestPause();
                    break;
                case "prev":
                    if (RequestPrev != null) RequestPrev();
                    break;
                case "next":
                    if (RequestNext != null) RequestNext();
                    break;
                case "seek":
                    if (RequestSeek != null) RequestSeek(Num(msg, "positionMs", 0));
                    break;
                case "setSpeed":
                {
                    double spd = LyricTapperPolicy.ClampSpeedRatio(Num(msg, "speed", 1.0));
                    if (RequestSetSpeed != null) RequestSetSpeed(spd);
                    break;
                }
                case "setPrefs":
                    SavePrefs(msg);
                    break;
                case "previewDoc":
                {
                    Dictionary<string, object> doc = Dict(msg, "doc");
                    if (doc != null)
                    {
                        _previewActive = true;
                        if (RequestPreviewDoc != null) RequestPreviewDoc(doc);
                    }
                    break;
                }
                case "restorePreview":
                    _previewActive = false;
                    if (RequestRestorePreview != null) RequestRestorePreview();
                    break;
                case "saveManual":
                    if (RequestSaveManual != null) RequestSaveManual(msg);
                    break;
                case "saveDraft":
                    if (RequestSaveDraft != null) RequestSaveDraft(msg);
                    break;
                case "deleteDraft":
                    if (RequestDeleteDraft != null) RequestDeleteDraft(Str(msg, "source"), Str(msg, "id"));
                    break;
                case "resetManual":
                    if (RequestResetManual != null) RequestResetManual(Str(msg, "source"), Str(msg, "id"));
                    break;
                case "export":
                {
                    string format = Str(msg, "format") ?? "yrc";
                    Dictionary<string, object> doc = Dict(msg, "doc");
                    if (RequestExport != null) RequestExport(format, doc);
                    break;
                }
                case "importTextFile":
                    if (RequestImportTextFile != null) RequestImportTextFile();
                    break;
            }
        }

        private void SavePrefs(Dictionary<string, object> msg)
        {
            if (_config == null || msg == null) return;
            bool dirty = false;
            if (msg.ContainsKey("latencyMs"))
            {
                int lat = LyricTapperPolicy.ClampLatencyMs((int)Math.Round(Num(msg, "latencyMs", LyricTapperPolicy.DefaultLatencyMs)));
                _config.Set("lyric_tapper_latency_ms", lat.ToString(CultureInfo.InvariantCulture));
                dirty = true;
            }
            if (msg.ContainsKey("tapMode"))
            {
                string mode = LyricTapperPolicy.NormalizeTapMode(Str(msg, "tapMode"));
                _config.Set("lyric_tapper_tap_mode", mode);
                dirty = true;
            }
            if (msg.ContainsKey("topmost"))
            {
                bool tm = Bool(msg, "topmost", true);
                _config.Set("lyric_tapper_topmost", tm);
                if (_window != null) _window.Topmost = tm;
                dirty = true;
            }
            if (dirty)
            {
                try { _config.Save(); }
                catch (Exception ex) { Log.Write("tapper: save prefs failed: " + ex.Message); }
                RaiseChanged();
            }
        }

        private void RaiseChanged()
        {
            Action handler = Changed;
            if (handler != null) handler();
        }

        private void RaiseNotice(string text, string level)
        {
            Action<string, string> handler = Notice;
            if (handler != null) handler(text, level);
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            Close("dispose");
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        private static double Num(Dictionary<string, object> d, string key, double fallback)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback;
            try
            {
                double n = Convert.ToDouble(v, CultureInfo.InvariantCulture);
                return double.IsNaN(n) || double.IsInfinity(n) ? fallback : n;
            }
            catch (Exception) { return fallback; }
        }

        private static bool Bool(Dictionary<string, object> d, string key, bool fallback)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback;
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
            if (s == "1" || s == "true" || s == "yes") return true;
            if (s == "0" || s == "false" || s == "no") return false;
            return fallback;
        }

        private static Dictionary<string, object> Dict(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v)) return null;
            return v as Dictionary<string, object>;
        }
    }

    internal static class LyricTapperSelfTest
    {
        public static int Run()
        {
            List<string> failures = new List<string>();
            if (LyricTapperPolicy.ClampLatencyMs(-500) != LyricTapperPolicy.MinLatencyMs)
                failures.Add("ClampLatencyMs lower bound mismatch");
            if (LyricTapperPolicy.ClampLatencyMs(500) != LyricTapperPolicy.MaxLatencyMs)
                failures.Add("ClampLatencyMs upper bound mismatch");
            if (LyricTapperPolicy.ClampLatencyMs(-60) != -60)
                failures.Add("ClampLatencyMs default mismatch");
            if (Math.Abs(LyricTapperPolicy.ClampSpeedRatio(0.1) - LyricTapperPolicy.MinSpeed) > 0.001)
                failures.Add("ClampSpeedRatio lower bound mismatch");
            if (Math.Abs(LyricTapperPolicy.ClampSpeedRatio(2.5) - LyricTapperPolicy.MaxSpeed) > 0.001)
                failures.Add("ClampSpeedRatio upper bound mismatch");
            if (Math.Abs(LyricTapperPolicy.ClampSpeedRatio(double.NaN) - 1.0) > 0.001)
                failures.Add("ClampSpeedRatio NaN fallback mismatch");
            if (LyricTapperPolicy.NormalizeTapMode("SPLIT") != "split")
                failures.Add("NormalizeTapMode split mismatch");
            if (LyricTapperPolicy.NormalizeTapMode("unknown") != "hold")
                failures.Add("NormalizeTapMode fallback mismatch");

            Rect wa = new Rect(0, 0, 1280, 720);
            Rect clamped = LyricTapperPolicy.ClampBounds(-100, -50, 400, 300, wa);
            if (clamped.Left < 0 || clamped.Top < 0 || clamped.Width < LyricTapperPolicy.MinWidth || clamped.Height < LyricTapperPolicy.MinHeight)
                failures.Add("ClampBounds failed to enforce min/workArea");

            Rect clampedBig = LyricTapperPolicy.ClampBounds(1000, 600, 1500, 1000, wa);
            if (clampedBig.Width > wa.Width || clampedBig.Height > wa.Height || clampedBig.Right > wa.Right || clampedBig.Bottom > wa.Bottom)
                failures.Add("ClampBounds failed to fit oversized window inside workArea");

            if (DesktopWidgetPolicy.NormalizeKind("tool") != "tool")
                failures.Add("DesktopWidgetPolicy.NormalizeKind(tool) failed");

            string widgetsDir = DesktopWidgetStore.DefaultWidgetsDir();
            List<WidgetManifest> found = DesktopWidgetStore.Discover(widgetsDir);
            WidgetManifest tapper = null;
            for (int i = 0; i < found.Count; i++)
            {
                if (string.Equals(found[i].Id, "lyric-tapper", StringComparison.OrdinalIgnoreCase))
                {
                    tapper = found[i];
                    break;
                }
            }
            if (tapper == null)
                failures.Add("Manifest lyric-tapper not discovered under " + widgetsDir);
            else
            {
                if (!string.Equals(tapper.Kind, "tool", StringComparison.OrdinalIgnoreCase))
                    failures.Add("lyric-tapper kind expected 'tool', got '" + tapper.Kind + "'");
                if (!tapper.Capabilities.Contains("lyricedit"))
                    failures.Add("lyric-tapper missing capability 'lyricedit'");
                if (string.IsNullOrEmpty(tapper.EntryFullPath) || !File.Exists(tapper.EntryFullPath))
                    failures.Add("lyric-tapper entry file missing: " + tapper.EntryFullPath);
            }

            if (failures.Count > 0)
            {
                for (int i = 0; i < failures.Count; i++)
                {
                    Console.WriteLine("FAIL: " + failures[i]);
                    Log.Write("tapper-selftest FAIL: " + failures[i]);
                }
                return 1;
            }
            Console.WriteLine("PASS: lyric-tapper selftest");
            Log.Write("tapper-selftest PASS");
            return 0;
        }
    }
}
