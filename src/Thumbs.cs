using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace PenguinWall
{
    /// <summary>
    /// Cover images for the library. A wallpaper project (yours or one from the Steam workshop)
    /// ships preview.jpg, so the common case is just decoding that file - no shell thumbnails,
    /// no COM, no waiting on the shell's cache. For loose video files without a companion cover,
    /// §3.1 extracts one frame asynchronously via local ffmpeg and caches it in data\thumbs\.
    /// </summary>
    internal static class Thumbs
    {
        private static readonly object Gate = new object();
        private static string _ffmpeg;
        private static bool _ffmpegSearched;

        public static string VideoThumbCacheFolder
        {
            get { return Path.Combine(CoreSidecar.Folder(), "thumbs"); }
        }

        private static string FindFfmpeg(Settings config)
        {
            lock (Gate)
            {
                if (_ffmpegSearched) return _ffmpeg;
                _ffmpegSearched = true;
            }
            string configured = config == null ? null : config.Get("ffmpeg_path", null);
            string found = CoreSidecar.FindTool(configured, "ffmpeg.exe");
            lock (Gate)
            {
                _ffmpeg = found;
            }
            if (found == null) Log.Write("thumb: no ffmpeg, video thumbnails skipped");
            else Log.Write("thumb: ffmpeg=" + found);
            return found;
        }

        public static string CachedVideoThumbPath(string videoPath)
        {
            if (string.IsNullOrEmpty(videoPath)) return null;
            try
            {
                FileInfo info = new FileInfo(videoPath);
                if (!info.Exists) return null;
                string key = videoPath.ToLowerInvariant() + "|"
                    + info.Length.ToString(CultureInfo.InvariantCulture) + "|"
                    + info.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
                using (SHA256 sha = SHA256.Create())
                {
                    byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(key));
                    StringBuilder sb = new StringBuilder(16);
                    for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                    return Path.Combine(VideoThumbCacheFolder, "v-" + sb.ToString() + ".jpg");
                }
            }
            catch (Exception) { return null; }
        }

        public static string TryGetCachedVideoThumb(string videoPath)
        {
            string path = CachedVideoThumbPath(videoPath);
            if (string.IsNullOrEmpty(path)) return null;
            try
            {
                FileInfo info = new FileInfo(path);
                return (info.Exists && info.Length > 0) ? path : null;
            }
            catch (Exception) { return null; }
        }

        private const int SIIGBF_THUMBNAILONLY = 0x00000008;
        private static readonly Guid IID_IShellItemImageFactory = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeSize
        {
            public int cx;
            public int cy;
        }

        [ComImport]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        [Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b")]
        private interface IShellItemImageFactory
        {
            [PreserveSig]
            int GetImage(NativeSize size, int flags, out IntPtr phbm);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHCreateItemFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
            IntPtr pbc,
            [In] ref Guid riid,
            [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);

        [DllImport("gdi32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool DeleteObject(IntPtr hObject);

        public static string ExtractVideoFrame(string videoPath, Settings config, int width)
        {
            if (string.IsNullOrEmpty(videoPath) || !File.Exists(videoPath)) return null;
            string cached = TryGetCachedVideoThumb(videoPath);
            if (cached != null) return cached;

            string target = CachedVideoThumbPath(videoPath);
            if (string.IsNullOrEmpty(target)) return null;

            string tmp = target + ".tmp.jpg";
            try
            {
                Directory.CreateDirectory(VideoThumbCacheFolder);
                if (TryExtractShellThumb(videoPath, tmp, width))
                {
                    if (File.Exists(target)) File.Delete(target);
                    File.Move(tmp, target);
                    Log.Write("thumb: shell " + Path.GetFileName(videoPath));
                    return target;
                }

                string ffmpeg = FindFfmpeg(config);
                if (ffmpeg == null)
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch (Exception) { }
                    return null;
                }
                if (!RunFfmpegFrame(ffmpeg, videoPath, tmp, width, "00:00:01")
                    && !RunFfmpegFrame(ffmpeg, videoPath, tmp, width, "0"))
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch (Exception) { }
                    return null;
                }
                if (File.Exists(target)) File.Delete(target);
                File.Move(tmp, target);
                return target;
            }
            catch (Exception ex)
            {
                Log.Write("thumb: video frame " + Path.GetFileName(videoPath) + " -> " + ex.Message);
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch (Exception) { }
                return null;
            }
        }

        private static bool TryExtractShellThumb(string videoPath, string outPath, int width)
        {
            int targetW = width > 0 ? width : 448;
            bool ok = false;
            Thread worker = new Thread((ThreadStart)delegate
            {
                IShellItemImageFactory factory = null;
                IntPtr hBitmap = IntPtr.Zero;
                try
                {
                    if (File.Exists(outPath)) File.Delete(outPath);
                    string fullPath = Path.GetFullPath(videoPath);
                    Guid iid = IID_IShellItemImageFactory;
                    int hr = SHCreateItemFromParsingName(fullPath, IntPtr.Zero, ref iid, out factory);
                    if (hr != 0 || factory == null) return;

                    NativeSize size = new NativeSize();
                    size.cx = targetW;
                    size.cy = targetW;
                    hr = factory.GetImage(size, SIIGBF_THUMBNAILONLY, out hBitmap);
                    if (hr != 0 || hBitmap == IntPtr.Zero) return;

                    BitmapSource bmp = Imaging.CreateBitmapSourceFromHBitmap(
                        hBitmap,
                        IntPtr.Zero,
                        Int32Rect.Empty,
                        BitmapSizeOptions.FromEmptyOptions());
                    bmp.Freeze();

                    JpegBitmapEncoder encoder = new JpegBitmapEncoder();
                    encoder.QualityLevel = 82;
                    encoder.Frames.Add(BitmapFrame.Create(bmp));
                    using (FileStream fs = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        encoder.Save(fs);
                    }
                    FileInfo info = new FileInfo(outPath);
                    ok = info.Exists && info.Length > 0;
                }
                catch (Exception ex)
                {
                    Log.Write("thumb: shell fallback " + Path.GetFileName(videoPath) + " -> " + ex.Message);
                    ok = false;
                }
                finally
                {
                    if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
                    if (factory != null)
                    {
                        try { Marshal.ReleaseComObject(factory); }
                        catch (Exception) { }
                    }
                }
            });
            worker.SetApartmentState(ApartmentState.STA);
            worker.IsBackground = true;
            worker.Start();
            if (!worker.Join(6000))
            {
                Log.Write("thumb: shell timeout " + Path.GetFileName(videoPath));
                return false;
            }
            return ok;
        }

        private static bool RunFfmpegFrame(string ffmpeg, string videoPath, string outPath, int width, string seek)
        {
            try
            {
                if (File.Exists(outPath)) File.Delete(outPath);
                int targetW = width > 0 ? width : 448;
                ProcessStartInfo start = new ProcessStartInfo();
                start.FileName = ffmpeg;
                start.Arguments = "-v error -hide_banner -ss " + seek
                    + " -i \"" + videoPath.Replace("\"", "\\\"") + "\""
                    + " -frames:v 1 -vf \"scale=" + targetW.ToString(CultureInfo.InvariantCulture)
                    + ":-2:force_original_aspect_ratio=decrease\" -q:v 4 -y \""
                    + outPath.Replace("\"", "\\\"") + "\"";
                start.CreateNoWindow = true;
                start.UseShellExecute = false;
                start.RedirectStandardOutput = true;
                start.RedirectStandardError = true;
                using (Process process = new Process())
                {
                    process.StartInfo = start;
                    process.Start();
                    if (!process.WaitForExit(8000))
                    {
                        try { process.Kill(); } catch (Exception) { }
                        return false;
                    }
                    process.WaitForExit();
                }
                FileInfo info = new FileInfo(outPath);
                return info.Exists && info.Length > 0;
            }
            catch (Exception) { return false; }
        }

        /// <summary>JPEG data URI, or null when the file cannot be decoded.</summary>
        public static string DataUri(string path, int width)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return null;
            try
            {
                BitmapImage image = new BitmapImage();
                image.BeginInit();
                image.CacheOption = BitmapCacheOption.OnLoad;
                image.CreateOptions = BitmapCreateOptions.IgnoreImageCache;
                image.DecodePixelWidth = width;
                image.UriSource = new Uri(path, UriKind.Absolute);
                image.EndInit();
                image.Freeze();

                int w = image.PixelWidth;
                int h = image.PixelHeight;
                if (w <= 0 || h <= 0) return null;

                DrawingVisual visual = new DrawingVisual();
                using (DrawingContext dc = visual.RenderOpen())
                {
                    dc.DrawRectangle(new SolidColorBrush(Color.FromRgb(18, 20, 26)), null, new Rect(0, 0, w, h));
                    dc.DrawImage(image, new Rect(0, 0, w, h));
                }

                RenderTargetBitmap bitmap = new RenderTargetBitmap(w, h, 96, 96, PixelFormats.Pbgra32);
                bitmap.Render(visual);

                JpegBitmapEncoder encoder = new JpegBitmapEncoder();
                encoder.QualityLevel = 82;
                encoder.Frames.Add(BitmapFrame.Create(bitmap));

                using (MemoryStream stream = new MemoryStream())
                {
                    encoder.Save(stream);
                    return "data:image/jpeg;base64," + Convert.ToBase64String(stream.ToArray());
                }
            }
            catch (Exception ex)
            {
                Log.Write("thumb: " + Path.GetFileName(path) + " -> " + ex.Message);
                return null;
            }
        }
    }
}
