using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace PenguinWall
{
    /// <summary>单曲播放源偏好记录（兼容旧版仅存平台字符串的格式）。</summary>
    internal sealed class SourcePrefEntry
    {
        public string Source;
        public string Id;
        public string MediaMid;
        public double DurationMs;
    }

    /// <summary>
    /// 单曲播放源偏好持久化存储（data\source_prefs.json）。
    /// 支持 track:&lt;source&gt;:&lt;id&gt; 精确键、归一化歌名+排序歌手键、旧版直连键与宽松歌手匹配；
    /// 同时兼容旧版 {"歌名|歌手":"kw"} 与新版 {"...":{"source":"kw","id":"324244",...}}。
    /// </summary>
    internal sealed class SourcePrefsStore
    {
        private static readonly char[] SingerSeparators = new char[]
        {
            '/', '&', '、', ',', '，', ';', '；', '×', '+'
        };

        private readonly string _path;
        private Dictionary<string, SourcePrefEntry> _entries;

        public SourcePrefsStore(string path)
        {
            _path = path;
        }

        public static string NormalizeSource(string raw)
        {
            return (raw ?? "").Trim().ToLowerInvariant();
        }

        public static string TrackPrefKey(string source, string id)
        {
            string normSource = NormalizeSource(source);
            string normId = (id ?? "").Trim();
            if (normSource.Length == 0 || normId.Length == 0 || normSource == "file") return "";
            return "track:" + normSource + ":" + normId;
        }

        public static string CanonicalSingerKey(string singer)
        {
            string raw = singer ?? "";
            if (raw.Trim().Length == 0) return "";
            string[] parts = raw.Split(SingerSeparators, StringSplitOptions.RemoveEmptyEntries);
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
            List<string> tokens = new List<string>();
            for (int i = 0; i < parts.Length; i++)
            {
                string tok = SongKey.TitleKey(parts[i]);
                if (tok.Length == 0 || !seen.Add(tok)) continue;
                tokens.Add(tok);
            }
            if (tokens.Count == 0) return SongKey.TitleKey(raw);
            tokens.Sort(StringComparer.Ordinal);
            return string.Join("&", tokens.ToArray());
        }

        public static string PrefKey(string name, string singer)
        {
            string title = SongKey.TitleKey(name ?? "");
            if (title.Length == 0) return "";
            return title + "|" + CanonicalSingerKey(singer ?? "");
        }

        public static string LegacyPrefKey(string name, string singer)
        {
            string title = SongKey.TitleKey(name ?? "");
            if (title.Length == 0) return "";
            return title + "|" + SongKey.TitleKey(singer ?? "");
        }

        public static bool SingerMatches(string singerA, string singerB)
        {
            string a = CanonicalSingerKey(singerA);
            string b = CanonicalSingerKey(singerB);
            if (a.Length == 0 || b.Length == 0) return false;
            if (string.Equals(a, b, StringComparison.Ordinal)) return true;
            string flatA = SongKey.TitleKey(singerA);
            string flatB = SongKey.TitleKey(singerB);
            int minLen = Math.Min(flatA.Length, flatB.Length);
            return minLen >= 2
                && (flatA.IndexOf(flatB, StringComparison.Ordinal) >= 0
                    || flatB.IndexOf(flatA, StringComparison.Ordinal) >= 0);
        }

        public SourcePrefEntry Lookup(Dictionary<string, object> track)
        {
            EnsureLoaded();
            if (track == null) return null;

            string source = NormalizeSource(Str(track, "source"));
            if (source == "file") return null;

            string id = (Str(track, "id") ?? "").Trim();
            string origSource = NormalizeSource(Str(track, "origSource"));
            string origId = (Str(track, "origId") ?? "").Trim();
            string name = Str(track, "name") ?? "";
            string singer = Str(track, "singer") ?? "";

            SourcePrefEntry hit;

            // 1. 当前曲目的精确 track:<source>:<id> 键
            hit = GetValid(TrackPrefKey(source, id));
            if (hit != null) return hit;

            // 2. 原始曲目的精确 track:<origSource>:<origId> 键
            hit = GetValid(TrackPrefKey(origSource, origId));
            if (hit != null) return hit;

            // 3. 归一化歌名 + 排序去重歌手键
            hit = GetValid(PrefKey(name, singer));
            if (hit != null) return hit;

            // 4. 兼容旧版直接拼接的歌名 + 歌手键
            hit = GetValid(LegacyPrefKey(name, singer));
            if (hit != null) return hit;

            // 5. 同歌名宽松歌手匹配（如 "G.E.M. 邓紫棋" vs "邓紫棋"）
            string titleKey = SongKey.TitleKey(name);
            if (titleKey.Length > 0 && SongKey.TitleKey(singer).Length >= 2)
            {
                string prefix = titleKey + "|";
                foreach (KeyValuePair<string, SourcePrefEntry> pair in _entries)
                {
                    if (pair.Key == null || pair.Value == null || string.IsNullOrEmpty(pair.Value.Source)) continue;
                    if (!pair.Key.StartsWith(prefix, StringComparison.Ordinal)) continue;
                    string suffix = pair.Key.Substring(prefix.Length);
                    if (SongKey.TitleKey(suffix).Length < 2) continue;
                    if (SingerMatches(singer, suffix)) return pair.Value;
                }
            }

            return null;
        }

        public void Remember(Dictionary<string, object> track, string chosenSource, string chosenId,
            string mediaMid, double durationMs)
        {
            EnsureLoaded();
            string normSource = NormalizeSource(chosenSource);
            if (track == null || normSource.Length == 0 || normSource == "file") return;

            string normId = (chosenId ?? "").Trim();
            string normMediaMid = (mediaMid ?? "").Trim();
            double normDur = durationMs > 0 ? durationMs : 0;

            SourcePrefEntry entry = new SourcePrefEntry();
            entry.Source = normSource;
            entry.Id = normId;
            entry.MediaMid = normMediaMid;
            entry.DurationMs = normDur;

            string name = Str(track, "name") ?? "";
            string singer = Str(track, "singer") ?? "";
            HashSet<string> keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            string prefKey = PrefKey(name, singer);
            if (prefKey.Length > 0) keys.Add(prefKey);

            if (track.ContainsKey("origSinger"))
            {
                string origSingerKey = PrefKey(name, Str(track, "origSinger") ?? "");
                if (origSingerKey.Length > 0) keys.Add(origSingerKey);
            }

            string legacyKey = LegacyPrefKey(name, singer);
            if (legacyKey.Length > 0
                && !string.Equals(legacyKey, prefKey, StringComparison.OrdinalIgnoreCase)
                && _entries.ContainsKey(legacyKey))
            {
                keys.Add(legacyKey);
            }

            string origTrackKey = TrackPrefKey(Str(track, "origSource"), Str(track, "origId"));
            if (origTrackKey.Length > 0) keys.Add(origTrackKey);

            string prevTrackKey = TrackPrefKey(Str(track, "prevSource"), Str(track, "prevId"));
            if (prevTrackKey.Length > 0) keys.Add(prevTrackKey);

            string curTrackKey = TrackPrefKey(Str(track, "source"), Str(track, "id"));
            if (curTrackKey.Length > 0) keys.Add(curTrackKey);

            if (keys.Count == 0) return;

            bool changed = false;
            foreach (string key in keys)
            {
                SourcePrefEntry existing;
                if (!_entries.TryGetValue(key, out existing) || !SameEntry(existing, entry))
                {
                    changed = true;
                    break;
                }
            }
            if (!changed) return;

            foreach (string key in keys)
                _entries[key] = entry;

            Save();
            Log.Write("music: remember source " + normSource
                      + (normId.Length > 0 ? ":" + normId : "")
                      + " for \"" + (name.Length > 0 ? name : normId) + "\" (" + keys.Count + " key(s))");
        }

        private SourcePrefEntry GetValid(string key)
        {
            if (string.IsNullOrEmpty(key)) return null;
            SourcePrefEntry entry;
            if (!_entries.TryGetValue(key, out entry) || entry == null || string.IsNullOrEmpty(entry.Source))
                return null;
            return entry;
        }

        private static bool SameEntry(SourcePrefEntry a, SourcePrefEntry b)
        {
            if (a == null || b == null) return false;
            return string.Equals(a.Source ?? "", b.Source ?? "", StringComparison.OrdinalIgnoreCase)
                && string.Equals(a.Id ?? "", b.Id ?? "", StringComparison.Ordinal)
                && string.Equals(a.MediaMid ?? "", b.MediaMid ?? "", StringComparison.Ordinal)
                && Math.Abs(a.DurationMs - b.DurationMs) < 1;
        }

        private void EnsureLoaded()
        {
            if (_entries != null) return;
            _entries = new Dictionary<string, SourcePrefEntry>(StringComparer.OrdinalIgnoreCase);
            try
            {
                if (string.IsNullOrEmpty(_path) || !File.Exists(_path)) return;
                string text = File.ReadAllText(_path, Encoding.UTF8);
                Dictionary<string, object> raw =
                    new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
                if (raw == null) return;

                foreach (KeyValuePair<string, object> pair in raw)
                {
                    if (string.IsNullOrEmpty(pair.Key) || pair.Value == null) continue;
                    string strVal = pair.Value as string;
                    if (strVal != null)
                    {
                        string norm = NormalizeSource(strVal);
                        if (norm.Length == 0 || norm == "file") continue;
                        SourcePrefEntry legacyEntry = new SourcePrefEntry();
                        legacyEntry.Source = norm;
                        legacyEntry.Id = "";
                        legacyEntry.MediaMid = "";
                        legacyEntry.DurationMs = 0;
                        _entries[pair.Key] = legacyEntry;
                        continue;
                    }
                    Dictionary<string, object> objVal = pair.Value as Dictionary<string, object>;
                    if (objVal != null)
                    {
                        string norm = NormalizeSource(Str(objVal, "source"));
                        if (norm.Length == 0 || norm == "file") continue;
                        SourcePrefEntry entry = new SourcePrefEntry();
                        entry.Source = norm;
                        entry.Id = (Str(objVal, "id") ?? "").Trim();
                        entry.MediaMid = (Str(objVal, "mediaMid") ?? "").Trim();
                        double dur = Num(objVal, "durationMs");
                        entry.DurationMs = dur > 0 ? dur : 0;
                        _entries[pair.Key] = entry;
                    }
                }
                Log.Write("music: " + _entries.Count + " source preference(s) loaded");
            }
            catch (Exception ex)
            {
                Log.Write("music: source prefs unreadable: " + ex.Message);
            }
        }

        private void Save()
        {
            try
            {
                if (string.IsNullOrEmpty(_path)) return;
                string dir = Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

                Dictionary<string, object> payload = new Dictionary<string, object>();
                foreach (KeyValuePair<string, SourcePrefEntry> pair in _entries)
                {
                    SourcePrefEntry entry = pair.Value;
                    if (entry == null || string.IsNullOrEmpty(entry.Source)) continue;
                    if (!string.IsNullOrEmpty(entry.Id))
                    {
                        Dictionary<string, object> obj = new Dictionary<string, object>();
                        obj["source"] = entry.Source;
                        obj["id"] = entry.Id;
                        if (!string.IsNullOrEmpty(entry.MediaMid)) obj["mediaMid"] = entry.MediaMid;
                        if (entry.DurationMs > 0) obj["durationMs"] = entry.DurationMs;
                        payload[pair.Key] = obj;
                    }
                    else
                    {
                        payload[pair.Key] = entry.Source;
                    }
                }

                string json = new JavaScriptSerializer().Serialize(payload);
                string tmp = _path + ".tmp";
                try
                {
                    File.WriteAllText(tmp, json, Encoding.UTF8);
                    File.Copy(tmp, _path, true);
                    try { File.Delete(tmp); } catch (Exception) { }
                }
                catch (Exception)
                {
                    File.WriteAllText(_path, json, Encoding.UTF8);
                }
            }
            catch (Exception ex)
            {
                Log.Write("music: source prefs not saved: " + ex.Message);
            }
        }

        private static string Str(Dictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value) || value == null) return null;
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        private static double Num(Dictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value) || value == null) return 0;
            if (value is double) return (double)value;
            if (value is int) return (int)value;
            if (value is long) return (long)value;
            if (value is decimal) return (double)(decimal)value;
            double parsed;
            return double.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }
    }
}
