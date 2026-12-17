using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;

namespace PenguinWall
{
    internal static class ShelfTheme
    {
        public static Color ParseAccent(string hex)
        {
            string s = (hex ?? "").Trim();
            if (s.Length == 7 && s[0] == '#')
            {
                try
                {
                    byte r = byte.Parse(s.Substring(1, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                    byte g = byte.Parse(s.Substring(3, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                    byte b = byte.Parse(s.Substring(5, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                    return Color.FromRgb(r, g, b);
                }
                catch (Exception) { }
            }
            return Color.FromRgb(92, 225, 230);
        }

        public static byte MapOpacityAlpha(int opacityPct, double boost)
        {
            int clamped = Math.Max(25, Math.Min(95, opacityPct));
            double t = (clamped - 25) / 70.0;
            double a = (0.28 + 0.62 * t) * boost;
            if (a < 0.16) a = 0.16;
            if (a > 0.95) a = 0.95;
            return (byte)Math.Round(a * 255.0);
        }

        public static Brush CreateGlassBrush(Color accent, int opacityPct, double boost)
        {
            byte aMain = MapOpacityAlpha(opacityPct, boost);
            byte aTint = (byte)Math.Min(255, Math.Max(20, (int)Math.Round(aMain * 0.42)));
            Color top = Color.FromArgb(aMain,
                (byte)Math.Min(255, 16 + accent.R / 10),
                (byte)Math.Min(255, 20 + accent.G / 10),
                (byte)Math.Min(255, 28 + accent.B / 10));
            Color bottom = Color.FromArgb(aMain, 11, 14, 20);
            Color glow = Color.FromArgb(aTint, accent.R, accent.G, accent.B);

            LinearGradientBrush br = new LinearGradientBrush();
            br.StartPoint = new Point(0, 0);
            br.EndPoint = new Point(1, 1);
            br.GradientStops.Add(new GradientStop(Blend(top, glow, 0.24), 0.0));
            br.GradientStops.Add(new GradientStop(bottom, 1.0));
            br.Freeze();
            return br;
        }

        public static Brush CreateBorderBrush(Color accent, double strength)
        {
            byte aHi = (byte)Math.Round(210 * strength);
            byte aLo = (byte)Math.Round(105 * strength);
            Color cHi = Color.FromArgb(aHi,
                (byte)Math.Min(255, accent.R + (255 - accent.R) / 3),
                (byte)Math.Min(255, accent.G + (255 - accent.G) / 3),
                (byte)Math.Min(255, accent.B + (255 - accent.B) / 3));
            Color cLo = Color.FromArgb(aLo, accent.R, accent.G, accent.B);
            LinearGradientBrush br = new LinearGradientBrush(cHi, cLo, new Point(0, 0), new Point(1, 1));
            br.Freeze();
            return br;
        }

        public static Brush CreateNeonBorderBrush(Color accent, double strength)
        {
            double s = Math.Max(0.15, Math.Min(1.0, strength));
            byte aHi = (byte)Math.Round(232 * s);
            byte aLo = (byte)Math.Round(190 * s);
            Color cyanBase = Blend(Color.FromRgb(84, 226, 255), accent, 0.35);
            Color violetBase = Blend(Color.FromRgb(146, 120, 255), accent, 0.20);
            Color cHi = Color.FromArgb(aHi, cyanBase.R, cyanBase.G, cyanBase.B);
            Color cLo = Color.FromArgb(aLo, violetBase.R, violetBase.G, violetBase.B);
            LinearGradientBrush br = new LinearGradientBrush(cHi, cLo, new Point(0, 0), new Point(1, 1));
            br.Freeze();
            return br;
        }

        public static void ConfigureCrispWindow(Window w)
        {
            if (w == null) return;
            w.UseLayoutRounding = true;
            w.SnapsToDevicePixels = true;
            TextOptions.SetTextFormattingMode(w, TextFormattingMode.Display);
            TextOptions.SetTextRenderingMode(w, TextRenderingMode.Auto);
            RenderOptions.SetBitmapScalingMode(w, BitmapScalingMode.HighQuality);
        }

        public static Grid CreateLayeredGlassShell(
            double width,
            double height,
            Color accent,
            int opacityPct,
            double radius,
            double borderThickness,
            double glowStrength,
            out Border contentBorder)
        {
            Grid host = new Grid();
            host.Width = width;
            host.Height = height;
            host.UseLayoutRounding = true;
            host.SnapsToDevicePixels = true;

            Border glowLayer = new Border();
            glowLayer.Width = width;
            glowLayer.Height = height;
            glowLayer.CornerRadius = new CornerRadius(radius);
            glowLayer.Background = new SolidColorBrush(Color.FromArgb(14, 8, 12, 20));
            glowLayer.IsHitTestVisible = false;
            if (glowStrength > 0.01)
            {
                DropShadowEffect fx = new DropShadowEffect();
                fx.Color = Color.FromArgb(150, accent.R, accent.G, accent.B);
                fx.BlurRadius = 18;
                fx.ShadowDepth = 2;
                fx.Opacity = Math.Max(0.15, Math.Min(0.60, 0.44 * glowStrength));
                fx.Freeze();
                glowLayer.Effect = fx;
            }

            contentBorder = new Border();
            contentBorder.Width = width;
            contentBorder.Height = height;
            contentBorder.CornerRadius = new CornerRadius(radius);
            contentBorder.Background = CreateGlassBrush(accent, opacityPct, 1.08);
            contentBorder.BorderBrush = CreateNeonBorderBrush(accent, 0.92);
            contentBorder.BorderThickness = new Thickness(borderThickness);
            contentBorder.UseLayoutRounding = true;
            contentBorder.SnapsToDevicePixels = true;

            host.Children.Add(glowLayer);
            host.Children.Add(contentBorder);
            return host;
        }

        public static void ApplyGlassScrollStyle(ScrollViewer sv, Color accent)
        {
            if (sv == null) return;
            Color hi = Blend(Color.FromRgb(190, 238, 255), accent, 0.45);
            string normalHex = "#58D8E6F5";
            string hoverHex = string.Format(CultureInfo.InvariantCulture, "#B4{0:X2}{1:X2}{2:X2}", hi.R, hi.G, hi.B);
            string dragHex = string.Format(CultureInfo.InvariantCulture, "#E6{0:X2}{1:X2}{2:X2}", accent.R, accent.G, accent.B);

            string xaml =
                "<Style xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" " +
                "xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" TargetType=\"{x:Type ScrollBar}\">" +
                "<Setter Property=\"Background\" Value=\"Transparent\"/>" +
                "<Setter Property=\"BorderBrush\" Value=\"Transparent\"/>" +
                "<Setter Property=\"BorderThickness\" Value=\"0\"/>" +
                "<Setter Property=\"SnapsToDevicePixels\" Value=\"True\"/>" +
                "<Style.Triggers>" +
                "<Trigger Property=\"Orientation\" Value=\"Vertical\">" +
                "<Setter Property=\"Width\" Value=\"7\"/>" +
                "<Setter Property=\"MinWidth\" Value=\"7\"/>" +
                "<Setter Property=\"Template\">" +
                "<Setter.Value>" +
                "<ControlTemplate TargetType=\"{x:Type ScrollBar}\">" +
                "<Grid x:Name=\"GridRoot\" Background=\"Transparent\">" +
                "<Track x:Name=\"PART_Track\" IsDirectionReversed=\"true\" Focusable=\"false\">" +
                "<Track.DecreaseRepeatButton><RepeatButton Command=\"ScrollBar.PageUpCommand\" Opacity=\"0\" Focusable=\"false\" IsTabStop=\"false\"/></Track.DecreaseRepeatButton>" +
                "<Track.IncreaseRepeatButton><RepeatButton Command=\"ScrollBar.PageDownCommand\" Opacity=\"0\" Focusable=\"false\" IsTabStop=\"false\"/></Track.IncreaseRepeatButton>" +
                "<Track.Thumb><Thumb x:Name=\"Thumb\" MinHeight=\"24\" Cursor=\"Hand\">" +
                "<Thumb.Template><ControlTemplate TargetType=\"{x:Type Thumb}\">" +
                "<Border x:Name=\"Pill\" CornerRadius=\"3.5\" Margin=\"1,2,1,2\" Background=\"" + normalHex + "\"/>" +
                "<ControlTemplate.Triggers>" +
                "<Trigger Property=\"IsMouseOver\" Value=\"True\"><Setter TargetName=\"Pill\" Property=\"Background\" Value=\"" + hoverHex + "\"/></Trigger>" +
                "<Trigger Property=\"IsDragging\" Value=\"True\"><Setter TargetName=\"Pill\" Property=\"Background\" Value=\"" + dragHex + "\"/></Trigger>" +
                "</ControlTemplate.Triggers>" +
                "</ControlTemplate></Thumb.Template></Thumb></Track.Thumb>" +
                "</Track></Grid></ControlTemplate></Setter.Value></Setter></Trigger>" +
                "<Trigger Property=\"Orientation\" Value=\"Horizontal\">" +
                "<Setter Property=\"Height\" Value=\"7\"/>" +
                "<Setter Property=\"MinHeight\" Value=\"7\"/>" +
                "<Setter Property=\"Template\">" +
                "<Setter.Value>" +
                "<ControlTemplate TargetType=\"{x:Type ScrollBar}\">" +
                "<Grid x:Name=\"GridRoot\" Background=\"Transparent\">" +
                "<Track x:Name=\"PART_Track\" IsDirectionReversed=\"false\" Focusable=\"false\">" +
                "<Track.DecreaseRepeatButton><RepeatButton Command=\"ScrollBar.PageLeftCommand\" Opacity=\"0\" Focusable=\"false\" IsTabStop=\"false\"/></Track.DecreaseRepeatButton>" +
                "<Track.IncreaseRepeatButton><RepeatButton Command=\"ScrollBar.PageRightCommand\" Opacity=\"0\" Focusable=\"false\" IsTabStop=\"false\"/></Track.IncreaseRepeatButton>" +
                "<Track.Thumb><Thumb x:Name=\"Thumb\" MinWidth=\"24\" Cursor=\"Hand\">" +
                "<Thumb.Template><ControlTemplate TargetType=\"{x:Type Thumb}\">" +
                "<Border x:Name=\"Pill\" CornerRadius=\"3.5\" Margin=\"2,1,2,1\" Background=\"" + normalHex + "\"/>" +
                "<ControlTemplate.Triggers>" +
                "<Trigger Property=\"IsMouseOver\" Value=\"True\"><Setter TargetName=\"Pill\" Property=\"Background\" Value=\"" + hoverHex + "\"/></Trigger>" +
                "<Trigger Property=\"IsDragging\" Value=\"True\"><Setter TargetName=\"Pill\" Property=\"Background\" Value=\"" + dragHex + "\"/></Trigger>" +
                "</ControlTemplate.Triggers>" +
                "</ControlTemplate></Thumb.Template></Thumb></Track.Thumb>" +
                "</Track></Grid></ControlTemplate></Setter.Value></Setter></Trigger>" +
                "</Style.Triggers></Style>";

            try
            {
                Style st = XamlReader.Parse(xaml) as Style;
                if (st != null) sv.Resources[typeof(ScrollBar)] = st;
            }
            catch (Exception ex)
            {
                Log.Write("shelf: scroll style parse failed: " + ex.Message);
            }
        }

        public static FrameworkElement BuildHubGlyph(double boxSize)
        {
            Grid host = new Grid();
            host.Width = boxSize;
            host.Height = boxSize;
            host.UseLayoutRounding = true;
            host.SnapsToDevicePixels = true;

            double cell = Math.Max(4.0, Math.Round(boxSize * 0.24));
            double gap = Math.Max(2.0, Math.Round(boxSize * 0.08));
            double corner = Math.Max(1.5, Math.Round(cell * 0.28));

            UniformGrid bento = new UniformGrid();
            bento.Rows = 2;
            bento.Columns = 2;
            bento.Width = cell * 2 + gap;
            bento.Height = cell * 2 + gap;
            bento.HorizontalAlignment = HorizontalAlignment.Center;
            bento.VerticalAlignment = VerticalAlignment.Center;

            Color[] shades = new Color[]
            {
                Color.FromArgb(240, 232, 248, 255),
                Color.FromArgb(200, 148, 232, 255),
                Color.FromArgb(200, 178, 164, 255),
                Color.FromArgb(235, 224, 238, 255)
            };

            for (int i = 0; i < 4; i++)
            {
                Border tile = new Border();
                tile.Width = cell;
                tile.Height = cell;
                tile.CornerRadius = new CornerRadius(corner);
                tile.Margin = new Thickness(gap * 0.5);
                tile.Background = new SolidColorBrush(shades[i]);
                bento.Children.Add(tile);
            }
            host.Children.Add(bento);

            double arrowScale = boxSize >= 48 ? 1.0 : 0.72;
            System.Windows.Shapes.Path arrow = new System.Windows.Shapes.Path();
            arrow.Data = Geometry.Parse("M 0,7 L 7,0 M 3.2,0 L 7,0 L 7,3.8 M 0,3.2 L 0,7 L 3.8,7");
            arrow.Stroke = new SolidColorBrush(Color.FromArgb(230, 235, 248, 255));
            arrow.StrokeThickness = boxSize >= 48 ? 1.45 : 1.2;
            arrow.StrokeStartLineCap = PenLineCap.Round;
            arrow.StrokeEndLineCap = PenLineCap.Round;
            arrow.StrokeLineJoin = PenLineJoin.Round;
            arrow.Width = 7;
            arrow.Height = 7;
            arrow.HorizontalAlignment = HorizontalAlignment.Right;
            arrow.VerticalAlignment = VerticalAlignment.Top;
            arrow.Margin = new Thickness(0, Math.Max(2, Math.Round(boxSize * 0.09)), Math.Max(2, Math.Round(boxSize * 0.09)), 0);
            if (arrowScale < 0.99)
            {
                arrow.LayoutTransform = new ScaleTransform(arrowScale, arrowScale);
            }
            host.Children.Add(arrow);

            return host;
        }

        public static Brush CreateTileBrush(Color accent)
        {
            LinearGradientBrush br = new LinearGradientBrush(
                Color.FromArgb(44, accent.R, accent.G, accent.B),
                Color.FromArgb(64, 18, 22, 30),
                new Point(0, 0),
                new Point(0, 1));
            br.Freeze();
            return br;
        }

        public static DropShadowEffect CreateTextShadow()
        {
            DropShadowEffect fx = new DropShadowEffect();
            fx.Color = Colors.Black;
            fx.BlurRadius = 6;
            fx.ShadowDepth = 1;
            fx.Opacity = 0.92;
            fx.Freeze();
            return fx;
        }

        public static DropShadowEffect CreatePanelGlow(Color accent)
        {
            DropShadowEffect fx = new DropShadowEffect();
            fx.Color = Color.FromArgb(140, accent.R, accent.G, accent.B);
            fx.BlurRadius = 18;
            fx.ShadowDepth = 2;
            fx.Opacity = 0.45;
            fx.Freeze();
            return fx;
        }

        public static string ShortLabel(string path)
        {
            if (string.IsNullOrEmpty(path)) return "";
            string clean = path.TrimEnd('\\', '/');
            if (clean.Length == 0) return path;
            string name = System.IO.Path.GetFileName(clean);
            if (string.IsNullOrEmpty(name)) return clean;
            if (name.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase)
                || name.EndsWith(".url", StringComparison.OrdinalIgnoreCase))
            {
                string stem = System.IO.Path.GetFileNameWithoutExtension(name);
                if (!string.IsNullOrEmpty(stem)) return stem;
            }
            return name;
        }

        public static FrameworkElement BuildItemIcon(string path, double size)
        {
            BitmapSource bmp = ShelfIconCache.GetIcon(path);
            if (bmp != null)
            {
                Image img = new Image();
                img.Source = bmp;
                img.Width = size;
                img.Height = size;
                img.Stretch = Stretch.Uniform;
                RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.HighQuality);
                return img;
            }

            string label = ShortLabel(path);
            string ch = label.Length > 0 ? label.Substring(0, 1).ToUpperInvariant() : "?";
            Border badge = new Border();
            badge.Width = size;
            badge.Height = size;
            badge.CornerRadius = new CornerRadius(Math.Max(4, size * 0.22));
            badge.Background = new SolidColorBrush(Color.FromArgb(110, 48, 62, 84));
            badge.BorderBrush = new SolidColorBrush(Color.FromArgb(120, 255, 255, 255));
            badge.BorderThickness = new Thickness(1);
            TextBlock tb = new TextBlock();
            tb.Text = ch;
            tb.Foreground = Brushes.White;
            tb.FontSize = Math.Max(10, size * 0.46);
            tb.FontWeight = FontWeights.SemiBold;
            tb.HorizontalAlignment = HorizontalAlignment.Center;
            tb.VerticalAlignment = VerticalAlignment.Center;
            badge.Child = tb;
            return badge;
        }

        public static Color Blend(Color a, Color b, double t)
        {
            return Color.FromArgb(
                a.A,
                (byte)Math.Round(a.R + (b.R - a.R) * t),
                (byte)Math.Round(a.G + (b.G - a.G) * t),
                (byte)Math.Round(a.B + (b.B - a.B) * t));
        }
    }

    internal sealed class ShelfDockWindow : Window
    {
        private readonly bool _skipDesktopBind;
        private ShelfGroup _group;
        private Color _accent = Color.FromRgb(92, 225, 230);
        private int _opacityPct = 72;
        private bool _locked;
        private bool _motion = true;
        private bool _active;

        private Border _card;
        private ScaleTransform _hoverScale;
        private UniformGrid _miniGrid;
        private TextBlock _titleBlock;
        private Border _pinBadge;
        private TextBlock _countText;

        private bool _pressed;
        private bool _dragging;
        private POINT _pressCursorPx;
        private double _pressLeft;
        private double _pressTop;

        public event Action<string> Clicked;
        public event Action<string, double, double> Moved;
        public event Action<string, string[]> FilesDropped;
        public event Action<string, string> AnimationRequested;
        public event Action<string, bool> PinRequested;
        public event Action<string> DeleteRequested;
        public event Action LockToggleRequested;
        public event Action OpenPanelRequested;

        public ShelfDockWindow(ShelfGroup group, bool skipDesktopBind)
        {
            _group = group;
            _skipDesktopBind = skipDesktopBind;

            ShelfTheme.ConfigureCrispWindow(this);
            Title = "LoomShelfDock-" + (group != null ? group.Id : "");
            Width = ShelfLayout.DockWidth;
            Height = ShelfLayout.DockHeight;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = false;
            ResizeMode = ResizeMode.NoResize;
            Topmost = false;
            AllowDrop = true;
            WindowStartupLocation = WindowStartupLocation.Manual;
            Cursor = Cursors.Hand;

            BuildVisual();
            SourceInitialized += OnSourceInitialized;
            MouseEnter += delegate { AnimateHover(1.05); };
            MouseLeave += delegate { AnimateHover(1.0); };
            MouseLeftButtonDown += OnMouseDown;
            MouseMove += OnMouseMove;
            MouseLeftButtonUp += OnMouseUp;
            LostMouseCapture += delegate { _pressed = false; _dragging = false; };
            DragOver += OnDragOver;
            Drop += OnDrop;
            ContextMenuOpening += OnContextMenuOpening;
        }

        public string GroupId
        {
            get { return _group != null ? _group.Id : ""; }
        }

        public Rect AnchorRect
        {
            get { return new Rect(Left, Top, Width, Height); }
        }

        private void BuildVisual()
        {
            StackPanel root = new StackPanel();
            root.Orientation = Orientation.Vertical;
            root.Width = ShelfLayout.DockWidth;
            root.Height = ShelfLayout.DockHeight;
            root.Background = Brushes.Transparent;

            Grid cardWrap = new Grid();
            cardWrap.Width = 68;
            cardWrap.Height = 68;
            cardWrap.HorizontalAlignment = HorizontalAlignment.Center;
            cardWrap.Margin = new Thickness(0, 4, 0, 4);

            _hoverScale = new ScaleTransform(1.0, 1.0);
            _card = new Border();
            _card.Width = 68;
            _card.Height = 68;
            _card.CornerRadius = new CornerRadius(15);
            _card.BorderThickness = new Thickness(1.2);
            _card.Padding = new Thickness(7);
            _card.RenderTransformOrigin = new Point(0.5, 0.5);
            _card.RenderTransform = _hoverScale;

            _miniGrid = new UniformGrid();
            _miniGrid.Rows = 2;
            _miniGrid.Columns = 2;
            _card.Child = _miniGrid;
            cardWrap.Children.Add(_card);

            _pinBadge = new Border();
            _pinBadge.HorizontalAlignment = HorizontalAlignment.Right;
            _pinBadge.VerticalAlignment = VerticalAlignment.Top;
            _pinBadge.Margin = new Thickness(0, -3, -3, 0);
            _pinBadge.Padding = new Thickness(5, 1, 5, 1);
            _pinBadge.CornerRadius = new CornerRadius(8);
            _pinBadge.BorderThickness = new Thickness(1);
            _countText = new TextBlock();
            _countText.FontSize = 10;
            _countText.FontWeight = FontWeights.SemiBold;
            _countText.Foreground = Brushes.White;
            _pinBadge.Child = _countText;
            cardWrap.Children.Add(_pinBadge);

            _titleBlock = new TextBlock();
            _titleBlock.Width = ShelfLayout.DockWidth - 4;
            _titleBlock.TextAlignment = TextAlignment.Center;
            _titleBlock.TextTrimming = TextTrimming.CharacterEllipsis;
            _titleBlock.FontSize = 11.5;
            _titleBlock.FontWeight = FontWeights.Medium;
            _titleBlock.Foreground = new SolidColorBrush(Color.FromRgb(242, 246, 250));
            _titleBlock.Effect = ShelfTheme.CreateTextShadow();

            root.Children.Add(cardWrap);
            root.Children.Add(_titleBlock);
            Content = root;
            BuildContextMenu();
        }

        private void BuildContextMenu()
        {
            ContextMenu menu = new ContextMenu();
            MenuItem openItem = new MenuItem { Header = "展开 / 收起分组" };
            openItem.Click += delegate { if (Clicked != null && _group != null) Clicked(_group.Id); };
            menu.Items.Add(openItem);

            MenuItem pinItem = new MenuItem { Header = "固定在桌面（图钉常开）", Name = "PinMenuItem" };
            pinItem.Click += delegate
            {
                if (_group != null && PinRequested != null) PinRequested(_group.Id, !_group.Pinned);
            };
            menu.Items.Add(pinItem);

            MenuItem animMenu = new MenuItem { Header = "切换展开动画" };
            AddAnimMenuItem(animMenu, "card", "就地玻璃面板");
            AddAnimMenuItem(animMenu, "center", "居中玻璃展台");
            AddAnimMenuItem(animMenu, "strip", "条状抽屉拉伸");
            AddAnimMenuItem(animMenu, "radial", "径向扇形弹出");
            menu.Items.Add(animMenu);

            menu.Items.Add(new Separator());

            MenuItem lockItem = new MenuItem { Header = "锁定全部入口位置", Name = "LockMenuItem" };
            lockItem.Click += delegate { if (LockToggleRequested != null) LockToggleRequested(); };
            menu.Items.Add(lockItem);

            MenuItem panelItem = new MenuItem { Header = "打开桌面收纳设置..." };
            panelItem.Click += delegate { if (OpenPanelRequested != null) OpenPanelRequested(); };
            menu.Items.Add(panelItem);

            menu.Items.Add(new Separator());

            MenuItem delItem = new MenuItem { Header = "移除此分组（不删文件）" };
            delItem.Click += delegate { if (_group != null && DeleteRequested != null) DeleteRequested(_group.Id); };
            menu.Items.Add(delItem);

            ContextMenu = menu;
        }

        private void AddAnimMenuItem(MenuItem parent, string anim, string label)
        {
            MenuItem mi = new MenuItem { Header = label, Tag = anim };
            mi.Click += delegate
            {
                if (_group != null && AnimationRequested != null) AnimationRequested(_group.Id, anim);
            };
            parent.Items.Add(mi);
        }

        private void OnContextMenuOpening(object sender, ContextMenuEventArgs e)
        {
            if (ContextMenu == null || _group == null) return;
            foreach (object obj in ContextMenu.Items)
            {
                MenuItem mi = obj as MenuItem;
                if (mi == null) continue;
                if (mi.Name == "PinMenuItem") mi.IsChecked = _group.Pinned;
                else if (mi.Name == "LockMenuItem") mi.IsChecked = _locked;
                else if (mi.HasItems)
                {
                    foreach (object subObj in mi.Items)
                    {
                        MenuItem sub = subObj as MenuItem;
                        if (sub != null && sub.Tag is string)
                            sub.IsChecked = string.Equals((string)sub.Tag, _group.Animation, StringComparison.OrdinalIgnoreCase);
                    }
                }
            }
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, ex | Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE);
            BindDesktopOwner();
        }

        public void BindDesktopOwner()
        {
            if (_skipDesktopBind) return;
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            IntPtr owner = DesktopHost.FindDefView();
            if (owner == IntPtr.Zero) owner = DesktopHost.Progman;
            if (owner != IntPtr.Zero)
            {
                Native.SetWindowLongPtr(hwnd, Native.GWL_HWNDPARENT, owner);
            }
        }

        public void ApplyState(ShelfGroup group, Color accent, int opacityPct, bool locked, bool motion, bool active, Rect workArea)
        {
            _group = group;
            _accent = accent;
            _opacityPct = opacityPct;
            _locked = locked;
            _motion = motion;
            _active = active;

            Point clamped = ShelfLayout.ClampDockPosition(group.X, group.Y, Width, Height, workArea);
            group.X = clamped.X;
            group.Y = clamped.Y;
            if (!_dragging)
            {
                Left = clamped.X;
                Top = clamped.Y;
            }

            _card.Background = ShelfTheme.CreateGlassBrush(_accent, _opacityPct, _active ? 1.12 : 0.96);
            _card.BorderBrush = ShelfTheme.CreateBorderBrush(_accent, _active ? 1.0 : 0.68);
            _card.Effect = _active ? ShelfTheme.CreatePanelGlow(_accent) : null;

            List<string> items = DesktopShelfStore.GetEffectiveItems(group, 64);
            _miniGrid.Children.Clear();
            int show = Math.Min(4, items.Count);
            for (int i = 0; i < 4; i++)
            {
                Border slot = new Border();
                slot.Margin = new Thickness(1.5);
                slot.CornerRadius = new CornerRadius(5);
                slot.Background = i < show
                    ? new SolidColorBrush(Color.FromArgb(46, 255, 255, 255))
                    : new SolidColorBrush(Color.FromArgb(16, 255, 255, 255));
                if (i < show)
                {
                    FrameworkElement iconEl = ShelfTheme.BuildItemIcon(items[i], 20);
                    iconEl.HorizontalAlignment = HorizontalAlignment.Center;
                    iconEl.VerticalAlignment = VerticalAlignment.Center;
                    slot.Child = iconEl;
                }
                _miniGrid.Children.Add(slot);
            }

            _titleBlock.Text = group.Name ?? "分组";
            _pinBadge.Background = new SolidColorBrush(Color.FromArgb(215, 16, 22, 32));
            _pinBadge.BorderBrush = ShelfTheme.CreateBorderBrush(_accent, 0.85);
            _countText.Text = group.Pinned ? ("*" + items.Count) : items.Count.ToString(CultureInfo.InvariantCulture);
            _pinBadge.Visibility = (items.Count > 0 || group.Pinned) ? Visibility.Visible : Visibility.Collapsed;
        }

        private void AnimateHover(double targetScale)
        {
            if (_hoverScale == null) return;
            if (!_motion)
            {
                _hoverScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                _hoverScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                _hoverScale.ScaleX = targetScale;
                _hoverScale.ScaleY = targetScale;
                return;
            }
            Duration dur = new Duration(TimeSpan.FromMilliseconds(140));
            DoubleAnimation ax = new DoubleAnimation(targetScale, dur);
            ax.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
            DoubleAnimation ay = new DoubleAnimation(targetScale, dur);
            ay.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
            Timeline.SetDesiredFrameRate(ax, 60);
            Timeline.SetDesiredFrameRate(ay, 60);
            _hoverScale.BeginAnimation(ScaleTransform.ScaleXProperty, ax);
            _hoverScale.BeginAnimation(ScaleTransform.ScaleYProperty, ay);
        }

        private void OnMouseDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ChangedButton != MouseButton.Left) return;
            _pressed = true;
            _dragging = false;
            Native.GetCursorPos(out _pressCursorPx);
            _pressLeft = Left;
            _pressTop = Top;
            CaptureMouse();
            e.Handled = true;
        }

        private void OnMouseMove(object sender, MouseEventArgs e)
        {
            if (!_pressed || e.LeftButton != MouseButtonState.Pressed) return;
            POINT curPx;
            if (!Native.GetCursorPos(out curPx)) return;
            Matrix m = Matrix.Identity;
            PresentationSource ps = PresentationSource.FromVisual(this);
            if (ps != null && ps.CompositionTarget != null) m = ps.CompositionTarget.TransformFromDevice;
            Vector d = m.Transform(new Vector(curPx.X - _pressCursorPx.X, curPx.Y - _pressCursorPx.Y));

            if (!_dragging && !_locked && (d.X * d.X + d.Y * d.Y) >= 36.0)
            {
                _dragging = true;
            }
            if (_dragging && !_locked)
            {
                Point clamped = ShelfLayout.ClampDockPosition(
                    _pressLeft + d.X, _pressTop + d.Y, Width, Height, SystemParameters.WorkArea);
                Left = clamped.X;
                Top = clamped.Y;
            }
        }

        private void OnMouseUp(object sender, MouseButtonEventArgs e)
        {
            if (!_pressed) return;
            bool wasDragging = _dragging;
            _pressed = false;
            _dragging = false;
            if (IsMouseCaptured) ReleaseMouseCapture();

            if (wasDragging)
            {
                Point clamped = ShelfLayout.ClampDockPosition(Left, Top, Width, Height, SystemParameters.WorkArea);
                Left = clamped.X;
                Top = clamped.Y;
                if (_group != null && Moved != null) Moved(_group.Id, Left, Top);
            }
            else
            {
                if (_group != null && Clicked != null) Clicked(_group.Id);
            }
            e.Handled = true;
        }

        private void OnDragOver(object sender, DragEventArgs e)
        {
            if (!e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                e.Effects = DragDropEffects.None;
                e.Handled = true;
                return;
            }
            bool isGroup = _group != null && DesktopShelfStore.NormalizeKind(_group.Kind) == "group";
            e.Effects = isGroup ? DragDropEffects.Link : DragDropEffects.None;
            e.Handled = true;
        }

        private void OnDrop(object sender, DragEventArgs e)
        {
            if (e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                string[] paths = e.Data.GetData(DataFormats.FileDrop) as string[];
                if (paths != null && paths.Length > 0 && _group != null && FilesDropped != null)
                {
                    FilesDropped(_group.Id, paths);
                }
            }
            e.Handled = true;
        }
    }

    internal sealed class ShelfHubWindow : Window
    {
        private readonly bool _skipDesktopBind;
        private Color _accent = Color.FromRgb(92, 225, 230);
        private int _opacityPct = 72;
        private bool _locked;
        private bool _motion = true;
        private bool _active;

        private Grid _cardHost;
        private Border _glowLayer;
        private Border _card;
        private ScaleTransform _hoverScale;
        private Border _countBadge;
        private TextBlock _countText;

        private bool _pressed;
        private bool _dragging;
        private POINT _pressCursorPx;
        private double _pressLeft;
        private double _pressTop;

        public event Action Clicked;
        public event Action<double, double> Moved;
        public event Action<string[]> FilesDropped;
        public event Action ScanRequested;
        public event Action LockToggleRequested;
        public event Action OpenPanelRequested;

        public ShelfHubWindow(bool skipDesktopBind)
        {
            _skipDesktopBind = skipDesktopBind;

            ShelfTheme.ConfigureCrispWindow(this);
            Title = "LoomShelfHub";
            Width = ShelfLayout.HubWindowSize;
            Height = ShelfLayout.HubWindowSize;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = false;
            ResizeMode = ResizeMode.NoResize;
            Topmost = false;
            AllowDrop = true;
            WindowStartupLocation = WindowStartupLocation.Manual;
            Cursor = Cursors.Hand;

            BuildVisual();
            SourceInitialized += OnSourceInitialized;
            MouseEnter += delegate { AnimateHover(1.06); };
            MouseLeave += delegate { AnimateHover(1.0); };
            MouseLeftButtonDown += OnMouseDown;
            MouseMove += OnMouseMove;
            MouseLeftButtonUp += OnMouseUp;
            LostMouseCapture += delegate { _pressed = false; _dragging = false; };
            DragOver += OnDragOver;
            Drop += OnDrop;
            ContextMenuOpening += OnContextMenuOpening;
        }

        public Rect AnchorRect
        {
            get { return new Rect(Left, Top, Width, Height); }
        }

        private void BuildVisual()
        {
            Grid root = new Grid();
            root.Width = ShelfLayout.HubWindowSize;
            root.Height = ShelfLayout.HubWindowSize;
            root.Background = Brushes.Transparent;

            _hoverScale = new ScaleTransform(1.0, 1.0);
            _cardHost = new Grid();
            _cardHost.Width = ShelfLayout.HubCardSize;
            _cardHost.Height = ShelfLayout.HubCardSize;
            _cardHost.HorizontalAlignment = HorizontalAlignment.Center;
            _cardHost.VerticalAlignment = VerticalAlignment.Center;
            _cardHost.RenderTransformOrigin = new Point(0.5, 0.5);
            _cardHost.RenderTransform = _hoverScale;

            _glowLayer = new Border();
            _glowLayer.Width = ShelfLayout.HubCardSize;
            _glowLayer.Height = ShelfLayout.HubCardSize;
            _glowLayer.CornerRadius = new CornerRadius(15);
            _glowLayer.Background = new SolidColorBrush(Color.FromArgb(14, 10, 16, 26));
            _glowLayer.IsHitTestVisible = false;

            _card = new Border();
            _card.Width = ShelfLayout.HubCardSize;
            _card.Height = ShelfLayout.HubCardSize;
            _card.CornerRadius = new CornerRadius(15);
            _card.BorderThickness = new Thickness(1.4);
            _card.SnapsToDevicePixels = true;
            _card.UseLayoutRounding = true;
            _card.ToolTip = "点击展开玻璃收纳扇区 · 右键菜单";
            _card.Child = ShelfTheme.BuildHubGlyph(ShelfLayout.HubCardSize);

            _cardHost.Children.Add(_glowLayer);
            _cardHost.Children.Add(_card);

            _countBadge = new Border();
            _countBadge.HorizontalAlignment = HorizontalAlignment.Right;
            _countBadge.VerticalAlignment = VerticalAlignment.Bottom;
            _countBadge.Margin = new Thickness(0, 0, 6, 6);
            _countBadge.Padding = new Thickness(5, 1, 5, 1);
            _countBadge.CornerRadius = new CornerRadius(8);
            _countBadge.BorderThickness = new Thickness(1);
            _countBadge.Visibility = Visibility.Collapsed;
            _countText = new TextBlock();
            _countText.FontSize = 10;
            _countText.FontWeight = FontWeights.SemiBold;
            _countText.Foreground = Brushes.White;
            _countBadge.Child = _countText;

            root.Children.Add(_cardHost);
            root.Children.Add(_countBadge);
            Content = root;
            BuildContextMenu();
        }

        private void BuildContextMenu()
        {
            ContextMenu menu = new ContextMenu();
            MenuItem openItem = new MenuItem { Header = "展开 / 收起分类扇区" };
            openItem.Click += delegate { if (Clicked != null) Clicked(); };
            menu.Items.Add(openItem);

            MenuItem scanItem = new MenuItem { Header = "一键扫描桌面并更新分组" };
            scanItem.Click += delegate { if (ScanRequested != null) ScanRequested(); };
            menu.Items.Add(scanItem);

            menu.Items.Add(new Separator());

            MenuItem lockItem = new MenuItem { Header = "锁定入口位置", Name = "HubLockMenuItem" };
            lockItem.Click += delegate { if (LockToggleRequested != null) LockToggleRequested(); };
            menu.Items.Add(lockItem);

            MenuItem panelItem = new MenuItem { Header = "打开桌面收纳设置..." };
            panelItem.Click += delegate { if (OpenPanelRequested != null) OpenPanelRequested(); };
            menu.Items.Add(panelItem);

            ContextMenu = menu;
        }

        private void OnContextMenuOpening(object sender, ContextMenuEventArgs e)
        {
            if (ContextMenu == null) return;
            foreach (object obj in ContextMenu.Items)
            {
                MenuItem mi = obj as MenuItem;
                if (mi != null && mi.Name == "HubLockMenuItem") mi.IsChecked = _locked;
            }
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, ex | Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE);
            BindDesktopOwner();
        }

        public void BindDesktopOwner()
        {
            if (_skipDesktopBind) return;
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            IntPtr owner = DesktopHost.FindDefView();
            if (owner == IntPtr.Zero) owner = DesktopHost.Progman;
            if (owner != IntPtr.Zero)
            {
                Native.SetWindowLongPtr(hwnd, Native.GWL_HWNDPARENT, owner);
            }
        }

        public void ApplyState(double x, double y, int groupCount, Color accent, int opacityPct, bool locked, bool motion, bool active, Rect workArea)
        {
            _accent = accent;
            _opacityPct = opacityPct;
            _locked = locked;
            _motion = motion;
            _active = active;

            Point clamped = ShelfLayout.ClampDockPosition(x, y, Width, Height, workArea);
            if (!_dragging)
            {
                Left = Math.Round(clamped.X);
                Top = Math.Round(clamped.Y);
            }

            _card.Background = ShelfTheme.CreateGlassBrush(_accent, _opacityPct, _active ? 1.18 : 1.05);
            _card.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, _active ? 1.0 : 0.85);
            _glowLayer.Effect = ShelfTheme.CreatePanelGlow(_accent);

            _countBadge.Background = new SolidColorBrush(Color.FromArgb(225, 18, 24, 34));
            _countBadge.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.82);
            _countText.Text = groupCount.ToString(CultureInfo.InvariantCulture);
            _countBadge.Visibility = groupCount > 0 ? Visibility.Visible : Visibility.Collapsed;
        }

        private void AnimateHover(double targetScale)
        {
            if (_hoverScale == null) return;
            if (!_motion)
            {
                _hoverScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                _hoverScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                _hoverScale.ScaleX = targetScale;
                _hoverScale.ScaleY = targetScale;
                return;
            }
            Duration dur = new Duration(TimeSpan.FromMilliseconds(200));
            DoubleAnimation ax = new DoubleAnimation(targetScale, dur);
            ax.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
            DoubleAnimation ay = new DoubleAnimation(targetScale, dur);
            ay.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
            Timeline.SetDesiredFrameRate(ax, 60);
            Timeline.SetDesiredFrameRate(ay, 60);
            ax.Completed += delegate
            {
                if (Math.Abs(targetScale - 1.0) < 0.001)
                {
                    _hoverScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                    _hoverScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                    _hoverScale.ScaleX = 1.0;
                    _hoverScale.ScaleY = 1.0;
                }
            };
            _hoverScale.BeginAnimation(ScaleTransform.ScaleXProperty, ax);
            _hoverScale.BeginAnimation(ScaleTransform.ScaleYProperty, ay);
        }

        private void OnMouseDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ChangedButton != MouseButton.Left) return;
            _pressed = true;
            _dragging = false;
            Native.GetCursorPos(out _pressCursorPx);
            _pressLeft = Left;
            _pressTop = Top;
            CaptureMouse();
            e.Handled = true;
        }

        private void OnMouseMove(object sender, MouseEventArgs e)
        {
            if (!_pressed || e.LeftButton != MouseButtonState.Pressed) return;
            POINT curPx;
            if (!Native.GetCursorPos(out curPx)) return;
            Matrix m = Matrix.Identity;
            PresentationSource ps = PresentationSource.FromVisual(this);
            if (ps != null && ps.CompositionTarget != null) m = ps.CompositionTarget.TransformFromDevice;
            Vector d = m.Transform(new Vector(curPx.X - _pressCursorPx.X, curPx.Y - _pressCursorPx.Y));

            if (!_dragging && !_locked && (d.X * d.X + d.Y * d.Y) >= 36.0)
            {
                _dragging = true;
            }
            if (_dragging && !_locked)
            {
                Point clamped = ShelfLayout.ClampDockPosition(
                    _pressLeft + d.X, _pressTop + d.Y, Width, Height, SystemParameters.WorkArea);
                Left = Math.Round(clamped.X);
                Top = Math.Round(clamped.Y);
            }
        }

        private void OnMouseUp(object sender, MouseButtonEventArgs e)
        {
            if (!_pressed) return;
            bool wasDragging = _dragging;
            _pressed = false;
            _dragging = false;
            if (IsMouseCaptured) ReleaseMouseCapture();

            if (wasDragging)
            {
                Point clamped = ShelfLayout.ClampDockPosition(Left, Top, Width, Height, SystemParameters.WorkArea);
                Left = Math.Round(clamped.X);
                Top = Math.Round(clamped.Y);
                if (Moved != null) Moved(Left, Top);
            }
            else
            {
                if (Clicked != null) Clicked();
            }
            e.Handled = true;
        }

        private void OnDragOver(object sender, DragEventArgs e)
        {
            if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
                e.Effects = DragDropEffects.Link;
            else
                e.Effects = DragDropEffects.None;
            e.Handled = true;
        }

        private void OnDrop(object sender, DragEventArgs e)
        {
            if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                string[] paths = e.Data.GetData(DataFormats.FileDrop) as string[];
                if (paths != null && paths.Length > 0 && FilesDropped != null)
                    FilesDropped(paths);
            }
            e.Handled = true;
        }
    }

    internal sealed class ShelfStageWindow : Window
    {
        private readonly bool _skipDesktopBind;
        private readonly Border _backdrop;
        private readonly Canvas _canvas;
        private readonly ScaleTransform _canvasScale;

        private Rect _workArea;
        private string _activeGroupId;
        private bool _hubSectorOpen;
        private bool _pinned;
        private bool _motion = true;
        private bool _animatingClose;
        private bool _draggingOut;
        private bool _menuOpen;
        private int _animGen;
        private Storyboard _activeStoryboard;

        private Border _dragTile;
        private string _dragPath;
        private POINT _tilePressPx;
        private bool _tilePressed;

        public event Action ClosedByUser;
        public event Action<string, bool> PinRequested;
        public event Action<string, string> AnimationRequested;
        public event Action<string, string> RemoveItemRequested;
        public event Action<string> OpenFolderRequested;
        public event Action<string, Rect> CategorySelected;
        public event Action BackToHubRequested;
        public event Action OpenSettingsRequested;
        public event Action<string> DeleteGroupRequested;

        public ShelfStageWindow(Rect workArea, bool skipDesktopBind)
        {
            _workArea = workArea;
            _skipDesktopBind = skipDesktopBind;

            ShelfTheme.ConfigureCrispWindow(this);
            Title = "LoomShelfStage";
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = true;
            ResizeMode = ResizeMode.NoResize;
            Topmost = false;
            WindowStartupLocation = WindowStartupLocation.Manual;
            Left = workArea.Left;
            Top = workArea.Top;
            Width = workArea.Width;
            Height = workArea.Height;

            Grid root = new Grid();
            root.Background = Brushes.Transparent;

            _backdrop = new Border();
            _backdrop.Background = new SolidColorBrush(Color.FromArgb(1, 0, 0, 0));
            _backdrop.MouseLeftButtonDown += delegate
            {
                if (!_pinned) CloseAnimated("backdrop");
            };

            _canvasScale = new ScaleTransform(1.0, 1.0);
            _canvas = new Canvas();
            _canvas.Background = null;
            _canvas.RenderTransformOrigin = new Point(0.5, 0.5);
            _canvas.RenderTransform = _canvasScale;

            root.Children.Add(_backdrop);
            root.Children.Add(_canvas);
            Content = root;

            SourceInitialized += OnSourceInitialized;
            KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (e.Key == Key.Escape && !_pinned) CloseAnimated("escape");
            };
            Deactivated += delegate
            {
                ClearTilePressState();
                if (IsVisible && !_pinned && !_animatingClose && !_draggingOut && !_menuOpen)
                    CloseAnimated("deactivated");
            };
        }

        public string ActiveGroupId
        {
            get { return _activeGroupId; }
        }

        public bool IsHubSectorOpen
        {
            get { return _hubSectorOpen && IsVisible; }
        }

        public void SyncWorkArea(Rect workArea)
        {
            _workArea = workArea;
            if (Math.Abs(Left - workArea.Left) > 0.5) Left = workArea.Left;
            if (Math.Abs(Top - workArea.Top) > 0.5) Top = workArea.Top;
            if (Math.Abs(Width - workArea.Width) > 0.5) Width = workArea.Width;
            if (Math.Abs(Height - workArea.Height) > 0.5) Height = workArea.Height;
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, ex | Native.WS_EX_TOOLWINDOW);
            BindDesktopOwner(_pinned);
        }

        public void BindDesktopOwner(bool bindToDesktop)
        {
            if (_skipDesktopBind) return;
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            IntPtr owner = IntPtr.Zero;
            if (bindToDesktop)
            {
                owner = DesktopHost.FindDefView();
                if (owner == IntPtr.Zero) owner = DesktopHost.Progman;
            }
            Native.SetWindowLongPtr(hwnd, Native.GWL_HWNDPARENT, owner);
        }

        public void ShowHubSector(List<ShelfGroup> groups, Rect hubAnchor, Color accent, int opacityPct, bool motion, Rect workArea)
        {
            SyncWorkArea(workArea);
            _animGen++;
            int gen = _animGen;
            _animatingClose = false;
            _activeGroupId = null;
            _hubSectorOpen = true;
            _pinned = false;
            _motion = motion;

            if (_activeStoryboard != null)
            {
                _activeStoryboard.Stop();
                _activeStoryboard = null;
            }
            ResetCanvasAnimationState();
            _canvas.Children.Clear();

            ShowActivated = true;
            _backdrop.IsHitTestVisible = true;
            _backdrop.Background = new SolidColorBrush(Color.FromArgb(1, 0, 0, 0));
            _canvas.IsHitTestVisible = true;

            Rect localArea = new Rect(0, 0, _workArea.Width, _workArea.Height);
            Point hubCenter = new Point(
                (hubAnchor.Left + hubAnchor.Width * 0.5) - _workArea.Left,
                (hubAnchor.Top + hubAnchor.Height * 0.5) - _workArea.Top);

            if (!IsVisible) Show();
            BindDesktopOwner(false);
            Activate();

            RenderHubSector(groups ?? new List<ShelfGroup>(), hubCenter, accent, opacityPct, localArea, gen);
        }

        public void ShowGroup(ShelfGroup group, Rect dockRect, Color accent, int opacityPct, bool motion, Rect workArea)
        {
            if (group == null) return;
            SyncWorkArea(workArea);
            _animGen++;
            int gen = _animGen;
            _animatingClose = false;
            _hubSectorOpen = false;
            _activeGroupId = group.Id;
            _pinned = group.Pinned;
            _motion = motion;

            if (_activeStoryboard != null)
            {
                _activeStoryboard.Stop();
                _activeStoryboard = null;
            }
            ResetCanvasAnimationState();
            _canvas.Children.Clear();

            string anim = DesktopShelfStore.NormalizeAnimation(group.Animation);
            bool isCenter = anim == "center";
            ShowActivated = !_pinned;
            if (_pinned)
            {
                _backdrop.Background = null;
                _backdrop.IsHitTestVisible = false;
            }
            else
            {
                _backdrop.IsHitTestVisible = true;
                _backdrop.Background = isCenter
                    ? new SolidColorBrush(Color.FromArgb(52, 8, 12, 18))
                    : new SolidColorBrush(Color.FromArgb(1, 0, 0, 0));
            }
            _canvas.IsHitTestVisible = true;

            List<string> items = DesktopShelfStore.GetEffectiveItems(group, 64);
            Rect localDock = new Rect(
                dockRect.Left - _workArea.Left,
                dockRect.Top - _workArea.Top,
                dockRect.Width,
                dockRect.Height);
            Rect localArea = new Rect(0, 0, _workArea.Width, _workArea.Height);

            if (!IsVisible) Show();
            BindDesktopOwner(_pinned);
            if (!_pinned) Activate();

            if (anim == "center") RenderCenter(group, items, accent, opacityPct, localArea, gen);
            else if (anim == "strip") RenderStrip(group, items, localDock, accent, opacityPct, localArea, gen);
            else if (anim == "radial") RenderRadial(group, items, localDock, accent, opacityPct, localArea, gen);
            else RenderCard(group, items, localDock, accent, opacityPct, localArea, gen);
        }

        public void CloseAnimated(string reason)
        {
            if (!IsVisible || _animatingClose) return;
            _animatingClose = true;
            _backdrop.IsHitTestVisible = false;
            _canvas.IsHitTestVisible = false;
            ClearTilePressState();
            _activeGroupId = null;
            _hubSectorOpen = false;
            int gen = ++_animGen;

            if (!_motion || _canvas.Children.Count == 0)
            {
                FinishClose(gen);
                return;
            }

            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);
            Duration dur = new Duration(TimeSpan.FromMilliseconds(260));
            CubicEase ease = new CubicEase { EasingMode = EasingMode.EaseInOut };

            AddAnim(sb, _canvas, "Opacity", _canvas.Opacity, 0.0, dur, ease, 0);
            AddAnim(sb, _canvasScale, ScaleTransform.ScaleXProperty, _canvasScale.ScaleX, 0.94, dur, ease, 0);
            AddAnim(sb, _canvasScale, ScaleTransform.ScaleYProperty, _canvasScale.ScaleY, 0.94, dur, ease, 0);

            sb.Completed += delegate { FinishClose(gen); };
            _activeStoryboard = sb;
            sb.Begin();
        }

        public void HideImmediately()
        {
            _animGen++;
            _animatingClose = false;
            _backdrop.IsHitTestVisible = false;
            _canvas.IsHitTestVisible = false;
            ClearTilePressState();
            _activeGroupId = null;
            _hubSectorOpen = false;
            if (_activeStoryboard != null)
            {
                _activeStoryboard.Stop();
                _activeStoryboard = null;
            }
            _canvas.Children.Clear();
            ResetCanvasAnimationState();
            if (IsVisible) Hide();
        }

        private void ClearTilePressState()
        {
            _tilePressed = false;
            _dragTile = null;
            _dragPath = null;
        }

        private void FinishClose(int gen)
        {
            if (gen != _animGen) return;
            _animatingClose = false;
            _hubSectorOpen = false;
            _canvas.Children.Clear();
            ResetCanvasAnimationState();
            if (IsVisible) Hide();
            if (ClosedByUser != null) ClosedByUser();
        }

        private void ResetCanvasAnimationState()
        {
            _canvas.BeginAnimation(OpacityProperty, null);
            _canvasScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            _canvasScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            _canvas.Opacity = 1.0;
            _canvasScale.ScaleX = 1.0;
            _canvasScale.ScaleY = 1.0;
        }

        private void RenderHubSector(List<ShelfGroup> groups, Point hubCenter, Color accent, int opacityPct, Rect localArea, int gen)
        {
            ShelfSectorSpec spec = ShelfLayout.ComputeHubSector(hubCenter, localArea, groups.Count);
            double startRad = spec.StartDeg * (Math.PI / 180.0);
            double endRad = (spec.StartDeg + spec.SweepDeg) * (Math.PI / 180.0);

            Point p1 = new Point(
                spec.Origin.X + Math.Cos(startRad) * spec.Radius,
                spec.Origin.Y + Math.Sin(startRad) * spec.Radius);
            Point p2 = new Point(
                spec.Origin.X + Math.Cos(endRad) * spec.Radius,
                spec.Origin.Y + Math.Sin(endRad) * spec.Radius);

            PathFigure fig = new PathFigure();
            fig.StartPoint = spec.Origin;
            fig.IsClosed = true;
            fig.Segments.Add(new LineSegment(p1, true));
            fig.Segments.Add(new ArcSegment(
                p2,
                new Size(spec.Radius, spec.Radius),
                0.0,
                spec.SweepDeg > 180.0,
                SweepDirection.Clockwise,
                true));
            PathGeometry sectorGeo = new PathGeometry();
            sectorGeo.Figures.Add(fig);
            sectorGeo.Freeze();

            Canvas sectorContainer = new Canvas();
            sectorContainer.Width = localArea.Width;
            sectorContainer.Height = localArea.Height;
            sectorContainer.UseLayoutRounding = true;
            sectorContainer.SnapsToDevicePixels = true;

            ScaleTransform sectorScale = new ScaleTransform(_motion ? 0.35 : 1.0, _motion ? 0.35 : 1.0, spec.Origin.X, spec.Origin.Y);
            sectorContainer.RenderTransform = sectorScale;
            sectorContainer.Opacity = _motion ? 0.0 : 1.0;

            // Layer 1: Glow path (Effect isolated from text/icons)
            System.Windows.Shapes.Path glowPath = new System.Windows.Shapes.Path();
            glowPath.Data = sectorGeo;
            glowPath.Fill = new SolidColorBrush(Color.FromArgb(12, 8, 14, 24));
            glowPath.Stroke = ShelfTheme.CreateNeonBorderBrush(accent, 0.72);
            glowPath.StrokeThickness = 2.0;
            glowPath.IsHitTestVisible = false;
            glowPath.Effect = ShelfTheme.CreatePanelGlow(accent);
            sectorContainer.Children.Add(glowPath);

            // Layer 2: Crisp translucent sector surface (NO Effect)
            System.Windows.Shapes.Path glassPath = new System.Windows.Shapes.Path();
            glassPath.Data = sectorGeo;
            glassPath.Fill = ShelfTheme.CreateGlassBrush(accent, opacityPct, 1.04);
            glassPath.Stroke = ShelfTheme.CreateNeonBorderBrush(accent, 0.96);
            glassPath.StrokeThickness = 1.6;
            glassPath.IsHitTestVisible = true;
            glassPath.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                e.Handled = true;
            };
            sectorContainer.Children.Add(glassPath);

            // Layer 3: Radar concentric arcs & radial spokes clipped inside sector
            Canvas gridLayer = new Canvas();
            gridLayer.Width = localArea.Width;
            gridLayer.Height = localArea.Height;
            gridLayer.Clip = sectorGeo;
            gridLayer.IsHitTestVisible = false;

            double[] ringFactors = new double[] { 0.36, 0.62, 0.86 };
            Brush ringBrush = ShelfTheme.CreateNeonBorderBrush(accent, 0.34);
            foreach (double rf in ringFactors)
            {
                double rr = spec.Radius * rf;
                Point ap1 = new Point(spec.Origin.X + Math.Cos(startRad) * rr, spec.Origin.Y + Math.Sin(startRad) * rr);
                Point ap2 = new Point(spec.Origin.X + Math.Cos(endRad) * rr, spec.Origin.Y + Math.Sin(endRad) * rr);
                PathFigure rfFig = new PathFigure();
                rfFig.StartPoint = ap1;
                rfFig.IsClosed = false;
                rfFig.Segments.Add(new ArcSegment(ap2, new Size(rr, rr), 0.0, spec.SweepDeg > 180.0, SweepDirection.Clockwise, true));
                PathGeometry rfGeo = new PathGeometry();
                rfGeo.Figures.Add(rfFig);
                rfGeo.Freeze();

                System.Windows.Shapes.Path ring = new System.Windows.Shapes.Path();
                ring.Data = rfGeo;
                ring.Stroke = ringBrush;
                ring.StrokeThickness = 1.0;
                gridLayer.Children.Add(ring);
            }

            Brush spokeBrush = new SolidColorBrush(Color.FromArgb(38, 220, 238, 255));
            int spokes = 5;
            for (int si = 1; si <= spokes; si++)
            {
                double deg = spec.StartDeg + (spec.SweepDeg * si) / (spokes + 1);
                double rad = deg * (Math.PI / 180.0);
                Line ln = new Line();
                ln.X1 = spec.Origin.X;
                ln.Y1 = spec.Origin.Y;
                ln.X2 = spec.Origin.X + Math.Cos(rad) * spec.Radius;
                ln.Y2 = spec.Origin.Y + Math.Sin(rad) * spec.Radius;
                ln.Stroke = spokeBrush;
                ln.StrokeThickness = 1.0;
                gridLayer.Children.Add(ln);
            }
            sectorContainer.Children.Add(gridLayer);

            // Layer 4: Secondary category cards
            List<FrameworkElement> cardVisuals = new List<FrameworkElement>();
            List<ScaleTransform> cardScales = new List<ScaleTransform>();
            if (groups.Count == 0)
            {
                double midRad = (spec.StartDeg + spec.SweepDeg * 0.5) * (Math.PI / 180.0);
                double dist = spec.Radius * 0.56;
                double cx = Math.Round(spec.Origin.X + Math.Cos(midRad) * dist - 108);
                double cy = Math.Round(spec.Origin.Y + Math.Sin(midRad) * dist - 42);
                cx = Math.Max(16, Math.Min(localArea.Width - 232, cx));
                cy = Math.Max(16, Math.Min(localArea.Height - 100, cy));

                Border emptyCard;
                Grid emptyShell = ShelfTheme.CreateLayeredGlassShell(216, 84, accent, opacityPct, 16, 1.2, 0.7, out emptyCard);
                emptyCard.Padding = new Thickness(14, 10, 14, 10);
                emptyCard.Cursor = Cursors.Hand;
                StackPanel sp = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
                sp.Children.Add(new TextBlock
                {
                    Text = "暂无收纳分类",
                    FontSize = 13,
                    FontWeight = FontWeights.SemiBold,
                    Foreground = Brushes.White,
                    HorizontalAlignment = HorizontalAlignment.Center
                });
                sp.Children.Add(new TextBlock
                {
                    Text = "点击打开设置，一键扫描桌面",
                    FontSize = 11.5,
                    Foreground = new SolidColorBrush(Color.FromRgb(186, 206, 226)),
                    HorizontalAlignment = HorizontalAlignment.Center,
                    Margin = new Thickness(0, 4, 0, 0)
                });
                emptyCard.Child = sp;
                emptyShell.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
                {
                    CloseAnimated("open-settings");
                    if (OpenSettingsRequested != null) OpenSettingsRequested();
                    e.Handled = true;
                };
                Canvas.SetLeft(emptyShell, cx);
                Canvas.SetTop(emptyShell, cy);
                sectorContainer.Children.Add(emptyShell);
            }
            else
            {
                double tileOuterW = 92;
                double tileOuterH = 112;
                List<ShelfNodePos> positions = ShelfLayout.ComputeSectorCardPositions(
                    spec, groups.Count, tileOuterW, tileOuterH, localArea);

                for (int i = 0; i < groups.Count && i < positions.Count; i++)
                {
                    ShelfGroup grp = groups[i];
                    ShelfNodePos pos = positions[i];
                    ScaleTransform cardSt;
                    FrameworkElement catCard = BuildSectorCategoryCard(grp, accent, opacityPct, out cardSt);
                    double left = Math.Round(pos.X);
                    double top = Math.Round(pos.Y);
                    Canvas.SetLeft(catCard, left);
                    Canvas.SetTop(catCard, top);
                    if (_motion)
                    {
                        catCard.Opacity = 0.0;
                        cardSt.ScaleX = 0.72;
                        cardSt.ScaleY = 0.72;
                    }
                    cardVisuals.Add(catCard);
                    cardScales.Add(cardSt);
                    sectorContainer.Children.Add(catCard);
                }
            }

            _canvas.Opacity = 1.0;
            _canvas.Children.Add(sectorContainer);

            if (!_motion) return;

            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);

            Duration sectorDur = new Duration(TimeSpan.FromMilliseconds(400));
            QuinticEase sectorEase = new QuinticEase { EasingMode = EasingMode.EaseOut };
            AddAnim(sb, sectorContainer, "Opacity", 0.0, 1.0, sectorDur, sectorEase, 0);
            AddAnim(sb, sectorScale, ScaleTransform.ScaleXProperty, 0.35, 1.0, sectorDur, sectorEase, 0);
            AddAnim(sb, sectorScale, ScaleTransform.ScaleYProperty, 0.35, 1.0, sectorDur, sectorEase, 0);

            Duration cardDur = new Duration(TimeSpan.FromMilliseconds(360));
            BackEase cardEase = new BackEase { Amplitude = 0.18, EasingMode = EasingMode.EaseOut };
            for (int i = 0; i < cardVisuals.Count; i++)
            {
                int delay = 70 + i * 45;
                AddAnim(sb, cardVisuals[i], "Opacity", 0.0, 1.0, cardDur, new CubicEase { EasingMode = EasingMode.EaseOut }, delay);
                AddAnim(sb, cardScales[i], ScaleTransform.ScaleXProperty, 0.72, 1.0, cardDur, cardEase, delay);
                AddAnim(sb, cardScales[i], ScaleTransform.ScaleYProperty, 0.72, 1.0, cardDur, cardEase, delay);
            }

            sb.Completed += delegate
            {
                if (gen != _animGen) return;
                sectorContainer.BeginAnimation(OpacityProperty, null);
                sectorScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                sectorScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                sectorContainer.Opacity = 1.0;
                sectorScale.ScaleX = 1.0;
                sectorScale.ScaleY = 1.0;
                for (int i = 0; i < cardVisuals.Count; i++)
                {
                    cardVisuals[i].BeginAnimation(OpacityProperty, null);
                    cardScales[i].BeginAnimation(ScaleTransform.ScaleXProperty, null);
                    cardScales[i].BeginAnimation(ScaleTransform.ScaleYProperty, null);
                    cardVisuals[i].Opacity = 1.0;
                    cardScales[i].ScaleX = 1.0;
                    cardScales[i].ScaleY = 1.0;
                }
            };

            _activeStoryboard = sb;
            sb.Begin();
        }

        private FrameworkElement BuildSectorCategoryCard(ShelfGroup grp, Color accent, int opacityPct, out ScaleTransform cardScale)
        {
            List<string> items = DesktopShelfStore.GetEffectiveItems(grp, 64);

            StackPanel outer = new StackPanel();
            outer.Width = 92;
            outer.Orientation = Orientation.Vertical;
            outer.Cursor = Cursors.Hand;
            outer.UseLayoutRounding = true;
            outer.SnapsToDevicePixels = true;

            cardScale = new ScaleTransform(1.0, 1.0);
            outer.RenderTransformOrigin = new Point(0.5, 0.42);
            outer.RenderTransform = cardScale;
            ScaleTransform localScale = cardScale;

            Grid tileWrap = new Grid();
            tileWrap.Width = 84;
            tileWrap.Height = 84;
            tileWrap.HorizontalAlignment = HorizontalAlignment.Center;

            Border card = new Border();
            card.Width = 84;
            card.Height = 84;
            card.CornerRadius = new CornerRadius(18);
            card.BorderThickness = new Thickness(1.2);
            card.Padding = new Thickness(8);
            card.Background = new SolidColorBrush(Color.FromArgb(148, 42, 50, 66));
            Brush normalBorder = new SolidColorBrush(Color.FromArgb(116, 255, 255, 255));
            Brush hoverBorder = ShelfTheme.CreateNeonBorderBrush(accent, 0.96);
            card.BorderBrush = normalBorder;
            card.UseLayoutRounding = true;
            card.SnapsToDevicePixels = true;

            UniformGrid miniGrid = new UniformGrid();
            miniGrid.Rows = 2;
            miniGrid.Columns = 2;
            int show = Math.Min(4, items.Count);
            for (int i = 0; i < 4; i++)
            {
                Border slot = new Border();
                slot.Margin = new Thickness(2);
                slot.CornerRadius = new CornerRadius(6);
                slot.Background = i < show
                    ? new SolidColorBrush(Color.FromArgb(46, 255, 255, 255))
                    : new SolidColorBrush(Color.FromArgb(18, 255, 255, 255));
                if (i < show)
                {
                    FrameworkElement iconEl = ShelfTheme.BuildItemIcon(items[i], 26);
                    iconEl.HorizontalAlignment = HorizontalAlignment.Center;
                    iconEl.VerticalAlignment = VerticalAlignment.Center;
                    slot.Child = iconEl;
                }
                miniGrid.Children.Add(slot);
            }
            card.Child = miniGrid;
            tileWrap.Children.Add(card);

            Border countBadge = new Border();
            countBadge.HorizontalAlignment = HorizontalAlignment.Right;
            countBadge.VerticalAlignment = VerticalAlignment.Top;
            countBadge.Margin = new Thickness(0, -5, -5, 0);
            countBadge.MinWidth = 22;
            countBadge.Height = 22;
            countBadge.Padding = new Thickness(5, 0, 5, 0);
            countBadge.CornerRadius = new CornerRadius(11);
            countBadge.Background = new SolidColorBrush(Color.FromArgb(238, 28, 33, 44));
            countBadge.BorderBrush = new SolidColorBrush(Color.FromArgb(145, 255, 255, 255));
            countBadge.BorderThickness = new Thickness(1);
            TextBlock countTxt = new TextBlock
            {
                Text = items.Count.ToString(CultureInfo.InvariantCulture),
                FontSize = 11,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            countBadge.Child = countTxt;
            tileWrap.Children.Add(countBadge);

            TextBlock nameLbl = new TextBlock();
            nameLbl.Text = grp.Name ?? "分类";
            nameLbl.Margin = new Thickness(0, 6, 0, 0);
            nameLbl.FontSize = 12.5;
            nameLbl.FontWeight = FontWeights.SemiBold;
            nameLbl.Foreground = new SolidColorBrush(Color.FromRgb(244, 248, 255));
            nameLbl.TextAlignment = TextAlignment.Center;
            nameLbl.TextTrimming = TextTrimming.CharacterEllipsis;
            nameLbl.MaxWidth = 90;

            outer.Children.Add(tileWrap);
            outer.Children.Add(nameLbl);

            outer.MouseEnter += delegate
            {
                card.BorderBrush = hoverBorder;
                card.Background = new SolidColorBrush(Color.FromArgb(178, 52, 62, 82));
                if (_motion)
                {
                    Duration d = new Duration(TimeSpan.FromMilliseconds(180));
                    CubicEase ease = new CubicEase { EasingMode = EasingMode.EaseOut };
                    DoubleAnimation ax = new DoubleAnimation(1.06, d) { EasingFunction = ease };
                    DoubleAnimation ay = new DoubleAnimation(1.06, d) { EasingFunction = ease };
                    Timeline.SetDesiredFrameRate(ax, 60);
                    Timeline.SetDesiredFrameRate(ay, 60);
                    localScale.BeginAnimation(ScaleTransform.ScaleXProperty, ax);
                    localScale.BeginAnimation(ScaleTransform.ScaleYProperty, ay);
                }
            };
            outer.MouseLeave += delegate
            {
                card.BorderBrush = normalBorder;
                card.Background = new SolidColorBrush(Color.FromArgb(148, 42, 50, 66));
                if (_motion)
                {
                    Duration d = new Duration(TimeSpan.FromMilliseconds(180));
                    CubicEase ease = new CubicEase { EasingMode = EasingMode.EaseOut };
                    DoubleAnimation ax = new DoubleAnimation(1.0, d) { EasingFunction = ease };
                    DoubleAnimation ay = new DoubleAnimation(1.0, d) { EasingFunction = ease };
                    Timeline.SetDesiredFrameRate(ax, 60);
                    Timeline.SetDesiredFrameRate(ay, 60);
                    ax.Completed += delegate
                    {
                        localScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                        localScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                        localScale.ScaleX = 1.0;
                        localScale.ScaleY = 1.0;
                    };
                    localScale.BeginAnimation(ScaleTransform.ScaleXProperty, ax);
                    localScale.BeginAnimation(ScaleTransform.ScaleYProperty, ay);
                }
            };
            outer.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                double x = Canvas.GetLeft(outer);
                double y = Canvas.GetTop(outer);
                Rect screenCardRect = new Rect(_workArea.Left + x, _workArea.Top + y, outer.Width, outer.Height);
                if (CategorySelected != null) CategorySelected(grp.Id, screenCardRect);
                e.Handled = true;
            };

            ContextMenu menu = new ContextMenu();
            menu.Opened += delegate { _menuOpen = true; };
            menu.Closed += delegate { _menuOpen = false; };
            MenuItem openMi = new MenuItem { Header = "展开此分类" };
            openMi.Click += delegate
            {
                double x = Canvas.GetLeft(outer);
                double y = Canvas.GetTop(outer);
                Rect screenCardRect = new Rect(_workArea.Left + x, _workArea.Top + y, outer.Width, outer.Height);
                if (CategorySelected != null) CategorySelected(grp.Id, screenCardRect);
            };
            menu.Items.Add(openMi);

            MenuItem pinMi = new MenuItem { Header = "图钉常开在桌面", IsChecked = grp.Pinned };
            pinMi.Click += delegate { if (PinRequested != null) PinRequested(grp.Id, !grp.Pinned); };
            menu.Items.Add(pinMi);

            MenuItem animMenu = new MenuItem { Header = "切换展开动画" };
            AddCatAnimItem(animMenu, grp, "card", "就地玻璃面板");
            AddCatAnimItem(animMenu, grp, "center", "居中玻璃展台");
            AddCatAnimItem(animMenu, grp, "strip", "条状抽屉拉伸");
            AddCatAnimItem(animMenu, grp, "radial", "径向扇形弹出");
            menu.Items.Add(animMenu);

            menu.Items.Add(new Separator());
            MenuItem delMi = new MenuItem { Header = "移除此分组（不删文件）" };
            delMi.Click += delegate { if (DeleteGroupRequested != null) DeleteGroupRequested(grp.Id); };
            menu.Items.Add(delMi);

            outer.ContextMenu = menu;
            return outer;
        }

        private void AddCatAnimItem(MenuItem parent, ShelfGroup grp, string anim, string label)
        {
            MenuItem mi = new MenuItem
            {
                Header = label,
                IsChecked = string.Equals(grp.Animation, anim, StringComparison.OrdinalIgnoreCase)
            };
            mi.Click += delegate { if (AnimationRequested != null) AnimationRequested(grp.Id, anim); };
            parent.Items.Add(mi);
        }

        private void RenderCard(ShelfGroup group, List<string> items, Rect localDock, Color accent, int opacityPct, Rect localArea, int gen)
        {
            Point origin;
            Rect box = ShelfLayout.ComputeCardRect(localDock, new Size(376, 344), localArea, out origin);
            Border panel;
            Grid shell = CreateGlassShell(box.Width, box.Height, accent, opacityPct, 16, out panel);
            List<Border> tiles;
            panel.Child = BuildGridPanelContent(group, items, accent, 4, out tiles);
            Canvas.SetLeft(shell, Math.Round(box.Left));
            Canvas.SetTop(shell, Math.Round(box.Top));

            ScaleTransform st = new ScaleTransform(_motion ? 0.86 : 1.0, _motion ? 0.86 : 1.0);
            shell.RenderTransformOrigin = origin;
            shell.RenderTransform = st;
            shell.Opacity = _motion ? 0.0 : 1.0;
            if (_motion)
            {
                for (int i = 0; i < tiles.Count && i < 16; i++) tiles[i].Opacity = 0.0;
            }
            _canvas.Opacity = 1.0;
            _canvas.Children.Add(shell);

            if (!_motion) return;
            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);
            Duration dur = new Duration(TimeSpan.FromMilliseconds(360));
            QuinticEase ease = new QuinticEase { EasingMode = EasingMode.EaseOut };
            AddAnim(sb, shell, "Opacity", 0.0, 1.0, dur, ease, 0);
            AddAnim(sb, st, ScaleTransform.ScaleXProperty, 0.86, 1.0, dur, ease, 0);
            AddAnim(sb, st, ScaleTransform.ScaleYProperty, 0.86, 1.0, dur, ease, 0);
            Duration tileDur = new Duration(TimeSpan.FromMilliseconds(240));
            CubicEase tileEase = new CubicEase { EasingMode = EasingMode.EaseOut };
            for (int i = 0; i < tiles.Count && i < 16; i++)
            {
                AddAnim(sb, tiles[i], "Opacity", 0.0, 1.0, tileDur, tileEase, 60 + i * 22);
            }
            sb.Completed += delegate
            {
                if (gen != _animGen) return;
                shell.BeginAnimation(OpacityProperty, null);
                st.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                st.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                shell.Opacity = 1.0;
                st.ScaleX = 1.0;
                st.ScaleY = 1.0;
                for (int i = 0; i < tiles.Count && i < 16; i++)
                {
                    tiles[i].BeginAnimation(OpacityProperty, null);
                    tiles[i].Opacity = 1.0;
                }
            };
            _activeStoryboard = sb;
            sb.Begin();
        }

        private void RenderCenter(ShelfGroup group, List<string> items, Color accent, int opacityPct, Rect localArea, int gen)
        {
            Rect box = ShelfLayout.ComputeCenterRect(new Size(600, 440), localArea);
            Border panel;
            Grid shell = CreateGlassShell(box.Width, box.Height, accent, opacityPct, 18, out panel);
            List<Border> tiles;
            panel.Child = BuildGridPanelContent(group, items, accent, 6, out tiles);
            Canvas.SetLeft(shell, Math.Round(box.Left));
            Canvas.SetTop(shell, Math.Round(box.Top));

            ScaleTransform st = new ScaleTransform(_motion ? 0.90 : 1.0, _motion ? 0.90 : 1.0);
            TranslateTransform tt = new TranslateTransform(0, _motion ? 24.0 : 0.0);
            TransformGroup tg = new TransformGroup();
            tg.Children.Add(st);
            tg.Children.Add(tt);
            shell.RenderTransformOrigin = new Point(0.5, 0.5);
            shell.RenderTransform = tg;
            shell.Opacity = _motion ? 0.0 : 1.0;
            if (_motion)
            {
                for (int i = 0; i < tiles.Count && i < 18; i++) tiles[i].Opacity = 0.0;
            }
            _canvas.Opacity = 1.0;
            _canvas.Children.Add(shell);

            if (!_motion) return;
            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);
            Duration dur = new Duration(TimeSpan.FromMilliseconds(400));
            BackEase ease = new BackEase { Amplitude = 0.14, EasingMode = EasingMode.EaseOut };
            AddAnim(sb, shell, "Opacity", 0.0, 1.0, dur, new CubicEase { EasingMode = EasingMode.EaseOut }, 0);
            AddAnim(sb, st, ScaleTransform.ScaleXProperty, 0.90, 1.0, dur, ease, 0);
            AddAnim(sb, st, ScaleTransform.ScaleYProperty, 0.90, 1.0, dur, ease, 0);
            AddAnim(sb, tt, TranslateTransform.YProperty, 24.0, 0.0, dur, ease, 0);
            Duration tileDur = new Duration(TimeSpan.FromMilliseconds(240));
            CubicEase tileEase = new CubicEase { EasingMode = EasingMode.EaseOut };
            for (int i = 0; i < tiles.Count && i < 18; i++)
            {
                AddAnim(sb, tiles[i], "Opacity", 0.0, 1.0, tileDur, tileEase, 70 + i * 20);
            }
            sb.Completed += delegate
            {
                if (gen != _animGen) return;
                shell.BeginAnimation(OpacityProperty, null);
                st.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                st.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                tt.BeginAnimation(TranslateTransform.YProperty, null);
                shell.Opacity = 1.0;
                st.ScaleX = 1.0;
                st.ScaleY = 1.0;
                tt.Y = 0.0;
                for (int i = 0; i < tiles.Count && i < 18; i++)
                {
                    tiles[i].BeginAnimation(OpacityProperty, null);
                    tiles[i].Opacity = 1.0;
                }
            };
            _activeStoryboard = sb;
            sb.Begin();
        }

        private void RenderStrip(ShelfGroup group, List<string> items, Rect localDock, Color accent, int opacityPct, Rect localArea, int gen)
        {
            double desiredW = Math.Max(280, Math.Min(760, 168 + Math.Max(1, items.Count) * 78));
            Point origin;
            bool expandLeft;
            Rect box = ShelfLayout.ComputeStripRect(localDock, new Size(desiredW, 120), localArea, out origin, out expandLeft);
            Border panel;
            Grid shell = CreateGlassShell(box.Width, box.Height, accent, opacityPct, 16, out panel);
            panel.Padding = new Thickness(12, 10, 12, 10);

            Grid layout = new Grid();
            layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(132) });
            layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            StackPanel side = new StackPanel();
            side.VerticalAlignment = VerticalAlignment.Center;
            side.Margin = new Thickness(0, 0, 10, 0);
            TextBlock title = new TextBlock();
            title.Text = group.Name ?? "分组";
            title.Foreground = Brushes.White;
            title.FontSize = 13.5;
            title.FontWeight = FontWeights.SemiBold;
            title.TextTrimming = TextTrimming.CharacterEllipsis;
            side.Children.Add(title);

            TextBlock sub = new TextBlock();
            sub.Text = items.Count + " 项" + (DesktopShelfStore.NormalizeKind(group.Kind) == "folder" ? " · 直连" : "");
            sub.Foreground = new SolidColorBrush(Color.FromRgb(186, 198, 212));
            sub.FontSize = 11;
            sub.Margin = new Thickness(0, 2, 0, 6);
            side.Children.Add(sub);

            StackPanel ops = new StackPanel { Orientation = Orientation.Horizontal };
            ops.Children.Add(MakeHeaderButton("‹", accent, delegate
            {
                if (BackToHubRequested != null) BackToHubRequested();
            }));
            ops.Children.Add(MakeHeaderButton(group.Pinned ? "解钉" : "图钉", accent, delegate
            {
                if (PinRequested != null) PinRequested(group.Id, !group.Pinned);
            }));
            ops.Children.Add(MakeHeaderButton("×", accent, delegate
            {
                if (group.Pinned && PinRequested != null) PinRequested(group.Id, false);
                else CloseAnimated("close-btn");
            }));
            side.Children.Add(ops);
            Grid.SetColumn(side, 0);
            layout.Children.Add(side);

            ScrollViewer sv = new ScrollViewer();
            sv.HorizontalScrollBarVisibility = ScrollBarVisibility.Auto;
            sv.VerticalScrollBarVisibility = ScrollBarVisibility.Disabled;
            sv.Padding = new Thickness(0, 0, 0, 3);
            ShelfTheme.ApplyGlassScrollStyle(sv, accent);
            sv.PreviewMouseWheel += delegate(object s, MouseWheelEventArgs we)
            {
                sv.ScrollToHorizontalOffset(sv.HorizontalOffset - we.Delta * 0.5);
                we.Handled = true;
            };

            StackPanel row = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            List<Border> tiles = new List<Border>();
            if (items.Count == 0)
            {
                row.Children.Add(MakeEmptyHint("空分组 · 拖入桌面文件添加引用"));
            }
            else
            {
                foreach (string path in items)
                {
                    Border tile = BuildItemTile(group, path, accent, 72, 84);
                    tile.Margin = new Thickness(0, 0, 6, 0);
                    if (_motion) tile.Opacity = 0.0;
                    tiles.Add(tile);
                    row.Children.Add(tile);
                }
            }
            sv.Content = row;
            Grid.SetColumn(sv, 1);
            layout.Children.Add(sv);
            panel.Child = layout;

            Canvas.SetLeft(shell, Math.Round(box.Left));
            Canvas.SetTop(shell, Math.Round(box.Top));
            ScaleTransform st = new ScaleTransform(_motion ? 0.18 : 1.0, 1.0);
            shell.RenderTransformOrigin = origin;
            shell.RenderTransform = st;
            shell.Opacity = _motion ? 0.0 : 1.0;
            _canvas.Opacity = 1.0;
            _canvas.Children.Add(shell);

            if (!_motion) return;
            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);
            Duration dur = new Duration(TimeSpan.FromMilliseconds(380));
            QuinticEase ease = new QuinticEase { EasingMode = EasingMode.EaseOut };
            AddAnim(sb, shell, "Opacity", 0.0, 1.0, dur, ease, 0);
            AddAnim(sb, st, ScaleTransform.ScaleXProperty, 0.18, 1.0, dur, ease, 0);
            Duration tileDur = new Duration(TimeSpan.FromMilliseconds(220));
            CubicEase tileEase = new CubicEase { EasingMode = EasingMode.EaseOut };
            for (int i = 0; i < tiles.Count && i < 16; i++)
            {
                AddAnim(sb, tiles[i], "Opacity", 0.0, 1.0, tileDur, tileEase, 70 + i * 24);
            }
            sb.Completed += delegate
            {
                if (gen != _animGen) return;
                shell.BeginAnimation(OpacityProperty, null);
                st.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                shell.Opacity = 1.0;
                st.ScaleX = 1.0;
                for (int i = 0; i < tiles.Count && i < 16; i++)
                {
                    tiles[i].BeginAnimation(OpacityProperty, null);
                    tiles[i].Opacity = 1.0;
                }
            };
            _activeStoryboard = sb;
            sb.Begin();
        }

        private void RenderRadial(ShelfGroup group, List<string> items, Rect localDock, Color accent, int opacityPct, Rect localArea, int gen)
        {
            Point center = new Point(localDock.Left + localDock.Width * 0.5, localDock.Top + localDock.Height * 0.5);
            Border hubContent;
            Grid hub = ShelfTheme.CreateLayeredGlassShell(68, 68, accent, opacityPct, 34, 1.2, 0.9, out hubContent);
            hubContent.Padding = new Thickness(6);
            hub.Cursor = Cursors.Hand;
            StackPanel hubInner = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
            TextBlock hubTitle = new TextBlock
            {
                Text = group.Name ?? "收起",
                FontSize = 11.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                TextAlignment = TextAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
                MaxWidth = 54
            };
            TextBlock hubHint = new TextBlock
            {
                Text = group.Pinned ? "已钉" : "收起",
                FontSize = 10,
                Foreground = new SolidColorBrush(accent),
                TextAlignment = TextAlignment.Center
            };
            hubInner.Children.Add(hubTitle);
            hubInner.Children.Add(hubHint);
            hubContent.Child = hubInner;
            hub.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                if (group.Pinned && PinRequested != null) PinRequested(group.Id, false);
                else CloseAnimated("radial-hub");
                e.Handled = true;
            };
            Canvas.SetLeft(hub, Math.Round(center.X - 34));
            Canvas.SetTop(hub, Math.Round(center.Y - 34));
            _canvas.Opacity = 1.0;
            _canvas.Children.Add(hub);

            if (items.Count == 0)
            {
                Border emptyContent;
                Grid emptyPill = ShelfTheme.CreateLayeredGlassShell(216, 46, accent, opacityPct, 12, 1.2, 0.7, out emptyContent);
                emptyContent.Padding = new Thickness(12, 8, 12, 8);
                emptyContent.Child = MakeEmptyHint("空分组 · 拖文件到入口图标");
                Canvas.SetLeft(emptyPill, Math.Round(Math.Max(12, Math.Min(localArea.Width - 228, center.X + 46))));
                Canvas.SetTop(emptyPill, Math.Round(Math.Max(12, Math.Min(localArea.Height - 58, center.Y - 23))));
                _canvas.Children.Add(emptyPill);
                return;
            }

            bool hasOverflow = items.Count > 12;
            int nodeCount = hasOverflow ? 12 : items.Count;
            double nodeSize = 76;
            List<ShelfNodePos> nodes = ShelfLayout.ComputeRadialNodes(center, nodeCount, nodeSize, localArea);

            Storyboard sb = _motion ? new Storyboard() : null;
            if (sb != null) Timeline.SetDesiredFrameRate(sb, 60);
            Duration dur = new Duration(TimeSpan.FromMilliseconds(420));
            BackEase ease = new BackEase { Amplitude = 0.20, EasingMode = EasingMode.EaseOut };

            List<FrameworkElement> nodeEls = new List<FrameworkElement>();
            List<ScaleTransform> nodeScales = new List<ScaleTransform>();
            List<TranslateTransform> nodeTrans = new List<TranslateTransform>();

            for (int i = 0; i < nodes.Count; i++)
            {
                ShelfNodePos pos = nodes[i];
                FrameworkElement nodeEl;
                if (hasOverflow && i == nodes.Count - 1)
                {
                    Border overContent;
                    nodeEl = ShelfTheme.CreateLayeredGlassShell(nodeSize, nodeSize, accent, opacityPct, 20, 1.2, 0.75, out overContent);
                    overContent.Padding = new Thickness(6);
                    nodeEl.Cursor = Cursors.Hand;
                    StackPanel sp = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
                    sp.Children.Add(new TextBlock
                    {
                        Text = "+" + (items.Count - 11),
                        FontSize = 16,
                        FontWeight = FontWeights.Bold,
                        Foreground = new SolidColorBrush(accent),
                        HorizontalAlignment = HorizontalAlignment.Center
                    });
                    sp.Children.Add(new TextBlock
                    {
                        Text = "展开全部",
                        FontSize = 10.5,
                        Foreground = Brushes.White,
                        HorizontalAlignment = HorizontalAlignment.Center
                    });
                    overContent.Child = sp;
                    nodeEl.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
                    {
                        if (AnimationRequested != null) AnimationRequested(group.Id, "card");
                        e.Handled = true;
                    };
                }
                else
                {
                    Border tile = BuildItemTile(group, items[i], accent, nodeSize, nodeSize);
                    tile.CornerRadius = new CornerRadius(16);
                    tile.Background = ShelfTheme.CreateGlassBrush(accent, opacityPct, 1.04);
                    tile.BorderBrush = ShelfTheme.CreateNeonBorderBrush(accent, 0.80);
                    tile.BorderThickness = new Thickness(1);
                    nodeEl = tile;
                }

                double nx = Math.Round(pos.X);
                double ny = Math.Round(pos.Y);
                Canvas.SetLeft(nodeEl, nx);
                Canvas.SetTop(nodeEl, ny);

                double startDx = center.X - (nx + nodeSize * 0.5);
                double startDy = center.Y - (ny + nodeSize * 0.5);
                ScaleTransform st = new ScaleTransform(_motion ? 0.35 : 1.0, _motion ? 0.35 : 1.0);
                TranslateTransform tt = new TranslateTransform(_motion ? startDx : 0.0, _motion ? startDy : 0.0);
                TransformGroup tg = new TransformGroup();
                tg.Children.Add(st);
                tg.Children.Add(tt);
                nodeEl.RenderTransformOrigin = new Point(0.5, 0.5);
                nodeEl.RenderTransform = tg;
                if (_motion) nodeEl.Opacity = 0.0;
                _canvas.Children.Add(nodeEl);

                nodeEls.Add(nodeEl);
                nodeScales.Add(st);
                nodeTrans.Add(tt);

                if (sb != null)
                {
                    int delay = i * 30;
                    AddAnim(sb, nodeEl, "Opacity", 0.0, 1.0, dur, new CubicEase { EasingMode = EasingMode.EaseOut }, delay);
                    AddAnim(sb, st, ScaleTransform.ScaleXProperty, 0.35, 1.0, dur, ease, delay);
                    AddAnim(sb, st, ScaleTransform.ScaleYProperty, 0.35, 1.0, dur, ease, delay);
                    AddAnim(sb, tt, TranslateTransform.XProperty, startDx, 0.0, dur, ease, delay);
                    AddAnim(sb, tt, TranslateTransform.YProperty, startDy, 0.0, dur, ease, delay);
                }
            }
            if (sb != null)
            {
                sb.Completed += delegate
                {
                    if (gen != _animGen) return;
                    for (int i = 0; i < nodeEls.Count; i++)
                    {
                        nodeEls[i].BeginAnimation(OpacityProperty, null);
                        nodeScales[i].BeginAnimation(ScaleTransform.ScaleXProperty, null);
                        nodeScales[i].BeginAnimation(ScaleTransform.ScaleYProperty, null);
                        nodeTrans[i].BeginAnimation(TranslateTransform.XProperty, null);
                        nodeTrans[i].BeginAnimation(TranslateTransform.YProperty, null);
                        nodeEls[i].Opacity = 1.0;
                        nodeScales[i].ScaleX = 1.0;
                        nodeScales[i].ScaleY = 1.0;
                        nodeTrans[i].X = 0.0;
                        nodeTrans[i].Y = 0.0;
                    }
                };
                _activeStoryboard = sb;
                sb.Begin();
            }
        }

        private Grid CreateGlassShell(double width, double height, Color accent, int opacityPct, double radius, out Border contentBorder)
        {
            Grid shell = ShelfTheme.CreateLayeredGlassShell(width, height, accent, opacityPct, radius, 1.3, 1.0, out contentBorder);
            contentBorder.Padding = new Thickness(14);
            return shell;
        }

        private UIElement BuildGridPanelContent(ShelfGroup group, List<string> items, Color accent, int cols, out List<Border> outTiles)
        {
            outTiles = new List<Border>();
            Grid root = new Grid();
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            DockPanel header = new DockPanel { Margin = new Thickness(0, 0, 0, 10) };
            StackPanel rightBtns = new StackPanel { Orientation = Orientation.Horizontal };
            DockPanel.SetDock(rightBtns, Dock.Right);

            rightBtns.Children.Add(MakeHeaderButton("‹ 分类", accent, delegate
            {
                if (BackToHubRequested != null) BackToHubRequested();
            }));
            if (DesktopShelfStore.NormalizeKind(group.Kind) == "folder" && !string.IsNullOrEmpty(group.FolderPath))
            {
                rightBtns.Children.Add(MakeHeaderButton("打开目录", accent, delegate
                {
                    if (OpenFolderRequested != null) OpenFolderRequested(group.FolderPath);
                    else Native.OpenPath(group.FolderPath);
                }));
            }
            rightBtns.Children.Add(MakeHeaderButton(group.Pinned ? "已钉常开" : "图钉", accent, delegate
            {
                if (PinRequested != null) PinRequested(group.Id, !group.Pinned);
            }));
            rightBtns.Children.Add(MakeHeaderButton("切动画", accent, delegate
            {
                string next = NextAnimation(group.Animation);
                if (AnimationRequested != null) AnimationRequested(group.Id, next);
            }));
            rightBtns.Children.Add(MakeHeaderButton("×", accent, delegate
            {
                if (group.Pinned && PinRequested != null) PinRequested(group.Id, false);
                else CloseAnimated("close-btn");
            }));
            header.Children.Add(rightBtns);

            StackPanel titleStack = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            TextBlock title = new TextBlock
            {
                Text = group.Name ?? "分组",
                FontSize = 14.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White
            };
            TextBlock count = new TextBlock
            {
                Text = " · " + items.Count + " 项" + (DesktopShelfStore.NormalizeKind(group.Kind) == "folder" ? "（文件夹直连）" : ""),
                FontSize = 12,
                Foreground = new SolidColorBrush(Color.FromRgb(190, 204, 218)),
                VerticalAlignment = VerticalAlignment.Center
            };
            titleStack.Children.Add(title);
            titleStack.Children.Add(count);
            header.Children.Add(titleStack);
            Grid.SetRow(header, 0);
            root.Children.Add(header);

            ScrollViewer sv = new ScrollViewer();
            sv.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            sv.HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled;
            sv.Padding = new Thickness(0, 0, 4, 0);
            ShelfTheme.ApplyGlassScrollStyle(sv, accent);
            if (items.Count == 0)
            {
                sv.Content = MakeEmptyHint("暂无项目 · 把桌面文件拖到入口图标即可添加引用");
            }
            else
            {
                WrapPanel wrap = new WrapPanel { Orientation = Orientation.Horizontal };
                foreach (string path in items)
                {
                    Border tile = BuildItemTile(group, path, accent, 78, 84);
                    tile.Margin = new Thickness(3);
                    outTiles.Add(tile);
                    wrap.Children.Add(tile);
                }
                sv.Content = wrap;
            }
            Grid.SetRow(sv, 1);
            root.Children.Add(sv);
            return root;
        }

        private Border BuildItemTile(ShelfGroup group, string path, Color accent, double w, double h)
        {
            Border tile = new Border();
            tile.Width = w;
            tile.Height = h;
            tile.CornerRadius = new CornerRadius(10);
            tile.Padding = new Thickness(5, 6, 5, 5);
            tile.Background = new SolidColorBrush(Color.FromArgb(26, 255, 255, 255));
            tile.BorderBrush = new SolidColorBrush(Color.FromArgb(40, 255, 255, 255));
            tile.BorderThickness = new Thickness(1);
            tile.Cursor = Cursors.Hand;
            tile.ToolTip = path;
            tile.UseLayoutRounding = true;
            tile.SnapsToDevicePixels = true;

            Brush normalBg = tile.Background;
            Brush hoverBg = ShelfTheme.CreateTileBrush(accent);
            tile.MouseEnter += delegate { tile.Background = hoverBg; };
            tile.MouseLeave += delegate { tile.Background = normalBg; };

            StackPanel stack = new StackPanel { Orientation = Orientation.Vertical, VerticalAlignment = VerticalAlignment.Center };
            FrameworkElement icon = ShelfTheme.BuildItemIcon(path, 34);
            icon.HorizontalAlignment = HorizontalAlignment.Center;
            icon.Margin = new Thickness(0, 1, 0, 4);
            stack.Children.Add(icon);

            TextBlock lbl = new TextBlock
            {
                Text = ShelfTheme.ShortLabel(path),
                FontSize = 11,
                Foreground = new SolidColorBrush(Color.FromRgb(240, 244, 248)),
                TextAlignment = TextAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                MaxHeight = 29,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            stack.Children.Add(lbl);
            tile.Child = stack;

            tile.PreviewMouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                if (_animatingClose) return;
                _dragTile = tile;
                _dragPath = path;
                _tilePressed = true;
                Native.GetCursorPos(out _tilePressPx);
            };
            tile.PreviewMouseMove += delegate(object s, MouseEventArgs e)
            {
                if (_animatingClose) return;
                if (!_tilePressed || _dragTile != tile || e.LeftButton != MouseButtonState.Pressed) return;
                POINT curPx;
                if (!Native.GetCursorPos(out curPx)) return;
                double dx = curPx.X - _tilePressPx.X;
                double dy = curPx.Y - _tilePressPx.Y;
                if (dx * dx + dy * dy >= 144.0)
                {
                    _tilePressed = false;
                    _draggingOut = true;
                    try
                    {
                        DataObject data = new DataObject(DataFormats.FileDrop, new string[] { _dragPath });
                        DragDrop.DoDragDrop(tile, data, DragDropEffects.Copy | DragDropEffects.Link);
                    }
                    catch (Exception ex)
                    {
                        Log.Write("shelf: drag out failed: " + ex.Message);
                    }
                    finally
                    {
                        _draggingOut = false;
                    }
                }
            };
            tile.PreviewMouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                if (_animatingClose) return;
                if (_tilePressed && _dragTile == tile)
                {
                    ClearTilePressState();
                    if (!_pinned) CloseAnimated("launch");
                    Native.OpenPath(path);
                    e.Handled = true;
                }
            };

            ContextMenu menu = new ContextMenu();
            menu.Opened += delegate { _menuOpen = true; };
            menu.Closed += delegate { _menuOpen = false; };
            MenuItem openMi = new MenuItem { Header = "打开" };
            openMi.Click += delegate
            {
                if (!_pinned) CloseAnimated("ctx-open");
                Native.OpenPath(path);
            };
            menu.Items.Add(openMi);

            MenuItem revealMi = new MenuItem { Header = "在资源管理器中定位" };
            revealMi.Click += delegate { Native.RevealInExplorer(path); };
            menu.Items.Add(revealMi);

            if (group != null && DesktopShelfStore.NormalizeKind(group.Kind) == "group")
            {
                menu.Items.Add(new Separator());
                MenuItem remMi = new MenuItem { Header = "从分组移除引用（不删磁盘文件）" };
                remMi.Click += delegate
                {
                    if (RemoveItemRequested != null) RemoveItemRequested(group.Id, path);
                };
                menu.Items.Add(remMi);
            }
            tile.ContextMenu = menu;
            return tile;
        }

        private Button MakeHeaderButton(string text, Color accent, Action onClick)
        {
            Button btn = new Button();
            btn.Content = text;
            btn.FontSize = 11;
            btn.Padding = new Thickness(8, 3, 8, 3);
            btn.Margin = new Thickness(4, 0, 0, 0);
            btn.Foreground = Brushes.White;
            btn.Background = new SolidColorBrush(Color.FromArgb(64, 24, 30, 42));
            btn.BorderBrush = ShelfTheme.CreateNeonBorderBrush(accent, 0.72);
            btn.BorderThickness = new Thickness(1);
            btn.Cursor = Cursors.Hand;
            btn.Click += delegate { if (onClick != null) onClick(); };
            return btn;
        }

        private static TextBlock MakeEmptyHint(string text)
        {
            return new TextBlock
            {
                Text = text,
                FontSize = 12,
                Foreground = new SolidColorBrush(Color.FromRgb(186, 198, 212)),
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(10)
            };
        }

        private static string NextAnimation(string cur)
        {
            string norm = DesktopShelfStore.NormalizeAnimation(cur);
            if (norm == "card") return "center";
            if (norm == "center") return "strip";
            if (norm == "strip") return "radial";
            return "card";
        }

        private static void AddAnim(Storyboard sb, DependencyObject target, object prop, double from, double to,
            Duration dur, IEasingFunction ease, int beginMs)
        {
            DoubleAnimation anim = new DoubleAnimation(from, to, dur);
            anim.EasingFunction = ease;
            if (beginMs > 0) anim.BeginTime = TimeSpan.FromMilliseconds(beginMs);
            Timeline.SetDesiredFrameRate(anim, 60);
            Storyboard.SetTarget(anim, target);
            Storyboard.SetTargetProperty(anim, prop is string ? new PropertyPath((string)prop) : new PropertyPath(prop));
            sb.Children.Add(anim);
        }
    }
}
