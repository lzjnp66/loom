using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows;

namespace PenguinWall
{
    internal sealed class WidgetManifest
    {
        public string Id = "";
        public string Kind = "widget";
        public string Name = "";
        public string Version = "1.0.0";
        public string Author = "";
        public string Description = "";
        public string Entry = "index.html";
        public string FolderPath = "";
        public string EntryFullPath = "";
        public int Width = 316;
        public int Height = 176;
        public int MinWidth = 180;
        public int MinHeight = 100;
        public bool DefaultEnabled;
        public HashSet<string> Capabilities = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public string Anchor = "bottom-right";
        public double OffsetX = 28.0;
        public double OffsetY = 36.0;
        public long Revision;
    }

    internal sealed class WidgetInstanceState
    {
        public bool Enabled;
        public bool HasPosition;
        public double X;
        public double Y;
        public int Scale = 100;
        public bool Pinned;
    }

    internal sealed class WidgetMusicSnapshot
    {
        public string Title = "";
        public string Subtitle = "";
        public string CoverUrl = "";
        public string FallbackCoverDataUri = "";
        public bool Playing;
        public bool HasTrack;
        public double PositionMs;
        public double DurationMs;
    }

    internal sealed class WidgetReaderSnapshot
    {
        public bool Active;
        public string BookId = "";
        public string BookName = "";
        public string ChapterTitle = "";
        public int ChapterIndex;
        public int ChapterCount;
        public string Excerpt = "";
        public int LineIndex;
        public int LineCount;
        public string ProgressText = "";
        public bool TtsPlaying;
    }

    /// <summary>
    /// Pure policy and geometry helpers for §3.4C Desktop Widget Host.
    /// </summary>
    internal static class DesktopWidgetPolicy
    {
        public const int MinOpacity = 25;
        public const int MaxOpacity = 95;
        public const int DefaultOpacity = 78;
        public const int MinScale = 75;
        public const int MaxScale = 150;
        public const int MinWidgetWidth = 120;
        public const int MaxWidgetWidth = 1280;
        public const int MinWidgetHeight = 80;
        public const int MaxWidgetHeight = 900;

        private static readonly Regex IdPattern = new Regex("^[a-z0-9][a-z0-9_-]{0,47}$", RegexOptions.Compiled);

        private static readonly HashSet<string> AllowedCapabilities = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "music", "musiccontrol", "mood", "motion", "audio", "clock", "reader", "readercontrol",
            "rhythm", "lyric", "lyricedit", "pet", "aichat", "voiceslot"
        };

        public static string NormalizeKind(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "engine" || s == "pet" || s == "tool") return s;
            return "widget";
        }

        public static int ClampOpacity(int value)
        {
            if (value < MinOpacity) return MinOpacity;
            if (value > MaxOpacity) return MaxOpacity;
            return value;
        }

        public static int ClampScale(int value)
        {
            if (value < MinScale) return MinScale;
            if (value > MaxScale) return MaxScale;
            return value;
        }

        public static int ClampDimension(int raw, int fallback, int min, int max)
        {
            int v = raw > 0 ? raw : fallback;
            if (v < min) return min;
            if (v > max) return max;
            return v;
        }

        public static string SanitizeId(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s.Length == 0) return "";
            return IdPattern.IsMatch(s) ? s : "";
        }

        public static string NormalizeAnchor(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "bottom-left" || s == "top-right" || s == "top-left" || s == "center") return s;
            return "bottom-right";
        }

        public static bool IsSafeEntryPath(string folderPath, string relEntry, out string fullPath)
        {
            fullPath = "";
            if (string.IsNullOrEmpty(folderPath) || string.IsNullOrEmpty(relEntry)) return false;
            string trimmed = relEntry.Trim();
            if (trimmed.Length == 0) return false;
            if (trimmed.IndexOf("://", StringComparison.Ordinal) >= 0) return false;
            if (trimmed.StartsWith("\\", StringComparison.Ordinal) || trimmed.StartsWith("/", StringComparison.Ordinal)) return false;
            if (trimmed.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
            if (Path.IsPathRooted(trimmed)) return false;

            string relNative = trimmed.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
            try
            {
                string folderFull = Path.GetFullPath(folderPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string combined = Path.GetFullPath(Path.Combine(folderFull, relNative));
                string prefix = folderFull + Path.DirectorySeparatorChar;
                if (!combined.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return false;
                string ext = Path.GetExtension(combined);
                if (!string.Equals(ext, ".html", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(ext, ".htm", StringComparison.OrdinalIgnoreCase))
                    return false;
                fullPath = combined;
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static HashSet<string> NormalizeCapabilities(IEnumerable<string> raw)
        {
            HashSet<string> set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (raw == null) return set;
            foreach (string item in raw)
            {
                string s = (item ?? "").Trim().ToLowerInvariant();
                if (s.Length > 0 && AllowedCapabilities.Contains(s)) set.Add(s);
            }
            return set;
        }

        public static Point ComputeDefaultPosition(
            Rect workArea,
            double width,
            double height,
            string anchor,
            double offsetX,
            double offsetY,
            int slotIndex)
        {
            string normAnchor = NormalizeAnchor(anchor);
            double cascade = Math.Max(0, slotIndex) * 20.0;
            double x;
            double y;

            switch (normAnchor)
            {
                case "top-left":
                    x = workArea.Left + offsetX + cascade;
                    y = workArea.Top + offsetY + cascade;
                    break;
                case "top-right":
                    x = workArea.Right - width - offsetX - cascade;
                    y = workArea.Top + offsetY + cascade;
                    break;
                case "bottom-left":
                    x = workArea.Left + offsetX + cascade;
                    y = workArea.Bottom - height - offsetY - cascade;
                    break;
                case "center":
                    x = workArea.Left + (workArea.Width - width) * 0.5 + cascade;
                    y = workArea.Top + (workArea.Height - height) * 0.5 + cascade;
                    break;
                default:
                    x = workArea.Right - width - offsetX - cascade;
                    y = workArea.Bottom - height - offsetY - cascade;
                    break;
            }

            return ClampPosition(x, y, width, height, workArea);
        }

        public static Point ClampPosition(double x, double y, double width, double height, Rect workArea)
        {
            const double margin = 8.0;
            double minX = workArea.Left + margin;
            double minY = workArea.Top + margin;
            double maxX = Math.Max(minX, workArea.Right - width - margin);
            double maxY = Math.Max(minY, workArea.Bottom - height - margin);

            double cx = double.IsNaN(x) || double.IsInfinity(x) ? minX : x;
            double cy = double.IsNaN(y) || double.IsInfinity(y) ? minY : y;
            if (cx < minX) cx = minX;
            if (cx > maxX) cx = maxX;
            if (cy < minY) cy = minY;
            if (cy > maxY) cy = maxY;
            return new Point(Math.Round(cx), Math.Round(cy));
        }
    }

    /// <summary>
    /// Manifest discovery and state persistence for §3.4C Desktop Widget Host.
    /// Stores widget state only in data\desktop-widgets.json; never moves or deletes user files.
    /// </summary>
    internal static class DesktopWidgetStore
    {
        public static string DefaultWidgetsDir()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "widgets");
        }

        public static List<WidgetManifest> Discover(string widgetsDir)
        {
            List<WidgetManifest> list = new List<WidgetManifest>();
            if (string.IsNullOrEmpty(widgetsDir) || !Directory.Exists(widgetsDir)) return list;

            string[] dirs;
            try { dirs = Directory.GetDirectories(widgetsDir); }
            catch (Exception ex)
            {
                Log.Write("widgets: scan dir failed: " + ex.Message);
                return list;
            }

            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = 2 * 1024 * 1024;
            HashSet<string> seenIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (string dir in dirs)
            {
                string dirName = Path.GetFileName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                string sanitizedDirId = DesktopWidgetPolicy.SanitizeId(dirName);
                if (sanitizedDirId.Length == 0)
                {
                    Log.Write("widgets: skip folder with invalid id: " + dirName);
                    continue;
                }

                string manifestPath = Path.Combine(dir, "widget.json");
                if (!File.Exists(manifestPath)) continue;

                try
                {
                    string raw = File.ReadAllText(manifestPath, new UTF8Encoding(false));
                    Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                    if (root == null)
                    {
                        Log.Write("widgets: skip empty manifest in " + dirName);
                        continue;
                    }

                    string declaredId = DesktopWidgetPolicy.SanitizeId(Str(root, "id"));
                    string id = sanitizedDirId;
                    if (declaredId.Length > 0 && !string.Equals(declaredId, sanitizedDirId, StringComparison.OrdinalIgnoreCase))
                    {
                        Log.Write("widgets: manifest id '" + declaredId + "' aligned to folder '" + sanitizedDirId + "'");
                    }
                    if (!seenIds.Add(id)) continue;

                    string kind = DesktopWidgetPolicy.NormalizeKind(Str(root, "kind"));
                    string rawEntry = Str(root, "entry");
                    string entryRel = rawEntry == null
                        ? (kind == "engine" ? "" : "index.html")
                        : rawEntry.Trim().Replace('\\', '/');
                    string entryFull = "";
                    if (kind == "engine")
                    {
                        if (entryRel.Length > 0)
                        {
                            if (!DesktopWidgetPolicy.IsSafeEntryPath(dir, entryRel, out entryFull))
                            {
                                Log.Write("widgets: skip unsafe entry '" + entryRel + "' in " + dirName);
                                continue;
                            }
                            if (!File.Exists(entryFull))
                            {
                                Log.Write("widgets: skip missing entry '" + entryRel + "' in " + dirName);
                                continue;
                            }
                        }
                    }
                    else
                    {
                        if (!DesktopWidgetPolicy.IsSafeEntryPath(dir, entryRel, out entryFull))
                        {
                            Log.Write("widgets: skip unsafe entry '" + entryRel + "' in " + dirName);
                            continue;
                        }
                        if (!File.Exists(entryFull))
                        {
                            Log.Write("widgets: skip missing entry '" + entryRel + "' in " + dirName);
                            continue;
                        }
                    }

                    WidgetManifest m = new WidgetManifest();
                    m.Id = id;
                    m.Kind = kind;
                    m.Name = (Str(root, "name") ?? id).Trim();
                    if (m.Name.Length == 0) m.Name = id;
                    m.Version = (Str(root, "version") ?? "1.0.0").Trim();
                    if (m.Version.Length == 0) m.Version = "1.0.0";
                    m.Author = (Str(root, "author") ?? "").Trim();
                    m.Description = (Str(root, "description") ?? "").Trim();
                    m.Entry = entryRel;
                    m.FolderPath = Path.GetFullPath(dir);
                    m.EntryFullPath = entryFull;

                    int w = DesktopWidgetPolicy.ClampDimension(Int(root, "width", 316), 316, DesktopWidgetPolicy.MinWidgetWidth, DesktopWidgetPolicy.MaxWidgetWidth);
                    int h = DesktopWidgetPolicy.ClampDimension(Int(root, "height", 176), 176, DesktopWidgetPolicy.MinWidgetHeight, DesktopWidgetPolicy.MaxWidgetHeight);
                    int minW = DesktopWidgetPolicy.ClampDimension(Int(root, "minWidth", Math.Min(w, 180)), Math.Min(w, 180), DesktopWidgetPolicy.MinWidgetWidth, w);
                    int minH = DesktopWidgetPolicy.ClampDimension(Int(root, "minHeight", Math.Min(h, 100)), Math.Min(h, 100), DesktopWidgetPolicy.MinWidgetHeight, h);
                    m.Width = w;
                    m.Height = h;
                    m.MinWidth = minW;
                    m.MinHeight = minH;
                    m.DefaultEnabled = Bool(root, "defaultEnabled", false);
                    m.Capabilities = DesktopWidgetPolicy.NormalizeCapabilities(StrList(root, "capabilities"));

                    Dictionary<string, object> posObj = Dict(root, "defaultPosition");
                    if (posObj != null)
                    {
                        m.Anchor = DesktopWidgetPolicy.NormalizeAnchor(Str(posObj, "anchor"));
                        m.OffsetX = Num(posObj, "offsetX", 28.0);
                        m.OffsetY = Num(posObj, "offsetY", 36.0);
                    }
                    m.Revision = ComputeFolderRevision(m.FolderPath, manifestPath, entryFull);
                    list.Add(m);
                }
                catch (Exception ex)
                {
                    Log.Write("widgets: skip invalid manifest in " + dirName + ": " + ex.Message);
                }
            }

            list.Sort(delegate(WidgetManifest a, WidgetManifest b)
            {
                bool aVinyl = string.Equals(a.Id, "vinyl-record", StringComparison.OrdinalIgnoreCase);
                bool bVinyl = string.Equals(b.Id, "vinyl-record", StringComparison.OrdinalIgnoreCase);
                if (aVinyl != bVinyl) return aVinyl ? -1 : 1;
                return StringComparer.OrdinalIgnoreCase.Compare(a.Id, b.Id);
            });
            return list;
        }

        private static long ComputeFolderRevision(string folderPath, string manifestPath, string entryFull)
        {
            long maxTicks = 0;
            try
            {
                maxTicks = Math.Max(maxTicks, File.GetLastWriteTimeUtc(manifestPath).Ticks);
                if (!string.IsNullOrEmpty(entryFull) && File.Exists(entryFull))
                    maxTicks = Math.Max(maxTicks, File.GetLastWriteTimeUtc(entryFull).Ticks);
                foreach (string ext in new string[] { "*.css", "*.js", "*.html", "*.htm" })
                {
                    string[] files = Directory.GetFiles(folderPath, ext, SearchOption.TopDirectoryOnly);
                    foreach (string f in files)
                    {
                        long t = File.GetLastWriteTimeUtc(f).Ticks;
                        if (t > maxTicks) maxTicks = t;
                    }
                }
            }
            catch (Exception) { }
            return maxTicks;
        }

        public static Dictionary<string, WidgetInstanceState> LoadState(string storePath)
        {
            Dictionary<string, WidgetInstanceState> map =
                new Dictionary<string, WidgetInstanceState>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(storePath) || !File.Exists(storePath)) return map;

            try
            {
                string raw = File.ReadAllText(storePath, new UTF8Encoding(false));
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 4 * 1024 * 1024;
                Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                if (root == null) return map;

                Dictionary<string, object> widgets = Dict(root, "widgets");
                if (widgets == null) return map;

                foreach (KeyValuePair<string, object> kv in widgets)
                {
                    string id = DesktopWidgetPolicy.SanitizeId(kv.Key);
                    if (id.Length == 0) continue;
                    Dictionary<string, object> d = kv.Value as Dictionary<string, object>;
                    if (d == null) continue;

                    WidgetInstanceState st = new WidgetInstanceState();
                    st.Enabled = Bool(d, "enabled", false);
                    st.HasPosition = Bool(d, "hasPosition", false);
                    st.X = Num(d, "x", 0.0);
                    st.Y = Num(d, "y", 0.0);
                    st.Scale = DesktopWidgetPolicy.ClampScale(Int(d, "scale", 100));
                    st.Pinned = Bool(d, "pinned", false);
                    map[id] = st;
                }
            }
            catch (Exception ex)
            {
                Log.Write("widgets: state load failed (" + storePath + "): " + ex.Message);
            }
            return map;
        }

        public static bool SaveState(string storePath, Dictionary<string, WidgetInstanceState> states)
        {
            if (string.IsNullOrEmpty(storePath)) return false;
            try
            {
                string dir = Path.GetDirectoryName(storePath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);

                Dictionary<string, object> outWidgets = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                if (states != null)
                {
                    foreach (KeyValuePair<string, WidgetInstanceState> kv in states)
                    {
                        string id = DesktopWidgetPolicy.SanitizeId(kv.Key);
                        if (id.Length == 0 || kv.Value == null) continue;
                        WidgetInstanceState st = kv.Value;
                        Dictionary<string, object> d = new Dictionary<string, object>();
                        d["enabled"] = st.Enabled;
                        d["hasPosition"] = st.HasPosition;
                        d["x"] = Math.Round(st.X, 1);
                        d["y"] = Math.Round(st.Y, 1);
                        d["scale"] = DesktopWidgetPolicy.ClampScale(st.Scale);
                        d["pinned"] = st.Pinned;
                        outWidgets[id] = d;
                    }
                }

                Dictionary<string, object> root = new Dictionary<string, object>();
                root["version"] = 1;
                root["widgets"] = outWidgets;

                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 4 * 1024 * 1024;
                string serialized = json.Serialize(root);

                string tmp = storePath + ".tmp";
                File.WriteAllText(tmp, serialized, new UTF8Encoding(false));
                if (File.Exists(storePath))
                {
                    try { File.Replace(tmp, storePath, null); }
                    catch (Exception)
                    {
                        File.Delete(storePath);
                        File.Move(tmp, storePath);
                    }
                }
                else
                {
                    File.Move(tmp, storePath);
                }
                return true;
            }
            catch (Exception ex)
            {
                Log.Write("widgets: state save failed (" + storePath + "): " + ex.Message);
                return false;
            }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        private static bool Bool(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null) return fallback;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture).Trim();
            if (string.Equals(s, "true", StringComparison.OrdinalIgnoreCase) || s == "1") return true;
            if (string.Equals(s, "false", StringComparison.OrdinalIgnoreCase) || s == "0") return false;
            return fallback;
        }

        private static int Int(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null) return fallback;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); }
            catch (Exception) { return fallback; }
        }

        private static double Num(Dictionary<string, object> d, string key, double fallback)
        {
            if (d == null) return fallback;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            try
            {
                double n = Convert.ToDouble(v, CultureInfo.InvariantCulture);
                return double.IsNaN(n) || double.IsInfinity(n) ? fallback : n;
            }
            catch (Exception) { return fallback; }
        }

        private static Dictionary<string, object> Dict(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v)) return null;
            return v as Dictionary<string, object>;
        }

        private static List<string> StrList(Dictionary<string, object> d, string key)
        {
            List<string> list = new List<string>();
            if (d == null) return list;
            object v;
            if (!d.TryGetValue(key, out v) || v == null || v is string) return list;
            System.Collections.IEnumerable seq = v as System.Collections.IEnumerable;
            if (seq == null) return list;
            foreach (object item in seq)
            {
                if (item != null) list.Add(Convert.ToString(item, CultureInfo.InvariantCulture));
            }
            return list;
        }
    }
}
