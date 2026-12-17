using System;
using System.Globalization;

namespace PenguinWall
{
    /// <summary>
    /// Where a wallpaper surface has to live: inside the desktop window tree, below the icons.
    ///
    /// Two layouts exist:
    ///  * legacy (Win7 .. early Win11): Progman is asked (undocumented message 0x052C) to spawn a
    ///    top level WorkerW that sits behind the icon host;
    ///  * new (Win11 22H2+, this machine): SHELLDLL_DefView hangs off Progman directly and the
    ///    wallpaper layer is a WorkerW *child* of Progman.
    /// </summary>
    internal static class DesktopHost
    {
        /// <summary>Why the last attach/adopt attempt failed, in words a user can act on.</summary>
        public static string LastError = "还没尝试";

        public static IntPtr Progman
        {
            get { return Native.FindWindow("Progman", null); }
        }

        /// <summary>Locates Explorer's SHELLDLL_DefView on Progman (Win11 22H2+) or WorkerW.</summary>
        public static IntPtr FindDefView()
        {
            IntPtr progman = Progman;
            if (progman != IntPtr.Zero)
            {
                IntPtr defView = Native.FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
                if (defView != IntPtr.Zero) return defView;
            }

            IntPtr found = IntPtr.Zero;
            Native.EnumWindows(delegate(IntPtr top, IntPtr lParam)
            {
                IntPtr defView = Native.FindWindowEx(top, IntPtr.Zero, "SHELLDLL_DefView", null);
                if (defView != IntPtr.Zero)
                {
                    found = defView;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        /// <summary>Locates the desktop SysListView32 icon container without injecting Explorer.</summary>
        public static IntPtr FindIconListView()
        {
            IntPtr defView = FindDefView();
            if (defView == IntPtr.Zero) return IntPtr.Zero;
            IntPtr lv = Native.FindWindowEx(defView, IntPtr.Zero, "SysListView32", "FolderView");
            if (lv != IntPtr.Zero) return lv;
            return Native.FindWindowEx(defView, IntPtr.Zero, "SysListView32", null);
        }

        public static IntPtr Attach()
        {
            IntPtr progman = Progman;
            if (progman == IntPtr.Zero)
            {
                LastError = "找不到桌面窗口 Progman；explorer.exe 没有在运行？";
                Log.Write("attach: no Progman window");
                return IntPtr.Zero;
            }

            // New layout first, and without asking Explorer for anything: 0x052C spawns an
            // extra WorkerW every time it is sent, which churns the desktop and makes the
            // surface disappear from under us.
            Log.Write("attach: progman=" + progman.ToString("X") + " children=" + DescribeChildren(progman));
            IntPtr defView = Native.FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (defView != IntPtr.Zero)
            {
                IntPtr childWorker = FindWorkerChildBehindDefView(progman, defView);
                if (childWorker != IntPtr.Zero)
                {
                    LastError = "ok";
                    Log.Write("attach: new layout, WorkerW child of Progman = " + childWorker.ToString("X"));
                    return childWorker;
                }
            }

            IntPtr ignore;
            Native.SendMessageTimeout(progman, Native.WM_SPAWN_WORKER, IntPtr.Zero, IntPtr.Zero,
                Native.SMTO_NORMAL, 1000, out ignore);

            defView = Native.FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (defView != IntPtr.Zero)
            {
                IntPtr childWorker = FindWorkerChildBehindDefView(progman, defView);
                if (childWorker != IntPtr.Zero)
                {
                    LastError = "ok";
                    Log.Write("attach: new layout after 0x052C, WorkerW = " + childWorker.ToString("X"));
                    return childWorker;
                }
            }

            IntPtr legacy = FindWorkerBehindIcons();
            if (legacy != IntPtr.Zero)
            {
                LastError = "ok";
                Log.Write("attach: legacy layout, top-level WorkerW = " + legacy.ToString("X"));
                return legacy;
            }

            // Some builds ignore 0x052C until the argument pair is 0xD/0x1 - retry once that way.
            Native.SendMessageTimeout(progman, Native.WM_SPAWN_WORKER, new IntPtr(0xD), new IntPtr(0x1),
                Native.SMTO_NORMAL, 1000, out ignore);
            legacy = FindWorkerBehindIcons();
            if (legacy != IntPtr.Zero)
            {
                LastError = "ok";
                Log.Write("attach: legacy layout via 0xD/0x1, WorkerW = " + legacy.ToString("X"));
                return legacy;
            }

            LastError = "找不到 WorkerW 壁纸层";
            Log.Write("attach: no WorkerW found at all, falling back to Progman");
            return progman;
        }

        private static IntPtr FindWorkerChildBehindDefView(IntPtr progman, IntPtr defView)
        {
            IntPtr firstBehind = IntPtr.Zero;
            IntPtr cur = defView;
            for (int i = 0; i < 16; i++)
            {
                cur = Native.FindWindowEx(progman, cur, "WorkerW", null);
                if (cur == IntPtr.Zero) break;
                if (firstBehind == IntPtr.Zero) firstBehind = cur;
                if (Native.IsWindowVisible(cur)) return cur;
            }
            if (firstBehind != IntPtr.Zero) return firstBehind;
            IntPtr first = Native.FindWindowEx(progman, IntPtr.Zero, "WorkerW", null);
            if (first != IntPtr.Zero)
                Log.Write("attach: warn WorkerW is above SHELLDLL_DefView (" + first.ToString("X") + ")");
            return first;
        }

        public static bool IsHostHealthy(IntPtr progman, IntPtr host, bool expectVisible, out string reason)
        {
            if (progman == IntPtr.Zero || !Native.IsWindow(progman))
            {
                reason = "progman invalid";
                return false;
            }
            if (Progman != progman)
            {
                reason = "progman changed";
                return false;
            }
            if (host == IntPtr.Zero || !Native.IsWindow(host))
            {
                reason = "host invalid";
                return false;
            }
            if (expectVisible && !Native.IsWindowVisible(host))
            {
                reason = "host hidden (" + host.ToString("X") + ")";
                return false;
            }
            if (host != progman)
            {
                IntPtr defView = Native.FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
                if (defView != IntPtr.Zero)
                {
                    IntPtr activeWorker = FindWorkerChildBehindDefView(progman, defView);
                    if (activeWorker != IntPtr.Zero && activeWorker != host)
                    {
                        reason = "workerW changed (attached=" + host.ToString("X")
                               + " active=" + activeWorker.ToString("X")
                               + " children=" + DescribeChildren(progman) + ")";
                        return false;
                    }
                }
                else
                {
                    IntPtr legacyWorker = FindWorkerBehindIcons();
                    if (legacyWorker != IntPtr.Zero && legacyWorker != host)
                    {
                        reason = "legacy workerW changed (attached=" + host.ToString("X")
                               + " active=" + legacyWorker.ToString("X") + ")";
                        return false;
                    }
                }
            }
            reason = null;
            return true;
        }

        internal static string DescribeChildren(IntPtr parent)
        {
            if (parent == IntPtr.Zero) return "none";
            System.Text.StringBuilder sb = new System.Text.StringBuilder();
            IntPtr child = IntPtr.Zero;
            for (int i = 0; i < 12; i++)
            {
                child = Native.FindWindowEx(parent, child, null, null);
                if (child == IntPtr.Zero) break;
                if (sb.Length > 0) sb.Append(",");
                sb.Append(Native.ClassOf(child))
                  .Append("(").Append(child.ToString("X"))
                  .Append(",vis=").Append(Native.IsWindowVisible(child) ? "1" : "0")
                  .Append(")");
            }
            return sb.Length == 0 ? "none" : sb.ToString();
        }

        private static IntPtr FindWorkerBehindIcons()
        {
            IntPtr worker = IntPtr.Zero;
            Native.EnumWindows(delegate(IntPtr top, IntPtr lParam)
            {
                IntPtr defView = Native.FindWindowEx(top, IntPtr.Zero, "SHELLDLL_DefView", null);
                if (defView != IntPtr.Zero)
                {
                    // The WorkerW right after the icon host in z-order is drawn underneath it.
                    worker = Native.FindWindowEx(IntPtr.Zero, top, "WorkerW", null);
                }
                return true;
            }, IntPtr.Zero);
            return worker;
        }

        public static POINT Origin(IntPtr host)
        {
            POINT p = new POINT();
            p.X = 0;
            p.Y = 0;
            Native.ClientToScreen(host, ref p);
            return p;
        }

        /// <summary>
        /// Turns one of our own top level windows into a child of the desktop host. CreateWindowEx
        /// refuses a foreign parent, but re-parenting afterwards is allowed.
        /// </summary>
        public static bool Adopt(IntPtr child, int x, int y, int width, int height, IntPtr host)
        {
            // SetParent returns the *previous* parent (NULL for a top level window), so ask the
            // window afterwards instead of trusting the return value.
            Native.SetParent(child, host);
            IntPtr ancestor = Native.GetAncestor(child, Native.GA_PARENT);
            int err = MarshalLastError();

            if (ancestor != host)
            {
                System.Threading.Thread.Sleep(150);
                Native.SetParent(child, host);
                ancestor = Native.GetAncestor(child, Native.GA_PARENT);
                err = MarshalLastError();
            }

            if (ancestor != host)
            {
                LastError = ExplainSetParentFailure(err);
                Log.Write("adopt: SetParent refused, err=" + err + " ancestor=" + ancestor.ToString("X"));
                return false;
            }

            int style = Native.GetWindowLong(child, Native.GWL_STYLE);
            style = (style & ~Native.WS_POPUP) | Native.WS_CHILD | Native.WS_VISIBLE;
            Native.SetWindowLong(child, Native.GWL_STYLE, style);

            Native.SetWindowPos(child, Native.HWND_TOP, x, y, width, height,
                Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW | Native.SWP_FRAMECHANGED);
            Log.Write("adopt: ok, child=" + child.ToString("X") + " host=" + host.ToString("X")
                      + " rect=" + x.ToString(CultureInfo.InvariantCulture) + "," + y.ToString(CultureInfo.InvariantCulture)
                      + " " + width + "x" + height);
            return true;
        }

        private static string ExplainSetParentFailure(int err)
        {
            if (err == 5)
            {
                int level = Native.IntegrityLevel();
                if (level == 0x1000)
                    return "桌面拒绝了挂载（错误 5 / 拒绝访问）。程序运行在低完整性级别，"
                         + "多半是因为它放在带 Low 完整性标签的文件夹里——把它整个移到普通目录"
                         + "（例如 E:\\loom）再运行。";
                return "桌面拒绝了挂载（错误 5 / 拒绝访问）。explorer 可能刚重启，稍等会自动重试。";
            }
            return "桌面拒绝了挂载（SetParent 错误 " + err + "）";
        }

        private static int MarshalLastError()
        {
            return System.Runtime.InteropServices.Marshal.GetLastWin32Error();
        }
    }
}
