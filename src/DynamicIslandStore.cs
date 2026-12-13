using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;

namespace PenguinWall
{
    internal enum IslandVisualMode
    {
        Hidden,
        Sliver,
        Compact,
        Expanded
    }

    internal sealed class IslandStoreState
    {
        public List<string> Stash = new List<string>();
        public List<string> QuickApps = new List<string>();
        public bool QuickAppsCustomized;
    }

    /// <summary>
    /// Three-state policy and geometry helpers for §3.4B Dynamic Island.
    /// </summary>
    internal static class DynamicIslandPolicy
    {
        public const double StageWidth = 672.0;
        public const double StageHeight = 376.0;
        public const double SliverWidth = 148.0;
        public const double SliverHeight = 10.0;
        public const double CompactWidth = 316.0;
        public const double CompactHeight = 42.0;
        public const double ExpandedWidth = 640.0;
        public const double ExpandedHeight = 336.0;

        public static int ClampOpacity(int value)
        {
            return Math.Max(25, Math.Min(95, value));
        }

        public static IslandVisualMode ComputeBaseMode(bool enabled, bool fullscreenOrLock, bool autoSliver, bool primaryMaximized)
        {
            if (!enabled || fullscreenOrLock) return IslandVisualMode.Hidden;
            if (autoSliver && primaryMaximized) return IslandVisualMode.Sliver;
            return IslandVisualMode.Compact;
        }

        public static IslandVisualMode ComputeEffectiveMode(
            bool enabled,
            bool fullscreenOrLock,
            bool autoSliver,
            bool primaryMaximized,
            bool expandedRequested)
        {
            if (!enabled || fullscreenOrLock) return IslandVisualMode.Hidden;
            if (expandedRequested) return IslandVisualMode.Expanded;
            return ComputeBaseMode(enabled, fullscreenOrLock, autoSliver, primaryMaximized);
        }

        public static IslandVisualMode ComputeEffectiveModeWithAlert(
            bool enabled,
            bool fullscreenOrLock,
            bool screenLocked,
            bool autoSliver,
            bool primaryMaximized,
            bool expandedRequested,
            bool notifyPeekActive,
            bool allowNotifyInFullscreen)
        {
            if (!enabled || screenLocked) return IslandVisualMode.Hidden;
            if (fullscreenOrLock)
            {
                return (notifyPeekActive && allowNotifyInFullscreen)
                    ? IslandVisualMode.Compact
                    : IslandVisualMode.Hidden;
            }
            if (expandedRequested) return IslandVisualMode.Expanded;
            IslandVisualMode baseMode = ComputeBaseMode(enabled, false, autoSliver, primaryMaximized);
            if (notifyPeekActive && baseMode == IslandVisualMode.Sliver)
            {
                return IslandVisualMode.Compact;
            }
            return baseMode;
        }

        public static Point ComputeStageTopLeft(Rect workArea, double stageWidth, double stageHeight)
        {
            double x = workArea.Left + Math.Round((workArea.Width - stageWidth) * 0.5);
            if (x < workArea.Left) x = workArea.Left;
            double y = workArea.Top;
            return new Point(x, y);
        }

        public static bool IsBorderlessFullscreenRect(RECT frame, System.Drawing.Rectangle screenBounds)
        {
            if (frame.Width <= 0 || frame.Height <= 0 || screenBounds.Width <= 0 || screenBounds.Height <= 0)
                return false;
            return Math.Abs(frame.Left - screenBounds.Left) <= 2
                && Math.Abs(frame.Top - screenBounds.Top) <= 2
                && Math.Abs(frame.Right - screenBounds.Right) <= 2
                && Math.Abs(frame.Bottom - screenBounds.Bottom) <= 2;
        }

        public static bool IsMaximizedCoverRect(RECT frame, System.Drawing.Rectangle screenBounds)
        {
            if (frame.Width <= 0 || frame.Height <= 0 || screenBounds.Width <= 0 || screenBounds.Height <= 0)
                return false;
            int left = Math.Max(frame.Left, screenBounds.Left);
            int top = Math.Max(frame.Top, screenBounds.Top);
            int right = Math.Min(frame.Right, screenBounds.Right);
            int bottom = Math.Min(frame.Bottom, screenBounds.Bottom);
            if (right <= left || bottom <= top) return false;
            double area = (double)(right - left) * (bottom - top);
            double screenArea = (double)screenBounds.Width * screenBounds.Height;
            return (area / screenArea) >= 0.88;
        }

        public static string ModeName(IslandVisualMode mode)
        {
            switch (mode)
            {
                case IslandVisualMode.Sliver: return "sliver";
                case IslandVisualMode.Compact: return "compact";
                case IslandVisualMode.Expanded: return "expanded";
                default: return "hidden";
            }
        }

        public static double ComputeSeekRatio(double x, double width)
        {
            if (double.IsNaN(x) || double.IsInfinity(x) || double.IsNaN(width) || double.IsInfinity(width) || width <= 0.0)
                return 0.0;
            double ratio = x / width;
            if (ratio < 0.0) return 0.0;
            if (ratio > 1.0) return 1.0;
            return ratio;
        }

        public static double ComputeSeekSeconds(double x, double width, double durationSec)
        {
            if (double.IsNaN(durationSec) || double.IsInfinity(durationSec) || durationSec <= 0.0)
                return 0.0;
            return ComputeSeekRatio(x, width) * durationSec;
        }

        public static string FormatMediaTime(double seconds)
        {
            if (double.IsNaN(seconds) || double.IsInfinity(seconds) || seconds < 0.0)
                seconds = 0.0;
            int total = (int)Math.Floor(seconds);
            int h = total / 3600;
            int m = (total % 3600) / 60;
            int s = total % 60;
            if (h > 0)
                return h.ToString(CultureInfo.InvariantCulture) + ":" + m.ToString("00", CultureInfo.InvariantCulture) + ":" + s.ToString("00", CultureInfo.InvariantCulture);
            return m.ToString("00", CultureInfo.InvariantCulture) + ":" + s.ToString("00", CultureInfo.InvariantCulture);
        }
    }

    /// <summary>
    /// Pure-path-reference persistence for §3.4B temporary file stash shelf &amp; editable quick apps.
    /// Stores references in data\island-stash.json; never moves, renames, or deletes user files on disk.
    /// </summary>
    internal static class DynamicIslandStore
    {
        public const int MaxStashItems = 32;
        public const int MaxQuickApps = 24;

        public static List<string> Load(string path)
        {
            return LoadState(path).Stash;
        }

        public static IslandStoreState LoadState(string path)
        {
            IslandStoreState state = new IslandStoreState();
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return state;
            try
            {
                string raw = File.ReadAllText(path, new UTF8Encoding(false));
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 4 * 1024 * 1024;
                Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                if (root == null) return state;

                ReadDedupedStringArray(root, "items", MaxStashItems, state.Stash);
                ReadDedupedStringArray(root, "quickApps", MaxQuickApps, state.QuickApps);

                object custObj;
                if (root.TryGetValue("quickAppsCustomized", out custObj) && custObj is bool)
                {
                    state.QuickAppsCustomized = (bool)custObj;
                }
                else if (state.QuickApps.Count > 0)
                {
                    state.QuickAppsCustomized = true;
                }
            }
            catch (Exception ex)
            {
                Log.Write("island: stash load failed (" + path + "): " + ex.Message);
            }
            return state;
        }

        private static void ReadDedupedStringArray(
            Dictionary<string, object> root,
            string key,
            int maxItems,
            List<string> dest)
        {
            object rawArr;
            if (!root.TryGetValue(key, out rawArr) || rawArr == null) return;
            System.Collections.IEnumerable seq = rawArr as System.Collections.IEnumerable;
            if (seq == null || rawArr is string) return;

            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (object entry in seq)
            {
                if (entry == null) continue;
                string s = Convert.ToString(entry, CultureInfo.InvariantCulture).Trim();
                if (s.Length == 0) continue;
                if (seen.Add(s))
                {
                    dest.Add(s);
                    if (dest.Count >= maxItems) break;
                }
            }
        }

        private static List<string> SanitizeList(IEnumerable<string> items, int maxItems)
        {
            List<string> clean = new List<string>();
            if (items == null) return clean;
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string raw in items)
            {
                string s = (raw ?? "").Trim();
                if (s.Length > 0 && seen.Add(s))
                {
                    clean.Add(s);
                    if (clean.Count >= maxItems) break;
                }
            }
            return clean;
        }

        public static bool Save(string path, List<string> items)
        {
            IslandStoreState st = LoadState(path);
            st.Stash = items != null ? new List<string>(items) : new List<string>();
            return SaveState(path, st);
        }

        public static bool SaveState(string path, IslandStoreState state)
        {
            if (string.IsNullOrEmpty(path)) return false;
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);

                List<string> cleanStash = SanitizeList(state != null ? state.Stash : null, MaxStashItems);
                List<string> cleanQuick = SanitizeList(state != null ? state.QuickApps : null, MaxQuickApps);
                bool customized = state != null && state.QuickAppsCustomized;

                Dictionary<string, object> root = new Dictionary<string, object>();
                root["version"] = 2;
                root["items"] = cleanStash.ToArray();
                root["quickApps"] = cleanQuick.ToArray();
                root["quickAppsCustomized"] = customized;

                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 4 * 1024 * 1024;
                string serialized = json.Serialize(root);

                // Atomic store persistence only (touches data\island-stash.json, never user files)
                string tmp = path + ".tmp";
                File.WriteAllText(tmp, serialized, new UTF8Encoding(false));
                if (File.Exists(path))
                {
                    try { File.Replace(tmp, path, null); }
                    catch (Exception)
                    {
                        File.Delete(path);
                        File.Move(tmp, path);
                    }
                }
                else
                {
                    File.Move(tmp, path);
                }
                return true;
            }
            catch (Exception ex)
            {
                Log.Write("island: stash save failed (" + path + "): " + ex.Message);
                return false;
            }
        }

        public static int MergePaths(List<string> stash, IEnumerable<string> incoming, out List<string> addedPaths)
        {
            addedPaths = new List<string>();
            if (stash == null || incoming == null) return 0;

            HashSet<string> existing = new HashSet<string>(stash, StringComparer.OrdinalIgnoreCase);
            List<string> toPrepend = new List<string>();
            foreach (string raw in incoming)
            {
                string s = (raw ?? "").Trim();
                if (s.Length == 0) continue;
                if (existing.Add(s))
                {
                    toPrepend.Add(s);
                    addedPaths.Add(s);
                }
            }

            if (toPrepend.Count == 0) return 0;

            for (int i = toPrepend.Count - 1; i >= 0; i--)
            {
                stash.Insert(0, toPrepend[i]);
            }
            if (stash.Count > MaxStashItems)
            {
                stash.RemoveRange(MaxStashItems, stash.Count - MaxStashItems);
            }
            return toPrepend.Count;
        }

        public static bool RemovePath(List<string> stash, string path)
        {
            if (stash == null || string.IsNullOrEmpty(path)) return false;
            for (int i = 0; i < stash.Count; i++)
            {
                if (string.Equals(stash[i], path, StringComparison.OrdinalIgnoreCase))
                {
                    stash.RemoveAt(i);
                    return true;
                }
            }
            return false;
        }

        public static int AddQuickApps(List<string> quickApps, IEnumerable<string> incoming, out List<string> addedPaths)
        {
            addedPaths = new List<string>();
            if (quickApps == null || incoming == null) return 0;

            HashSet<string> existing = new HashSet<string>(quickApps, StringComparer.OrdinalIgnoreCase);
            foreach (string raw in incoming)
            {
                if (quickApps.Count >= MaxQuickApps) break;
                string s = (raw ?? "").Trim();
                if (s.Length == 0) continue;
                if (existing.Add(s))
                {
                    quickApps.Add(s);
                    addedPaths.Add(s);
                }
            }
            return addedPaths.Count;
        }

        public static bool RemoveQuickApp(List<string> quickApps, string path)
        {
            return RemovePath(quickApps, path);
        }

        public static bool MoveQuickApp(List<string> quickApps, string path, int delta)
        {
            if (quickApps == null || string.IsNullOrEmpty(path) || delta == 0) return false;
            int idx = -1;
            for (int i = 0; i < quickApps.Count; i++)
            {
                if (string.Equals(quickApps[i], path, StringComparison.OrdinalIgnoreCase))
                {
                    idx = i;
                    break;
                }
            }
            if (idx < 0) return false;
            int step = delta < 0 ? -1 : 1;
            int nextIdx = idx + step;
            if (nextIdx < 0 || nextIdx >= quickApps.Count) return false;
            string item = quickApps[idx];
            quickApps[idx] = quickApps[nextIdx];
            quickApps[nextIdx] = item;
            return true;
        }

        public static string[] FilterExistingPaths(IEnumerable<string> paths)
        {
            List<string> result = new List<string>();
            if (paths == null) return result.ToArray();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string raw in paths)
            {
                string p = (raw ?? "").Trim();
                if (p.Length == 0 || !seen.Add(p)) continue;
                if (File.Exists(p) || Directory.Exists(p)) result.Add(p);
            }
            return result.ToArray();
        }
    }
}
