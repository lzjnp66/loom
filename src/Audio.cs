using System;
using System.Collections.Generic;
using System.Globalization;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// M22 C2: the kernel half of the audio-reactive clock. Asks the sidecar to analyse the
    /// track that is playing (POST /v1/audio/analyse with fps = Engine.ClockHz), polls the
    /// result (GET /v1/audio/analysis), caches the frame bytes, and hands per-clock fields to
    /// whoever posts a penguin-clock / musicTick. Contract: docs/M25-plan.md §4.4, v1 §5.5.
    ///
    /// Index rule (the one that matters): FrameAt computes floor(positionMs / 1000 * fps)
    /// with the CACHED ROW's OWN fps - never the current ClockHz. A clock_hz change asks for
    /// a re-analysis (the sidecar invalidates a cache row whose fps differs), but until the
    /// new bytes arrive the old row keeps serving frames at its own rate, so seek/pause stay
    /// aligned through the transition. Position is the only truth: seek is just a new index,
    /// pause keeps returning the same one (the page decides whether to freeze).
    ///
    /// Degradation chain (v1 §5.7, every step logs): analysis ready -> beat only -> M21
    /// word-timing beat layer -> static. No ffmpeg is not an error. audio_reactive=0 keeps
    /// the clock flowing with audioPending:true (the page falls back to word timing);
    /// --no-audio is the hard off: no request, no audio fields at all, beat layer off too -
    /// the clock gate falls back to exactly the pre-M22 "lyrics only" behaviour.
    ///
    /// Threading: every field below is touched on the WPF dispatcher only. Sidecar answers
    /// arrive on pool threads (CoreSidecar.GetJson/PostJson) and are marshalled back with
    /// BeginInvoke; _generation drops answers that belong to a previous track/request.
    /// The 500 ms request/poll timer is a DispatcherTimer on purpose: 2 Hz sits exactly on
    /// the Win11 24H2 WM_TIMER grid (H24) - only the clock itself needs the high-res timer.
    /// </summary>
    /// <summary>
    /// M23: the sidecar's per-track style decision, shipped in GET /v1/audio/analysis as
    /// the optional autoStyle object (core/autostyle.mjs computes it from the cached frames).
    /// Null = analysis not ready, auto_style=0, or an old sidecar - the kernel then keeps
    /// the plain default logic (exactly pre-M23).
    /// </summary>
    internal sealed class AudioStyle
    {
        public int Bpm;
        public double Energy;        // mean envelope byte 0..255
        public double Brightness;    // top-3-band share 0..1 (v1 §6.6)
        public string Tier = "";     // calm / steady / lively
        public double Intensity = 1.0;
        public string Reason = "";   // the actual values + the rule that fired (for the log)
    }

    internal sealed class Audio : IDisposable
    {
        private const int PollMs = 500;
        private const int RetrySeconds = 30;   // covers a cold sidecar start (2-5 s) with margin

        private readonly Dispatcher _dispatcher;
        private readonly Func<int> _clockHz;
        private readonly bool _enabled;        // ini audio_reactive (default on)
        private readonly bool _hardOff;        // --no-audio: analysis AND beat layer off
        private readonly DispatcherTimer _pump;

        private CoreSidecar _core;
        private string _key = "";
        private string _url;
        private double _durationMs;
        private bool _wanted;                  // a track is waiting for / holding analysis
        private bool _posted;                  // the analyse POST for this generation was sent
        private bool _inFlight;                // one HTTP answer at a time
        private bool _terminal;                // ready / failed / unavailable: stop polling
        private int _generation;
        private DateTime _since = DateTime.MinValue;
        private string _status = "idle";

        // The cached row. _fps is the row's own analysis rate, NOT Engine.ClockHz.
        private byte[] _frames;                // frameCount * 10: [8 bands, energy, beat]
        private int _fps;
        private int _frameCount;
        private int _bpm;
        private AudioStyle _style;         // M23: null until the sidecar ships a decision
        private bool _styleApplied;        // M23: the kernel applied it (bound/title keep it false)

        /// <summary>M23: fired on the dispatcher when a ready answer lands (v1 §5.5 asked
        /// for a Ready event). MainWindow listens to re-evaluate the default-tier style.</summary>
        public event Action AnalysisReady;

        public Audio(Dispatcher dispatcher, Settings config, Options options, Func<int> clockHz)
        {
            _dispatcher = dispatcher;
            _clockHz = clockHz;
            _hardOff = options.NoAudio;
            _enabled = !_hardOff && config.GetBool("audio_reactive", true);
            if (_hardOff) Log.Write("audio: off (--no-audio), analysis and beat layer disabled");
            else if (!_enabled) Log.Write("audio: off (audio_reactive=0), beat layer only");

            _pump = new DispatcherTimer(DispatcherPriority.Background, dispatcher);
            _pump.Interval = TimeSpan.FromMilliseconds(PollMs);
            _pump.Tick += delegate { Pump(); };
        }

        /// <summary>True when an audio subscription may open the clock gate. --no-audio keeps
        /// the pre-M22 gate (lyrics only); audio_reactive=0 still clocks (audioPending:true).</summary>
        public bool WantsClock { get { return !_hardOff; } }

        public bool Ready { get { return _frames != null; } }
        /// <summary>The cached row's fps (0 until the first analysis lands).</summary>
        public int Fps { get { return _fps; } }
        public string Status { get { return _status; } }
        public string TrackKey { get { return _key; } }
        /// <summary>M23: the style decision for the cached track, or null (not ready / off).</summary>
        public AudioStyle Style { get { return _style; } }

        /// <summary>M23: the kernel verdict on the sidecar suggestion. TryAutoStyle flips this:
        /// true when a default/builtin track actually got the style, false for bound/title (D11).
        /// AddFields only ships styleIntensity while the verdict stands, so a protected track
        /// never sees its pulses scaled by a style it did not get.</summary>
        public void SetStyleApplied(bool applied) { _styleApplied = applied; }

        /// <summary>The sidecar came up (or is switched off). Called once by Engine.Start.</summary>
        public void Attach(CoreSidecar core)
        {
            _core = core;
            if (core == null)
            {
                if (_enabled) Log.Write("audio: no node, beat layer only");
                return;
            }
            if (_wanted && !_terminal) _pump.Start();
        }

        /// <summary>
        /// v1 §5.5: a new track clears the old frames and asks for analysis at the CURRENT
        /// ClockHz. durationMs may be 0 (a local file the player has not opened yet) - the
        /// request then waits for NoteDuration instead of being refused as a live stream.
        /// </summary>
        public void Request(string trackKey, string url, double durationMs)
        {
            if (string.IsNullOrEmpty(trackKey) || string.IsNullOrEmpty(url)) return;
            if (!_enabled) return;   // the constructor log already said why
            if (trackKey == _key && _wanted && _posted && !_terminal) return;   // already on it

            _generation++;
            _key = trackKey;
            _url = url;
            _durationMs = durationMs;
            _wanted = true;
            _posted = false;
            _inFlight = false;
            _terminal = false;
            _status = "idle";
            _frames = null;          // 换歌清空旧帧 (v1 §5.5)
            _fps = 0;
            _frameCount = 0;
            _bpm = 0;
            _style = null;         // M23: a new track never inherits the old style
            _styleApplied = false;
            _since = DateTime.UtcNow;
            Log.Write("audio: request " + trackKey + " ("
                      + (durationMs / 1000.0).ToString("0.0", CultureInfo.InvariantCulture)
                      + "s, fps " + _clockHz() + ")");
            if (_core != null)
            {
                if (_core.LazyStandby) _core.EnsureStarted("audio");
                _pump.Start();
            }
        }

        /// <summary>Feeds the player's duration into a request that was made before the file
        /// opened (the --music path). Cheap enough to call from every clock tick.</summary>
        public void NoteDuration(double durationMs)
        {
            if (!_wanted || _posted || _durationMs > 0 || !(durationMs > 0)) return;
            _durationMs = durationMs;
        }

        /// <summary>
        /// M22 decision (the §4.4 contract allows either): a clock_hz change re-requests the
        /// current track at the new fps - the sidecar invalidates the mismatched cache row.
        /// The old frames keep serving at their OWN fps until the new row lands.
        /// </summary>
        public void SetClockHz(int hz)
        {
            if (!_wanted || !_enabled) return;
            if (_terminal && !Ready) return;   // failed/unavailable: a new rate fixes nothing
            Log.Write("audio: clock_hz -> " + hz + ", re-requesting " + _key);
            _generation++;
            _posted = false;
            _inFlight = false;
            _terminal = false;
            _status = Ready ? "ready" : "idle";
            _since = DateTime.UtcNow;
            if (_core != null) _pump.Start();
        }

        /// <summary>
        /// The frame index for a playback position, computed with the cached row's own fps.
        /// -1 when nothing is cached. Past the analysed span (audio_analyse_limit) the last
        /// frame keeps serving (v1 §5.3); the beat layer covers the rest on the page.
        /// </summary>
        public int FrameAt(double positionMs)
        {
            if (_frames == null || _fps <= 0 || _frameCount <= 0) return -1;
            double index = Math.Floor(positionMs / 1000.0 * _fps);
            if (index < 0) index = 0;
            if (index >= _frameCount) index = _frameCount - 1;
            return (int)index;
        }

        /// <summary>
        /// The optional penguin-clock / musicTick fields (M25-plan §4.3, additive only).
        /// Ready: bands/energy/beat/audioIndex. Otherwise audioPending:true so the page runs
        /// the M21 word-timing beat layer. --no-audio adds NOTHING (beat layer off too).
        /// Both PostClock call sites and the panel tick use this one method: the desktop
        /// layer and the panel can never disagree about which frame a position means.
        /// </summary>
        public void AddFields(Dictionary<string, object> message, double positionMs)
        {
            if (_hardOff) return;
            int index = FrameAt(positionMs);
            if (index < 0)
            {
                message["audioPending"] = true;
                return;
            }
            int offset = index * 10;
            int[] bands = new int[8];
            for (int i = 0; i < 8; i++) bands[i] = _frames[offset + i];
            message["bands"] = bands;
            message["energy"] = (int)_frames[offset + 8];
            message["beat"] = (int)_frames[offset + 9];
            message["audioIndex"] = index;
            // M23 (additive, old renderers ignore it): the per-track style intensity.
            // Only when the kernel applied the decision - bound/title / auto_style=0 / not ready = no field.
            if (_style != null && _styleApplied) message["styleIntensity"] = _style.Intensity;
        }

        public bool TryGetBars(double positionMs, double[] outBars4)
        {
            if (outBars4 == null || outBars4.Length < 4 || _hardOff) return false;
            int index = FrameAt(positionMs);
            if (index < 0 || _frames == null) return false;
            int offset = index * 10;
            if (offset + 9 >= _frames.Length) return false;
            for (int i = 0; i < 4; i++)
            {
                double avg = (_frames[offset + i * 2] + _frames[offset + i * 2 + 1]) * 0.5 / 255.0;
                if (avg < 0.0) avg = 0.0;
                if (avg > 1.0) avg = 1.0;
                outBars4[i] = avg;
            }
            return true;
        }

        /// <summary>
        /// Exports a downsampled waveform envelope directly from the cached M22 frames (zero extra decode)
        /// for the lyric-tapper timeline: full-band energy, vocal core mid-band (bands[2..5]), and beat timestamps.
        /// </summary>
        public Dictionary<string, object> BuildEnvelopePayload(int maxPoints)
        {
            if (maxPoints < 64) maxPoints = 64;
            if (maxPoints > 2400) maxPoints = 2400;

            Dictionary<string, object> payload = new Dictionary<string, object>();
            if (_frames == null || _fps <= 0 || _frameCount <= 0)
            {
                payload["ready"] = false;
                payload["status"] = _status ?? "idle";
                payload["trackKey"] = _key ?? "";
                return payload;
            }

            int step = Math.Max(1, (int)Math.Ceiling((double)_frameCount / maxPoints));
            List<int> energyList = new List<int>((_frameCount / step) + 2);
            List<int> vocalList = new List<int>((_frameCount / step) + 2);
            List<double> beatsList = new List<double>();

            for (int i = 0; i < _frameCount; i += step)
            {
                int end = i + step;
                if (end > _frameCount) end = _frameCount;
                int maxEnergy = 0;
                int maxVocal = 0;
                for (int j = i; j < end; j++)
                {
                    int off = j * 10;
                    if (off + 9 >= _frames.Length) break;
                    int e = _frames[off + 8];
                    int v = (_frames[off + 2] + _frames[off + 3] + _frames[off + 4] + _frames[off + 5]) / 4;
                    if (e > maxEnergy) maxEnergy = e;
                    if (v > maxVocal) maxVocal = v;
                }
                energyList.Add(maxEnergy);
                vocalList.Add(maxVocal);
            }

            for (int i = 0; i < _frameCount; i++)
            {
                int off = i * 10;
                if (off + 9 >= _frames.Length) break;
                if (_frames[off + 9] != 0)
                {
                    beatsList.Add(Math.Round(i * 1000.0 / _fps, 1));
                }
            }

            double effFps = (double)_fps / step;
            double durMs = _durationMs > 0 ? Math.Round(_durationMs, 1) : Math.Round(_frameCount * 1000.0 / _fps, 1);

            payload["ready"] = true;
            payload["status"] = _status ?? "ready";
            payload["trackKey"] = _key ?? "";
            payload["fps"] = _fps;
            payload["effectiveFps"] = Math.Round(effFps, 3);
            payload["durationMs"] = durMs;
            payload["bpm"] = _bpm;
            payload["frameCount"] = _frameCount;
            payload["energy"] = energyList.ToArray();
            payload["vocal"] = vocalList.ToArray();
            payload["beatsMs"] = beatsList.ToArray();
            return payload;
        }

        // ---------------------------------------------------------------- request/poll loop

        private void Pump()
        {
            if (!_wanted || _terminal) { _pump.Stop(); return; }
            if (_core == null || _inFlight || _durationMs <= 0) return;

            int generation = _generation;
            _inFlight = true;
            if (!_posted)
            {
                Dictionary<string, object> body = new Dictionary<string, object>();
                body["trackKey"] = _key;
                body["url"] = _url;
                body["durationMs"] = Math.Round(_durationMs);
                body["fps"] = _clockHz();          // §4.4: fps = the kernel's ClockHz right now
                _core.PostJson("/v1/audio/analyse", body, 10000,
                    delegate(Dictionary<string, object> json, string error)
                    {
                        _dispatcher.BeginInvoke((Action)delegate { OnPosted(generation, json, error); });
                    });
                return;
            }
            _core.GetJson("/v1/audio/analysis?track=" + Uri.EscapeDataString(_key),
                delegate(Dictionary<string, object> json, string error)
                {
                    _dispatcher.BeginInvoke((Action)delegate { OnAnalysis(generation, json, error); });
                });
        }

        private void OnPosted(int generation, Dictionary<string, object> json, string error)
        {
            if (generation != _generation) return;
            _inFlight = false;
            if (error != null) { RetryOrFail(error); return; }

            object raw;
            bool ok = json.TryGetValue("ok", out raw) && raw is bool && (bool)raw;
            if (!ok)
            {
                string why = Str(json, "error") ?? "边车拒绝了分析";
                if (why == "ffmpeg 不在")
                {
                    _status = "unavailable";
                    _terminal = true;
                    Log.Write("audio: no ffmpeg, beat layer only");
                    _pump.Stop();
                    return;
                }
                Fail(why);
                return;
            }
            _posted = true;
            string status = Str(json, "status");
            if (status == "analyzing" && _status != "analyzing")
            {
                _status = "analyzing";
                Log.Write("audio: pending " + _key + " (analyzing), beat layer only");
            }
            // 'ready' (cache hit) needs no log here: the GET fetches the bytes and logs ready.
        }

        private void OnAnalysis(int generation, Dictionary<string, object> json, string error)
        {
            if (generation != _generation) return;
            _inFlight = false;
            if (error != null) { RetryOrFail(error); return; }

            string status = Str(json, "status");
            if (status == "ready")
            {
                string data = Str(json, "data");
                int fps = (int)Num(json, "fps");
                if (string.IsNullOrEmpty(data) || fps <= 0) { Fail("边车给的帧数据是空的"); return; }
                byte[] bytes;
                try { bytes = Convert.FromBase64String(data); }
                catch (Exception) { Fail("帧数据不是 base64"); return; }
                _frames = bytes;
                _fps = fps;
                _frameCount = bytes.Length / 10;
                _bpm = (int)Num(json, "bpm");
                _status = "ready";
                _terminal = true;
                _pump.Stop();
                Log.Write("audio: ready " + _key + " " + _frameCount + " frames @" + _fps
                          + "fps (bpm " + _bpm + ")");
                object styleRaw;
                _style = json.TryGetValue("autoStyle", out styleRaw)
                    ? ParseStyle(styleRaw as Dictionary<string, object>) : null;
                Action ready = AnalysisReady;
                if (ready != null) ready();
                return;
            }
            if (status == "analyzing") { _status = "analyzing"; return; }
            if (status == "unavailable")
            {
                _status = "unavailable";
                _terminal = true;
                Log.Write("audio: no ffmpeg, beat layer only");
                _pump.Stop();
                return;
            }
            if (status == "failed") { Fail(Str(json, "error") ?? "分析失败"); return; }
            if (status == "off") { Fail(Str(json, "error") ?? "边车侧音频反应已关闭"); return; }
            // idle / stale / cancelled after a POST: the sidecar lost the job (restart?).
            // Ask again from the top while the retry window is open.
            _posted = false;
            if ((DateTime.UtcNow - _since).TotalSeconds >= RetrySeconds)
                Fail("边车丢了分析作业（" + (status ?? "?") + "）");
        }

        private void RetryOrFail(string error)
        {
            if ((DateTime.UtcNow - _since).TotalSeconds < RetrySeconds)
            {
                _posted = false;   // cold sidecar / hiccup: POST again on the next pump
                return;
            }
            Fail(error);
        }

        private void Fail(string why)
        {
            _status = "failed";
            _terminal = true;
            _pump.Stop();
            Log.Write("audio: failed " + _key + ": " + why + ", beat layer only");
        }

        /// <summary>M23: parse the sidecar decision; anything malformed -> null (old behaviour).</summary>
        private static AudioStyle ParseStyle(Dictionary<string, object> map)
        {
            if (map == null) return null;
            string tier = Str(map, "tier");
            if (string.IsNullOrEmpty(tier)) return null;
            AudioStyle style = new AudioStyle();
            style.Tier = tier;
            style.Bpm = (int)Num(map, "bpm");
            style.Energy = Num(map, "energy");
            style.Brightness = Num(map, "brightness");
            style.Intensity = Num(map, "intensity");
            if (!(style.Intensity > 0)) style.Intensity = 1.0;
            style.Reason = Str(map, "reason") ?? "";
            return style;
        }

        private static string Str(Dictionary<string, object> json, string key)
        {
            object value;
            if (json == null || !json.TryGetValue(key, out value) || value == null) return null;
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        private static double Num(Dictionary<string, object> json, string key)
        {
            double value;
            if (json == null) return 0;
            object raw;
            if (!json.TryGetValue(key, out raw) || raw == null) return 0;
            double.TryParse(Convert.ToString(raw, CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out value);
            return value;
        }

        public void Dispose()
        {
            _pump.Stop();
            _generation++;
            _frames = null;
            _style = null;
            _styleApplied = false;
        }
    }
}
