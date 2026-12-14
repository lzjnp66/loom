using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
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
        public const int MaxScale = 150;
        public const double GravityPxPerSec2 = 1650.0;
        public const double AirDragPerSec = 1.6;
        public const double WallRestitution = 0.45;
        public const double FloorRestitution = 0.32;
        public const double GroundSnapVelocity = 68.0;

        private static readonly Regex SkinIdPattern = new Regex("^[a-z0-9][a-z0-9_-]{0,47}$", RegexOptions.Compiled);
        private static readonly HashSet<string> AllowedAssetExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".png", ".webp", ".gif", ".svg", ".json", ".wav"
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

                    Dictionary<string, object> statesRaw = Dict(root, "states");
                    if (statesRaw == null || statesRaw.Count == 0)
                    {
                        Log.Write("pet: skip skin without states: " + id);
                        continue;
                    }

                    Dictionary<string, PetSkinStateInfo> parsedStates =
                        new Dictionary<string, PetSkinStateInfo>(StringComparer.OrdinalIgnoreCase);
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

                    PetSkinManifest m = new PetSkinManifest();
                    m.Id = id;
                    m.Name = (Str(root, "name") ?? id).Trim();
                    if (m.Name.Length == 0) m.Name = id;
                    m.Version = (Str(root, "version") ?? "1.0.0").Trim();
                    m.Author = (Str(root, "author") ?? "").Trim();
                    m.Renderer = (Str(root, "renderer") ?? "spritesheet").Trim().ToLowerInvariant();
                    m.FolderPath = Path.GetFullPath(dir);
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

        public static bool ImportSkinFolder(string sourceDir, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            if (string.IsNullOrEmpty(sourceDir) || !Directory.Exists(sourceDir))
            {
                error = "皮肤源目录不存在";
                return false;
            }
            string manifestPath = Path.Combine(sourceDir, "skin.json");
            if (!File.Exists(manifestPath))
            {
                error = "所选目录缺少 skin.json";
                return false;
            }

            try
            {
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 2 * 1024 * 1024;
                string raw = File.ReadAllText(manifestPath, new UTF8Encoding(false));
                Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                if (root == null)
                {
                    error = "skin.json 解析失败";
                    return false;
                }

                string folderFallback = Path.GetFileName(sourceDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                string id = DesktopPetPolicy.SanitizeSkinId(Str(root, "id"));
                if (id.Length == 0) id = DesktopPetPolicy.SanitizeSkinId(folderFallback);
                if (id.Length == 0)
                {
                    error = "皮肤 ID 无效（仅支持小写字母、数字、- 和 _）";
                    return false;
                }

                Dictionary<string, object> statesRaw = Dict(root, "states");
                if (statesRaw == null || statesRaw.Count == 0)
                {
                    error = "skin.json 缺少有效的 states 动作定义";
                    return false;
                }

                List<KeyValuePair<string, string>> filesToCopy = new List<KeyValuePair<string, string>>();
                foreach (KeyValuePair<string, object> kv in statesRaw)
                {
                    Dictionary<string, object> sd = kv.Value as Dictionary<string, object>;
                    if (sd == null) continue;
                    string relSheet = (Str(sd, "sheet") ?? "").Trim();
                    string fullSrc;
                    if (!DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relSheet, out fullSrc) || !File.Exists(fullSrc))
                    {
                        error = "皮肤资源校验失败或缺失：" + relSheet;
                        return false;
                    }
                    filesToCopy.Add(new KeyValuePair<string, string>(relSheet.Replace('/', Path.DirectorySeparatorChar), fullSrc));
                }
                if (filesToCopy.Count == 0)
                {
                    error = "skin.json 未包含有效的动作贴图";
                    return false;
                }

                string sfxSrcDir = Path.Combine(sourceDir, "sfx");
                if (Directory.Exists(sfxSrcDir))
                {
                    string[] wavs = Directory.GetFiles(sfxSrcDir, "*.wav", SearchOption.TopDirectoryOnly);
                    for (int i = 0; i < wavs.Length; i++)
                    {
                        string relWav = Path.Combine("sfx", Path.GetFileName(wavs[i]));
                        string fullWav;
                        if (DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relWav, out fullWav) && File.Exists(fullWav))
                        {
                            filesToCopy.Add(new KeyValuePair<string, string>(relWav, fullWav));
                        }
                    }
                }

                string skinsRoot = DefaultSkinsDir(petDir);
                string targetDir = Path.Combine(skinsRoot, id);
                Directory.CreateDirectory(targetDir);

                string targetManifest = Path.Combine(targetDir, "skin.json");
                if (!string.Equals(Path.GetFullPath(manifestPath), Path.GetFullPath(targetManifest), StringComparison.OrdinalIgnoreCase))
                {
                    File.Copy(manifestPath, targetManifest, true);
                }

                for (int i = 0; i < filesToCopy.Count; i++)
                {
                    string relNative = filesToCopy[i].Key;
                    string srcFile = filesToCopy[i].Value;
                    string dstFile = Path.Combine(targetDir, relNative);
                    string dstParent = Path.GetDirectoryName(dstFile);
                    if (!string.IsNullOrEmpty(dstParent)) Directory.CreateDirectory(dstParent);
                    if (!string.Equals(Path.GetFullPath(srcFile), Path.GetFullPath(dstFile), StringComparison.OrdinalIgnoreCase))
                    {
                        File.Copy(srcFile, dstFile, true);
                    }
                }

                importedId = id;
                return true;
            }
            catch (Exception ex)
            {
                error = "导入皮肤失败：" + ex.Message;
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
    }
}
