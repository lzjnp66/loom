using System;
using System.IO;
using System.Threading;
using System.Windows;
using System.Windows.Threading;

namespace PenguinWall
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Options options = Options.Parse(args);
            Log.Open(options.LogPath);
            Log.Write("Loom start pid=" + System.Diagnostics.Process.GetCurrentProcess().Id
                      + " args=" + string.Join(" ", args)
                      + " integrity=" + Native.IntegrityLevel().ToString("X"));

            // --library-selftest: pure logic, no window at all. Runs before the integrity check so
            // it works from the low-integrity source folder too.
            if (!string.IsNullOrEmpty(options.LibrarySelftestFolder))
            {
                return LibrarySelfTest.Run(options.LibrarySelftestFolder, options.LibrarySelftestTracks);
            }
            if (options.M40SelfTest)
            {
                return M40SelfTest.Run();
            }
            if (options.ShelfSelfTest)
            {
                return DesktopShelfSelfTest.Run();
            }
            if (options.IslandSelfTest)
            {
                return DynamicIslandSelfTest.Run();
            }
            if (options.WidgetsSelfTest)
            {
                return DesktopWidgetSelfTest.Run();
            }
            if (options.VideoV3SelfTest)
            {
                return VideoV3SelfTest.Run();
            }
            if (options.ReaderR3SelfTest)
            {
                return ReaderR3SelfTest.Run();
            }
            if (options.PetSelfTest)
            {
                return DesktopPetSelfTest.Run();
            }
            if (options.TapperSelfTest)
            {
                return LyricTapperSelfTest.Run();
            }

            // Low integrity: the desktop refuses the surface with error 5 and the panel cannot
            // even write its own files. Nothing this process can do makes the shell start a
            // medium copy for it, so the only useful output is the path to run instead.
            if (Relocate.IsLowIntegrity())
            {
                string deployed = Relocate.FindDeployedCopy();
                Log.Write("Loom: low integrity, deployed copy = " + (deployed ?? "none"));
                if (!options.NoDialog)
                    Dialogs.ShowMessage(
                        null,
                        "这一份程序带“低完整性”标签：Windows 会拒绝把壁纸贴到桌面上，面板也写不了自己的文件。\r\n\r\n" +
                        "请直接双击这个文件运行：\r\n" +
                        (deployed ?? "E:\\loom\\Loom.exe") + "\r\n\r\n" +
                        "（源码目录 E:\\workspace 带这个标签，编译产物不要在那里直接运行；" +
                        "build.cmd 编译后会自动部署一份到上面的位置。）",
                        "Loom · 织境", MessageBoxImage.Warning);
                return 0;
            }

            bool first;
            using (Mutex mutex = new Mutex(true, @"Global\PenguinWall2.SingleInstance", out first))
            {
                if (!first)
                {
                    Log.Write("another instance is already running");
                    if (!options.NoDialog && !options.StartHidden && !options.SilentIfRunning)
                    {
                        Dialogs.ShowMessage(
                            null,
                            "Loom · 织境 已经在运行了。\r\n\r\n" +
                            "控制面板在任务栏右下角的托盘里，双击托盘里的 Loom 图标就能打开。",
                            "Loom · 织境", MessageBoxImage.Information);
                    }
                    return 0;
                }

                Application application = new Application();
                application.ShutdownMode = ShutdownMode.OnExplicitShutdown;

                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string iniPath = Path.Combine(baseDir, "loom.ini");
                string legacyIniPath = Path.Combine(baseDir, "penguin-wall.ini");
                if (!File.Exists(iniPath) && File.Exists(legacyIniPath))
                {
                    try
                    {
                        File.Copy(legacyIniPath, iniPath, false);
                        Log.Write("Loom: migrated penguin-wall.ini -> loom.ini");
                    }
                    catch (Exception)
                    {
                        iniPath = legacyIniPath;
                    }
                }
                Settings config = Settings.Load(iniPath);

                Engine engine = new Engine(application.Dispatcher, config, options);
                MainWindow window = new MainWindow(engine, options);
                application.MainWindow = window;
                TrayIcon tray = options.NoTray ? null : new TrayIcon(engine, window, delegate { application.Shutdown(); });
                if (tray != null && !options.NoDialog)
                {
                    window.BackgroundNotify = delegate(string msg, bool warn) { tray.ShowBalloon(msg, warn); };
                }

                engine.Start();

                if (options.StartHidden)
                {
                    // Show/hide once so the WebView2 panel is created and ready when the user
                    // opens it from the tray.
                    window.Show();
                    window.Hide();
                }
                else
                {
                    window.Show();
                }

                if (!string.IsNullOrEmpty(options.Snapshot))
                {
                    After(application.Dispatcher, 6.0, delegate { engine.Snapshot(options.Snapshot); });
                }

                if (!string.IsNullOrEmpty(options.LyricShot))
                {
                    After(application.Dispatcher, 8.0, delegate { engine.SnapshotLyric(options.LyricShot); });
                }

                if (!string.IsNullOrEmpty(options.Shot))
                {
                    After(application.Dispatcher, 5.0, delegate
                    {
                        window.CaptureWindow(options.Shot);
                        After(application.Dispatcher, 0.5, delegate { application.Shutdown(); });
                    });
                }

                if (!string.IsNullOrEmpty(options.EvalFile))
                {
                    string code = File.ReadAllText(options.EvalFile);
                    After(application.Dispatcher, 4.0, delegate { window.Evaluate(code); });
                }

                if (!string.IsNullOrEmpty(options.UiShot))
                {
                    After(application.Dispatcher, options.UiShotAt > 0 ? options.UiShotAt : 5.0, delegate
                    {
                        window.CapturePage(options.UiShot);
                        After(application.Dispatcher, 1.2, delegate { application.Shutdown(); });
                    });
                }

                if (!string.IsNullOrEmpty(options.DesktopShot))
                {
                    After(application.Dispatcher, 8.0, delegate
                    {
                        CaptureScreen(options.DesktopShot);
                        if (options.Seconds <= 0) application.Shutdown();
                    });
                }

                if (options.Seconds > 0)
                {
                    Log.Write("auto stop after " + options.Seconds + "s");
                    After(application.Dispatcher, options.Seconds, delegate { application.Shutdown(); });
                }

                try
                {
                    application.Run();
                }
                finally
                {
                    Log.Write("exit");
                    engine.Dispose();
                    if (tray != null) tray.Dispose();
                    try
                    {
                        if (!string.IsNullOrEmpty(window.RuntimeFile)) File.Delete(window.RuntimeFile);
                    }
                    catch (Exception) { }
                }
            }
            return 0;
        }

        private static void CaptureScreen(string path)
        {
            try
            {
                System.Drawing.Rectangle bounds = System.Windows.Forms.SystemInformation.VirtualScreen;
                using (System.Drawing.Bitmap bitmap = new System.Drawing.Bitmap(bounds.Width, bounds.Height))
                {
                    using (System.Drawing.Graphics g = System.Drawing.Graphics.FromImage(bitmap))
                        g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size);
                    bitmap.Save(path, System.Drawing.Imaging.ImageFormat.Png);
                }
                Log.Write("screen captured -> " + path + " (" + bounds.Width + "x" + bounds.Height + ")");
            }
            catch (Exception ex)
            {
                Log.Write("screen capture failed: " + ex.Message);
            }
        }

        private static void After(Dispatcher dispatcher, double seconds, Action action)
        {
            DispatcherTimer timer = new DispatcherTimer(DispatcherPriority.Background, dispatcher);
            timer.Interval = TimeSpan.FromSeconds(seconds);
            timer.Tick += delegate
            {
                timer.Stop();
                try { action(); }
                catch (Exception ex) { Log.Write("timer action failed: " + ex); }
            };
            timer.Start();
        }
    }
}
