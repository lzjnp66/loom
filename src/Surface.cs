using System;
using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// One screen = one HwndSource. The window is created as a plain top level popup (a foreign
    /// parent would be refused at creation time) and then re-parented into the desktop host,
    /// where it sits behind the icon view.
    /// </summary>
    internal sealed class Surface : IDisposable
    {
        private HwndSource _source;
        private Canvas _stage;
        private WallpaperSource _content;
        private IntPtr _host = IntPtr.Zero;
        private IntPtr _progman = IntPtr.Zero;
        private System.Drawing.Rectangle _bounds;
        private bool _aboveIcons;
        private bool _visibleAtAttach;

        public WF.Screen Monitor;
        public double Scale = 1.0;
        public bool Suspended;
        public string SuspendReason = "none";
        public bool EnsureSwapPresentation = true;

        public IntPtr Handle
        {
            get { return _source == null ? IntPtr.Zero : _source.Handle; }
        }

        public bool IsPrimary
        {
            get { return Monitor == null || Monitor.Primary; }
        }

        public double StageWidth
        {
            get { return _stage == null ? 0 : _stage.Width; }
        }

        public double StageHeight
        {
            get { return _stage == null ? 0 : _stage.Height; }
        }

        /// <summary>Returns null when the desktop refused the window (nothing is left on screen).</summary>
        public static Surface Create(IntPtr host, IntPtr progman, POINT origin, WF.Screen screen, int fps)
        {
            System.Drawing.Rectangle b = screen.Bounds;

            Surface surface = new Surface();
            surface.Monitor = screen;
            surface._host = host;
            surface._progman = progman;
            surface._bounds = b;

            HwndSourceParameters p = new HwndSourceParameters("LoomSurface" + screen.DeviceName.Replace("\\", ""));
            p.WindowStyle = Native.WS_POPUP | Native.WS_VISIBLE;
            p.ExtendedWindowStyle = Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
            p.PositionX = b.X;
            p.PositionY = b.Y;
            p.Width = b.Width;
            p.Height = b.Height;
            p.UsesPerPixelOpacity = false;

            HwndSource src = new HwndSource(p);
            surface._source = src;

            if (host != IntPtr.Zero)
            {
                if (!DesktopHost.Adopt(src.Handle, b.X - origin.X, b.Y - origin.Y, b.Width, b.Height, host))
                {
                    // Never leave a full screen popup covering the user's desktop.
                    src.Dispose();
                    Log.Write("surface: desktop refused the surface for " + screen.DeviceName);
                    return null;
                }
            }

            surface.AttachStage(b);
            surface._visibleAtAttach = Native.IsWindowVisible(src.Handle);
            Log.Write(string.Format(CultureInfo.InvariantCulture,
                "surface {0}: {1}x{2} @ {3}x{4} scale={5:0.##} dip={6:0.#}x{7:0.#} hwnd={8:X}",
                screen.DeviceName, b.Width, b.Height, b.X, b.Y, surface.Scale,
                surface.StageWidth, surface.StageHeight, src.Handle.ToInt64()));
            return surface;
        }

        private void AttachStage(System.Drawing.Rectangle bounds)
        {
            double scale = 1.0;
            if (_source.CompositionTarget != null && _source.CompositionTarget.TransformToDevice.M11 > 0)
                scale = _source.CompositionTarget.TransformToDevice.M11;
            Scale = scale;

            // Author the stage in DIPs that map 1:1 onto real pixels, so nothing is blurry.
            _stage = new Canvas();
            _stage.Width = bounds.Width / scale;
            _stage.Height = bounds.Height / scale;
            _stage.ClipToBounds = true;
            _stage.Background = System.Windows.Media.Brushes.Black;

            _source.RootVisual = _stage;
        }

        /// <summary>Swap what this monitor shows. Takes ownership of the source.</summary>
        public void Load(WallpaperSource source)
        {
            if (_stage == null) return;

            string prevType = _content == null ? "none" : _content.GetType().Name;
            if (_content != null)
            {
                try { _content.Dispose(); }
                catch (Exception ex) { Log.Write("surface: dispose content failed " + ex.Message); }
                _content = null;
            }
            _stage.Children.Clear();
            // A page that asked for the top layer is gone: the next one starts underneath.
            SetAboveIcons(false);

            if (source == null) return;
            _content = source;
            _content.Overlay = SetAboveIcons;
            _content.VisualReady = delegate(string why)
            {
                if (EnsureSwapPresentation && !Suspended) EnsurePresentation(why);
            };
            _stage.Children.Add(source.Visual);
            if (EnsureSwapPresentation)
            {
                try { _stage.UpdateLayout(); }
                catch (Exception) { }
            }

            if (Suspended) source.Suspend();
            else source.Start();

            if (EnsureSwapPresentation && !Suspended) EnsurePresentation("load");
            Log.Write("surface: load " + source.GetType().Name + " (prev=" + prevType + " " + DescribeState() + ")");
        }

        public bool IsHealthy(IntPtr expectedHost, out string reason)
        {
            if (_source == null || _source.Handle == IntPtr.Zero || !Native.IsWindow(_source.Handle))
            {
                reason = "surface hwnd invalid";
                return false;
            }
            IntPtr handle = _source.Handle;
            if (expectedHost != IntPtr.Zero)
            {
                IntPtr expectedParent = _aboveIcons ? _progman : expectedHost;
                IntPtr actualParent = Native.GetAncestor(handle, Native.GA_PARENT);
                if (actualParent != expectedParent)
                {
                    reason = "surface parent drifted (actual=" + actualParent.ToString("X")
                           + " expected=" + expectedParent.ToString("X") + ")";
                    return false;
                }
            }
            int style = Native.GetWindowLong(handle, Native.GWL_STYLE);
            if ((style & Native.WS_VISIBLE) == 0)
            {
                reason = "surface WS_VISIBLE cleared (" + handle.ToString("X") + ")";
                return false;
            }
            if (_visibleAtAttach && !Native.IsWindowVisible(handle))
            {
                reason = "surface hwnd hidden (" + handle.ToString("X") + ")";
                return false;
            }
            RECT r;
            if (!Native.GetWindowRect(handle, out r) || r.Width <= 0 || r.Height <= 0)
            {
                reason = "surface empty rect (" + handle.ToString("X") + ")";
                return false;
            }
            reason = null;
            return true;
        }

        public string DescribeState()
        {
            if (_source == null || _source.Handle == IntPtr.Zero) return "hwnd=0";
            IntPtr h = _source.Handle;
            IntPtr parent = IntPtr.Zero;
            bool vis = false;
            bool styleVis = false;
            bool hostVis = false;
            RECT r = new RECT();
            try
            {
                parent = Native.GetAncestor(h, Native.GA_PARENT);
                vis = Native.IsWindowVisible(h);
                styleVis = (Native.GetWindowLong(h, Native.GWL_STYLE) & Native.WS_VISIBLE) != 0;
                hostVis = _host != IntPtr.Zero && Native.IsWindowVisible(_host);
                Native.GetWindowRect(h, out r);
            }
            catch (Exception) { }
            return "hwnd=" + h.ToString("X")
                 + " parent=" + parent.ToString("X")
                 + " vis=" + (vis ? "1" : "0")
                 + " styleVis=" + (styleVis ? "1" : "0")
                 + " hostVis=" + (hostVis ? "1" : "0")
                 + " rect=" + r.Width.ToString(CultureInfo.InvariantCulture) + "x"
                 + r.Height.ToString(CultureInfo.InvariantCulture) + "@"
                 + r.Left.ToString(CultureInfo.InvariantCulture) + ","
                 + r.Top.ToString(CultureInfo.InvariantCulture)
                 + " susp=" + (Suspended ? "1" : "0");
        }

        public void EnsurePresentation(string reason)
        {
            if (_source == null || _source.Handle == IntPtr.Zero || !Native.IsWindow(_source.Handle)) return;
            if (_stage != null)
            {
                try { _stage.UpdateLayout(); }
                catch (Exception) { }
            }
            IntPtr handle = _source.Handle;
            bool didSwp = false;
            bool swpOk = false;
            if (_host != IntPtr.Zero && !_aboveIcons && Native.IsWindow(_host))
            {
                POINT origin = DesktopHost.Origin(_host);
                didSwp = true;
                swpOk = Native.SetWindowPos(handle, Native.HWND_TOP,
                    _bounds.X - origin.X, _bounds.Y - origin.Y, _bounds.Width, _bounds.Height,
                    Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
            }
            bool rdwOk = Native.RedrawWindow(handle, IntPtr.Zero, IntPtr.Zero,
                Native.RDW_INVALIDATE | Native.RDW_UPDATENOW | Native.RDW_ALLCHILDREN);
            if (_host != IntPtr.Zero && Native.IsWindow(_host))
            {
                Native.RedrawWindow(_host, IntPtr.Zero, IntPtr.Zero,
                    Native.RDW_INVALIDATE | Native.RDW_ALLCHILDREN);
            }
            if (reason == "load" || !rdwOk || (didSwp && !swpOk))
            {
                Log.Write("surface: present (" + (reason ?? "?") + ") swp="
                          + (didSwp ? (swpOk ? "1" : "0") : "skip")
                          + " rdw=" + (rdwOk ? "1" : "0")
                          + " children=" + DesktopHost.DescribeChildren(handle)
                          + (_host != IntPtr.Zero && Native.IsWindow(_host)
                              ? " hostChildren=" + DesktopHost.DescribeChildren(_host) : ""));
            }
        }

        /// <summary>
        /// Moves this surface above the desktop icon window (true) or back under it (false), for a
        /// page that is showing UI which has to be seen whole. The icons live in a window of their
        /// own inside Progman, so the surface can only be a sibling placed above it - going above
        /// the icons is the one way a page's own dialog stops being covered by them. Returns
        /// whether the desktop allowed it.
        /// </summary>
        public bool SetAboveIcons(bool above)
        {
            if (_source == null || _host == IntPtr.Zero || _progman == IntPtr.Zero) return false;
            if (above == _aboveIcons) return true;

            IntPtr parent = above ? _progman : _host;
            Native.SetParent(_source.Handle, parent);
            if (Native.GetAncestor(_source.Handle, Native.GA_PARENT) != parent)
            {
                Log.Write("surface: desktop refused to move the surface "
                          + (above ? "above" : "below") + " the icons (err="
                          + System.Runtime.InteropServices.Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture)
                          + ")");
                return false;
            }

            POINT origin = DesktopHost.Origin(parent);
            Native.SetWindowPos(_source.Handle, Native.HWND_TOP,
                _bounds.X - origin.X, _bounds.Y - origin.Y, _bounds.Width, _bounds.Height,
                Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW | Native.SWP_FRAMECHANGED);
            Native.RedrawWindow(_source.Handle, IntPtr.Zero, IntPtr.Zero,
                Native.RDW_INVALIDATE | Native.RDW_UPDATENOW | Native.RDW_ALLCHILDREN);

            _aboveIcons = above;
            Log.Write("surface " + (Monitor == null ? "?" : Monitor.DeviceName) + ": "
                      + (above ? "lifted above the desktop icons" : "back under the desktop icons"));
            return true;
        }

        public void SetParallax(double nx, double ny)
        {
            if (_content != null && !Suspended) _content.SetParallax(nx, ny);
        }

        public bool WantsParallax
        {
            get { return _content != null && _content.WantsParallax; }
        }

        /// <summary>Forwards the audio clock to whatever this screen is showing.</summary>
        public void SetClock(double positionMs, bool playing, double durationMs)
        {
            SetClock(positionMs, playing, durationMs, 1.0);
        }

        public void SetClock(double positionMs, bool playing, double durationMs, double speedRatio)
        {
            if (_content == null || Suspended) return;
            _content.SetClock(positionMs, playing, durationMs, speedRatio);
        }

        /// <summary>M25: nominal clock rate for the page's clockHz field; no rebuild, no reload.</summary>
        public void SetClockHz(int hz)
        {
            if (_content != null) _content.ClockHz = hz;
        }

        /// <summary>M34: the user's "pause animations" switch; no rebuild, no reload.</summary>
        public void SetMotion(bool on)
        {
            if (_content != null) _content.Motion = on;
        }

        public void SetPlaybackRate(double rate)
        {
            if (_content != null) _content.SetPlaybackRate(rate);
        }

        public void SetAudioState(bool muted, double volume01)
        {
            if (_content != null) _content.SetAudioState(muted, volume01);
        }

        /// <summary>Hands the parsed lyric document to whatever this screen is showing.</summary>
        public void SetLyric(System.Collections.Generic.Dictionary<string, object> doc)
        {
            if (_content == null) return;
            _content.SetLyric(doc);
        }

        /// <summary>The wallpaper's declared knobs, with the values in force.</summary>
        public void SetProperties(System.Collections.Generic.Dictionary<string, object> values)
        {
            if (_content == null) return;
            _content.SetProperties(values);
        }

        /// <summary>One knob moved; the page gets it right away, no reload.</summary>
        public void SetProperty(string key, object value)
        {
            if (_content == null) return;
            _content.SetProperty(key, value);
        }

        /// <summary>§3.7: forwards a rhythm-engine payload to the loaded wallpaper source.</summary>
        public void PostRhythmMessage(System.Collections.Generic.Dictionary<string, object> payload)
        {
            if (_content == null || Suspended) return;
            _content.PostRhythmMessage(payload);
        }

        /// <summary>Asks a page for a DevTools screenshot of itself.</summary>
        public void CaptureLyric(string path)
        {
            WebWallpaper page = _content as WebWallpaper;
            if (page == null)
            {
                Log.Write("lyric snapshot: " + (Monitor == null ? "?" : Monitor.DeviceName)
                          + " is not showing a web page");
                return;
            }
            page.CapturePng(path);
        }

        public void Suspend(string reason)
        {
            if (Suspended) return;
            Suspended = true;
            SuspendReason = reason;
            if (_content != null) _content.Suspend(reason);
            Log.Write("suspend " + (Monitor == null ? "?" : Monitor.DeviceName) + " (" + reason + ")");
        }

        public void Resume()
        {
            Resume("unknown");
        }

        public void Resume(string reason)
        {
            if (!Suspended) return;
            Suspended = false;
            SuspendReason = "none";
            if (_content != null) _content.Resume(reason);
            Log.Write("resume " + (Monitor == null ? "?" : Monitor.DeviceName)
                      + (string.IsNullOrEmpty(reason) ? "" : " (" + reason + ")"));
        }

        /// <summary>Renders the live stage into a PNG - used to verify what is actually on screen.</summary>
        public bool SaveSnapshot(string path)
        {
            if (_stage == null) return false;
            try
            {
                int w = (int)Math.Max(1, _stage.ActualWidth);
                int h = (int)Math.Max(1, _stage.ActualHeight);
                RenderTargetBitmap bmp = new RenderTargetBitmap(w, h, 96, 96,
                    System.Windows.Media.PixelFormats.Pbgra32);
                bmp.Render(_stage);

                PngBitmapEncoder encoder = new PngBitmapEncoder();
                encoder.Frames.Add(BitmapFrame.Create(bmp));
                using (System.IO.FileStream fs = System.IO.File.Create(path)) encoder.Save(fs);
                Log.Write("snapshot -> " + path + " (" + w + "x" + h + ")");
                return true;
            }
            catch (Exception ex)
            {
                Log.Write("snapshot failed: " + ex.Message);
                return false;
            }
        }

        public void Dispose()
        {
            SetAboveIcons(false);
            if (_content != null)
            {
                try { _content.Dispose(); }
                catch (Exception ex) { Log.Write("surface: dispose failed " + ex.Message); }
                _content = null;
            }
            if (_source != null)
            {
                try { _source.Dispose(); }
                catch (Exception ex) { Log.Write("surface: window dispose failed " + ex.Message); }
                _source = null;
            }
            _stage = null;
        }
    }
}
