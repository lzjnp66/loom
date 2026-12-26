using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    internal sealed class PetSkinStateInfo
    {
        public string Sheet = "";
        public int Frames = 1;
        public int Fps = 6;
        public bool Loop = true;
    }

    internal sealed class PetSkinManifest
    {
        public string Id = "";
        public string Name = "";
        public string Version = "1.0.0";
        public string Author = "";
        public string Renderer = "spritesheet";
        public string FolderPath = "";
        public string Live2DModelPath = "";
        public string OpenRigPath = "";
        public int FrameWidth = 160;
        public int FrameHeight = 160;
        public Rect HitBox = new Rect(46, 98, 148, 168);
        public Dictionary<string, PetSkinStateInfo> States =
            new Dictionary<string, PetSkinStateInfo>(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, object> RawJson = new Dictionary<string, object>();
        public long Revision;
    }

    internal sealed class DesktopPetState
    {
        public bool HasPosition;
        public double X;
        public double Y;
        public int Affection;
        public string LastSkin = "default-penguin";
    }

    internal sealed class PetPhysicsState
    {
        public double X;
        public double Y;
        public double Vx;
        public double Vy;
        public double Width = 240;
        public double Height = 280;
        public bool Grounded;
        public bool Active;
    }

    /// <summary>
    /// §3.7 P2 企鹅桌宠纯策略、皮肤路径安全、动态穿透判定与重力/吸附物理数学。
    /// </summary>
    internal static class DesktopPetPolicy
    {
        public const int DefaultWidth = 240;
        public const int DefaultHeight = 280;
        public const int MinWidth = 180;
        public const int MinHeight = 200;
        public const int MinScale = 75;
        public const int MaxScale = 200;
        public const double GravityPxPerSec2 = 1650.0;
        public const double AirDragPerSec = 1.6;
        public const double WallRestitution = 0.45;
        public const double FloorRestitution = 0.32;
        public const double GroundSnapVelocity = 68.0;

        private static readonly Regex SkinIdPattern = new Regex("^[a-z0-9][a-z0-9_-]{0,47}$", RegexOptions.Compiled);
        private static readonly HashSet<string> AllowedAssetExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".png", ".webp", ".gif", ".svg", ".json", ".wav",
            ".moc3", ".jpg", ".jpeg", ".mp3", ".ogg"
        };

        [StructLayout(LayoutKind.Sequential)]
        private struct APPBARDATA
        {
            public int cbSize;
            public IntPtr hWnd;
            public uint uCallbackMessage;
            public uint uEdge;
            public RECT rc;
            public IntPtr lParam;
        }

        private const uint ABM_GETSTATE = 0x00000004;
        private const int ABS_AUTOHIDE = 0x0000001;

        [DllImport("shell32.dll")]
        private static extern IntPtr SHAppBarMessage(uint dwMessage, ref APPBARDATA pData);

        public static int ClampScale(int value)
        {
            if (value < MinScale) return MinScale;
            if (value > MaxScale) return MaxScale;
            return value;
        }

        public static string NormalizeVoiceMode(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s == "sfx" || s == "tts") return s;
            return "off";
        }

        public static string SanitizeSkinId(string raw)
        {
            string s = (raw ?? "").Trim().ToLowerInvariant();
            if (s.Length == 0) return "";
            return SkinIdPattern.IsMatch(s) ? s : "";
        }

        public static bool IsAllowedSkinAssetExtension(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            string ext = Path.GetExtension(path);
            return !string.IsNullOrEmpty(ext) && AllowedAssetExts.Contains(ext);
        }

        public static string BuildSafeSkinId(string rawName, string fallbackPrefix)
        {
            string raw = (rawName ?? "").Trim();
            string prefix = Regex.Replace((fallbackPrefix ?? "skin").Trim().ToLowerInvariant(), "[^a-z0-9]+", "");
            if (prefix.Length == 0) prefix = "skin";
            if (prefix.Length > 12) prefix = prefix.Substring(0, 12);

            string slug = Regex.Replace(raw.ToLowerInvariant(), "[^a-z0-9_-]+", "-").Trim('-', '_');
            if (slug.Length > 48) slug = slug.Substring(0, 48).Trim('-', '_');
            string checkedSlug = SanitizeSkinId(slug);
            if (checkedSlug.Length > 0) return checkedSlug;

            string hashHex = "00000000";
            try
            {
                using (SHA256 sha = SHA256.Create())
                {
                    byte[] bytes = Encoding.UTF8.GetBytes(raw.Length > 0 ? raw : prefix);
                    byte[] digest = sha.ComputeHash(bytes);
                    StringBuilder sb = new StringBuilder(8);
                    for (int i = 0; i < 4; i++) sb.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                    hashHex = sb.ToString();
                }
            }
            catch (Exception) { }
            return SanitizeSkinId(prefix + "-" + hashHex);
        }

        public static bool IsSafeZipEntryPath(string entryFullName, out string normalizedRel)
        {
            normalizedRel = "";
            if (string.IsNullOrEmpty(entryFullName)) return false;
            if (entryFullName.IndexOf('\0') >= 0) return false;
            if (entryFullName.IndexOf(':') >= 0) return false;
            if (entryFullName.StartsWith("/", StringComparison.Ordinal) || entryFullName.StartsWith("\\", StringComparison.Ordinal)) return false;

            string slash = entryFullName.Replace('\\', '/');
            string[] parts = slash.Split(new char[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0) return false;
            for (int i = 0; i < parts.Length; i++)
            {
                string seg = parts[i];
                if (seg == "." || seg == ".." || seg.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
            }
            normalizedRel = string.Join("/", parts);
            return normalizedRel.Length > 0;
        }

        public static bool IsSafeSkinAssetPath(string skinDir, string relPath, out string fullPath)
        {
            fullPath = "";
            if (string.IsNullOrEmpty(skinDir) || string.IsNullOrEmpty(relPath)) return false;
            string trimmed = relPath.Trim();
            if (trimmed.Length == 0) return false;
            if (trimmed.IndexOf("://", StringComparison.Ordinal) >= 0) return false;
            if (trimmed.StartsWith("\\", StringComparison.Ordinal) || trimmed.StartsWith("/", StringComparison.Ordinal)) return false;
            if (trimmed.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
            if (Path.IsPathRooted(trimmed)) return false;

            string relNative = trimmed.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
            try
            {
                string dirFull = Path.GetFullPath(skinDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string combined = Path.GetFullPath(Path.Combine(dirFull, relNative));
                string prefix = dirFull + Path.DirectorySeparatorChar;
                if (!combined.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return false;
                string ext = Path.GetExtension(combined);
                if (string.IsNullOrEmpty(ext) || !AllowedAssetExts.Contains(ext)) return false;
                fullPath = combined;
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static bool IsPointInInteractiveRegion(
            double localX,
            double localY,
            Rect hitBox,
            Rect bubbleRect,
            bool bubbleVisible)
        {
            if (!hitBox.IsEmpty && hitBox.Width > 0 && hitBox.Height > 0)
            {
                if (localX >= hitBox.Left && localX <= hitBox.Right
                    && localY >= hitBox.Top && localY <= hitBox.Bottom)
                {
                    return true;
                }
            }
            if (bubbleVisible && !bubbleRect.IsEmpty && bubbleRect.Width > 0 && bubbleRect.Height > 0)
            {
                if (localX >= bubbleRect.Left && localX <= bubbleRect.Right
                    && localY >= bubbleRect.Top && localY <= bubbleRect.Bottom)
                {
                    return true;
                }
            }
            return false;
        }

        public static bool ShouldEnableClickThrough(
            bool clickThroughLocked,
            bool cursorNearWindow,
            bool cursorInInteractiveRegion)
        {
            if (clickThroughLocked) return true;
            if (!cursorNearWindow) return true;
            return !cursorInInteractiveRegion;
        }

        public static bool IsTaskbarAutoHide()
        {
            try
            {
                APPBARDATA abd = new APPBARDATA();
                abd.cbSize = Marshal.SizeOf(typeof(APPBARDATA));
                IntPtr res = SHAppBarMessage(ABM_GETSTATE, ref abd);
                return (((int)res.ToInt64()) & ABS_AUTOHIDE) != 0;
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static Rect ResolveWorkAreaDip(
            double centerDipX,
            double centerDipY,
            double dpiScaleX,
            double dpiScaleY)
        {
            double sx = dpiScaleX > 0.1 ? dpiScaleX : 1.0;
            double sy = dpiScaleY > 0.1 ? dpiScaleY : 1.0;
            try
            {
                System.Drawing.Point ptPx = new System.Drawing.Point(
                    (int)Math.Round(centerDipX * sx),
                    (int)Math.Round(centerDipY * sy));
                WF.Screen scr = WF.Screen.FromPoint(ptPx);
                System.Drawing.Rectangle wa = scr.WorkingArea;
                System.Drawing.Rectangle b = scr.Bounds;
                double left = wa.Left / sx;
                double top = wa.Top / sy;
                double right = wa.Right / sx;
                double bottom = wa.Bottom / sy;
                if (IsTaskbarAutoHide() && wa.Bottom >= b.Bottom)
                {
                    bottom = Math.Max(top + MinHeight, bottom - 2.0);
                }
                return new Rect(left, top, Math.Max(MinWidth, right - left), Math.Max(MinHeight, bottom - top));
            }
            catch (Exception)
            {
                return SystemParameters.WorkArea;
            }
        }

        public static Point ComputeDefaultTaskbarPosition(double width, double height, Rect workArea)
        {
            double x = workArea.Right - width - 36.0;
            double y = workArea.Bottom - height;
            return ClampToWorkArea(x, y, width, height, workArea);
        }

        public static Point ClampToWorkArea(double x, double y, double width, double height, Rect workArea)
        {
            double minX = workArea.Left + 4.0;
            double maxX = Math.Max(minX, workArea.Right - width - 4.0);
            double minY = workArea.Top + 4.0;
            double maxY = Math.Max(minY, workArea.Bottom - height);

            double cx = double.IsNaN(x) || double.IsInfinity(x) ? minX : x;
            double cy = double.IsNaN(y) || double.IsInfinity(y) ? maxY : y;
            if (cx < minX) cx = minX;
            if (cx > maxX) cx = maxX;
            if (cy < minY) cy = minY;
            if (cy > maxY) cy = maxY;
            return new Point(Math.Round(cx, 1), Math.Round(cy, 1));
        }

        public static void StepPhysics(PetPhysicsState state, double dtSec, Rect workArea)
        {
            if (state == null || !state.Active) return;
            double dt = dtSec;
            if (dt <= 0) return;
            if (dt > 0.05) dt = 0.05;

            double minX = workArea.Left + 4.0;
            double maxX = Math.Max(minX, workArea.Right - state.Width - 4.0);
            double minY = workArea.Top + 4.0;
            double floorY = Math.Max(minY, workArea.Bottom - state.Height);

            double drag = Math.Max(0.0, 1.0 - AirDragPerSec * dt);
            state.Vx *= drag;
            state.Vy += GravityPxPerSec2 * dt;

            state.X += state.Vx * dt;
            state.Y += state.Vy * dt;

            if (state.X < minX)
            {
                state.X = minX;
                state.Vx = Math.Abs(state.Vx) * WallRestitution;
            }
            else if (state.X > maxX)
            {
                state.X = maxX;
                state.Vx = -Math.Abs(state.Vx) * WallRestitution;
            }

            if (state.Y < minY)
            {
                state.Y = minY;
                state.Vy = Math.Abs(state.Vy) * WallRestitution;
            }

            if (state.Y >= floorY)
            {
                state.Y = floorY;
                if (Math.Abs(state.Vy) <= GroundSnapVelocity)
                {
                    state.Vy = 0;
                    state.Vx *= 0.65;
                    if (Math.Abs(state.Vx) < 12.0)
                    {
                        state.Vx = 0;
                        state.Grounded = true;
                        state.Active = false;
                        return;
                    }
                }
                else
                {
                    state.Vy = -Math.Abs(state.Vy) * FloorRestitution;
                    state.Vx *= 0.82;
                }
                state.Grounded = Math.Abs(state.Vy) < 1.0;
            }
            else
            {
                state.Grounded = false;
            }
        }
    }

    /// <summary>
    /// 音游应援/打气冷却策略（冷却 >= 2.5s 防刷屏）。
    /// </summary>
    internal sealed class PetCheerPolicy
    {
        public const double MinCheerCooldownMs = 2500.0;

        private static readonly string[] PerfectLines = new string[]
        {
            "太强啦！连续 Perfect 节奏稳得像节拍器♪",
            "哇！手感火热，继续保持这个连击！",
            "漂亮！每一个重音都踩在点上！",
            "小企鹅给你比心！节奏大师就是你~"
        };

        private static readonly string[] MilestoneLines = new string[]
        {
            "{0} 连击达成！小企鹅挥荧光棒打气！",
            "Combo {0}！全场霓虹为你闪烁✨",
            "连击 {0}！别停下来，节拍超带感！"
        };

        private DateTime _lastCheerUtc = DateTime.MinValue;
        private int _perfectStreak;
        private int _lineCursor;

        public void Reset()
        {
            _lastCheerUtc = DateTime.MinValue;
            _perfectStreak = 0;
        }

        public bool EvaluateJudge(DateTime nowUtc, string judge, int combo, out string bubbleText)
        {
            bubbleText = null;
            string norm = (judge ?? "").Trim().ToLowerInvariant();
            if (norm == "perfect")
            {
                _perfectStreak++;
            }
            else if (norm == "miss")
            {
                _perfectStreak = 0;
                return false;
            }
            else
            {
                _perfectStreak = 0;
                return false;
            }

            if (_perfectStreak < 5) return false;
            if (_lastCheerUtc != DateTime.MinValue
                && (nowUtc - _lastCheerUtc).TotalMilliseconds < MinCheerCooldownMs)
            {
                return false;
            }
            _lastCheerUtc = nowUtc;
            _perfectStreak = 0;
            bubbleText = PerfectLines[(_lineCursor++) % PerfectLines.Length];
            return true;
        }

        public bool EvaluateComboMilestone(DateTime nowUtc, int combo, out string bubbleText)
        {
            bubbleText = null;
            if (combo < 10) return false;
            if (_lastCheerUtc != DateTime.MinValue
                && (nowUtc - _lastCheerUtc).TotalMilliseconds < MinCheerCooldownMs)
            {
                return false;
            }
            _lastCheerUtc = nowUtc;
            string tpl = MilestoneLines[(_lineCursor++) % MilestoneLines.Length];
            bubbleText = string.Format(CultureInfo.InvariantCulture, tpl, combo);
            return true;
        }

        public static void EvaluateResult(
            string grade,
            int score,
            int maxCombo,
            out string stateName,
            out string bubbleText)
        {
            string g = (grade ?? "C").Trim().ToUpperInvariant();
            if (g == "S" || g == "A")
            {
                stateName = "happy";
                bubbleText = string.Format(
                    CultureInfo.InvariantCulture,
                    "太棒了！{0} 级通关 · {1} 分（最大连击 {2}）🎉",
                    g, score, maxCombo);
            }
            else
            {
                stateName = "cheer";
                bubbleText = string.Format(
                    CultureInfo.InvariantCulture,
                    "辛苦啦！拿到 {0} 级 · {1} 分，下把冲 S 级！",
                    g, score);
            }
        }
    }

    /// <summary>
    /// 皮肤扫描与桌宠状态持久化（data\desktop-pet.json）。
    /// </summary>
    internal static class DesktopPetStore
    {
        public static string DefaultPetDir()
        {
            return Path.Combine(DesktopWidgetStore.DefaultWidgetsDir(), "penguin-pet");
        }

        public static string DefaultSkinsDir(string petDir)
        {
            return Path.Combine(petDir ?? DefaultPetDir(), "skins");
        }

        public static List<PetSkinManifest> DiscoverSkins(string petDir)
        {
            List<PetSkinManifest> list = new List<PetSkinManifest>();
            string skinsRoot = DefaultSkinsDir(petDir);
            if (string.IsNullOrEmpty(skinsRoot) || !Directory.Exists(skinsRoot)) return list;

            string[] dirs;
            try { dirs = Directory.GetDirectories(skinsRoot); }
            catch (Exception ex)
            {
                Log.Write("pet: scan skins failed: " + ex.Message);
                return list;
            }

            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = 2 * 1024 * 1024;
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (string dir in dirs)
            {
                string folderName = Path.GetFileName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                string id = DesktopPetPolicy.SanitizeSkinId(folderName);
                if (id.Length == 0)
                {
                    Log.Write("pet: skip skin folder with invalid id: " + folderName);
                    continue;
                }
                string manifestPath = Path.Combine(dir, "skin.json");
                if (!File.Exists(manifestPath)) continue;

                try
                {
                    string raw = File.ReadAllText(manifestPath, new UTF8Encoding(false));
                    Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                    if (root == null) continue;
                    if (!seen.Add(id)) continue;

                    string renderer = (Str(root, "renderer") ?? "spritesheet").Trim().ToLowerInvariant();
                    if (renderer == "gif" || renderer == "image") renderer = "animated";
                    if (renderer == "orig") renderer = "openrig";

                    Dictionary<string, PetSkinStateInfo> parsedStates =
                        new Dictionary<string, PetSkinStateInfo>(StringComparer.OrdinalIgnoreCase);
                    string live2dModelRel = "";
                    string openRigRel = "";

                    if (renderer == "live2d")
                    {
                        Dictionary<string, object> l2d = Dict(root, "live2d");
                        string rawModel = (Str(l2d, "model") ?? "").Trim();
                        string l2dErr;
                        if (!ValidateLive2DModelFiles(dir, rawModel, out l2dErr))
                        {
                            Log.Write("pet: skip live2d skin '" + id + "': " + l2dErr);
                            continue;
                        }
                        live2dModelRel = rawModel.Replace('\\', '/');
                    }
                    else if (renderer == "openrig")
                    {
                        Dictionary<string, object> orig = Dict(root, "openrig");
                        string rawRig = (Str(orig, "rig") ?? "").Trim();
                        string origErr;
                        if (!ValidateOpenRigFiles(dir, rawRig, out origErr))
                        {
                            Log.Write("pet: skip openrig skin '" + id + "': " + origErr);
                            continue;
                        }
                        openRigRel = rawRig.Replace('\\', '/');
                    }
                    else
                    {
                        Dictionary<string, object> statesRaw = Dict(root, "states");
                        if (statesRaw == null || statesRaw.Count == 0)
                        {
                            Log.Write("pet: skip skin without states: " + id);
                            continue;
                        }

                        bool allAssetsSafe = true;
                        foreach (KeyValuePair<string, object> kv in statesRaw)
                        {
                            Dictionary<string, object> sd = kv.Value as Dictionary<string, object>;
                            if (sd == null) continue;
                            string relSheet = (Str(sd, "sheet") ?? "").Trim();
                            string fullSheet;
                            if (!DesktopPetPolicy.IsSafeSkinAssetPath(dir, relSheet, out fullSheet) || !File.Exists(fullSheet))
                            {
                                Log.Write("pet: skip skin '" + id + "' due to unsafe/missing asset '" + relSheet + "'");
                                allAssetsSafe = false;
                                break;
                            }
                            PetSkinStateInfo info = new PetSkinStateInfo();
                            info.Sheet = relSheet.Replace('\\', '/');
                            info.Frames = Math.Max(1, Int(sd, "frames", 1));
                            info.Fps = Math.Max(1, Math.Min(60, Int(sd, "fps", 6)));
                            info.Loop = Bool(sd, "loop", true);
                            parsedStates[kv.Key] = info;
                        }
                        if (!allAssetsSafe || parsedStates.Count == 0) continue;
                    }

                    PetSkinManifest m = new PetSkinManifest();
                    m.Id = id;
                    m.Name = (Str(root, "name") ?? id).Trim();
                    if (m.Name.Length == 0) m.Name = id;
                    m.Version = (Str(root, "version") ?? "1.0.0").Trim();
                    m.Author = (Str(root, "author") ?? "").Trim();
                    m.Renderer = renderer;
                    m.FolderPath = Path.GetFullPath(dir);
                    m.Live2DModelPath = live2dModelRel;
                    m.OpenRigPath = openRigRel;
                    m.FrameWidth = Math.Max(32, Int(root, "frameWidth", 160));
                    m.FrameHeight = Math.Max(32, Int(root, "frameHeight", 160));
                    Dictionary<string, object> hb = Dict(root, "hitBox");
                    if (hb != null)
                    {
                        double hx = Num(hb, "x", 46);
                        double hy = Num(hb, "y", 98);
                        double hw = Math.Max(40, Num(hb, "w", 148));
                        double hh = Math.Max(40, Num(hb, "h", 168));
                        m.HitBox = new Rect(hx, hy, hw, hh);
                    }
                    m.States = parsedStates;
                    m.RawJson = root;
                    m.Revision = ComputeSkinRevision(m.FolderPath, manifestPath);
                    list.Add(m);
                }
                catch (Exception ex)
                {
                    Log.Write("pet: skip invalid skin '" + folderName + "': " + ex.Message);
                }
            }

            list.Sort(delegate(PetSkinManifest a, PetSkinManifest b)
            {
                bool aDef = string.Equals(a.Id, "default-penguin", StringComparison.OrdinalIgnoreCase);
                bool bDef = string.Equals(b.Id, "default-penguin", StringComparison.OrdinalIgnoreCase);
                if (aDef != bDef) return aDef ? -1 : 1;
                return StringComparer.OrdinalIgnoreCase.Compare(a.Id, b.Id);
            });
            return list;
        }

        private static long ComputeSkinRevision(string dir, string manifestPath)
        {
            long maxTicks = 0;
            try
            {
                maxTicks = Math.Max(maxTicks, File.GetLastWriteTimeUtc(manifestPath).Ticks);
                string[] files = Directory.GetFiles(dir, "*.*", SearchOption.AllDirectories);
                foreach (string f in files)
                {
                    long t = File.GetLastWriteTimeUtc(f).Ticks;
                    if (t > maxTicks) maxTicks = t;
                }
            }
            catch (Exception) { }
            return maxTicks;
        }

        public static DesktopPetState LoadState(string storePath)
        {
            DesktopPetState state = new DesktopPetState();
            if (string.IsNullOrEmpty(storePath) || !File.Exists(storePath)) return state;
            try
            {
                string raw = File.ReadAllText(storePath, new UTF8Encoding(false));
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 1024 * 1024;
                Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                if (root == null) return state;
                state.HasPosition = Bool(root, "hasPosition", false);
                state.X = Num(root, "x", 0.0);
                state.Y = Num(root, "y", 0.0);
                state.Affection = Math.Max(0, Int(root, "affection", 0));
                string skin = DesktopPetPolicy.SanitizeSkinId(Str(root, "lastSkin"));
                if (skin.Length > 0) state.LastSkin = skin;
            }
            catch (Exception ex)
            {
                Log.Write("pet: load state failed (" + storePath + "): " + ex.Message);
            }
            return state;
        }

        public static bool SaveState(string storePath, DesktopPetState state)
        {
            if (string.IsNullOrEmpty(storePath) || state == null) return false;
            try
            {
                string dir = Path.GetDirectoryName(storePath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);

                Dictionary<string, object> root = new Dictionary<string, object>();
                root["version"] = 1;
                root["hasPosition"] = state.HasPosition;
                root["x"] = Math.Round(state.X, 1);
                root["y"] = Math.Round(state.Y, 1);
                root["affection"] = Math.Max(0, state.Affection);
                root["lastSkin"] = DesktopPetPolicy.SanitizeSkinId(state.LastSkin);

                JavaScriptSerializer json = new JavaScriptSerializer();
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
                Log.Write("pet: save state failed (" + storePath + "): " + ex.Message);
                return false;
            }
        }

        public static string CombineRelPath(string relDir, string childRel)
        {
            string c = (childRel ?? "").Trim().Replace('\\', '/');
            if (c.Length == 0) return "";
            if (string.IsNullOrEmpty(relDir)) return c;
            string d = relDir.Trim().Replace('\\', '/').Trim('/');
            return d.Length == 0 ? c : (d + "/" + c);
        }

        public static bool CollectLive2DReferences(
            string modelJsonText,
            string modelRelDir,
            out List<string> requiredRelPaths,
            out List<string> optionalRelPaths,
            out Dictionary<string, object> rawModelJson,
            out string error)
        {
            requiredRelPaths = new List<string>();
            optionalRelPaths = new List<string>();
            rawModelJson = null;
            error = "";
            if (string.IsNullOrEmpty(modelJsonText))
            {
                error = "Live2D model3.json 内容为空";
                return false;
            }
            try
            {
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 4 * 1024 * 1024;
                rawModelJson = json.Deserialize<Dictionary<string, object>>(modelJsonText);
            }
            catch (Exception ex)
            {
                error = "Live2D model3.json 解析失败：" + ex.Message;
                return false;
            }
            if (rawModelJson == null)
            {
                error = "Live2D model3.json 格式无效";
                return false;
            }
            Dictionary<string, object> refs = Dict(rawModelJson, "FileReferences");
            if (refs == null)
            {
                error = "model3.json 缺少 FileReferences 字段";
                return false;
            }

            string moc = (Str(refs, "Moc") ?? "").Trim();
            if (moc.Length == 0 || !moc.EndsWith(".moc3", StringComparison.OrdinalIgnoreCase))
            {
                error = "model3.json 缺少有效的 .moc3 文件引用";
                return false;
            }
            requiredRelPaths.Add(CombineRelPath(modelRelDir, moc));

            object texObj;
            if (!refs.TryGetValue("Textures", out texObj) || texObj == null)
            {
                error = "model3.json 缺少 Textures 贴图列表";
                return false;
            }
            System.Collections.ArrayList texList = texObj as System.Collections.ArrayList;
            object[] texArr = texObj as object[];
            if (texList != null)
            {
                for (int i = 0; i < texList.Count; i++)
                {
                    string tp = Convert.ToString(texList[i] ?? "", CultureInfo.InvariantCulture).Trim();
                    if (tp.Length > 0) requiredRelPaths.Add(CombineRelPath(modelRelDir, tp));
                }
            }
            else if (texArr != null)
            {
                for (int i = 0; i < texArr.Length; i++)
                {
                    string tp = Convert.ToString(texArr[i] ?? "", CultureInfo.InvariantCulture).Trim();
                    if (tp.Length > 0) requiredRelPaths.Add(CombineRelPath(modelRelDir, tp));
                }
            }
            if (requiredRelPaths.Count < 2)
            {
                error = "model3.json 至少需要 1 张有效贴图";
                return false;
            }

            string[] singleOptKeys = new string[] { "Physics", "Pose", "DisplayInfo", "UserData" };
            for (int i = 0; i < singleOptKeys.Length; i++)
            {
                string opt = (Str(refs, singleOptKeys[i]) ?? "").Trim();
                if (opt.Length > 0) optionalRelPaths.Add(CombineRelPath(modelRelDir, opt));
            }

            List<Dictionary<string, object>> exprItems = DictList(refs, "Expressions");
            for (int i = 0; i < exprItems.Count; i++)
            {
                string ef = (Str(exprItems[i], "File") ?? "").Trim();
                if (ef.Length > 0) optionalRelPaths.Add(CombineRelPath(modelRelDir, ef));
            }

            Dictionary<string, object> motions = Dict(refs, "Motions");
            if (motions != null)
            {
                foreach (KeyValuePair<string, object> mkv in motions)
                {
                    List<Dictionary<string, object>> mList = AsDictList(mkv.Value);
                    for (int i = 0; i < mList.Count; i++)
                    {
                        string mf = (Str(mList[i], "File") ?? "").Trim();
                        if (mf.Length > 0) optionalRelPaths.Add(CombineRelPath(modelRelDir, mf));
                        string ms = (Str(mList[i], "Sound") ?? "").Trim();
                        if (ms.Length > 0) optionalRelPaths.Add(CombineRelPath(modelRelDir, ms));
                    }
                }
            }
            return true;
        }

        public static bool ValidateLive2DModelFiles(string skinDir, string relModelPath, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(relModelPath) || !relModelPath.EndsWith(".model3.json", StringComparison.OrdinalIgnoreCase))
            {
                error = "live2d.model 必须是安全的 .model3.json 相对路径";
                return false;
            }
            string fullModel;
            if (!DesktopPetPolicy.IsSafeSkinAssetPath(skinDir, relModelPath, out fullModel) || !File.Exists(fullModel))
            {
                error = "Live2D model3.json 缺失或路径不安全：" + relModelPath;
                return false;
            }
            string modelRelDir = Path.GetDirectoryName(relModelPath.Replace('/', Path.DirectorySeparatorChar)) ?? "";
            modelRelDir = modelRelDir.Replace('\\', '/');
            string text;
            try { text = File.ReadAllText(fullModel, new UTF8Encoding(false)); }
            catch (Exception ex)
            {
                error = "读取 model3.json 失败：" + ex.Message;
                return false;
            }

            List<string> reqPaths;
            List<string> optPaths;
            Dictionary<string, object> rawModel;
            if (!CollectLive2DReferences(text, modelRelDir, out reqPaths, out optPaths, out rawModel, out error))
            {
                return false;
            }
            for (int i = 0; i < reqPaths.Count; i++)
            {
                string fullReq;
                if (!DesktopPetPolicy.IsSafeSkinAssetPath(skinDir, reqPaths[i], out fullReq) || !File.Exists(fullReq))
                {
                    error = "Live2D 必需资源缺失或路径不安全：" + reqPaths[i];
                    return false;
                }
            }
            for (int i = 0; i < optPaths.Count; i++)
            {
                string fullOpt;
                if (!DesktopPetPolicy.IsSafeSkinAssetPath(skinDir, optPaths[i], out fullOpt))
                {
                    error = "Live2D 可选资源路径不安全：" + optPaths[i];
                    return false;
                }
            }
            return true;
        }

        public static bool CollectOpenRigReferences(
            string rigJsonText,
            string rigRelDir,
            out List<string> requiredRelPaths,
            out Dictionary<string, object> rawRigJson,
            out string error)
        {
            requiredRelPaths = new List<string>();
            rawRigJson = null;
            error = "";
            if (string.IsNullOrEmpty(rigJsonText))
            {
                error = "OpenRig rig.json 内容为空";
                return false;
            }
            try
            {
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 8 * 1024 * 1024;
                rawRigJson = json.Deserialize<Dictionary<string, object>>(rigJsonText);
            }
            catch (Exception ex)
            {
                error = "OpenRig rig.json 解析失败：" + ex.Message;
                return false;
            }
            if (rawRigJson == null)
            {
                error = "OpenRig rig.json 格式无效";
                return false;
            }
            Dictionary<string, object> assets = Dict(rawRigJson, "assets");
            if (assets == null || assets.Count == 0)
            {
                error = "rig.json 缺少有效的 assets 贴图定义";
                return false;
            }
            object nodesObj;
            List<Dictionary<string, object>> nodes = rawRigJson.TryGetValue("nodes", out nodesObj)
                ? AsDictList(nodesObj)
                : new List<Dictionary<string, object>>();
            if (nodes.Count == 0)
            {
                error = "rig.json 缺少有效的 nodes 图层节点";
                return false;
            }

            foreach (KeyValuePair<string, object> kv in assets)
            {
                Dictionary<string, object> assetDef = kv.Value as Dictionary<string, object>;
                string rawPath = (Str(assetDef, "path") ?? "").Trim();
                if (rawPath.Length == 0)
                {
                    error = "rig.json 资源项缺少 path：" + kv.Key;
                    return false;
                }
                if (rawPath.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
                    || rawPath.IndexOf("://", StringComparison.Ordinal) >= 0
                    || rawPath.StartsWith("/", StringComparison.Ordinal)
                    || rawPath.StartsWith("\\", StringComparison.Ordinal)
                    || rawPath.IndexOf("..", StringComparison.Ordinal) >= 0
                    || Path.IsPathRooted(rawPath))
                {
                    error = "rig.json 资源路径不安全或不支持外链：" + rawPath;
                    return false;
                }
                requiredRelPaths.Add(CombineRelPath(rigRelDir, rawPath));
            }
            return true;
        }

        public static bool ValidateOpenRigFiles(string skinDir, string relRigPath, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(relRigPath) || !relRigPath.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
            {
                error = "openrig.rig 必须是安全的 .json 相对路径";
                return false;
            }
            string fullRig;
            if (!DesktopPetPolicy.IsSafeSkinAssetPath(skinDir, relRigPath, out fullRig) || !File.Exists(fullRig))
            {
                error = "OpenRig rig.json 缺失或路径不安全：" + relRigPath;
                return false;
            }
            string rigRelDir = (Path.GetDirectoryName(relRigPath.Replace('/', Path.DirectorySeparatorChar)) ?? "").Replace('\\', '/');
            string text;
            try { text = File.ReadAllText(fullRig, new UTF8Encoding(false)); }
            catch (Exception ex)
            {
                error = "读取 rig.json 失败：" + ex.Message;
                return false;
            }
            List<string> reqPaths;
            Dictionary<string, object> rawRig;
            if (!CollectOpenRigReferences(text, rigRelDir, out reqPaths, out rawRig, out error))
            {
                return false;
            }
            for (int i = 0; i < reqPaths.Count; i++)
            {
                string fullReq;
                if (!DesktopPetPolicy.IsSafeSkinAssetPath(skinDir, reqPaths[i], out fullReq) || !File.Exists(fullReq))
                {
                    error = "OpenRig 必需资源缺失或路径不安全：" + reqPaths[i];
                    return false;
                }
            }
            return true;
        }

        public static bool ImportSkinFolder(string sourceDir, string petDir, out string importedId, out string error)
        {
            return DesktopPetSkinImporter.ImportSkinFromPath(sourceDir, petDir, out importedId, out error);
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

        internal static Dictionary<string, object> Dict(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v)) return null;
            return v as Dictionary<string, object>;
        }

        internal static List<Dictionary<string, object>> DictList(Dictionary<string, object> d, string key)
        {
            if (d == null) return new List<Dictionary<string, object>>();
            object v;
            if (!d.TryGetValue(key, out v)) return new List<Dictionary<string, object>>();
            return AsDictList(v);
        }

        internal static List<Dictionary<string, object>> AsDictList(object v)
        {
            List<Dictionary<string, object>> res = new List<Dictionary<string, object>>();
            if (v == null) return res;
            System.Collections.ArrayList al = v as System.Collections.ArrayList;
            if (al != null)
            {
                for (int i = 0; i < al.Count; i++)
                {
                    Dictionary<string, object> item = al[i] as Dictionary<string, object>;
                    if (item != null) res.Add(item);
                }
                return res;
            }
            object[] arr = v as object[];
            if (arr != null)
            {
                for (int i = 0; i < arr.Length; i++)
                {
                    Dictionary<string, object> item = arr[i] as Dictionary<string, object>;
                    if (item != null) res.Add(item);
                }
            }
            return res;
        }

        internal static string StrPub(Dictionary<string, object> d, string key)
        {
            return Str(d, key);
        }
    }
}
