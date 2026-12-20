using System;
using System.Globalization;
using System.IO;
using System.Media;
using System.Speech.Synthesis;
using System.Text;

namespace PenguinWall
{
    /// <summary>
    /// §3.7 P3 企鹅伴侣桌宠语音槽位（off / sfx / tts）。
    /// 懒初始化：未启用或处于 off 时绝不实例化 SoundPlayer / SpeechSynthesizer，零额外开销。
    /// 严格遵守 C# 5。
    /// </summary>
    internal sealed class DesktopPetAudio : IDisposable
    {
        private const int SfxCooldownMs = 350;
        private readonly object _gate = new object();

        private string _mode = "off";
        private bool _muted;
        private DateTime _lastSfxUtc = DateTime.MinValue;
        private SoundPlayer _player;
        private SpeechSynthesizer _synth;
        private bool _disposed;

        public Func<bool> IsReaderTtsBusy;
        public Func<string> GetReaderVoiceName;
        public Func<int> GetReaderTtsRate;
        public Action<double, bool> LipSyncChanged;

        public string Mode { get { return _mode; } }
        public bool HasSynthInstance { get { return _synth != null; } }
        public bool HasPlayerInstance { get { return _player != null; } }

        public void SetMode(string mode)
        {
            string norm = DesktopPetPolicy.NormalizeVoiceMode(mode);
            if (string.Equals(_mode, norm, StringComparison.Ordinal)) return;
            _mode = norm;
            if (_mode == "off") Stop();
        }

        public void SetMuted(bool muted)
        {
            _muted = muted;
            if (muted) Stop();
        }

        public bool PlayCue(string cue, string skinFolderPath)
        {
            if (_disposed || _muted || _mode != "sfx") return false;
            string cleanCue = SanitizeCueName(cue);
            DateTime now = DateTime.UtcNow;
            lock (_gate)
            {
                if (_lastSfxUtc != DateTime.MinValue && (now - _lastSfxUtc).TotalMilliseconds < SfxCooldownMs)
                {
                    return false;
                }
                _lastSfxUtc = now;

                try
                {
                    if (_player == null) _player = new SoundPlayer();

                    string customWav = null;
                    if (!string.IsNullOrEmpty(skinFolderPath))
                    {
                        string candidate;
                        if (DesktopPetPolicy.IsSafeSkinAssetPath(skinFolderPath, "sfx/" + cleanCue + ".wav", out candidate)
                            && File.Exists(candidate))
                        {
                            customWav = candidate;
                        }
                    }

                    if (!string.IsNullOrEmpty(customWav))
                    {
                        _player.Stream = null;
                        _player.SoundLocation = customWav;
                        _player.Play();
                    }
                    else
                    {
                        byte[] wav = BuildCueWavBytes(cleanCue);
                        MemoryStream ms = new MemoryStream(wav, false);
                        _player.SoundLocation = null;
                        _player.Stream = ms;
                        _player.Play();
                    }
                    return true;
                }
                catch (Exception ex)
                {
                    Log.Write("pet-audio: sfx failed: " + ex.Message);
                    return false;
                }
            }
        }

        public bool SpeakText(string text)
        {
            if (_disposed || _muted || _mode != "tts") return false;
            if (IsReaderTtsBusy != null && IsReaderTtsBusy()) return false;

            string clean = SanitizeTextForSpeech(text);
            if (clean.Length == 0) return false;

            lock (_gate)
            {
                if (_disposed || _muted || _mode != "tts") return false;
                try
                {
                    if (_synth == null)
                    {
                        _synth = new SpeechSynthesizer();
                        _synth.SetOutputToDefaultAudioDevice();
                        _synth.SpeakStarted += delegate { RaiseLipSync(0.35, true); };
                        _synth.VisemeReached += delegate(object s, VisemeReachedEventArgs ev) { RaiseLipSync(MapVisemeToOpen(ev.Viseme), true); };
                        _synth.SpeakProgress += delegate { RaiseLipSync(0.55, true); };
                        _synth.SpeakCompleted += delegate { RaiseLipSync(0.0, false); };
                    }
                    if (_synth.State == SynthesizerState.Paused) _synth.Resume();
                    _synth.SpeakAsyncCancelAll();

                    int rate = 0;
                    if (GetReaderTtsRate != null)
                    {
                        try { rate = GetReaderTtsRate(); }
                        catch (Exception) { rate = 0; }
                    }
                    if (rate < -5) rate = -5;
                    if (rate > 5) rate = 5;
                    _synth.Rate = rate;

                    string voiceName = GetReaderVoiceName != null ? (GetReaderVoiceName() ?? "").Trim() : "";
                    if (voiceName.Length > 0)
                    {
                        try { _synth.SelectVoice(voiceName); }
                        catch (Exception) { }
                    }

                    _synth.SpeakAsync(clean);
                    return true;
                }
                catch (Exception ex)
                {
                    Log.Write("pet-audio: tts speak failed: " + ex.Message);
                    return false;
                }
            }
        }

        public void Stop()
        {
            lock (_gate)
            {
                if (_player != null)
                {
                    try { _player.Stop(); }
                    catch (Exception) { }
                }
                if (_synth != null)
                {
                    try
                    {
                        if (_synth.State == SynthesizerState.Paused) _synth.Resume();
                        _synth.SpeakAsyncCancelAll();
                    }
                    catch (Exception) { }
                }
            }
            RaiseLipSync(0.0, false);
        }

        private void RaiseLipSync(double level, bool speaking)
        {
            Action<double, bool> cb = LipSyncChanged;
            if (cb == null) return;
            double clamped = level;
            if (clamped < 0.0) clamped = 0.0;
            else if (clamped > 1.0) clamped = 1.0;
            try { cb(clamped, speaking); }
            catch (Exception) { }
        }

        private static double MapVisemeToOpen(int viseme)
        {
            if (viseme == 0) return 0.0;
            if (viseme == 1 || viseme == 2 || viseme == 4 || viseme == 9 || viseme == 10 || viseme == 11) return 0.90;
            if (viseme == 3 || viseme == 5 || viseme == 6 || viseme == 8 || viseme == 12) return 0.62;
            return 0.35;
        }

        public static string SanitizeCueName(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "pat" || s == "feed" || s == "cheer" || s == "celebrate" || s == "chat") return s;
            return "chat";
        }

        public static string SanitizeTextForSpeech(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < raw.Length; i++)
            {
                char ch = raw[i];
                if (char.IsSurrogate(ch)) continue;
                UnicodeCategory cat = CharUnicodeInfo.GetUnicodeCategory(ch);
                if (cat == UnicodeCategory.Control || cat == UnicodeCategory.OtherSymbol)
                {
                    if (ch == '\r' || ch == '\n' || ch == '\t') sb.Append(' ');
                    continue;
                }
                if (ch == '~' || ch == '♪' || ch == '✨') continue;
                sb.Append(ch);
                if (sb.Length >= 60) break;
            }
            return sb.ToString().Trim();
        }

        public static byte[] BuildCueWavBytes(string cue)
        {
            string kind = SanitizeCueName(cue);
            int sampleRate = 22050;
            double[] notes;
            double noteDurSec;
            double amp = 0.24;

            if (kind == "pat")
            {
                notes = new double[] { 659.25, 880.0 };
                noteDurSec = 0.075;
            }
            else if (kind == "feed")
            {
                notes = new double[] { 523.25, 659.25, 783.99 };
                noteDurSec = 0.07;
            }
            else if (kind == "cheer")
            {
                notes = new double[] { 783.99, 1046.5 };
                noteDurSec = 0.08;
            }
            else if (kind == "celebrate")
            {
                notes = new double[] { 523.25, 659.25, 783.99, 1046.5 };
                noteDurSec = 0.085;
            }
            else
            {
                notes = new double[] { 587.33, 783.99 };
                noteDurSec = 0.065;
            }

            int samplesPerNote = (int)Math.Round(sampleRate * noteDurSec);
            int totalSamples = samplesPerNote * notes.Length;
            int dataBytes = totalSamples * 2;

            using (MemoryStream ms = new MemoryStream(44 + dataBytes))
            using (BinaryWriter bw = new BinaryWriter(ms, Encoding.ASCII))
            {
                bw.Write(Encoding.ASCII.GetBytes("RIFF"));
                bw.Write(36 + dataBytes);
                bw.Write(Encoding.ASCII.GetBytes("WAVE"));
                bw.Write(Encoding.ASCII.GetBytes("fmt "));
                bw.Write(16);
                bw.Write((short)1);
                bw.Write((short)1);
                bw.Write(sampleRate);
                bw.Write(sampleRate * 2);
                bw.Write((short)2);
                bw.Write((short)16);
                bw.Write(Encoding.ASCII.GetBytes("data"));
                bw.Write(dataBytes);

                for (int n = 0; n < notes.Length; n++)
                {
                    double freq = notes[n];
                    for (int i = 0; i < samplesPerNote; i++)
                    {
                        double p = (double)i / samplesPerNote;
                        double env = p < 0.12 ? (p / 0.12) : Math.Max(0.0, 1.0 - (p - 0.12) / 0.88);
                        double t = (double)i / sampleRate;
                        double wave = Math.Sin(2.0 * Math.PI * freq * t) + 0.22 * Math.Sin(4.0 * Math.PI * freq * t);
                        short sample = (short)Math.Max(-32767, Math.Min(32767, Math.Round(wave * env * amp * 32767.0)));
                        bw.Write(sample);
                    }
                }
                bw.Flush();
                return ms.ToArray();
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            Stop();
            lock (_gate)
            {
                if (_player != null)
                {
                    try { _player.Dispose(); }
                    catch (Exception) { }
                    _player = null;
                }
                if (_synth != null)
                {
                    try { _synth.Dispose(); }
                    catch (Exception) { }
                    _synth = null;
                }
            }
        }
    }
}
