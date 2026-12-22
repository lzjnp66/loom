using System;
using System.Globalization;

namespace PenguinWall
{
    internal sealed class Options
    {
        public int Fps = 30;
        public bool Preview;
        public bool TestSurface;
        public bool NoTaskbar;
        public bool M40SelfTest;
        public bool NoShelf;
        public bool ShelfSelfTest;
        public bool NoIsland;
        public bool IslandSelfTest;
        public bool NoWidgets;
        public bool WidgetsSelfTest;
        public bool NoPet;
        public bool PetSelfTest;
        public bool TapperSelfTest;
        public bool VideoV3SelfTest;
        public bool ReaderR3SelfTest;
        public bool NoDialog;
        public bool NoTray;
        public bool StartHidden;
        public bool SilentIfRunning;
        public bool StartPaused;
        public bool NoWallpaperEngineLibrary;
        /// <summary>Do not start the Node sidecar (music sources, proxy, lyrics).</summary>
        public bool NoCore;
        /// <summary>M22: hard off for the audio-reactive clock - no analysis request, no audio
        /// fields, beat layer off too (v1 §5.8). Passed through to the sidecar as --no-audio.
        /// Unlike ini audio_reactive=0 (which keeps the word-timing beat layer).</summary>
        public bool NoAudio;
        /// <summary>Leave the media keys to Windows (no global RegisterHotKey grab).</summary>
        public bool NoMediaKeys;
        public string File;
        public string Music;
        /// <summary>source:id[:quality] - ask a connected LX script (core/lx.mjs) for the track.</summary>
        public string MusicLx;
        /// <summary>The three parts of <see cref="MusicLx"/>, empty when it is malformed.</summary>
        public string LxSource;
        public string LxId;
        public string LxQuality;
        /// <summary>-1 = keep whatever the ini says.</summary>
        public int MusicVolume = -1;
        /// <summary>Show the lyric layer on every screen (M2 demo path).</summary>
        public bool LyricDemo;
        /// <summary>Overlay lyrics on the wallpaper itself: injected into a scene page, or into a
        /// generated page for video/image wallpapers.</summary>
        public bool Lyrics;
        /// <summary>Hard off for this run (the ini switch in the panel writes `lyrics=`).</summary>
        public bool NoLyrics;
        /// <summary>Hard off for this run's topmost lyric layer (ini `lyric_topmost=` is untouched).</summary>
        public bool NoLyricTopmost;
        /// <summary>Our own lyric renderer instead of assets\lyric\lyric-layer.js (relative = next to the exe).</summary>
        public string LyricLayer;
        /// <summary>DevTools screenshot of the lyric page, written after a few seconds.</summary>
        public string LyricShot;
        /// <summary>Roll the animation library back to "one renderer for everything" (M17 rollback).</summary>
        public bool NoLyricLibrary;
        /// <summary>--library-selftest &lt;folder&gt; &lt;tracks.json&gt;: print the resolution for each
        /// track and exit. No window, no desktop, no sidecar.</summary>
        public string LibrarySelftestFolder;
        public string LibrarySelftestTracks;
        public string Snapshot;
        public string Shot;
        public string UiShot;
        /// <summary>Seconds before the panel screenshot is taken (the default is 5).</summary>
        public double UiShotAt = 5;
        public string EvalFile;
        public string DesktopShot;
        public string SimulatePower;
        public int Seconds;
        public string LogPath;
        /// <summary>`--prop key=value`（可重复）：启动时盖掉壁纸的参数，只影响这一次运行。</summary>
        public readonly System.Collections.Generic.Dictionary<string, string> Props =
            new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public static Options Parse(string[] args)
        {
            Options o = new Options();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--fps" && i + 1 < args.Length) o.Fps = int.Parse(args[++i], CultureInfo.InvariantCulture);
                else if (a == "--seconds" && i + 1 < args.Length) o.Seconds = int.Parse(args[++i], CultureInfo.InvariantCulture);
                else if (a == "--file" && i + 1 < args.Length) o.File = args[++i];
                else if (a == "--music" && i + 1 < args.Length) o.Music = args[++i];
                else if (a == "--music-lx" && i + 1 < args.Length) o.MusicLx = args[++i];
                else if (a == "--music-volume" && i + 1 < args.Length) o.MusicVolume = int.Parse(args[++i], CultureInfo.InvariantCulture);
                else if (a == "--lyric-demo") o.LyricDemo = true;
                else if (a == "--lyrics") o.Lyrics = true;
                else if (a == "--no-lyrics") o.NoLyrics = true;
                else if (a == "--no-lyric-topmost") o.NoLyricTopmost = true;
                else if (a == "--lyric-layer" && i + 1 < args.Length) o.LyricLayer = args[++i];
                else if (a == "--lyric-shot" && i + 1 < args.Length) o.LyricShot = args[++i];
                else if (a == "--snapshot" && i + 1 < args.Length) o.Snapshot = args[++i];
                else if (a == "--shot" && i + 1 < args.Length) o.Shot = args[++i];
                else if (a == "--ui-shot" && i + 1 < args.Length) o.UiShot = args[++i];
                else if (a == "--ui-shot-at" && i + 1 < args.Length) o.UiShotAt = double.Parse(args[++i], CultureInfo.InvariantCulture);
                else if (a == "--eval-file" && i + 1 < args.Length) o.EvalFile = args[++i];
                else if (a == "--desktop-shot" && i + 1 < args.Length) o.DesktopShot = args[++i];
                else if (a == "--simulate-power" && i + 1 < args.Length) o.SimulatePower = args[++i];
                else if (a == "--log" && i + 1 < args.Length) o.LogPath = args[++i];
                else if (a == "--paused") o.StartPaused = true;
                else if (a == "--no-tray") o.NoTray = true;
                else if (a == "--tray") o.StartHidden = true;
                else if (a == "--silent-if-running") o.SilentIfRunning = true;
                else if (a == "--no-dialog") o.NoDialog = true;
                else if (a == "--window") o.Preview = true;
                else if (a == "--test-surface") o.TestSurface = true;
                else if (a == "--no-taskbar") o.NoTaskbar = true;
                else if (a == "--m40-selftest") o.M40SelfTest = true;
                else if (a == "--no-shelf") o.NoShelf = true;
                else if (a == "--shelf-selftest") o.ShelfSelfTest = true;
                else if (a == "--no-island") o.NoIsland = true;
                else if (a == "--island-selftest") o.IslandSelfTest = true;
                else if (a == "--no-widgets") o.NoWidgets = true;
                else if (a == "--widgets-selftest") o.WidgetsSelfTest = true;
                else if (a == "--no-pet") o.NoPet = true;
                else if (a == "--pet-selftest") o.PetSelfTest = true;
                else if (a == "--tapper-selftest") o.TapperSelfTest = true;
                else if (a == "--video-v3-selftest") o.VideoV3SelfTest = true;
                else if (a == "--reader-r3-selftest") o.ReaderR3SelfTest = true;
                else if (a == "--no-we-library") o.NoWallpaperEngineLibrary = true;
                else if (a == "--prop" && i + 1 < args.Length)
                {
                    string pair = args[++i];
                    int eq = pair.IndexOf('=');
                    if (eq > 0) o.Props[pair.Substring(0, eq).Trim()] = pair.Substring(eq + 1).Trim();
                }
                else if (a == "--no-core") o.NoCore = true;
                else if (a == "--no-audio") o.NoAudio = true;
                else if (a == "--no-media-keys") o.NoMediaKeys = true;
                else if (a == "--no-lyric-library") o.NoLyricLibrary = true;
                else if (a == "--library-selftest" && i + 2 < args.Length)
                {
                    o.LibrarySelftestFolder = args[++i];
                    o.LibrarySelftestTracks = args[++i];
                }
            }
            if (o.Fps < 12) o.Fps = 12;
            if (o.Fps > 144) o.Fps = 144;
            if (!string.IsNullOrEmpty(o.MusicLx)) o.SplitLx();
            return o;
        }

        /// <summary>--music-lx source:id[:quality]: the address and the lyrics both need the parts.</summary>
        private void SplitLx()
        {
            string[] parts = MusicLx.Split(':');
            if (parts.Length < 2) return;
            string source = parts[0].Trim();
            string id = parts[1].Trim();
            if (source.Length == 0 || id.Length == 0) return;
            LxSource = source;
            LxId = id;
            LxQuality = parts.Length > 2 && parts[2].Trim().Length > 0 ? parts[2].Trim() : "320k";
        }
    }
}
