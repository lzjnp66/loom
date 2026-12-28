using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace PenguinWall
{
    internal sealed class IslandMusicSnapshot
    {
        public string Title = "";
        public string Subtitle = "";
        public string CoverUrl = "";
        public string FallbackCoverPath = "";
        public bool Playing;
        public bool HasTrack;
        public double PositionMs;
        public double DurationMs;
    }

    internal sealed class IslandVideoSnapshot
    {
        public bool Active;
        public VideoDetachedMode Mode = VideoDetachedMode.None;
        public string Title = "";
        public string EpisodeName = "";
        public string CoverUrl = "";
        public bool Playing;
        public bool DanmakuOn = true;
        public double PositionMs;
        public double DurationMs;
    }

    internal sealed class IslandReaderSnapshot
    {
        public bool Enabled = true;
        public bool BossHidden;
        public bool Active;
        public string BookName = "";
        public string ChapterTitle = "";
        public string CurrentLine = "";
        public int LineIndex;
        public int LineCount;
        public bool TtsActive;
        public bool TtsPlaying;
        public bool TtsPaused;
        public int TtsSleepMinutes;
    }

    internal sealed class IslandRhythmSnapshot
    {
        public bool Enabled;
        public bool Active;
        public bool Capable;
        public int Combo;
        public int Score;
        public double Acc = 100.0;
        public string TrackTitle = "";
    }

    internal sealed class IslandQuickGroup
    {
        public string Id = "";
        public string Name = "";
        public int Count;
    }

    /// <summary>
    /// §3.4B Single pre-allocated transparent GPU window for the top Dynamic Island.
    /// Hosts three visual shells (Sliver / Compact / Expanded) inside a fixed 672x460 canvas,
    /// animating exclusively via RenderTransform and Opacity at 60fps.
    /// </summary>
    internal sealed class DynamicIslandWindow : Window
    {
        private readonly Grid _root;

        private readonly Grid _sliverHost;
        private readonly Border _sliverGlow;
        private readonly Border _sliverShell;
        private readonly Border _sliverAccentBar;
        private readonly ScaleTransform _sliverScale;
        private readonly TranslateTransform _sliverTranslate;

        private readonly Grid _compactHost;
        private readonly Border _compactGlow;
        private readonly Border _compactShell;
        private readonly ScaleTransform _compactScale;
        private readonly TranslateTransform _compactTranslate;
        private readonly Border _compactCoverBox;
        private readonly ScaleTransform _compactCoverScale;
        private readonly TextBlock _compactCoverFallback;
        private readonly TextBlock _compactPrimaryText;
        private readonly TextBlock _compactSecondaryText;
        private readonly StackPanel _compactBarsHost;
        private readonly Border[] _compactBars = new Border[4];
        private readonly ScaleTransform[] _compactBarScales = new ScaleTransform[4];
        private readonly Border _compactNotifyRing;
        private readonly ScaleTransform _compactNotifyRingScale;
        private readonly Border _compactNotifyDot;

        private readonly Grid _expandedHost;
        private readonly Border _expandedGlow;
        private readonly Border _expandedShell;
        private readonly ScaleTransform _expandedScale;
        private readonly TranslateTransform _expandedTranslate;
        private readonly Border _expandedCoverBox;
        private readonly TextBlock _expandedCoverFallback;
        private readonly TextBlock _expandedTitleText;
        private readonly TextBlock _expandedSubtitleText;
        private readonly Border _progTrack;
        private readonly Border _expandedProgressFill;
        private readonly ScaleTransform _expandedProgressScale;
        private readonly TextBlock _expandedClockText;
        private readonly Border _transportCapsule;
        private readonly Button _btnPrev;
        private readonly Button _btnPlayPause;
        private readonly Button _btnNext;
        private readonly Button _btnPin;
        private readonly Button _btnClose;
        private readonly Button _btnIconsToggle;
        private readonly Button _btnPanel;
        private readonly Button _btnManageQuick;
        private readonly Border _quickPanelZone;
        private readonly TextBlock _quickHeaderText;
        private readonly Button _btnQuickAdd;
        private readonly Button _btnQuickEdit;
        private readonly ScrollViewer _quickScroll;
        private readonly WrapPanel _quickItemsPanel;
        private readonly Button _btnShelfHub;

        private readonly Border _notifyBanner;
        private readonly ScaleTransform _notifyBannerScale;
        private readonly TranslateTransform _notifyBannerTranslate;
        private readonly Border _notifyBannerDot;
        private readonly TextBlock _notifyBannerTitle;
        private readonly TextBlock _notifyBannerDetail;
        private readonly Button _btnNotifyOpen;
        private readonly Button _btnNotifyDismiss;
        private readonly Border _videoCastBar;
        private readonly TextBlock _videoCastBadge;
        private readonly Button _btnVideoDanmaku;
        private readonly Button _btnVideoExitCast;
        private readonly Button _btnVideoOpenTab;
        private readonly TextBlock _videoSeekElapsedText;
        private readonly TextBlock _videoSeekDurationText;
        private readonly Grid _videoSeekHost;
        private readonly Border _videoSeekRail;
        private readonly Border _videoSeekFill;
        private readonly ScaleTransform _videoSeekScale;
        private readonly Border _videoSeekThumb;
        private readonly TranslateTransform _videoSeekThumbTranslate;
        private readonly Border _readerBar;
        private readonly TextBlock _readerBarText;
        private readonly Button _btnReaderPrevLine;
        private readonly Button _btnReaderNextLine;
        private readonly Button _btnReaderTtsToggle;
        private readonly Button _btnReaderTtsPrev;
        private readonly Button _btnReaderTtsNext;
        private readonly Button _btnReaderTtsSleep;
        private readonly Button _btnReaderOpenTab;
        private readonly Border _rhythmBar;
        private readonly TextBlock _rhythmBarText;
        private readonly Button _btnRhythmToggle;

        private readonly TextBlock _stashHeaderText;
        private readonly Border _dragAllPill;
        private readonly Button _btnClearStash;
        private readonly Border _stashDropZone;
        private readonly ScrollViewer _stashScroll;
        private readonly WrapPanel _stashRow;
        private readonly TextBlock _stashEmptyHint;

        private readonly DispatcherTimer _hoverExpandTimer;
        private readonly DispatcherTimer _collapseDelayTimer;
        private readonly DispatcherTimer _dragLeaveGraceTimer;
        private readonly DispatcherTimer _notifyPeekTimer;

        private Color _accent = Color.FromRgb(92, 225, 230);
        private int _opacityPct = 78;
        private bool _motion = true;
        private bool _hoverExpand = true;
        private bool _iconsVisible = true;
        private bool _pinned;
        private bool _expandedRequested;
        private IslandVisualMode _visualMode = IslandVisualMode.Hidden;
        private IslandVisualMode _baseMode = IslandVisualMode.Compact;

        private string _clockText = DateTime.Now.ToString("HH:mm", CultureInfo.InvariantCulture);
        private string _dateText = DateTime.Now.ToString("MM/dd", CultureInfo.InvariantCulture);
        private IslandMusicSnapshot _music = new IslandMusicSnapshot();
        private IslandVideoSnapshot _video = new IslandVideoSnapshot();
        private IslandReaderSnapshot _reader = new IslandReaderSnapshot();
        private IslandRhythmSnapshot _rhythm = new IslandRhythmSnapshot();
        private List<IslandQuickGroup> _groups = new List<IslandQuickGroup>();
        private List<string> _quickItems = new List<string>();
        private List<string> _stash = new List<string>();
        private string _loadedCoverKey = "";
        private ImageBrush _loadedCoverBrush;

        private IslandNotification _activeNotification;
        private bool _notifyPrivacy = true;
        private bool _notifyPeekActive;
        private bool _allowNotifyInFullscreen = true;
        private bool _shellHookWanted;
        private bool _shellHookRegistered;
        private uint _shellHookMsg;

        private int _animGen;
        private Storyboard _activeStoryboard;
        private Storyboard _notifyStoryboard;
        private bool _draggingOut;
        private bool _menuOpen;
        private bool _dragOverActive;
        private bool _quickDragOverActive;
        private bool _videoSeeking;
        private double _videoSeekPreviewSec;
        private double _videoSeekRatio;
        private DateTime _videoSeekCommitHoldUntilUtc = DateTime.MinValue;
        private string _lastVideoEpKey = "";
        private DateTime _lastLiveSeekUtc = DateTime.MinValue;
        private double _lastLiveSeekSec = -1.0;
        private bool _tilePressed;
        private bool _dragAllPressed;
        private string _dragTilePath = "";
        private Border _dragTileEl;
        private POINT _pressPx;

        public event Action ExpandStateChanged;
        public event Action<string[]> FilesDropped;
        public event Action<string> RemoveStashRequested;
        public event Action ClearStashRequested;
        public event Action AddQuickAppsRequested;
        public event Action<string[]> QuickAppsDropped;
        public event Action<string> RemoveQuickAppRequested;
        public event Action<string, int> MoveQuickAppRequested;
        public event Action PlayPauseRequested;
        public event Action PrevTrackRequested;
        public event Action NextTrackRequested;
        public event Action VideoPlayPauseRequested;
        public event Action VideoPrevEpisodeRequested;
        public event Action VideoNextEpisodeRequested;
        public event Action VideoToggleDanmakuRequested;
        public event Action VideoExitCastRequested;
        public event Action<double> VideoSeekRequested;
        public event Action ReaderPrevLineRequested;
        public event Action ReaderNextLineRequested;
        public event Action ReaderTtsToggleRequested;
        public event Action ReaderTtsPrevRequested;
        public event Action ReaderTtsNextRequested;
        public event Action ReaderTtsSleepCycleRequested;
        public event Action RhythmToggleRequested;
        public event Action ToggleIconsRequested;
#pragma warning disable 0067
        public event Action<string> OpenShelfGroupRequested;
#pragma warning restore 0067
        public event Action<Rect> OpenShelfHubRequested;
        public event Action<string> OpenPanelRequested;
        public event Action<string, string> Notice;
        public event Action<IntPtr> ShellHookFlash;
        public event Action NotificationClicked;
        public event Action NotificationDismissed;

        public DynamicIslandWindow()
        {
            ShelfTheme.ConfigureCrispWindow(this);
            Title = "LoomDynamicIsland";
            Width = DynamicIslandPolicy.StageWidth;
            Height = DynamicIslandPolicy.StageHeight;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = false;
            ResizeMode = ResizeMode.NoResize;
            Topmost = true;
            AllowDrop = true;
            WindowStartupLocation = WindowStartupLocation.Manual;

            _hoverExpandTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _hoverExpandTimer.Interval = TimeSpan.FromMilliseconds(160);
            _hoverExpandTimer.Tick += delegate
            {
                _hoverExpandTimer.Stop();
                if (_hoverExpand && _visualMode != IslandVisualMode.Expanded && _visualMode != IslandVisualMode.Hidden)
                {
                    RequestExpand(false);
                }
            };

            _collapseDelayTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _collapseDelayTimer.Interval = TimeSpan.FromMilliseconds(420);
            _collapseDelayTimer.Tick += delegate
            {
                _collapseDelayTimer.Stop();
                TryAutoCollapse();
            };

            _dragLeaveGraceTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _dragLeaveGraceTimer.Interval = TimeSpan.FromMilliseconds(220);
            _dragLeaveGraceTimer.Tick += delegate
            {
                _dragLeaveGraceTimer.Stop();
                _dragOverActive = false;
                UpdateDropZoneHighlight(false);
                ScheduleCollapseCheck();
            };

            _notifyPeekTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _notifyPeekTimer.Interval = TimeSpan.FromSeconds(7);
            _notifyPeekTimer.Tick += delegate
            {
                _notifyPeekTimer.Stop();
                _notifyPeekActive = false;
                StopNotificationStoryboard();
                RefreshVisualTheme();
                RefreshCompactLabels();
                if (_visualMode != IslandVisualMode.Expanded && _visualMode != _baseMode)
                {
                    TransitionTo(_baseMode, !_motion);
                }
            };

            _root = new Grid();
            _root.Width = DynamicIslandPolicy.StageWidth;
            _root.Height = DynamicIslandPolicy.StageHeight;
            _root.Background = null;
            _root.UseLayoutRounding = true;
            _root.SnapsToDevicePixels = true;

            // 1) Sliver shell (10px top微光胶囊，最大化防遮挡浏览器标签页)
            _sliverScale = new ScaleTransform(1.0, 1.0);
            _sliverTranslate = new TranslateTransform(0.0, 0.0);
            TransformGroup sliverTg = new TransformGroup();
            sliverTg.Children.Add(_sliverScale);
            sliverTg.Children.Add(_sliverTranslate);

            _sliverHost = new Grid();
            _sliverHost.Width = DynamicIslandPolicy.SliverWidth;
            _sliverHost.Height = DynamicIslandPolicy.SliverHeight;
            _sliverHost.HorizontalAlignment = HorizontalAlignment.Center;
            _sliverHost.VerticalAlignment = VerticalAlignment.Top;
            _sliverHost.RenderTransformOrigin = new Point(0.5, 0.0);
            _sliverHost.RenderTransform = sliverTg;
            _sliverHost.Visibility = Visibility.Collapsed;
            _sliverHost.Opacity = 0.0;

            _sliverGlow = new Border();
            _sliverGlow.CornerRadius = new CornerRadius(0, 0, 7, 7);
            _sliverGlow.Background = new SolidColorBrush(Color.FromArgb(12, 8, 12, 20));
            _sliverGlow.IsHitTestVisible = false;

            _sliverShell = new Border();
            _sliverShell.CornerRadius = new CornerRadius(0, 0, 7, 7);
            _sliverShell.BorderThickness = new Thickness(1, 0, 1, 1);
            _sliverShell.Cursor = Cursors.Hand;
            _sliverShell.AllowDrop = true;
            _sliverShell.ToolTip = "点击或悬停展开 Loom 灵动岛";

            _sliverAccentBar = new Border();
            _sliverAccentBar.Width = 64;
            _sliverAccentBar.Height = 3;
            _sliverAccentBar.CornerRadius = new CornerRadius(1.5);
            _sliverAccentBar.HorizontalAlignment = HorizontalAlignment.Center;
            _sliverAccentBar.VerticalAlignment = VerticalAlignment.Center;
            _sliverShell.Child = _sliverAccentBar;

            _sliverHost.Children.Add(_sliverGlow);
            _sliverHost.Children.Add(_sliverShell);

            // 2) Compact shell (296x40 常态灵动胶囊)
            _compactScale = new ScaleTransform(1.0, 1.0);
            _compactTranslate = new TranslateTransform(0.0, 0.0);
            TransformGroup compactTg = new TransformGroup();
            compactTg.Children.Add(_compactScale);
            compactTg.Children.Add(_compactTranslate);

            _compactHost = new Grid();
            _compactHost.Width = DynamicIslandPolicy.CompactWidth;
            _compactHost.Height = DynamicIslandPolicy.CompactHeight;
            _compactHost.HorizontalAlignment = HorizontalAlignment.Center;
            _compactHost.VerticalAlignment = VerticalAlignment.Top;
            _compactHost.Margin = new Thickness(0, 8, 0, 0);
            _compactHost.RenderTransformOrigin = new Point(0.5, 0.0);
            _compactHost.RenderTransform = compactTg;
            _compactHost.Visibility = Visibility.Collapsed;
            _compactHost.Opacity = 0.0;

            _compactGlow = new Border();
            _compactGlow.CornerRadius = new CornerRadius(20);
            _compactGlow.Background = new SolidColorBrush(Color.FromArgb(14, 8, 12, 20));
            _compactGlow.IsHitTestVisible = false;

            _compactShell = new Border();
            _compactShell.CornerRadius = new CornerRadius(20);
            _compactShell.BorderThickness = new Thickness(1.2);
            _compactShell.Padding = new Thickness(8, 5, 11, 5);
            _compactShell.Cursor = Cursors.Hand;
            _compactShell.AllowDrop = true;

            Grid compactGrid = new Grid();
            compactGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            compactGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            compactGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _compactCoverScale = new ScaleTransform(1.0, 1.0);
            _compactCoverBox = new Border();
            _compactCoverBox.Width = 26;
            _compactCoverBox.Height = 26;
            _compactCoverBox.CornerRadius = new CornerRadius(13);
            _compactCoverBox.BorderThickness = new Thickness(1);
            _compactCoverBox.VerticalAlignment = VerticalAlignment.Center;
            _compactCoverBox.RenderTransformOrigin = new Point(0.5, 0.5);
            _compactCoverBox.RenderTransform = _compactCoverScale;
            _compactCoverFallback = new TextBlock
            {
                Text = "♪",
                FontSize = 12,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            _compactCoverBox.Child = _compactCoverFallback;
            Grid.SetColumn(_compactCoverBox, 0);
            compactGrid.Children.Add(_compactCoverBox);

            StackPanel compactMid = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(9, 0, 8, 0)
            };
            _compactPrimaryText = new TextBlock
            {
                Text = _clockText,
                FontSize = 12.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                VerticalAlignment = VerticalAlignment.Center
            };
            _compactSecondaryText = new TextBlock
            {
                Text = " · " + _dateText,
                FontSize = 11.5,
                Foreground = new SolidColorBrush(Color.FromRgb(205, 216, 228)),
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
                MaxWidth = 178
            };
            compactMid.Children.Add(_compactPrimaryText);
            compactMid.Children.Add(_compactSecondaryText);
            Grid.SetColumn(compactMid, 1);
            compactGrid.Children.Add(compactMid);

            Grid compactRight = new Grid { Width = 24, Height = 24, VerticalAlignment = VerticalAlignment.Center };
            _compactBarsHost = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                Height = 16
            };
            for (int i = 0; i < 4; i++)
            {
                ScaleTransform bst = new ScaleTransform(1.0, 0.22);
                _compactBarScales[i] = bst;
                Border bar = new Border
                {
                    Width = 3,
                    Height = 16,
                    CornerRadius = new CornerRadius(1.5),
                    Margin = new Thickness(i == 0 ? 0 : 2.5, 0, 0, 0),
                    VerticalAlignment = VerticalAlignment.Bottom,
                    RenderTransformOrigin = new Point(0.5, 1.0),
                    RenderTransform = bst
                };
                _compactBars[i] = bar;
                _compactBarsHost.Children.Add(bar);
            }
            _compactNotifyRingScale = new ScaleTransform(1.0, 1.0);
            _compactNotifyRing = new Border
            {
                Width = 16,
                Height = 16,
                CornerRadius = new CornerRadius(8),
                BorderBrush = new SolidColorBrush(Color.FromRgb(7, 193, 96)),
                BorderThickness = new Thickness(1.6),
                Background = Brushes.Transparent,
                IsHitTestVisible = false,
                RenderTransformOrigin = new Point(0.5, 0.5),
                RenderTransform = _compactNotifyRingScale,
                Visibility = Visibility.Collapsed,
                Opacity = 0.0,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            _compactNotifyDot = new Border
            {
                Width = 10,
                Height = 10,
                CornerRadius = new CornerRadius(5),
                Background = new SolidColorBrush(Color.FromRgb(7, 193, 96)),
                BorderBrush = new SolidColorBrush(Color.FromArgb(220, 255, 255, 255)),
                BorderThickness = new Thickness(1.1),
                Visibility = Visibility.Collapsed,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            compactRight.Children.Add(_compactBarsHost);
            compactRight.Children.Add(_compactNotifyRing);
            compactRight.Children.Add(_compactNotifyDot);
            Grid.SetColumn(compactRight, 2);
            compactGrid.Children.Add(compactRight);
            _compactShell.Child = compactGrid;

            _compactHost.Children.Add(_compactGlow);
            _compactHost.Children.Add(_compactShell);

            // 3) Expanded shell (640x420 展开大岛，文件中转在上、快捷应用在下)
            _expandedScale = new ScaleTransform(1.0, 1.0);
            _expandedTranslate = new TranslateTransform(0.0, 0.0);
            TransformGroup expandedTg = new TransformGroup();
            expandedTg.Children.Add(_expandedScale);
            expandedTg.Children.Add(_expandedTranslate);

            _expandedHost = new Grid();
            _expandedHost.Width = DynamicIslandPolicy.ExpandedWidth;
            _expandedHost.Height = DynamicIslandPolicy.ExpandedHeight;
            _expandedHost.HorizontalAlignment = HorizontalAlignment.Center;
            _expandedHost.VerticalAlignment = VerticalAlignment.Top;
            _expandedHost.Margin = new Thickness(0, 8, 0, 0);
            _expandedHost.RenderTransformOrigin = new Point(0.5, 0.0);
            _expandedHost.RenderTransform = expandedTg;
            _expandedHost.Visibility = Visibility.Collapsed;
            _expandedHost.Opacity = 0.0;

            _expandedGlow = new Border();
            _expandedGlow.CornerRadius = new CornerRadius(24);
            _expandedGlow.Background = new SolidColorBrush(Color.FromArgb(14, 8, 12, 20));
            _expandedGlow.IsHitTestVisible = false;

            _expandedShell = new Border();
            _expandedShell.CornerRadius = new CornerRadius(24);
            _expandedShell.BorderThickness = new Thickness(1.4);
            _expandedShell.Padding = new Thickness(16, 13, 16, 14);
            _expandedShell.AllowDrop = true;
            _expandedShell.UseLayoutRounding = true;
            _expandedShell.SnapsToDevicePixels = true;

            Grid expLayout = new Grid();
            expLayout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            expLayout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            expLayout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            expLayout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            expLayout.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            // Top Row: 52x52 Cover + Title/Subtitle + Capsule Transport Pill + Clock + Pin/Close
            Grid topRow = new Grid { Margin = new Thickness(0, 0, 0, 10) };
            topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _expandedCoverBox = new Border
            {
                Width = 52,
                Height = 52,
                CornerRadius = new CornerRadius(13),
                BorderThickness = new Thickness(1.2),
                VerticalAlignment = VerticalAlignment.Center
            };
            _expandedCoverFallback = new TextBlock
            {
                Text = "♫",
                FontSize = 20,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            _expandedCoverBox.Child = _expandedCoverFallback;
            Grid.SetColumn(_expandedCoverBox, 0);
            topRow.Children.Add(_expandedCoverBox);

            StackPanel trackInfo = new StackPanel
            {
                Orientation = Orientation.Vertical,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(12, 0, 10, 0)
            };
            _expandedTitleText = new TextBlock
            {
                Text = "Loom 灵动岛 · 就绪",
                FontSize = 15,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            _expandedSubtitleText = new TextBlock
            {
                Text = "未播放歌曲 · 可拖入任意文件临时中转",
                FontSize = 11.8,
                Foreground = new SolidColorBrush(Color.FromRgb(186, 200, 214)),
                TextTrimming = TextTrimming.CharacterEllipsis,
                Margin = new Thickness(0, 2, 0, 0)
            };
            _progTrack = new Border
            {
                Height = 3,
                CornerRadius = new CornerRadius(1.5),
                Margin = new Thickness(0, 5, 0, 0),
                Background = new SolidColorBrush(Color.FromArgb(48, 255, 255, 255)),
                ClipToBounds = true,
                Visibility = Visibility.Collapsed
            };
            _expandedProgressScale = new ScaleTransform(0.0, 1.0);
            _expandedProgressFill = new Border
            {
                Height = 3,
                CornerRadius = new CornerRadius(1.5),
                RenderTransformOrigin = new Point(0.0, 0.5),
                RenderTransform = _expandedProgressScale
            };
            _progTrack.Child = _expandedProgressFill;
            trackInfo.Children.Add(_expandedTitleText);
            trackInfo.Children.Add(_expandedSubtitleText);
            trackInfo.Children.Add(_progTrack);
            Grid.SetColumn(trackInfo, 1);
            topRow.Children.Add(trackInfo);

            StackPanel topRight = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
            _transportCapsule = new Border
            {
                Height = 34,
                CornerRadius = new CornerRadius(17),
                BorderThickness = new Thickness(1.2),
                Padding = new Thickness(4, 2, 4, 2),
                VerticalAlignment = VerticalAlignment.Center
            };
            StackPanel capsuleInner = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
            _btnPrev = MakeTransportButton("◄◄", "上一首 / 上一集", false, delegate
            {
                if (_video != null && _video.Active)
                {
                    if (VideoPrevEpisodeRequested != null) VideoPrevEpisodeRequested();
                }
                else if (PrevTrackRequested != null) PrevTrackRequested();
            });
            _btnPlayPause = MakeTransportButton("▶", "播放 / 暂停", true, delegate
            {
                if (_video != null && _video.Active)
                {
                    if (VideoPlayPauseRequested != null) VideoPlayPauseRequested();
                }
                else if (PlayPauseRequested != null) PlayPauseRequested();
            });
            _btnNext = MakeTransportButton("►►", "下一首 / 下一集", false, delegate
            {
                if (_video != null && _video.Active)
                {
                    if (VideoNextEpisodeRequested != null) VideoNextEpisodeRequested();
                }
                else if (NextTrackRequested != null) NextTrackRequested();
            });
            capsuleInner.Children.Add(_btnPrev);
            capsuleInner.Children.Add(_btnPlayPause);
            capsuleInner.Children.Add(_btnNext);
            _transportCapsule.Child = capsuleInner;

            _expandedClockText = new TextBlock
            {
                Text = _clockText,
                FontSize = 14,
                FontWeight = FontWeights.SemiBold,
                Foreground = new SolidColorBrush(Color.FromRgb(236, 242, 250)),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(10, 0, 8, 0)
            };
            _btnPin = MakeSquareButton("钉", "固定展开大岛", delegate
            {
                _pinned = !_pinned;
                UpdatePinVisual();
            });
            _btnClose = MakeSquareButton("×", "收起灵动岛", delegate
            {
                _pinned = false;
                UpdatePinVisual();
                CollapseNow();
            });
            _btnClose.Margin = new Thickness(5, 0, 0, 0);

            topRight.Children.Add(_transportCapsule);
            topRight.Children.Add(_expandedClockText);
            topRight.Children.Add(_btnPin);
            topRight.Children.Add(_btnClose);
            Grid.SetColumn(topRight, 2);
            topRow.Children.Add(topRight);
            Grid.SetRow(topRow, 0);
            expLayout.Children.Add(topRow);

            // Middle Row: [隐藏图标] [控制面板] | 快捷控制提示
            Grid midRow = new Grid { Margin = new Thickness(0, 0, 0, 9) };
            midRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            midRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            midRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            StackPanel midLeft = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            _btnIconsToggle = MakeChipButton("隐藏图标", "显隐桌面原生图标", delegate
            {
                if (ToggleIconsRequested != null) ToggleIconsRequested();
            });
            _btnIconsToggle.Height = 28;
            _btnIconsToggle.Padding = new Thickness(10, 0, 10, 0);
            _btnPanel = MakeChipButton("控制面板", "打开 Loom（织境）控制面板", delegate
            {
                if (OpenPanelRequested != null) OpenPanelRequested("panel");
            });
            _btnPanel.Height = 28;
            _btnPanel.Padding = new Thickness(10, 0, 10, 0);
            _btnPanel.Margin = new Thickness(6, 0, 0, 0);
            midLeft.Children.Add(_btnIconsToggle);
            midLeft.Children.Add(_btnPanel);
            Grid.SetColumn(midLeft, 0);
            midRow.Children.Add(midLeft);

            TextBlock midHint = new TextBlock
            {
                Text = "上方拖入文件暂存 · 下方拖入快捷方式",
                FontSize = 11.0,
                Foreground = new SolidColorBrush(Color.FromArgb(165, 196, 212, 228)),
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            Grid.SetColumn(midHint, 1);
            midRow.Children.Add(midHint);

            _btnManageQuick = MakeChipButton("灵动岛设置", "在控制面板管理消息提醒与快捷应用", delegate
            {
                if (OpenPanelRequested != null) OpenPanelRequested("island");
            });
            _btnManageQuick.Height = 28;
            _btnManageQuick.Padding = new Thickness(10, 0, 10, 0);
            _btnManageQuick.Margin = new Thickness(0);
            Grid.SetColumn(_btnManageQuick, 2);
            midRow.Children.Add(_btnManageQuick);

            Grid.SetRow(midRow, 1);
            expLayout.Children.Add(midRow);

            // Row 2: Detached Video Remote Bar & Reader Micro-Read/TTS Bar
            StackPanel row2Bars = new StackPanel { Orientation = Orientation.Vertical };
            _videoCastBar = new Border
            {
                CornerRadius = new CornerRadius(11),
                BorderThickness = new Thickness(1.2),
                Padding = new Thickness(10, 6, 8, 6),
                Margin = new Thickness(0, 0, 0, 8),
                Visibility = Visibility.Collapsed
            };
            StackPanel videoBarStack = new StackPanel { Orientation = Orientation.Vertical };
            Grid videoBarGrid = new Grid();
            videoBarGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            videoBarGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _videoCastBadge = new TextBlock
            {
                Text = "桌面投放中",
                FontSize = 11.8,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(_videoCastBadge, 0);
            videoBarGrid.Children.Add(_videoCastBadge);

            StackPanel videoBarBtns = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            _btnVideoDanmaku = MakeChipButton("弹幕开", "切换视频弹幕", delegate
            {
                if (VideoToggleDanmakuRequested != null) VideoToggleDanmakuRequested();
            });
            _btnVideoDanmaku.Height = 22;
            _btnVideoDanmaku.Padding = new Thickness(8, 0, 8, 0);
            _btnVideoExitCast = MakeChipButton("退出投放", "退出投放并恢复壁纸", delegate
            {
                if (VideoExitCastRequested != null) VideoExitCastRequested();
            });
            _btnVideoExitCast.Height = 22;
            _btnVideoExitCast.Padding = new Thickness(8, 0, 8, 0);
            _btnVideoExitCast.Margin = new Thickness(5, 0, 0, 0);
            _btnVideoOpenTab = MakeChipButton("影视页", "打开控制面板影视栏目", delegate
            {
                if (OpenPanelRequested != null) OpenPanelRequested("video");
            });
            _btnVideoOpenTab.Height = 22;
            _btnVideoOpenTab.Padding = new Thickness(8, 0, 8, 0);
            _btnVideoOpenTab.Margin = new Thickness(5, 0, 0, 0);
            videoBarBtns.Children.Add(_btnVideoDanmaku);
            videoBarBtns.Children.Add(_btnVideoExitCast);
            videoBarBtns.Children.Add(_btnVideoOpenTab);
            Grid.SetColumn(videoBarBtns, 1);
            videoBarGrid.Children.Add(videoBarBtns);
            videoBarStack.Children.Add(videoBarGrid);

            Grid videoSeekRow = new Grid { Margin = new Thickness(0, 5, 0, 0) };
            videoSeekRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            videoSeekRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            videoSeekRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _videoSeekElapsedText = new TextBlock
            {
                Text = "00:00",
                FontSize = 10.8,
                Foreground = new SolidColorBrush(Color.FromRgb(210, 224, 238)),
                VerticalAlignment = VerticalAlignment.Center,
                MinWidth = 38
            };
            Grid.SetColumn(_videoSeekElapsedText, 0);
            videoSeekRow.Children.Add(_videoSeekElapsedText);

            _videoSeekHost = new Grid
            {
                Height = 18,
                Margin = new Thickness(8, 0, 8, 0),
                Background = Brushes.Transparent,
                Cursor = Cursors.Hand,
                VerticalAlignment = VerticalAlignment.Center,
                ToolTip = "点击或拖动调节播放进度"
            };
            _videoSeekRail = new Border
            {
                Height = 4,
                CornerRadius = new CornerRadius(2),
                VerticalAlignment = VerticalAlignment.Center,
                Background = new SolidColorBrush(Color.FromArgb(62, 255, 255, 255)),
                ClipToBounds = true,
                IsHitTestVisible = false
            };
            _videoSeekScale = new ScaleTransform(0.0, 1.0);
            _videoSeekFill = new Border
            {
                Height = 4,
                CornerRadius = new CornerRadius(2),
                RenderTransformOrigin = new Point(0.0, 0.5),
                RenderTransform = _videoSeekScale,
                IsHitTestVisible = false
            };
            _videoSeekRail.Child = _videoSeekFill;
            _videoSeekThumbTranslate = new TranslateTransform(0.0, 0.0);
            _videoSeekThumb = new Border
            {
                Width = 12,
                Height = 12,
                CornerRadius = new CornerRadius(6),
                Background = Brushes.White,
                BorderThickness = new Thickness(1.6),
                HorizontalAlignment = HorizontalAlignment.Left,
                VerticalAlignment = VerticalAlignment.Center,
                RenderTransform = _videoSeekThumbTranslate,
                IsHitTestVisible = false
            };
            _videoSeekHost.Children.Add(_videoSeekRail);
            _videoSeekHost.Children.Add(_videoSeekThumb);
            Grid.SetColumn(_videoSeekHost, 1);
            videoSeekRow.Children.Add(_videoSeekHost);

            _videoSeekDurationText = new TextBlock
            {
                Text = "00:00",
                FontSize = 10.8,
                Foreground = new SolidColorBrush(Color.FromRgb(186, 200, 214)),
                VerticalAlignment = VerticalAlignment.Center,
                TextAlignment = TextAlignment.Right,
                MinWidth = 38
            };
            Grid.SetColumn(_videoSeekDurationText, 2);
            videoSeekRow.Children.Add(_videoSeekDurationText);

            videoBarStack.Children.Add(videoSeekRow);
            _videoCastBar.Child = videoBarStack;
            row2Bars.Children.Add(_videoCastBar);

            _readerBar = new Border
            {
                CornerRadius = new CornerRadius(11),
                BorderThickness = new Thickness(1.2),
                Padding = new Thickness(10, 5, 8, 5),
                Margin = new Thickness(0, 0, 0, 8),
                Visibility = Visibility.Collapsed
            };
            Grid readerBarGrid = new Grid();
            readerBarGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            readerBarGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _readerBarText = new TextBlock
            {
                Text = "微读就绪",
                FontSize = 11.6,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 8, 0)
            };
            Grid.SetColumn(_readerBarText, 0);
            readerBarGrid.Children.Add(_readerBarText);

            StackPanel readerBarBtns = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            _btnReaderPrevLine = MakeChipButton("‹", "微读上一行", delegate { if (ReaderPrevLineRequested != null) ReaderPrevLineRequested(); });
            _btnReaderPrevLine.Height = 22;
            _btnReaderPrevLine.Padding = new Thickness(7, 0, 7, 0);
            _btnReaderNextLine = MakeChipButton("›", "微读下一行", delegate { if (ReaderNextLineRequested != null) ReaderNextLineRequested(); });
            _btnReaderNextLine.Height = 22;
            _btnReaderNextLine.Padding = new Thickness(7, 0, 7, 0);
            _btnReaderNextLine.Margin = new Thickness(4, 0, 0, 0);
            _btnReaderTtsPrev = MakeChipButton("上句", "朗读上一句", delegate { if (ReaderTtsPrevRequested != null) ReaderTtsPrevRequested(); });
            _btnReaderTtsPrev.Height = 22;
            _btnReaderTtsPrev.Padding = new Thickness(7, 0, 7, 0);
            _btnReaderTtsPrev.Margin = new Thickness(6, 0, 0, 0);
            _btnReaderTtsToggle = MakeChipButton("▶", "暂停 / 继续朗读", delegate { if (ReaderTtsToggleRequested != null) ReaderTtsToggleRequested(); });
            _btnReaderTtsToggle.Height = 22;
            _btnReaderTtsToggle.Padding = new Thickness(8, 0, 8, 0);
            _btnReaderTtsToggle.Margin = new Thickness(4, 0, 0, 0);
            _btnReaderTtsNext = MakeChipButton("下句", "朗读下一句", delegate { if (ReaderTtsNextRequested != null) ReaderTtsNextRequested(); });
            _btnReaderTtsNext.Height = 22;
            _btnReaderTtsNext.Padding = new Thickness(7, 0, 7, 0);
            _btnReaderTtsNext.Margin = new Thickness(4, 0, 0, 0);
            _btnReaderTtsSleep = MakeChipButton("定时", "切换朗读定时停止（关闭 / 15 / 30 / 60 分）", delegate { if (ReaderTtsSleepCycleRequested != null) ReaderTtsSleepCycleRequested(); });
            _btnReaderTtsSleep.Height = 22;
            _btnReaderTtsSleep.Padding = new Thickness(7, 0, 7, 0);
            _btnReaderTtsSleep.Margin = new Thickness(4, 0, 0, 0);
            _btnReaderOpenTab = MakeChipButton("阅读", "打开控制面板阅读栏目", delegate { if (OpenPanelRequested != null) OpenPanelRequested("reader"); });
            _btnReaderOpenTab.Height = 22;
            _btnReaderOpenTab.Padding = new Thickness(8, 0, 8, 0);
            _btnReaderOpenTab.Margin = new Thickness(4, 0, 0, 0);
            readerBarBtns.Children.Add(_btnReaderPrevLine);
            readerBarBtns.Children.Add(_btnReaderNextLine);
            readerBarBtns.Children.Add(_btnReaderTtsPrev);
            readerBarBtns.Children.Add(_btnReaderTtsToggle);
            readerBarBtns.Children.Add(_btnReaderTtsNext);
            readerBarBtns.Children.Add(_btnReaderTtsSleep);
            readerBarBtns.Children.Add(_btnReaderOpenTab);
            Grid.SetColumn(readerBarBtns, 1);
            readerBarGrid.Children.Add(readerBarBtns);
            _readerBar.Child = readerBarGrid;
            row2Bars.Children.Add(_readerBar);

            _rhythmBar = new Border
            {
                CornerRadius = new CornerRadius(11),
                BorderThickness = new Thickness(1.2),
                Padding = new Thickness(10, 5, 8, 5),
                Margin = new Thickness(0, 0, 0, 8),
                Visibility = Visibility.Collapsed
            };
            Grid rhythmBarGrid = new Grid();
            rhythmBarGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            rhythmBarGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _rhythmBarText = new TextBlock
            {
                Text = "当前壁纸支持音游",
                FontSize = 11.6,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 8, 0)
            };
            Grid.SetColumn(_rhythmBarText, 0);
            rhythmBarGrid.Children.Add(_rhythmBarText);

            _btnRhythmToggle = MakeChipButton("进入音游", "进入或退出音游游玩模式", delegate
            {
                if (RhythmToggleRequested != null) RhythmToggleRequested();
            });
            _btnRhythmToggle.Height = 22;
            _btnRhythmToggle.Padding = new Thickness(9, 0, 9, 0);
            Grid.SetColumn(_btnRhythmToggle, 1);
            rhythmBarGrid.Children.Add(_btnRhythmToggle);

            _rhythmBar.Child = rhythmBarGrid;
            row2Bars.Children.Add(_rhythmBar);

            Grid.SetRow(row2Bars, 2);
            expLayout.Children.Add(row2Bars);

            // Row 3: Collapsible Message Notification Banner (BUG-006 / BUG-007)
            _notifyBannerScale = new ScaleTransform(1.0, 1.0);
            _notifyBannerTranslate = new TranslateTransform(0.0, 0.0);
            TransformGroup notifyBannerTg = new TransformGroup();
            notifyBannerTg.Children.Add(_notifyBannerScale);
            notifyBannerTg.Children.Add(_notifyBannerTranslate);

            _notifyBanner = new Border
            {
                CornerRadius = new CornerRadius(11),
                BorderThickness = new Thickness(1.2),
                Padding = new Thickness(10, 6, 8, 6),
                Margin = new Thickness(0, 0, 0, 8),
                RenderTransformOrigin = new Point(0.5, 0.0),
                RenderTransform = notifyBannerTg,
                Visibility = Visibility.Collapsed
            };
            Grid notifyGrid = new Grid();
            notifyGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            notifyGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            notifyGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _notifyBannerDot = new Border
            {
                Width = 10,
                Height = 10,
                CornerRadius = new CornerRadius(5),
                Background = new SolidColorBrush(Color.FromRgb(7, 193, 96)),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 8, 0)
            };
            Grid.SetColumn(_notifyBannerDot, 0);
            notifyGrid.Children.Add(_notifyBannerDot);

            StackPanel notifyTexts = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
            _notifyBannerTitle = new TextBlock
            {
                FontSize = 11.8,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                VerticalAlignment = VerticalAlignment.Center
            };
            _notifyBannerDetail = new TextBlock
            {
                FontSize = 11.5,
                Foreground = new SolidColorBrush(Color.FromRgb(205, 224, 218)),
                Margin = new Thickness(8, 0, 8, 0),
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
                MaxWidth = 280
            };
            notifyTexts.Children.Add(_notifyBannerTitle);
            notifyTexts.Children.Add(_notifyBannerDetail);
            Grid.SetColumn(notifyTexts, 1);
            notifyGrid.Children.Add(notifyTexts);

            StackPanel notifyBtns = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            _btnNotifyOpen = MakeChipButton("查看", "跳转到对应消息窗口", delegate
            {
                if (NotificationClicked != null) NotificationClicked();
            });
            _btnNotifyOpen.Height = 22;
            _btnNotifyOpen.Padding = new Thickness(8, 0, 8, 0);
            _btnNotifyDismiss = MakeChipButton("×", "忽略此消息提醒", delegate
            {
                if (NotificationDismissed != null) NotificationDismissed();
            });
            _btnNotifyDismiss.Height = 22;
            _btnNotifyDismiss.Padding = new Thickness(6, 0, 6, 0);
            _btnNotifyDismiss.Margin = new Thickness(4, 0, 0, 0);
            notifyBtns.Children.Add(_btnNotifyOpen);
            notifyBtns.Children.Add(_btnNotifyDismiss);
            Grid.SetColumn(notifyBtns, 2);
            notifyGrid.Children.Add(notifyBtns);
            _notifyBanner.Child = notifyGrid;
            Grid.SetRow(_notifyBanner, 3);
            expLayout.Children.Add(_notifyBanner);

            // Row 4: Equal 50% / 50% Vertical Split Body (Top: File Stash | Bottom: Quick Apps + Shelf Hub)
            Grid splitBody = new Grid();
            splitBody.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            splitBody.RowDefinitions.Add(new RowDefinition { Height = new GridLength(8) });
            splitBody.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            // Top Half (50%): Temporary File Stash Shelf (CF_HDROP drag-in & drag-out)
            _stashDropZone = new Border
            {
                CornerRadius = new CornerRadius(16),
                BorderThickness = new Thickness(1.3),
                Padding = new Thickness(11, 8, 11, 8),
                AllowDrop = true,
                UseLayoutRounding = true,
                SnapsToDevicePixels = true
            };

            Grid stashGrid = new Grid();
            stashGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            stashGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            DockPanel stashBar = new DockPanel { Margin = new Thickness(0, 0, 0, 6) };
            StackPanel stashOps = new StackPanel { Orientation = Orientation.Horizontal };
            DockPanel.SetDock(stashOps, Dock.Right);

            _dragAllPill = new Border
            {
                Height = 24,
                CornerRadius = new CornerRadius(12),
                BorderThickness = new Thickness(1.1),
                Padding = new Thickness(9, 0, 9, 0),
                Margin = new Thickness(0, 0, 5, 0),
                Cursor = Cursors.Hand,
                ToolTip = "按住并拖动到外部软件 / 桌面 / 文件夹，一次性拖出全部暂存文件"
            };
            _dragAllPill.Child = new TextBlock
            {
                Text = "拖出全部",
                FontSize = 11.0,
                FontWeight = FontWeights.SemiBold,
                Foreground = Brushes.White,
                VerticalAlignment = VerticalAlignment.Center
            };
            HookDragAllHandlers();

            _btnClearStash = MakeChipButton("清空", "清空中转搁板引用（不删磁盘原文件）", delegate
            {
                if (ClearStashRequested != null) ClearStashRequested();
            });
            _btnClearStash.Height = 24;
            _btnClearStash.Padding = new Thickness(8, 0, 8, 0);
            _btnClearStash.Margin = new Thickness(0);

            stashOps.Children.Add(_dragAllPill);
            stashOps.Children.Add(_btnClearStash);
            stashBar.Children.Add(stashOps);

            _stashHeaderText = new TextBlock
            {
                Text = "文件中转 · 0 项",
                FontSize = 12.0,
                Foreground = new SolidColorBrush(Color.FromRgb(210, 222, 236)),
                VerticalAlignment = VerticalAlignment.Center
            };
            stashBar.Children.Add(_stashHeaderText);
            Grid.SetRow(stashBar, 0);
            stashGrid.Children.Add(stashBar);

            Grid stashBody = new Grid();
            _stashEmptyHint = new TextBlock
            {
                Text = "把任意文件或文件夹拖到这里临时中转，再直接拖给微信、浏览器或文件夹",
                FontSize = 11.5,
                Foreground = new SolidColorBrush(Color.FromRgb(176, 192, 210)),
                TextWrapping = TextWrapping.Wrap,
                TextAlignment = TextAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(10, 0, 10, 0)
            };
            _stashScroll = new ScrollViewer
            {
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Padding = new Thickness(0, 0, 3, 0),
                Visibility = Visibility.Collapsed
            };
            _stashScroll.PreviewMouseWheel += delegate(object s, MouseWheelEventArgs we)
            {
                _stashScroll.ScrollToVerticalOffset(_stashScroll.VerticalOffset - we.Delta * 0.5);
                we.Handled = true;
            };
            _stashRow = new WrapPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Left
            };
            _stashScroll.Content = _stashRow;
            stashBody.Children.Add(_stashEmptyHint);
            stashBody.Children.Add(_stashScroll);
            Grid.SetRow(stashBody, 1);
            stashGrid.Children.Add(stashBody);

            _stashDropZone.Child = stashGrid;
            Grid.SetRow(_stashDropZone, 0);
            splitBody.Children.Add(_stashDropZone);

            // Bottom Half (50%): Editable Quick Apps Panel + Master Shelf Hub Icon at End
            _quickPanelZone = new Border
            {
                CornerRadius = new CornerRadius(16),
                BorderThickness = new Thickness(1.3),
                Padding = new Thickness(11, 8, 11, 8),
                AllowDrop = true,
                UseLayoutRounding = true,
                SnapsToDevicePixels = true
            };
            Grid quickGrid = new Grid();
            quickGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            quickGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            DockPanel quickBar = new DockPanel { Margin = new Thickness(0, 0, 0, 6) };
            StackPanel quickOps = new StackPanel { Orientation = Orientation.Horizontal };
            DockPanel.SetDock(quickOps, Dock.Right);

            _btnQuickAdd = MakeChipButton("+ 添加", "添加快捷应用、快捷方式或文件夹", delegate
            {
                if (AddQuickAppsRequested != null) AddQuickAppsRequested();
            });
            _btnQuickAdd.Height = 24;
            _btnQuickAdd.Padding = new Thickness(8, 0, 8, 0);
            _btnQuickAdd.Margin = new Thickness(0, 0, 5, 0);

            _btnQuickEdit = MakeChipButton("编辑", "在控制面板调整快捷应用顺序或恢复自动同步", delegate
            {
                if (OpenPanelRequested != null) OpenPanelRequested("island");
            });
            _btnQuickEdit.Height = 24;
            _btnQuickEdit.Padding = new Thickness(8, 0, 8, 0);
            _btnQuickEdit.Margin = new Thickness(0);

            quickOps.Children.Add(_btnQuickAdd);
            quickOps.Children.Add(_btnQuickEdit);
            quickBar.Children.Add(quickOps);

            _quickHeaderText = new TextBlock
            {
                Text = "快捷应用 · 0 项",
                FontSize = 12.0,
                Foreground = new SolidColorBrush(Color.FromRgb(210, 222, 236)),
                VerticalAlignment = VerticalAlignment.Center
            };
            quickBar.Children.Add(_quickHeaderText);
            Grid.SetRow(quickBar, 0);
            quickGrid.Children.Add(quickBar);

            _quickScroll = new ScrollViewer
            {
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Padding = new Thickness(0, 0, 3, 0)
            };
            _quickScroll.PreviewMouseWheel += delegate(object s, MouseWheelEventArgs we)
            {
                _quickScroll.ScrollToVerticalOffset(_quickScroll.VerticalOffset - we.Delta * 0.5);
                we.Handled = true;
            };
            _quickItemsPanel = new WrapPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Left
            };

            _btnShelfHub = new Button
            {
                Width = 82,
                Height = 72,
                Padding = new Thickness(4, 6, 4, 5),
                Margin = new Thickness(0, 0, 7, 7),
                BorderThickness = new Thickness(1.1),
                Cursor = Cursors.Hand,
                ToolTip = "展开桌面玻璃收纳分类扇区"
            };
            StackPanel hubBtnStack = new StackPanel
            {
                Orientation = Orientation.Vertical,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            FrameworkElement hubGlyph = ShelfTheme.BuildHubGlyph(28);
            hubGlyph.HorizontalAlignment = HorizontalAlignment.Center;
            hubGlyph.Margin = new Thickness(0, 1, 0, 5);
            TextBlock hubBtnLbl = new TextBlock
            {
                Text = "全部分类",
                FontSize = 10.8,
                Foreground = new SolidColorBrush(Color.FromRgb(238, 246, 255)),
                TextAlignment = TextAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center
            };
            hubBtnStack.Children.Add(hubGlyph);
            hubBtnStack.Children.Add(hubBtnLbl);
            _btnShelfHub.Content = hubBtnStack;
            _btnShelfHub.Template = CreateRoundedButtonTemplate(12);
            _btnShelfHub.Click += delegate(object s, RoutedEventArgs e)
            {
                e.Handled = true;
                Point pt = _btnShelfHub.PointToScreen(new Point(0, 0));
                PresentationSource ps = PresentationSource.FromVisual(this);
                if (ps != null && ps.CompositionTarget != null)
                {
                    pt = ps.CompositionTarget.TransformFromDevice.Transform(pt);
                }
                Rect anchorRect = new Rect(pt.X, pt.Y, _btnShelfHub.ActualWidth > 0 ? _btnShelfHub.ActualWidth : 82, _btnShelfHub.ActualHeight > 0 ? _btnShelfHub.ActualHeight : 72);
                CollapseNow();
                if (OpenShelfHubRequested != null) OpenShelfHubRequested(anchorRect);
            };

            _quickScroll.Content = _quickItemsPanel;
            Grid.SetRow(_quickScroll, 1);
            quickGrid.Children.Add(_quickScroll);
            _quickPanelZone.Child = quickGrid;
            Grid.SetRow(_quickPanelZone, 2);
            splitBody.Children.Add(_quickPanelZone);

            Grid.SetRow(splitBody, 4);
            expLayout.Children.Add(splitBody);

            _expandedShell.Child = expLayout;
            _expandedHost.Children.Add(_expandedShell);

            _root.Children.Add(_sliverHost);
            _root.Children.Add(_compactHost);
            _root.Children.Add(_expandedHost);
            Content = _root;

            Closed += delegate
            {
                if (_shellHookRegistered)
                {
                    IntPtr h = new WindowInteropHelper(this).Handle;
                    if (h != IntPtr.Zero)
                    {
                        try { Native.DeregisterShellHookWindow(h); }
                        catch (Exception) { }
                    }
                    _shellHookRegistered = false;
                }
            };

            BuildContextMenus();
            WireInteractionHandlers();
            RefreshVisualTheme();
            RebuildQuickStrip();
            RebuildStashTiles();
        }

        public IslandVisualMode VisualMode
        {
            get { return _visualMode; }
        }

        public bool ExpandedRequested
        {
            get { return _expandedRequested; }
        }

        public bool NotifyPeekActive
        {
            get { return _notifyPeekActive; }
        }

        public void SetAllowNotifyInFullscreen(bool allow)
        {
            _allowNotifyInFullscreen = allow;
        }

        public void SyncWorkArea(Rect workArea)
        {
            Point pt = DynamicIslandPolicy.ComputeStageTopLeft(workArea, Width, Height);
            double lx = Math.Round(pt.X);
            double ly = Math.Round(pt.Y);
            if (Math.Abs(Left - lx) > 0.5) Left = lx;
            if (Math.Abs(Top - ly) > 0.5) Top = ly;
        }

        public void ApplyAppearance(Color accent, int opacityPct, bool motion, bool hoverExpand)
        {
            _accent = accent;
            _opacityPct = DynamicIslandPolicy.ClampOpacity(opacityPct);
            _motion = motion;
            _hoverExpand = hoverExpand;
            RefreshVisualTheme();
            RebuildQuickStrip();
            RebuildStashTiles();
        }

        public void SetShellHookEnabled(bool enabled)
        {
            _shellHookWanted = enabled;
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;

            if (enabled && !_shellHookRegistered)
            {
                if (_shellHookMsg == 0) _shellHookMsg = Native.RegisterWindowMessage("SHELLHOOK");
                try { _shellHookRegistered = Native.RegisterShellHookWindow(hwnd); }
                catch (Exception) { _shellHookRegistered = false; }
                Log.Write("island: shellhook reg=" + _shellHookRegistered);
            }
            else if (!enabled && _shellHookRegistered)
            {
                try { Native.DeregisterShellHookWindow(hwnd); }
                catch (Exception) { }
                _shellHookRegistered = false;
            }
        }

        public void ShowNotification(IslandNotification n, bool privacyMode)
        {
            _activeNotification = n;
            _notifyPrivacy = privacyMode;
            if (n == null)
            {
                ClearNotification();
                return;
            }

            string headline, detail;
            IslandNotifyPolicy.FormatDisplay(n, privacyMode, out headline, out detail);
            Color appColor = ShelfTheme.ParseAccent(n.AccentHex);

            _notifyBannerDot.Background = new SolidColorBrush(appColor);
            _notifyBannerTitle.Text = headline;
            _notifyBannerDetail.Text = detail;
            _notifyBanner.Background = new SolidColorBrush(Color.FromArgb(72, appColor.R, appColor.G, appColor.B));
            _notifyBanner.BorderBrush = new SolidColorBrush(Color.FromArgb(200, appColor.R, appColor.G, appColor.B));
            _notifyBanner.Visibility = Visibility.Visible;

            Color alertBg = ShelfTheme.Blend(Color.FromRgb(16, 22, 32), appColor, 0.30);
            _compactShell.Background = new SolidColorBrush(Color.FromArgb(242, alertBg.R, alertBg.G, alertBg.B));
            _compactShell.BorderBrush = ShelfTheme.CreateNeonBorderBrush(appColor, 1.0);
            _compactShell.BorderThickness = new Thickness(1.6);

            DropShadowEffect alertGlow = new DropShadowEffect();
            alertGlow.Color = appColor;
            alertGlow.BlurRadius = 26;
            alertGlow.ShadowDepth = 2;
            alertGlow.Opacity = 0.78;
            alertGlow.Freeze();
            _compactGlow.Effect = alertGlow;

            _compactNotifyDot.Background = new SolidColorBrush(appColor);
            _compactNotifyDot.Visibility = Visibility.Visible;
            _compactNotifyRing.BorderBrush = new SolidColorBrush(appColor);
            _compactNotifyRing.Visibility = Visibility.Visible;
            _compactBarsHost.Visibility = Visibility.Collapsed;
            _compactCoverBox.BorderBrush = new SolidColorBrush(Color.FromArgb(235, appColor.R, appColor.G, appColor.B));

            _notifyPeekTimer.Stop();
            _notifyPeekActive = true;
            _notifyPeekTimer.Start();
            RefreshCompactLabels();

            if (_visualMode == IslandVisualMode.Hidden || !IsVisible)
            {
                if (_allowNotifyInFullscreen || _baseMode != IslandVisualMode.Hidden)
                {
                    if (!IsVisible) Show();
                    IntPtr h = new WindowInteropHelper(this).Handle;
                    if (h != IntPtr.Zero)
                    {
                        Native.SetWindowPos(
                            h,
                            Native.HWND_TOPMOST,
                            0, 0, 0, 0,
                            Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
                    }
                    TransitionTo(IslandVisualMode.Compact, !_motion);
                }
            }
            else if (_visualMode == IslandVisualMode.Sliver && IsVisible)
            {
                TransitionTo(IslandVisualMode.Compact, !_motion);
            }

            PlayNotificationAlertAnimation(appColor);
        }

        private void StopNotificationStoryboard()
        {
            if (_notifyStoryboard != null)
            {
                try { _notifyStoryboard.Stop(); }
                catch (Exception) { }
                _notifyStoryboard = null;
            }
            _compactGlow.BeginAnimation(OpacityProperty, null);
            _compactGlow.Opacity = 1.0;
            _compactCoverScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            _compactCoverScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            _compactCoverScale.ScaleX = 1.0;
            _compactCoverScale.ScaleY = 1.0;
            _compactNotifyRing.BeginAnimation(OpacityProperty, null);
            _compactNotifyRingScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            _compactNotifyRingScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            _compactNotifyRingScale.ScaleX = 1.0;
            _compactNotifyRingScale.ScaleY = 1.0;
            _compactNotifyRing.Opacity = 0.0;
            _compactNotifyRing.Visibility = Visibility.Collapsed;
            _notifyBannerDot.BeginAnimation(OpacityProperty, null);
            _notifyBannerDot.Opacity = 1.0;
            _notifyBannerScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            _notifyBannerScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            _notifyBannerTranslate.BeginAnimation(TranslateTransform.YProperty, null);
            _notifyBannerScale.ScaleX = 1.0;
            _notifyBannerScale.ScaleY = 1.0;
            _notifyBannerTranslate.Y = 0.0;
        }

        private void PlayNotificationAlertAnimation(Color appColor)
        {
            StopNotificationStoryboard();
            if (!_motion) return;

            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);

            if (_visualMode == IslandVisualMode.Expanded)
            {
                _notifyBannerScale.ScaleX = 0.90;
                _notifyBannerScale.ScaleY = 0.90;
                _notifyBannerTranslate.Y = -10.0;
                BackEase bannerEase = new BackEase { Amplitude = 0.36, EasingMode = EasingMode.EaseOut };
                Duration bannerDur = new Duration(TimeSpan.FromMilliseconds(360));
                AddAnim(sb, _notifyBannerScale, ScaleTransform.ScaleXProperty, 0.90, 1.0, bannerDur, bannerEase, 0);
                AddAnim(sb, _notifyBannerScale, ScaleTransform.ScaleYProperty, 0.90, 1.0, bannerDur, bannerEase, 0);
                AddAnim(sb, _notifyBannerTranslate, TranslateTransform.YProperty, -10.0, 0.0, bannerDur, bannerEase, 0);

                DoubleAnimation dotPulse = new DoubleAnimation(1.0, 0.25, new Duration(TimeSpan.FromMilliseconds(380)));
                dotPulse.AutoReverse = true;
                dotPulse.RepeatBehavior = new RepeatBehavior(3);
                Timeline.SetDesiredFrameRate(dotPulse, 60);
                Storyboard.SetTarget(dotPulse, _notifyBannerDot);
                Storyboard.SetTargetProperty(dotPulse, new PropertyPath("Opacity"));
                sb.Children.Add(dotPulse);

                _notifyStoryboard = sb;
                sb.Begin();
                return;
            }

            _compactNotifyRing.Visibility = Visibility.Visible;
            _compactNotifyRingScale.ScaleX = 0.72;
            _compactNotifyRingScale.ScaleY = 0.72;
            _compactNotifyRing.Opacity = 0.95;

            Duration ringDur = new Duration(TimeSpan.FromMilliseconds(750));
            CubicEase ringEase = new CubicEase { EasingMode = EasingMode.EaseOut };
            DoubleAnimation ringSx = new DoubleAnimation(0.72, 2.25, ringDur);
            ringSx.EasingFunction = ringEase;
            ringSx.RepeatBehavior = new RepeatBehavior(3);
            Timeline.SetDesiredFrameRate(ringSx, 60);
            Storyboard.SetTarget(ringSx, _compactNotifyRingScale);
            Storyboard.SetTargetProperty(ringSx, new PropertyPath(ScaleTransform.ScaleXProperty));
            sb.Children.Add(ringSx);

            DoubleAnimation ringSy = new DoubleAnimation(0.72, 2.25, ringDur);
            ringSy.EasingFunction = ringEase;
            ringSy.RepeatBehavior = new RepeatBehavior(3);
            Timeline.SetDesiredFrameRate(ringSy, 60);
            Storyboard.SetTarget(ringSy, _compactNotifyRingScale);
            Storyboard.SetTargetProperty(ringSy, new PropertyPath(ScaleTransform.ScaleYProperty));
            sb.Children.Add(ringSy);

            DoubleAnimation ringOp = new DoubleAnimation(0.95, 0.0, ringDur);
            ringOp.RepeatBehavior = new RepeatBehavior(3);
            Timeline.SetDesiredFrameRate(ringOp, 60);
            Storyboard.SetTarget(ringOp, _compactNotifyRing);
            Storyboard.SetTargetProperty(ringOp, new PropertyPath("Opacity"));
            sb.Children.Add(ringOp);

            DoubleAnimation glowPulse = new DoubleAnimation(1.0, 0.35, new Duration(TimeSpan.FromMilliseconds(420)));
            glowPulse.AutoReverse = true;
            glowPulse.RepeatBehavior = new RepeatBehavior(3);
            Timeline.SetDesiredFrameRate(glowPulse, 60);
            Storyboard.SetTarget(glowPulse, _compactGlow);
            Storyboard.SetTargetProperty(glowPulse, new PropertyPath("Opacity"));
            sb.Children.Add(glowPulse);

            DoubleAnimation coverSx = new DoubleAnimation(1.0, 1.18, new Duration(TimeSpan.FromMilliseconds(220)));
            coverSx.AutoReverse = true;
            coverSx.RepeatBehavior = new RepeatBehavior(2);
            Timeline.SetDesiredFrameRate(coverSx, 60);
            Storyboard.SetTarget(coverSx, _compactCoverScale);
            Storyboard.SetTargetProperty(coverSx, new PropertyPath(ScaleTransform.ScaleXProperty));
            sb.Children.Add(coverSx);

            DoubleAnimation coverSy = new DoubleAnimation(1.0, 1.18, new Duration(TimeSpan.FromMilliseconds(220)));
            coverSy.AutoReverse = true;
            coverSy.RepeatBehavior = new RepeatBehavior(2);
            Timeline.SetDesiredFrameRate(coverSy, 60);
            Storyboard.SetTarget(coverSy, _compactCoverScale);
            Storyboard.SetTargetProperty(coverSy, new PropertyPath(ScaleTransform.ScaleYProperty));
            sb.Children.Add(coverSy);

            _notifyStoryboard = sb;
            sb.Begin();
        }

        public void ClearNotification()
        {
            _activeNotification = null;
            _notifyPeekActive = false;
            _notifyPeekTimer.Stop();
            StopNotificationStoryboard();
            _notifyBanner.Visibility = Visibility.Collapsed;
            _compactNotifyDot.Visibility = Visibility.Collapsed;
            _compactBarsHost.Visibility = Visibility.Visible;
            _compactShell.BorderThickness = new Thickness(1.2);
            RefreshVisualTheme();
            RefreshCompactLabels();
            if (_visualMode != IslandVisualMode.Expanded && _visualMode != _baseMode)
            {
                TransitionTo(_baseMode, !_motion);
            }
        }

        public void UpdateClock(string hhmm, string mmdd)
        {
            _clockText = hhmm ?? _clockText;
            _dateText = mmdd ?? _dateText;
            _expandedClockText.Text = _clockText;
            RefreshCompactLabels();
        }

        public void UpdateMusic(IslandMusicSnapshot music)
        {
            _music = music ?? new IslandMusicSnapshot();
            if (_video != null && _video.Active) return;
            _expandedTitleText.Text = _music.HasTrack && !string.IsNullOrEmpty(_music.Title)
                ? _music.Title
                : "Loom 灵动岛 · 就绪";
            _expandedSubtitleText.Text = _music.HasTrack
                ? (string.IsNullOrEmpty(_music.Subtitle) ? (_music.Playing ? "正在播放" : "已暂停") : _music.Subtitle)
                : (_stash.Count > 0 ? "中转搁板暂存 " + _stash.Count + " 项 · 拖出即可使用" : "未播放歌曲 · 可拖入任意文件临时中转");
            _progTrack.Visibility = _music.HasTrack ? Visibility.Visible : Visibility.Collapsed;
            _btnPlayPause.Content = _music.Playing ? "❚❚" : "▶";
            _btnPrev.ToolTip = "上一首";
            _btnNext.ToolTip = "下一首";
            _videoCastBar.Visibility = Visibility.Collapsed;
            UpdateProgressBar(_music.PositionMs, _music.DurationMs);
            RefreshCompactLabels();
            UpdateCoverArt();
        }

        public void UpdateVideo(IslandVideoSnapshot video)
        {
            _video = video ?? new IslandVideoSnapshot();
            if (!_video.Active)
            {
                _lastVideoEpKey = "";
                CancelVideoSeekCapture();
                _videoSeekCommitHoldUntilUtc = DateTime.MinValue;
                _videoCastBar.Visibility = Visibility.Collapsed;
                UpdateMusic(_music);
                return;
            }
            string epKey = (_video.Title ?? "") + "\n" + (_video.EpisodeName ?? "");
            if (!string.Equals(epKey, _lastVideoEpKey, StringComparison.Ordinal) || _video.DurationMs <= 1.0)
            {
                _lastVideoEpKey = epKey;
                CancelVideoSeekCapture();
                _videoSeekCommitHoldUntilUtc = DateTime.MinValue;
            }
            _expandedTitleText.Text = !string.IsNullOrEmpty(_video.Title) ? _video.Title : "影视播放中";
            _expandedSubtitleText.Text = VideoLinkPolicy.FormatIslandSubtitle(
                _video.Mode, _video.EpisodeName, !_video.Playing);
            _progTrack.Visibility = Visibility.Visible;
            _btnPlayPause.Content = _video.Playing ? "❚❚" : "▶";
            _btnPrev.ToolTip = "上一集";
            _btnNext.ToolTip = "下一集";
            _videoCastBar.Visibility = Visibility.Visible;
            _videoCastBadge.Text = _video.Mode == VideoDetachedMode.Cast ? "桌面壁纸投放中" : "独立置顶小窗播放中";
            _btnVideoDanmaku.Content = _video.DanmakuOn ? "弹幕：开" : "弹幕：关";
            _btnVideoExitCast.Content = _video.Mode == VideoDetachedMode.Cast ? "退出投放恢复壁纸" : "关闭置顶小窗";
            StyleChipButton(_btnVideoDanmaku, _video.DanmakuOn);
            bool canSeek = _video.DurationMs > 1000.0;
            _videoSeekHost.Cursor = canSeek ? Cursors.Hand : Cursors.Arrow;
            _videoSeekThumb.Visibility = canSeek ? Visibility.Visible : Visibility.Collapsed;
            UpdateProgressBar(_video.PositionMs, _video.DurationMs);
            RefreshCompactLabels();
            UpdateCoverArt();
        }

        public void UpdateReader(IslandReaderSnapshot reader)
        {
            _reader = reader ?? new IslandReaderSnapshot();
            bool showBar = !_reader.BossHidden && _reader.Active && (_reader.Enabled || _reader.TtsActive);
            _readerBar.Visibility = showBar ? Visibility.Visible : Visibility.Collapsed;
            if (showBar)
            {
                string prefix = _reader.TtsPlaying ? "🔊 " : "📖 ";
                string line = !string.IsNullOrEmpty(_reader.CurrentLine)
                    ? _reader.CurrentLine
                    : (!string.IsNullOrEmpty(_reader.ChapterTitle) ? _reader.ChapterTitle : _reader.BookName);
                _readerBarText.Text = prefix + line;
                _btnReaderTtsToggle.Content = _reader.TtsPlaying ? "❚❚" : "▶";
                _btnReaderTtsSleep.Content = _reader.TtsSleepMinutes > 0
                    ? (_reader.TtsSleepMinutes.ToString(CultureInfo.InvariantCulture) + "m")
                    : "定时";
                StyleChipButton(_btnReaderTtsToggle, _reader.TtsPlaying);
                StyleChipButton(_btnReaderTtsSleep, _reader.TtsSleepMinutes > 0);
            }
            RefreshCompactLabels();
        }

        public void UpdateRhythm(IslandRhythmSnapshot rhythm)
        {
            _rhythm = rhythm ?? new IslandRhythmSnapshot();
            bool showBar = _rhythm.Active || _rhythm.Capable;
            _rhythmBar.Visibility = showBar ? Visibility.Visible : Visibility.Collapsed;
            if (showBar)
            {
                if (_rhythm.Active)
                {
                    _rhythmBarText.Text = string.Format(
                        CultureInfo.InvariantCulture,
                        "音游游玩中 · Combo {0} · {1} 分",
                        _rhythm.Combo, _rhythm.Score);
                    _btnRhythmToggle.Content = "退出音游";
                    StyleChipButton(_btnRhythmToggle, true);
                }
                else if (!_rhythm.Enabled)
                {
                    _rhythmBarText.Text = "音游壁纸就绪 · 需使用 Loom 内置音乐播放";
                    _btnRhythmToggle.Content = "一键开启游玩";
                    StyleChipButton(_btnRhythmToggle, false);
                }
                else
                {
                    _rhythmBarText.Text = string.IsNullOrEmpty(_rhythm.TrackTitle)
                        ? "音游就绪 · 需使用 Loom 内置音乐播放"
                        : ("音游就绪 · " + _rhythm.TrackTitle);
                    _btnRhythmToggle.Content = "进入音游";
                    StyleChipButton(_btnRhythmToggle, false);
                }
            }
            RefreshCompactLabels();
        }

        public void UpdateProgressAndBars(double positionMs, double durationMs, double[] bars4, bool playing)
        {
            UpdateProgressBar(positionMs, durationMs);
            if (_visualMode != IslandVisualMode.Compact) return;
            for (int i = 0; i < 4; i++)
            {
                double v = (!playing || !_motion || bars4 == null || i >= bars4.Length) ? 0.22 : bars4[i];
                if (v < 0.16) v = 0.16;
                if (v > 1.0) v = 1.0;
                _compactBarScales[i].ScaleY = v;
            }
        }

        public void UpdateDesktopIconsVisible(bool visible)
        {
            _iconsVisible = visible;
            _btnIconsToggle.Content = visible ? "隐藏图标" : "显示图标";
        }

        public void UpdateQuickGroups(List<IslandQuickGroup> groups)
        {
            _groups = groups ?? new List<IslandQuickGroup>();
            RebuildQuickStrip();
        }

        public void UpdateQuickItems(List<string> items)
        {
            _quickItems = items ?? new List<string>();
            RebuildQuickStrip();
        }

        public void UpdateStash(List<string> stash)
        {
            _stash = stash != null ? new List<string>(stash) : new List<string>();
            RebuildStashTiles();
            UpdateMusic(_music);
        }

        public void SetModes(IslandVisualMode baseMode, IslandVisualMode targetMode)
        {
            _baseMode = baseMode;
            if (targetMode == IslandVisualMode.Hidden)
            {
                _expandedRequested = false;
                _pinned = false;
                UpdatePinVisual();
                if (_notifyPeekActive && _allowNotifyInFullscreen && _activeNotification != null)
                {
                    if (!IsVisible) Show();
                    TransitionTo(IslandVisualMode.Compact, !_motion);
                    return;
                }
                HideAllImmediate();
                return;
            }
            if (targetMode != IslandVisualMode.Expanded)
            {
                _expandedRequested = false;
                if (_notifyPeekActive && targetMode == IslandVisualMode.Sliver)
                {
                    targetMode = IslandVisualMode.Compact;
                }
            }
            if (!IsVisible) Show();
            TransitionTo(targetMode, !_motion);
        }

        public void RequestExpand(bool pin)
        {
            if (pin) _pinned = true;
            UpdatePinVisual();
            if (!_expandedRequested)
            {
                _expandedRequested = true;
                if (ExpandStateChanged != null) ExpandStateChanged();
            }
            if (!IsVisible) Show();
            TransitionTo(IslandVisualMode.Expanded, !_motion);
        }

        public void CollapseNow()
        {
            _hoverExpandTimer.Stop();
            _collapseDelayTimer.Stop();
            CancelVideoSeekCapture();
            ClearTilePressState();
            _pinned = false;
            UpdatePinVisual();
            if (_expandedRequested)
            {
                _expandedRequested = false;
                if (ExpandStateChanged != null) ExpandStateChanged();
            }
            if (_baseMode == IslandVisualMode.Hidden)
            {
                HideAllImmediate();
            }
            else
            {
                TransitionTo(_baseMode, !_motion);
            }
        }

        private void ClearTilePressState()
        {
            _tilePressed = false;
            _dragTileEl = null;
            _dragTilePath = "";
            _dragAllPressed = false;
        }

        private void HideAllImmediate()
        {
            _animGen++;
            if (_activeStoryboard != null)
            {
                _activeStoryboard.Stop();
                _activeStoryboard = null;
            }
            _hoverExpandTimer.Stop();
            _collapseDelayTimer.Stop();
            CancelVideoSeekCapture();
            ClearTilePressState();
            _visualMode = IslandVisualMode.Hidden;
            _sliverHost.IsHitTestVisible = false;
            _compactHost.IsHitTestVisible = false;
            _expandedHost.IsHitTestVisible = false;
            _sliverHost.Visibility = Visibility.Collapsed;
            _compactHost.Visibility = Visibility.Collapsed;
            _expandedHost.Visibility = Visibility.Collapsed;
            if (IsVisible) Hide();
        }

        private void TransitionTo(IslandVisualMode target, bool immediate)
        {
            if (target == IslandVisualMode.Hidden)
            {
                HideAllImmediate();
                return;
            }
            if (_visualMode == target && IsShellVisible(target)) return;

            _animGen++;
            int gen = _animGen;
            if (_activeStoryboard != null)
            {
                _activeStoryboard.Stop();
                _activeStoryboard = null;
            }

            IslandVisualMode prev = _visualMode;
            _visualMode = target;
            _sliverHost.IsHitTestVisible = (target == IslandVisualMode.Sliver);
            _compactHost.IsHitTestVisible = (target == IslandVisualMode.Compact);
            _expandedHost.IsHitTestVisible = (target == IslandVisualMode.Expanded);

            if (immediate)
            {
                ApplyShellImmediate(target);
                return;
            }

            Storyboard sb = new Storyboard();
            Timeline.SetDesiredFrameRate(sb, 60);

            if (prev != IslandVisualMode.Sliver && target != IslandVisualMode.Sliver)
            {
                _sliverHost.Visibility = Visibility.Collapsed;
                _sliverHost.Opacity = 0.0;
            }
            if (prev != IslandVisualMode.Compact && target != IslandVisualMode.Compact)
            {
                _compactHost.Visibility = Visibility.Collapsed;
                _compactHost.Opacity = 0.0;
            }
            if (prev != IslandVisualMode.Expanded && target != IslandVisualMode.Expanded)
            {
                _expandedHost.Visibility = Visibility.Collapsed;
                _expandedHost.Opacity = 0.0;
            }

            Duration outDur = new Duration(TimeSpan.FromMilliseconds(180));
            CubicEase outEase = new CubicEase { EasingMode = EasingMode.EaseIn };
            if (prev != IslandVisualMode.Hidden && prev != target)
            {
                FrameworkElement oldShell = ShellOf(prev);
                ScaleTransform oldScale = ScaleOf(prev);
                AddAnim(sb, oldShell, "Opacity", oldShell.Opacity, 0.0, outDur, outEase, 0);
                AddAnim(sb, oldScale, ScaleTransform.ScaleXProperty, oldScale.ScaleX, prev == IslandVisualMode.Expanded ? 0.72 : 0.88, outDur, outEase, 0);
                AddAnim(sb, oldScale, ScaleTransform.ScaleYProperty, oldScale.ScaleY, prev == IslandVisualMode.Expanded ? 0.65 : 0.88, outDur, outEase, 0);
            }

            FrameworkElement nextShell = ShellOf(target);
            ScaleTransform nextScale = ScaleOf(target);
            TranslateTransform nextTrans = TranslateOf(target);
            nextShell.Visibility = Visibility.Visible;

            double startSx = target == IslandVisualMode.Expanded ? 0.72 : 0.88;
            double startSy = target == IslandVisualMode.Expanded ? 0.48 : 0.84;
            double startDy = target == IslandVisualMode.Expanded ? -8.0 : -4.0;
            nextShell.Opacity = 0.0;
            nextScale.ScaleX = startSx;
            nextScale.ScaleY = startSy;
            nextTrans.Y = startDy;

            Duration inDur = new Duration(TimeSpan.FromMilliseconds(target == IslandVisualMode.Expanded ? 300 : 230));
            BackEase inEase = new BackEase
            {
                Amplitude = target == IslandVisualMode.Expanded ? 0.16 : 0.12,
                EasingMode = EasingMode.EaseOut
            };
            AddAnim(sb, nextShell, "Opacity", 0.0, 1.0, inDur, new CubicEase { EasingMode = EasingMode.EaseOut }, 20);
            AddAnim(sb, nextScale, ScaleTransform.ScaleXProperty, startSx, 1.0, inDur, inEase, 20);
            AddAnim(sb, nextScale, ScaleTransform.ScaleYProperty, startSy, 1.0, inDur, inEase, 20);
            AddAnim(sb, nextTrans, TranslateTransform.YProperty, startDy, 0.0, inDur, inEase, 20);

            sb.Completed += delegate
            {
                if (gen != _animGen) return;
                ApplyShellImmediate(target);
            };
            _activeStoryboard = sb;
            sb.Begin();
        }

        private void ApplyShellImmediate(IslandVisualMode target)
        {
            _sliverHost.IsHitTestVisible = (target == IslandVisualMode.Sliver);
            _compactHost.IsHitTestVisible = (target == IslandVisualMode.Compact);
            _expandedHost.IsHitTestVisible = (target == IslandVisualMode.Expanded);
            _sliverHost.Visibility = target == IslandVisualMode.Sliver ? Visibility.Visible : Visibility.Collapsed;
            _compactHost.Visibility = target == IslandVisualMode.Compact ? Visibility.Visible : Visibility.Collapsed;
            _expandedHost.Visibility = target == IslandVisualMode.Expanded ? Visibility.Visible : Visibility.Collapsed;

            ResetShellTransform(_sliverHost, _sliverScale, _sliverTranslate, target == IslandVisualMode.Sliver);
            ResetShellTransform(_compactHost, _compactScale, _compactTranslate, target == IslandVisualMode.Compact);
            ResetShellTransform(_expandedHost, _expandedScale, _expandedTranslate, target == IslandVisualMode.Expanded);
        }

        private static void ResetShellTransform(Grid shell, ScaleTransform st, TranslateTransform tt, bool active)
        {
            shell.BeginAnimation(OpacityProperty, null);
            st.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            st.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            tt.BeginAnimation(TranslateTransform.YProperty, null);
            shell.Opacity = active ? 1.0 : 0.0;
            st.ScaleX = 1.0;
            st.ScaleY = 1.0;
            tt.Y = 0.0;
        }

        private bool IsShellVisible(IslandVisualMode mode)
        {
            FrameworkElement el = ShellOf(mode);
            return el != null && el.Visibility == Visibility.Visible && IsVisible;
        }

        private FrameworkElement ShellOf(IslandVisualMode mode)
        {
            if (mode == IslandVisualMode.Sliver) return _sliverHost;
            if (mode == IslandVisualMode.Compact) return _compactHost;
            return _expandedHost;
        }

        private ScaleTransform ScaleOf(IslandVisualMode mode)
        {
            if (mode == IslandVisualMode.Sliver) return _sliverScale;
            if (mode == IslandVisualMode.Compact) return _compactScale;
            return _expandedScale;
        }

        private TranslateTransform TranslateOf(IslandVisualMode mode)
        {
            if (mode == IslandVisualMode.Sliver) return _sliverTranslate;
            if (mode == IslandVisualMode.Compact) return _compactTranslate;
            return _expandedTranslate;
        }

        protected override void OnSourceInitialized(EventArgs e)
        {
            base.OnSourceInitialized(e);
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, ex | Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE);
            HwndSource src = HwndSource.FromHwnd(hwnd);
            if (src != null) src.AddHook(WndProc);
            if (_shellHookWanted) SetShellHookEnabled(true);
        }

        private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == Native.WM_MOUSEACTIVATE)
            {
                handled = true;
                return new IntPtr(Native.MA_NOACTIVATE);
            }
            if (_shellHookRegistered && _shellHookMsg != 0 && msg == (int)_shellHookMsg)
            {
                int shellEvent = wParam.ToInt32();
                if (shellEvent == Native.HSHELL_FLASH && ShellHookFlash != null)
                {
                    ShellHookFlash(lParam);
                }
            }
            return IntPtr.Zero;
        }

        private void WireInteractionHandlers()
        {
            HookCollapsedShell(_sliverShell);
            HookCollapsedShell(_compactShell);
            _compactShell.PreviewMouseWheel += delegate(object s, MouseWheelEventArgs we)
            {
                if (!IsReaderCompactActive()) return;
                if (we.Delta < 0 && ReaderNextLineRequested != null) ReaderNextLineRequested();
                else if (we.Delta > 0 && ReaderPrevLineRequested != null) ReaderPrevLineRequested();
                we.Handled = true;
            };

            _expandedShell.MouseEnter += delegate
            {
                _collapseDelayTimer.Stop();
            };
            _expandedShell.MouseLeave += delegate
            {
                ScheduleCollapseCheck();
            };
            _expandedShell.MouseLeftButtonUp += delegate
            {
                ClearTilePressState();
            };
            LostMouseCapture += delegate
            {
                ClearTilePressState();
            };
            _expandedShell.DragEnter += OnShellDragEnter;
            _expandedShell.DragOver += OnShellDragOver;
            _expandedShell.DragLeave += OnShellDragLeave;
            _expandedShell.Drop += OnShellDrop;

            _stashDropZone.DragEnter += OnShellDragEnter;
            _stashDropZone.DragOver += OnShellDragOver;
            _stashDropZone.DragLeave += OnShellDragLeave;
            _stashDropZone.Drop += OnShellDrop;

            _quickPanelZone.DragEnter += OnQuickDragEnter;
            _quickPanelZone.DragOver += OnQuickDragOver;
            _quickPanelZone.DragLeave += OnQuickDragLeave;
            _quickPanelZone.Drop += OnQuickDrop;

            HookVideoSeekHandlers();
        }

        private void HookVideoSeekHandlers()
        {
            _videoSeekHost.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                if (_video == null || !_video.Active || _video.DurationMs <= 1000.0) return;
                e.Handled = true;
                _videoSeeking = true;
                _collapseDelayTimer.Stop();
                _videoSeekHost.CaptureMouse();
                Point pt = e.GetPosition(_videoSeekHost);
                double width = _videoSeekHost.ActualWidth;
                double durationSec = _video.DurationMs / 1000.0;
                double ratio = DynamicIslandPolicy.ComputeSeekRatio(pt.X, width);
                double sec = DynamicIslandPolicy.ComputeSeekSeconds(pt.X, width, durationSec);
                ApplyVideoSeekVisual(ratio, sec, durationSec);
            };
            _videoSeekHost.MouseMove += delegate(object s, MouseEventArgs e)
            {
                if (!_videoSeeking || _video == null || !_video.Active || _video.DurationMs <= 1000.0) return;
                e.Handled = true;
                Point pt = e.GetPosition(_videoSeekHost);
                double width = _videoSeekHost.ActualWidth;
                double durationSec = _video.DurationMs / 1000.0;
                double ratio = DynamicIslandPolicy.ComputeSeekRatio(pt.X, width);
                double sec = DynamicIslandPolicy.ComputeSeekSeconds(pt.X, width, durationSec);
                ApplyVideoSeekVisual(ratio, sec, durationSec);
                DateTime now = DateTime.UtcNow;
                if ((now - _lastLiveSeekUtc).TotalMilliseconds >= 220.0 && Math.Abs(sec - _lastLiveSeekSec) >= 1.0)
                {
                    _lastLiveSeekUtc = now;
                    _lastLiveSeekSec = sec;
                    if (VideoSeekRequested != null) VideoSeekRequested(sec);
                }
            };
            _videoSeekHost.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                if (!_videoSeeking) return;
                e.Handled = true;
                double durationSec = (_video != null && _video.DurationMs > 0.0) ? (_video.DurationMs / 1000.0) : 0.0;
                Point pt = e.GetPosition(_videoSeekHost);
                double ratio = DynamicIslandPolicy.ComputeSeekRatio(pt.X, _videoSeekHost.ActualWidth);
                double sec = durationSec > 0.0 ? DynamicIslandPolicy.ComputeSeekSeconds(pt.X, _videoSeekHost.ActualWidth, durationSec) : _videoSeekPreviewSec;
                _videoSeeking = false;
                try { if (_videoSeekHost.IsMouseCaptured) _videoSeekHost.ReleaseMouseCapture(); }
                catch (Exception) { }
                _videoSeekCommitHoldUntilUtc = DateTime.UtcNow.AddMilliseconds(600);
                if (_video != null) _video.PositionMs = sec * 1000.0;
                ApplyVideoSeekVisual(ratio, sec, durationSec);
                _lastLiveSeekUtc = DateTime.UtcNow;
                _lastLiveSeekSec = sec;
                if (durationSec > 0.0 && VideoSeekRequested != null) VideoSeekRequested(sec);
                ScheduleCollapseCheck();
            };
            _videoSeekHost.LostMouseCapture += delegate
            {
                if (_videoSeeking)
                {
                    _videoSeeking = false;
                    ScheduleCollapseCheck();
                }
            };
            _videoSeekHost.SizeChanged += delegate
            {
                double w = _videoSeekHost.ActualWidth;
                if (w > 12.0)
                    _videoSeekThumbTranslate.X = Math.Max(0.0, (w - 12.0) * _videoSeekRatio);
            };
        }

        private void CancelVideoSeekCapture()
        {
            if (!_videoSeeking) return;
            _videoSeeking = false;
            try { if (_videoSeekHost.IsMouseCaptured) _videoSeekHost.ReleaseMouseCapture(); }
            catch (Exception) { }
        }

        private void ApplyVideoSeekVisual(double ratio, double positionSec, double durationSec)
        {
            if (ratio < 0.0) ratio = 0.0;
            if (ratio > 1.0) ratio = 1.0;
            _videoSeekRatio = ratio;
            _videoSeekPreviewSec = positionSec;
            _expandedProgressScale.ScaleX = ratio;
            _videoSeekScale.ScaleX = ratio;
            double w = _videoSeekHost.ActualWidth;
            if (w < 12.0) w = 420.0;
            _videoSeekThumbTranslate.X = Math.Max(0.0, (w - 12.0) * ratio);
            _videoSeekElapsedText.Text = DynamicIslandPolicy.FormatMediaTime(positionSec);
            _videoSeekDurationText.Text = DynamicIslandPolicy.FormatMediaTime(durationSec);
        }

        private void OnQuickDragEnter(object sender, DragEventArgs e)
        {
            if (e.Data == null || !e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                e.Effects = DragDropEffects.None;
                e.Handled = true;
                return;
            }
            _dragOverActive = false;
            _dragLeaveGraceTimer.Stop();
            _quickDragOverActive = true;
            _collapseDelayTimer.Stop();
            UpdateDropZoneHighlight(_dragOverActive);
            e.Effects = DragDropEffects.Copy;
            e.Handled = true;
        }

        private void OnQuickDragOver(object sender, DragEventArgs e)
        {
            if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                _quickDragOverActive = true;
                e.Effects = DragDropEffects.Copy;
            }
            else
            {
                e.Effects = DragDropEffects.None;
            }
            e.Handled = true;
        }

        private void OnQuickDragLeave(object sender, DragEventArgs e)
        {
            _quickDragOverActive = false;
            UpdateDropZoneHighlight(_dragOverActive);
        }

        private void OnQuickDrop(object sender, DragEventArgs e)
        {
            _quickDragOverActive = false;
            UpdateDropZoneHighlight(_dragOverActive);
            if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                string[] paths = e.Data.GetData(DataFormats.FileDrop) as string[];
                if (paths != null && paths.Length > 0 && QuickAppsDropped != null)
                {
                    QuickAppsDropped(paths);
                }
            }
            e.Handled = true;
        }

        private void HookCollapsedShell(Border shell)
        {
            shell.MouseEnter += delegate
            {
                _collapseDelayTimer.Stop();
                if (_hoverExpand && _visualMode != IslandVisualMode.Expanded)
                {
                    _hoverExpandTimer.Stop();
                    _hoverExpandTimer.Start();
                }
            };
            shell.MouseLeave += delegate
            {
                _hoverExpandTimer.Stop();
            };
            shell.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                _hoverExpandTimer.Stop();
                if (_activeNotification != null && _notifyPeekActive && shell == _compactShell)
                {
                    if (NotificationClicked != null) NotificationClicked();
                    e.Handled = true;
                    return;
                }
                if (shell == _compactShell && IsReaderCompactActive())
                {
                    if (ReaderNextLineRequested != null) ReaderNextLineRequested();
                    e.Handled = true;
                    return;
                }
                RequestExpand(false);
                e.Handled = true;
            };
            shell.DragEnter += delegate(object s, DragEventArgs e)
            {
                if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
                {
                    _dragOverActive = true;
                    _dragLeaveGraceTimer.Stop();
                    RequestExpand(false);
                    e.Effects = DragDropEffects.Copy;
                    e.Handled = true;
                }
            };
            shell.DragOver += OnShellDragOver;
        }

        private void OnShellDragEnter(object sender, DragEventArgs e)
        {
            if (e.Data == null || !e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                e.Effects = DragDropEffects.None;
                e.Handled = true;
                return;
            }
            _quickDragOverActive = false;
            _dragOverActive = true;
            _dragLeaveGraceTimer.Stop();
            _collapseDelayTimer.Stop();
            UpdateDropZoneHighlight(true);
            e.Effects = DragDropEffects.Copy;
            e.Handled = true;
        }

        private void OnShellDragOver(object sender, DragEventArgs e)
        {
            if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                _dragLeaveGraceTimer.Stop();
                _dragOverActive = true;
                e.Effects = DragDropEffects.Copy;
            }
            else
            {
                e.Effects = DragDropEffects.None;
            }
            e.Handled = true;
        }

        private void OnShellDragLeave(object sender, DragEventArgs e)
        {
            _dragLeaveGraceTimer.Stop();
            _dragLeaveGraceTimer.Start();
        }

        private void OnShellDrop(object sender, DragEventArgs e)
        {
            _dragLeaveGraceTimer.Stop();
            _dragOverActive = false;
            UpdateDropZoneHighlight(false);
            if (e.Data != null && e.Data.GetDataPresent(DataFormats.FileDrop))
            {
                string[] paths = e.Data.GetData(DataFormats.FileDrop) as string[];
                if (paths != null && paths.Length > 0 && FilesDropped != null)
                {
                    FilesDropped(paths);
                }
            }
            e.Handled = true;
        }

        private void ScheduleCollapseCheck()
        {
            if (_visualMode != IslandVisualMode.Expanded) return;
            if (_pinned || _draggingOut || _menuOpen || _dragOverActive || _videoSeeking) return;
            _collapseDelayTimer.Stop();
            _collapseDelayTimer.Start();
        }

        private void TryAutoCollapse()
        {
            if (_visualMode != IslandVisualMode.Expanded) return;
            if (_pinned || _draggingOut || _menuOpen || _dragOverActive || _videoSeeking) return;
            if (_expandedShell.IsMouseOver || _compactShell.IsMouseOver || _sliverShell.IsMouseOver) return;
            CollapseNow();
        }

        private void BuildContextMenus()
        {
            ContextMenu menu = new ContextMenu();
            menu.Opened += delegate { _menuOpen = true; _collapseDelayTimer.Stop(); };
            menu.Closed += delegate { _menuOpen = false; ScheduleCollapseCheck(); };

            MenuItem expandMi = new MenuItem { Header = "展开 / 收起灵动岛" };
            expandMi.Click += delegate
            {
                if (_visualMode == IslandVisualMode.Expanded) CollapseNow();
                else RequestExpand(false);
            };
            menu.Items.Add(expandMi);

            MenuItem pinMi = new MenuItem { Header = "固定保持展开大岛", Name = "IslandPinMi" };
            pinMi.Click += delegate
            {
                if (_visualMode == IslandVisualMode.Expanded)
                {
                    _pinned = !_pinned;
                    UpdatePinVisual();
                }
                else
                {
                    RequestExpand(true);
                }
            };
            menu.Items.Add(pinMi);

            MenuItem iconsMi = new MenuItem { Header = "显示 / 隐藏桌面图标" };
            iconsMi.Click += delegate { if (ToggleIconsRequested != null) ToggleIconsRequested(); };
            menu.Items.Add(iconsMi);

            menu.Items.Add(new Separator());

            MenuItem settingsMi = new MenuItem { Header = "打开顶部灵动岛设置..." };
            settingsMi.Click += delegate { if (OpenPanelRequested != null) OpenPanelRequested("island"); };
            menu.Items.Add(settingsMi);

            menu.Opened += delegate { pinMi.IsChecked = _pinned; };

            _sliverShell.ContextMenu = menu;
            _compactShell.ContextMenu = menu;
        }

        private void RefreshVisualTheme()
        {
            _sliverShell.Background = ShelfTheme.CreateGlassBrush(_accent, Math.Max(48, _opacityPct), 1.05);
            _sliverShell.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.78);
            _sliverGlow.Effect = ShelfTheme.CreatePanelGlow(_accent);
            _sliverAccentBar.Background = new SolidColorBrush(Color.FromArgb(225, _accent.R, _accent.G, _accent.B));

            if (_activeNotification == null || !_notifyPeekActive)
            {
                _compactShell.Background = ShelfTheme.CreateGlassBrush(_accent, _opacityPct, 1.08);
                _compactShell.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.90);
                _compactShell.BorderThickness = new Thickness(1.2);
                _compactGlow.Effect = ShelfTheme.CreatePanelGlow(_accent);
                _compactCoverBox.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.85);
            }
            if (_loadedCoverBrush == null)
                _compactCoverBox.Background = new SolidColorBrush(Color.FromArgb(72, _accent.R, _accent.G, _accent.B));

            Brush barBrush = new SolidColorBrush(Color.FromArgb(235, _accent.R, _accent.G, _accent.B));
            for (int i = 0; i < 4; i++) _compactBars[i].Background = barBrush;

            _expandedShell.Background = ShelfTheme.CreateGlassBrush(_accent, _opacityPct, 1.12);
            _expandedShell.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.96);
            _expandedGlow.Effect = ShelfTheme.CreatePanelGlow(_accent);

            _expandedCoverBox.BorderBrush = new SolidColorBrush(Color.FromArgb(130, 255, 255, 255));
            if (_loadedCoverBrush == null)
                _expandedCoverBox.Background = new SolidColorBrush(Color.FromArgb(72, _accent.R, _accent.G, _accent.B));

            _expandedProgressFill.Background = new SolidColorBrush(Color.FromArgb(235, _accent.R, _accent.G, _accent.B));

            _transportCapsule.Background = new SolidColorBrush(Color.FromArgb(88, 20, 26, 38));
            _transportCapsule.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.86);

            _btnShelfHub.Background = ShelfTheme.CreateGlassBrush(_accent, Math.Max(70, _opacityPct), 1.15);
            _btnShelfHub.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.95);

            StyleChipButton(_btnClose, false);
            StyleChipButton(_btnIconsToggle, false);
            StyleChipButton(_btnPanel, false);
            StyleChipButton(_btnManageQuick, false);
            StyleChipButton(_btnQuickAdd, false);
            StyleChipButton(_btnQuickEdit, false);
            StyleChipButton(_btnClearStash, false);
            StyleChipButton(_btnNotifyOpen, true);
            StyleChipButton(_btnNotifyDismiss, false);
            _videoCastBar.Background = new SolidColorBrush(Color.FromArgb(62, _accent.R, _accent.G, _accent.B));
            _videoCastBar.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.85);
            _videoSeekFill.Background = new SolidColorBrush(Color.FromArgb(240, _accent.R, _accent.G, _accent.B));
            _videoSeekThumb.BorderBrush = new SolidColorBrush(Color.FromArgb(245, _accent.R, _accent.G, _accent.B));
            StyleChipButton(_btnVideoDanmaku, _video != null && _video.DanmakuOn);
            StyleChipButton(_btnVideoExitCast, true);
            StyleChipButton(_btnVideoOpenTab, false);
            _readerBar.Background = new SolidColorBrush(Color.FromArgb(52, _accent.R, _accent.G, _accent.B));
            _readerBar.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.72);
            StyleChipButton(_btnReaderPrevLine, false);
            StyleChipButton(_btnReaderNextLine, false);
            StyleChipButton(_btnReaderTtsPrev, false);
            StyleChipButton(_btnReaderTtsToggle, _reader != null && _reader.TtsPlaying);
            StyleChipButton(_btnReaderTtsNext, false);
            StyleChipButton(_btnReaderTtsSleep, _reader != null && _reader.TtsSleepMinutes > 0);
            StyleChipButton(_btnReaderOpenTab, false);
            _rhythmBar.Background = new SolidColorBrush(Color.FromArgb(56, _accent.R, _accent.G, _accent.B));
            _rhythmBar.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.78);
            StyleChipButton(_btnRhythmToggle, _rhythm != null && _rhythm.Active);
            UpdatePinVisual();
            UpdateDropZoneHighlight(_dragOverActive);
            ShelfTheme.ApplyGlassScrollStyle(_quickScroll, _accent);
            ShelfTheme.ApplyGlassScrollStyle(_stashScroll, _accent);
        }

        private void UpdatePinVisual()
        {
            _btnPin.Content = _pinned ? "已钉" : "钉";
            StyleChipButton(_btnPin, _pinned);
        }

        private void UpdateDropZoneHighlight(bool active)
        {
            _quickPanelZone.Background = _quickDragOverActive
                ? new SolidColorBrush(Color.FromArgb(72, _accent.R, _accent.G, _accent.B))
                : new SolidColorBrush(Color.FromArgb(156, 16, 20, 30));
            _quickPanelZone.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, _quickDragOverActive ? 1.0 : 0.72);

            _stashDropZone.Background = active
                ? new SolidColorBrush(Color.FromArgb(72, _accent.R, _accent.G, _accent.B))
                : new SolidColorBrush(Color.FromArgb(156, 16, 20, 30));
            _stashDropZone.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, active ? 1.0 : 0.72);

            _dragAllPill.Background = new SolidColorBrush(Color.FromArgb(92, 24, 58, 76));
            _dragAllPill.BorderBrush = ShelfTheme.CreateNeonBorderBrush(_accent, 0.92);
        }

        private bool IsReaderCompactActive()
        {
            return (_activeNotification == null || !_notifyPeekActive)
                && (_video == null || !_video.Active)
                && _reader != null && _reader.Enabled && !_reader.BossHidden && _reader.Active
                && !string.IsNullOrEmpty(_reader.CurrentLine);
        }

        private void RefreshCompactLabels()
        {
            if (_activeNotification != null && _notifyPeekActive)
            {
                string headline, detail;
                IslandNotifyPolicy.FormatDisplay(_activeNotification, _notifyPrivacy, out headline, out detail);
                _compactPrimaryText.Text = headline;
                _compactSecondaryText.Text = " · " + detail;
                return;
            }

            _compactPrimaryText.Text = _clockText;
            if (_video != null && _video.Active)
            {
                string title = !string.IsNullOrEmpty(_video.Title) ? _video.Title : "影视播放中";
                string ep = !string.IsNullOrEmpty(_video.EpisodeName) ? (" · " + _video.EpisodeName) : "";
                _compactPrimaryText.Text = "🎬 " + title;
                _compactSecondaryText.Text = ep + (_video.Playing ? "" : "（暂停）");
                return;
            }
            if (IsReaderCompactActive())
            {
                _compactPrimaryText.Text = (_reader.TtsPlaying ? "🔊 " : "📖 ") + _reader.CurrentLine;
                _compactSecondaryText.Text = "";
                return;
            }
            if (_music != null && _music.HasTrack && !string.IsNullOrEmpty(_music.Title))
            {
                _compactSecondaryText.Text = " · " + _music.Title;
            }
            else if (_stash.Count > 0)
            {
                _compactSecondaryText.Text = " · 暂存 " + _stash.Count + " 项";
            }
            else
            {
                _compactSecondaryText.Text = " · " + _dateText;
            }
        }

        private void UpdateProgressBar(double positionMs, double durationMs)
        {
            double ratio = (durationMs > 1.0 && positionMs >= 0.0) ? (positionMs / durationMs) : 0.0;
            if (ratio < 0.0) ratio = 0.0;
            if (ratio > 1.0) ratio = 1.0;
            if (_video != null && _video.Active)
            {
                if (_videoSeeking || DateTime.UtcNow < _videoSeekCommitHoldUntilUtc) return;
                ApplyVideoSeekVisual(ratio, Math.Max(0.0, positionMs) / 1000.0, Math.Max(0.0, durationMs) / 1000.0);
                return;
            }
            _expandedProgressScale.ScaleX = ratio;
        }

        private void UpdateCoverArt()
        {
            string source = "";
            if (_video != null && _video.Active)
            {
                source = !string.IsNullOrEmpty(_video.CoverUrl) ? _video.CoverUrl.Trim() : "";
            }
            else if (_music != null && _music.HasTrack && !string.IsNullOrEmpty(_music.CoverUrl))
                source = _music.CoverUrl.Trim();
            else if (_music != null && !string.IsNullOrEmpty(_music.FallbackCoverPath) && File.Exists(_music.FallbackCoverPath))
                source = _music.FallbackCoverPath;

            if (string.Equals(source, _loadedCoverKey, StringComparison.OrdinalIgnoreCase)) return;
            _loadedCoverKey = source;
            _loadedCoverBrush = null;

            if (string.IsNullOrEmpty(source))
            {
                ApplyFallbackCover();
                return;
            }

            try
            {
                Uri uri;
                if (!Uri.TryCreate(source, UriKind.Absolute, out uri))
                {
                    ApplyFallbackCover();
                    return;
                }
                BitmapImage bmp = new BitmapImage();
                bmp.BeginInit();
                if (uri.IsFile) bmp.CacheOption = BitmapCacheOption.OnLoad;
                bmp.DecodePixelWidth = 160;
                bmp.UriSource = uri;
                bmp.EndInit();

                if (bmp.IsDownloading)
                {
                    string expectedKey = source;
                    bmp.DownloadCompleted += delegate
                    {
                        if (!string.Equals(_loadedCoverKey, expectedKey, StringComparison.OrdinalIgnoreCase)) return;
                        ApplyCoverBitmap(bmp);
                    };
                    bmp.DownloadFailed += delegate
                    {
                        if (!string.Equals(_loadedCoverKey, expectedKey, StringComparison.OrdinalIgnoreCase)) return;
                        ApplyFallbackCover();
                    };
                    bmp.DecodeFailed += delegate
                    {
                        if (!string.Equals(_loadedCoverKey, expectedKey, StringComparison.OrdinalIgnoreCase)) return;
                        ApplyFallbackCover();
                    };
                    ApplyFallbackCover();
                }
                else
                {
                    bmp.Freeze();
                    ApplyCoverBitmap(bmp);
                }
            }
            catch (Exception)
            {
                ApplyFallbackCover();
            }
        }

        private void ApplyCoverBitmap(BitmapSource bmp)
        {
            ImageBrush br = new ImageBrush(bmp);
            br.Stretch = Stretch.UniformToFill;
            br.Freeze();
            _loadedCoverBrush = br;
            _compactCoverBox.Background = br;
            _expandedCoverBox.Background = br;
            _compactCoverFallback.Visibility = Visibility.Collapsed;
            _expandedCoverFallback.Visibility = Visibility.Collapsed;
        }

        private void ApplyFallbackCover()
        {
            _loadedCoverBrush = null;
            Brush bg = new SolidColorBrush(Color.FromArgb(72, _accent.R, _accent.G, _accent.B));
            _compactCoverBox.Background = bg;
            _expandedCoverBox.Background = bg;
            bool isVid = _video != null && _video.Active;
            _compactCoverFallback.Text = isVid ? "🎬" : "♪";
            _expandedCoverFallback.Text = isVid ? "🎬" : "♫";
            _compactCoverFallback.Visibility = Visibility.Visible;
            _expandedCoverFallback.Visibility = Visibility.Visible;
        }

        private void RebuildQuickStrip()
        {
            _quickItemsPanel.Children.Clear();
            int rawCount = _quickItems != null ? Math.Min(DynamicIslandStore.MaxQuickApps, _quickItems.Count) : 0;
            int shown = 0;

            for (int i = 0; i < rawCount; i++)
            {
                string path = _quickItems[i];
                if (string.IsNullOrEmpty(path)) continue;
                shown++;
                _quickItemsPanel.Children.Add(BuildQuickAppTile(path));
            }

            _quickHeaderText.Text = "快捷应用 · " + shown + " 项";
            _quickItemsPanel.Children.Add(_btnShelfHub);
        }

        private Border BuildQuickAppTile(string path)
        {
            bool exists = File.Exists(path) || Directory.Exists(path);
            LinearGradientBrush cardBg = new LinearGradientBrush(
                Color.FromArgb(124, 82, 92, 110),
                Color.FromArgb(104, 46, 52, 64),
                new Point(0, 0),
                new Point(0, 1));
            cardBg.Freeze();

            Border tile = new Border
            {
                Width = 82,
                Height = 72,
                Margin = new Thickness(0, 0, 7, 7),
                CornerRadius = new CornerRadius(12),
                Padding = new Thickness(5, 6, 5, 5),
                Background = cardBg,
                BorderBrush = new SolidColorBrush(Color.FromArgb(88, 255, 255, 255)),
                BorderThickness = new Thickness(1),
                Cursor = Cursors.Hand,
                Opacity = exists ? 1.0 : 0.55,
                UseLayoutRounding = true,
                SnapsToDevicePixels = true,
                ToolTip = exists ? (path + "\n点击启动 · 右键可排序或移出") : ("原目标当前不存在：" + path)
            };

            Brush normalBg = tile.Background;
            Brush hoverBg = ShelfTheme.CreateTileBrush(_accent);

            Grid inner = new Grid();
            StackPanel stack = new StackPanel
            {
                Orientation = Orientation.Vertical,
                VerticalAlignment = VerticalAlignment.Center
            };
            FrameworkElement icon = ShelfTheme.BuildItemIcon(path, 28);
            icon.HorizontalAlignment = HorizontalAlignment.Center;
            icon.Margin = new Thickness(0, 1, 0, 4);
            stack.Children.Add(icon);

            TextBlock lbl = new TextBlock
            {
                Text = ShelfTheme.ShortLabel(path),
                FontSize = 10.6,
                Foreground = new SolidColorBrush(Color.FromRgb(244, 248, 252)),
                TextAlignment = TextAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                MaxHeight = 28,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            stack.Children.Add(lbl);
            inner.Children.Add(stack);

            Button removeBtn = new Button
            {
                Content = "×",
                Width = 17,
                Height = 17,
                Padding = new Thickness(0),
                FontSize = 10,
                Foreground = Brushes.White,
                Background = new SolidColorBrush(Color.FromArgb(195, 20, 26, 36)),
                BorderBrush = new SolidColorBrush(Color.FromArgb(150, 255, 255, 255)),
                BorderThickness = new Thickness(0.9),
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Top,
                Visibility = Visibility.Collapsed,
                Cursor = Cursors.Hand,
                ToolTip = "移出快捷应用（不删原文件）"
            };
            removeBtn.Template = CreateRoundedButtonTemplate(8.5);
            removeBtn.Click += delegate(object s, RoutedEventArgs e)
            {
                e.Handled = true;
                if (RemoveQuickAppRequested != null) RemoveQuickAppRequested(path);
            };
            inner.Children.Add(removeBtn);
            tile.Child = inner;

            tile.MouseEnter += delegate
            {
                tile.Background = hoverBg;
                removeBtn.Visibility = Visibility.Visible;
            };
            tile.MouseLeave += delegate
            {
                tile.Background = normalBg;
                removeBtn.Visibility = Visibility.Collapsed;
            };
            tile.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                if (_visualMode != IslandVisualMode.Expanded) return;
                if (e.OriginalSource == removeBtn || IsDescendantOf(e.OriginalSource as DependencyObject, removeBtn))
                    return;
                if (!File.Exists(path) && !Directory.Exists(path) && !Native.IsLaunchUri(path))
                {
                    if (Notice != null) Notice("原目标已不存在或已移动：" + ShelfTheme.ShortLabel(path), "warn");
                    e.Handled = true;
                    return;
                }
                if (!_pinned) CollapseNow();
                Native.OpenPath(path);
                e.Handled = true;
            };

            ContextMenu menu = new ContextMenu();
            menu.Opened += delegate { _menuOpen = true; _collapseDelayTimer.Stop(); };
            menu.Closed += delegate { _menuOpen = false; ScheduleCollapseCheck(); };

            MenuItem openMi = new MenuItem { Header = "打开 / 启动" };
            openMi.Click += delegate { Native.OpenPath(path); };
            menu.Items.Add(openMi);

            MenuItem revealMi = new MenuItem { Header = "在资源管理器中定位" };
            revealMi.Click += delegate { Native.RevealInExplorer(path); };
            menu.Items.Add(revealMi);

            menu.Items.Add(new Separator());

            MenuItem prevMi = new MenuItem { Header = "向前移动" };
            prevMi.Click += delegate { if (MoveQuickAppRequested != null) MoveQuickAppRequested(path, -1); };
            menu.Items.Add(prevMi);

            MenuItem nextMi = new MenuItem { Header = "向后移动" };
            nextMi.Click += delegate { if (MoveQuickAppRequested != null) MoveQuickAppRequested(path, 1); };
            menu.Items.Add(nextMi);

            MenuItem removeMi = new MenuItem { Header = "移出快捷应用（不删原文件）" };
            removeMi.Click += delegate { if (RemoveQuickAppRequested != null) RemoveQuickAppRequested(path); };
            menu.Items.Add(removeMi);

            tile.ContextMenu = menu;
            return tile;
        }

        private void RebuildStashTiles()
        {
            _stashRow.Children.Clear();
            int count = _stash.Count;
            _stashHeaderText.Text = "文件中转 · " + count + " 项";
            _dragAllPill.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;
            _btnClearStash.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;

            if (count == 0)
            {
                _stashEmptyHint.Visibility = Visibility.Visible;
                _stashScroll.Visibility = Visibility.Collapsed;
                return;
            }

            _stashEmptyHint.Visibility = Visibility.Collapsed;
            _stashScroll.Visibility = Visibility.Visible;

            foreach (string path in _stash)
            {
                _stashRow.Children.Add(BuildStashTile(path));
            }
        }

        private Border BuildStashTile(string path)
        {
            bool exists = File.Exists(path) || Directory.Exists(path);
            LinearGradientBrush cardBg = new LinearGradientBrush(
                Color.FromArgb(128, 86, 94, 110),
                Color.FromArgb(106, 48, 54, 66),
                new Point(0, 0),
                new Point(0, 1));
            cardBg.Freeze();

            Border tile = new Border
            {
                Width = 82,
                Height = 76,
                Margin = new Thickness(0, 0, 7, 7),
                CornerRadius = new CornerRadius(12),
                Padding = new Thickness(5, 6, 5, 5),
                Background = cardBg,
                BorderBrush = new SolidColorBrush(Color.FromArgb(96, 255, 255, 255)),
                BorderThickness = new Thickness(1),
                Cursor = Cursors.Hand,
                Opacity = exists ? 1.0 : 0.55,
                UseLayoutRounding = true,
                SnapsToDevicePixels = true,
                ToolTip = exists ? (path + "\n点击打开 · 拖出可直接交给外部软件") : ("原文件当前不存在（只保留引用）：" + path)
            };

            Brush normalBg = tile.Background;
            Brush hoverBg = ShelfTheme.CreateTileBrush(_accent);

            Grid inner = new Grid();
            StackPanel stack = new StackPanel
            {
                Orientation = Orientation.Vertical,
                VerticalAlignment = VerticalAlignment.Center
            };
            FrameworkElement icon = ShelfTheme.BuildItemIcon(path, 30);
            icon.HorizontalAlignment = HorizontalAlignment.Center;
            icon.Margin = new Thickness(0, 1, 0, 4);
            stack.Children.Add(icon);

            TextBlock lbl = new TextBlock
            {
                Text = ShelfTheme.ShortLabel(path),
                FontSize = 10.6,
                Foreground = new SolidColorBrush(Color.FromRgb(244, 248, 252)),
                TextAlignment = TextAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                MaxHeight = 28,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            stack.Children.Add(lbl);
            inner.Children.Add(stack);

            Button removeBtn = new Button
            {
                Content = "×",
                Width = 18,
                Height = 18,
                Padding = new Thickness(0),
                FontSize = 10.5,
                Foreground = Brushes.White,
                Background = new SolidColorBrush(Color.FromArgb(195, 20, 26, 36)),
                BorderBrush = new SolidColorBrush(Color.FromArgb(150, 255, 255, 255)),
                BorderThickness = new Thickness(0.9),
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Top,
                Visibility = Visibility.Collapsed,
                Cursor = Cursors.Hand,
                ToolTip = "移出中转搁板（不删原文件）"
            };
            removeBtn.Template = CreateRoundedButtonTemplate(9);
            removeBtn.Click += delegate(object s, RoutedEventArgs e)
            {
                e.Handled = true;
                if (RemoveStashRequested != null) RemoveStashRequested(path);
            };
            inner.Children.Add(removeBtn);
            tile.Child = inner;

            tile.MouseEnter += delegate
            {
                tile.Background = hoverBg;
                removeBtn.Visibility = Visibility.Visible;
            };
            tile.MouseLeave += delegate
            {
                tile.Background = normalBg;
                removeBtn.Visibility = Visibility.Collapsed;
            };

            tile.PreviewMouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                if (e.OriginalSource == removeBtn || IsDescendantOf(e.OriginalSource as DependencyObject, removeBtn))
                    return;
                _dragTileEl = tile;
                _dragTilePath = path;
                _tilePressed = true;
                Native.GetCursorPos(out _pressPx);
            };
            tile.PreviewMouseMove += delegate(object s, MouseEventArgs e)
            {
                if (!_tilePressed || _dragTileEl != tile || e.LeftButton != MouseButtonState.Pressed) return;
                POINT curPx;
                if (!Native.GetCursorPos(out curPx)) return;
                double dx = curPx.X - _pressPx.X;
                double dy = curPx.Y - _pressPx.Y;
                if (dx * dx + dy * dy >= 144.0)
                {
                    _tilePressed = false;
                    if (!File.Exists(_dragTilePath) && !Directory.Exists(_dragTilePath))
                    {
                        if (Notice != null) Notice("该暂存原文件当前不存在，无法拖出", "warn");
                        return;
                    }
                    _draggingOut = true;
                    _collapseDelayTimer.Stop();
                    try
                    {
                        DataObject data = new DataObject(DataFormats.FileDrop, new string[] { _dragTilePath });
                        DragDrop.DoDragDrop(tile, data, DragDropEffects.Copy | DragDropEffects.Link);
                    }
                    catch (Exception ex)
                    {
                        Log.Write("island: drag out failed: " + ex.Message);
                    }
                    finally
                    {
                        _draggingOut = false;
                        ScheduleCollapseCheck();
                    }
                }
            };
            tile.PreviewMouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                if (_visualMode != IslandVisualMode.Expanded) return;
                if (_tilePressed && _dragTileEl == tile)
                {
                    ClearTilePressState();
                    if (File.Exists(path) || Directory.Exists(path))
                    {
                        Native.OpenPath(path);
                    }
                    else if (Notice != null)
                    {
                        Notice("原文件已不存在或已移动：" + ShelfTheme.ShortLabel(path), "warn");
                    }
                    e.Handled = true;
                }
            };

            ContextMenu menu = new ContextMenu();
            menu.Opened += delegate { _menuOpen = true; _collapseDelayTimer.Stop(); };
            menu.Closed += delegate { _menuOpen = false; ScheduleCollapseCheck(); };

            MenuItem openMi = new MenuItem { Header = "打开" };
            openMi.Click += delegate { Native.OpenPath(path); };
            menu.Items.Add(openMi);

            MenuItem revealMi = new MenuItem { Header = "在资源管理器中定位" };
            revealMi.Click += delegate { Native.RevealInExplorer(path); };
            menu.Items.Add(revealMi);

            menu.Items.Add(new Separator());

            MenuItem removeMi = new MenuItem { Header = "移出中转搁板（不删原文件）" };
            removeMi.Click += delegate { if (RemoveStashRequested != null) RemoveStashRequested(path); };
            menu.Items.Add(removeMi);

            tile.ContextMenu = menu;
            return tile;
        }

        private void HookDragAllHandlers()
        {
            _dragAllPill.PreviewMouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                _dragAllPressed = true;
                Native.GetCursorPos(out _pressPx);
                e.Handled = true;
            };
            _dragAllPill.PreviewMouseMove += delegate(object s, MouseEventArgs e)
            {
                if (!_dragAllPressed || e.LeftButton != MouseButtonState.Pressed) return;
                POINT curPx;
                if (!Native.GetCursorPos(out curPx)) return;
                double dx = curPx.X - _pressPx.X;
                double dy = curPx.Y - _pressPx.Y;
                if (dx * dx + dy * dy >= 144.0)
                {
                    _dragAllPressed = false;
                    string[] existing = DynamicIslandStore.FilterExistingPaths(_stash);
                    if (existing.Length == 0)
                    {
                        if (Notice != null) Notice("中转搁板暂无可拖出的有效文件", "warn");
                        return;
                    }
                    _draggingOut = true;
                    _collapseDelayTimer.Stop();
                    try
                    {
                        DataObject data = new DataObject(DataFormats.FileDrop, existing);
                        DragDrop.DoDragDrop(_dragAllPill, data, DragDropEffects.Copy | DragDropEffects.Link);
                    }
                    catch (Exception ex)
                    {
                        Log.Write("island: drag all out failed: " + ex.Message);
                    }
                    finally
                    {
                        _draggingOut = false;
                        ScheduleCollapseCheck();
                    }
                }
            };
            _dragAllPill.PreviewMouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e)
            {
                if (_dragAllPressed)
                {
                    _dragAllPressed = false;
                    if (Notice != null) Notice("请按住「拖出全部」并拖动到目标软件或文件夹", "info");
                    e.Handled = true;
                }
            };
        }

        private static bool IsDescendantOf(DependencyObject node, DependencyObject ancestor)
        {
            while (node != null)
            {
                if (node == ancestor) return true;
                node = VisualTreeHelper.GetParent(node);
            }
            return false;
        }

        private static ControlTemplate CreateRoundedButtonTemplate(double radius)
        {
            ControlTemplate tpl = new ControlTemplate(typeof(Button));
            FrameworkElementFactory bd = new FrameworkElementFactory(typeof(Border));
            bd.SetValue(Border.CornerRadiusProperty, new CornerRadius(radius));
            bd.SetBinding(Border.BackgroundProperty, new System.Windows.Data.Binding("Background") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });
            bd.SetBinding(Border.BorderBrushProperty, new System.Windows.Data.Binding("BorderBrush") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });
            bd.SetBinding(Border.BorderThicknessProperty, new System.Windows.Data.Binding("BorderThickness") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });
            bd.SetBinding(Border.PaddingProperty, new System.Windows.Data.Binding("Padding") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });

            FrameworkElementFactory cp = new FrameworkElementFactory(typeof(ContentPresenter));
            cp.SetValue(HorizontalAlignmentProperty, HorizontalAlignment.Center);
            cp.SetValue(VerticalAlignmentProperty, VerticalAlignment.Center);
            bd.AppendChild(cp);

            tpl.VisualTree = bd;
            return tpl;
        }

        private Button MakeTransportButton(string text, string tooltip, bool isCenter, Action onClick)
        {
            Button btn = new Button();
            btn.Content = text;
            btn.ToolTip = tooltip;
            btn.FontSize = isCenter ? 12 : 11;
            btn.Width = isCenter ? 32 : 30;
            btn.Height = 26;
            btn.Foreground = Brushes.White;
            btn.BorderThickness = new Thickness(isCenter ? 1 : 0);
            btn.BorderBrush = isCenter ? new SolidColorBrush(Color.FromArgb(96, 255, 255, 255)) : Brushes.Transparent;
            btn.Background = isCenter
                ? new SolidColorBrush(Color.FromArgb(95, 190, 212, 236))
                : Brushes.Transparent;
            btn.Cursor = Cursors.Hand;
            btn.Template = CreateRoundedButtonTemplate(isCenter ? 8 : 11);
            btn.Click += delegate(object s, RoutedEventArgs e)
            {
                e.Handled = true;
                if (onClick != null) onClick();
            };
            return btn;
        }

        private Button MakeSquareButton(string text, string tooltip, Action onClick)
        {
            Button btn = new Button();
            btn.Content = text;
            btn.ToolTip = tooltip;
            btn.FontSize = 11.5;
            btn.Width = 30;
            btn.Height = 30;
            btn.Foreground = Brushes.White;
            btn.BorderThickness = new Thickness(1);
            btn.Cursor = Cursors.Hand;
            btn.Template = CreateRoundedButtonTemplate(8);
            StyleChipButton(btn, false);
            btn.Click += delegate(object s, RoutedEventArgs e)
            {
                e.Handled = true;
                if (onClick != null) onClick();
            };
            return btn;
        }

        private Button MakeChipButton(string text, string tooltip, Action onClick)
        {
            Button btn = new Button();
            btn.Content = text;
            btn.ToolTip = tooltip;
            btn.FontSize = 11.5;
            btn.Padding = new Thickness(8, 3, 8, 3);
            btn.Margin = new Thickness(0, 0, 4, 0);
            btn.Foreground = Brushes.White;
            btn.BorderThickness = new Thickness(1);
            btn.Cursor = Cursors.Hand;
            btn.Template = CreateRoundedButtonTemplate(8);
            StyleChipButton(btn, false);
            btn.Click += delegate(object s, RoutedEventArgs e)
            {
                e.Handled = true;
                if (onClick != null) onClick();
            };
            return btn;
        }

        private void StyleChipButton(Button btn, bool active)
        {
            if (btn == null) return;
            btn.Background = active
                ? new SolidColorBrush(Color.FromArgb(128, _accent.R, _accent.G, _accent.B))
                : new SolidColorBrush(Color.FromArgb(88, 32, 38, 52));
            btn.BorderBrush = active
                ? ShelfTheme.CreateNeonBorderBrush(_accent, 0.96)
                : new SolidColorBrush(Color.FromArgb(72, 255, 255, 255));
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
