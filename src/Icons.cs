using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;

namespace PenguinWall
{
    /// <summary>Loads the Loom (织境) app icon from assets\loom.ico with a runtime fallback.</summary>
    internal static class Icons
    {
        private static Icon _cached;

        public static Icon App
        {
            get
            {
                if (_cached == null)
                {
                    try
                    {
                        string icoPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "assets", "loom.ico");
                        if (File.Exists(icoPath))
                        {
                            using (Icon loaded = new Icon(icoPath, 64, 64))
                                _cached = (Icon)loaded.Clone();
                        }
                    }
                    catch (Exception) { }
                    if (_cached == null)
                    {
                        using (Bitmap bitmap = Draw(32))
                        {
                            IntPtr handle = bitmap.GetHicon();
                            _cached = (Icon)Icon.FromHandle(handle).Clone();
                        }
                    }
                }
                return _cached;
            }
        }

        private static Bitmap Draw(int size)
        {
            Bitmap bitmap = new Bitmap(size, size);
            using (Graphics g = Graphics.FromImage(bitmap))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                float s = size;
                using (LinearGradientBrush background = new LinearGradientBrush(
                    new RectangleF(0, 0, s, s), Color.FromArgb(255, 24, 38, 66), Color.FromArgb(255, 9, 13, 24), 60f))
                {
                    using (GraphicsPath path = Rounded(new RectangleF(0, 0, s, s), s * 0.22f))
                        g.FillPath(background, path);
                }

                // Body
                using (SolidBrush body = new SolidBrush(Color.FromArgb(255, 30, 46, 74)))
                    g.FillEllipse(body, s * 0.16f, s * 0.14f, s * 0.68f, s * 0.74f);
                using (SolidBrush white = new SolidBrush(Color.FromArgb(255, 236, 243, 250)))
                    g.FillEllipse(white, s * 0.28f, s * 0.33f, s * 0.44f, s * 0.50f);

                // Eyes
                using (SolidBrush eye = new SolidBrush(Color.FromArgb(255, 12, 16, 24)))
                {
                    g.FillEllipse(eye, s * 0.37f, s * 0.33f, s * 0.08f, s * 0.10f);
                    g.FillEllipse(eye, s * 0.55f, s * 0.33f, s * 0.08f, s * 0.10f);
                }

                // Beak
                PointF[] beak =
                {
                    new PointF(s * 0.50f, s * 0.44f),
                    new PointF(s * 0.58f, s * 0.50f),
                    new PointF(s * 0.50f, s * 0.54f),
                    new PointF(s * 0.42f, s * 0.50f)
                };
                using (SolidBrush orange = new SolidBrush(Color.FromArgb(255, 246, 178, 74)))
                    g.FillPolygon(orange, beak);
            }
            return bitmap;
        }

        private static GraphicsPath Rounded(RectangleF rect, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = radius * 2;
            path.AddArc(rect.X, rect.Y, d, d, 180, 90);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}
