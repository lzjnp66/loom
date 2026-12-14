using System;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>Tray presence: the wallpaper keeps running when the panel is closed.</summary>
    internal sealed class TrayIcon : IDisposable
    {
        private readonly WF.NotifyIcon _icon;
        private readonly MainWindow _window;
        private readonly WF.ToolStripMenuItem _toggle = new WF.ToolStripMenuItem("播放 / 暂停");
        private readonly WF.ToolStripMenuItem _previous = new WF.ToolStripMenuItem("上一首");
        private readonly WF.ToolStripMenuItem _next = new WF.ToolStripMenuItem("下一首");
        private readonly WF.ToolStripMenuItem _now = new WF.ToolStripMenuItem("还没有在放");
        private readonly WF.ToolStripMenuItem _pause;
        private readonly WF.ToolStripMenuItem _lyricTop = new WF.ToolStripMenuItem("歌词置顶");
        private readonly WF.ToolStripMenuItem _desktopIcons = new WF.ToolStripMenuItem("隐藏桌面图标");
        private readonly WF.ToolStripSeparator _videoSep = new WF.ToolStripSeparator();
        private readonly WF.ToolStripMenuItem _videoNow = new WF.ToolStripMenuItem("影视未在投放");
        private readonly WF.ToolStripMenuItem _videoToggle = new WF.ToolStripMenuItem("暂停影视");
        private readonly WF.ToolStripMenuItem _videoNext = new WF.ToolStripMenuItem("下一集");
        private readonly WF.ToolStripMenuItem _videoDanmaku = new WF.ToolStripMenuItem("弹幕：开");
        private readonly WF.ToolStripMenuItem _videoExit = new WF.ToolStripMenuItem("退出投放恢复壁纸");

        public TrayIcon(Engine engine, MainWindow window, Action quit)
        {
            _icon = new WF.NotifyIcon();
            _window = window;
            _icon.Icon = Icons.App;
            _icon.Text = "Loom · 织境";

            WF.ContextMenuStrip menu = new WF.ContextMenuStrip();
            WF.ToolStripMenuItem panel = new WF.ToolStripMenuItem("打开控制面板");
            panel.Click += delegate { window.Raise(); };
            menu.Items.Add(panel);

            menu.Items.Add(new WF.ToolStripSeparator());

            // Music first: it is what most people touch the tray for.
            _now.Enabled = false;
            menu.Items.Add(_now);

            _toggle.Click += delegate { window.ToggleMusic("tray"); };
            menu.Items.Add(_toggle);

            _previous.Click += delegate { window.PreviousTrack("tray"); };
            menu.Items.Add(_previous);

            _next.Click += delegate { window.NextTrack("tray"); };
            menu.Items.Add(_next);

            _videoSep.Visible = false;
            menu.Items.Add(_videoSep);

            _videoNow.Enabled = false;
            _videoNow.Visible = false;
            menu.Items.Add(_videoNow);

            _videoToggle.Visible = false;
            _videoToggle.Click += delegate { window.ToggleVideoPlayback("tray"); };
            menu.Items.Add(_videoToggle);

            _videoNext.Visible = false;
            _videoNext.Click += delegate { window.NextVideoEpisode("tray"); };
            menu.Items.Add(_videoNext);

            _videoDanmaku.Visible = false;
            _videoDanmaku.Click += delegate { window.ToggleVideoDanmaku("tray"); };
            menu.Items.Add(_videoDanmaku);

            _videoExit.Visible = false;
            _videoExit.Click += delegate { window.ExitVideoDetachedMode("tray"); };
            menu.Items.Add(_videoExit);

            menu.Items.Add(new WF.ToolStripSeparator());

            _pause = new WF.ToolStripMenuItem("暂停渲染");
            _pause.Click += delegate { engine.SetPaused(!engine.UserPaused); };
            menu.Items.Add(_pause);

            WF.ToolStripMenuItem next = new WF.ToolStripMenuItem("下一张");
            next.Click += delegate { engine.Next(); };
            menu.Items.Add(next);

            _lyricTop.CheckOnClick = true;
            _lyricTop.Click += delegate { window.ToggleLyricTopmost("tray"); };
            menu.Items.Add(_lyricTop);

            _desktopIcons.Click += delegate { window.ToggleDesktopIcons("tray"); };
            menu.Items.Add(_desktopIcons);

            menu.Items.Add(new WF.ToolStripSeparator());

            WF.ToolStripMenuItem folder = new WF.ToolStripMenuItem("打开壁纸文件夹");
            folder.Click += delegate { Native.OpenPath(Library.DefaultFolder()); };
            menu.Items.Add(folder);

            WF.ToolStripMenuItem exit = new WF.ToolStripMenuItem("退出");
            exit.Click += delegate { quit(); };
            menu.Items.Add(exit);

            _icon.ContextMenuStrip = menu;
            _icon.DoubleClick += delegate { window.Raise(); };
            _icon.MouseClick += delegate(object sender, WF.MouseEventArgs args)
            {
                if (args.Button == WF.MouseButtons.Left) window.Raise();
            };
            _icon.Visible = true;

            // While a menu is open Windows stops posting paint, so every label is refreshed just
            // before it is shown - that is the one moment it has to be right.
            menu.Opening += delegate { Refresh(); };

            window.MusicStateChanged += Refresh;
            window.VideoStateChanged += Refresh;
            engine.StatusChanged += delegate
            {
                string state = engine.Attached ? engine.RenderState : "未挂载";
                string text = "Loom · 织境 · " + state;
                _icon.Text = text.Length > 63 ? text.Substring(0, 63) : text;
                _pause.Text = engine.UserPaused ? "继续渲染" : "暂停渲染";
                _lyricTop.Checked = engine.LyricTopmost;
                _desktopIcons.Text = window.DesktopIconsVisible ? "隐藏桌面图标" : "显示桌面图标";
            };
            Refresh();

            Log.Write("tray: menu ready (打开控制面板 / 音乐 4 项 / 渲染 4 项 / 文件夹 / 退出)");
        }

        /// <summary>Labels follow the player: now playing, play-or-pause, and the queue arrows.</summary>
        private void Refresh()
        {
            _desktopIcons.Text = _window.DesktopIconsVisible ? "隐藏桌面图标" : "显示桌面图标";
            string title = _window.MusicTitle;
            string label = title == null ? "还没有在放" : title;
            if (label.Length > 48) label = label.Substring(0, 47) + "…";
            if (_now.Text != label)
            {
                _now.Text = label;
                Log.Write("tray: now " + label);
            }
            string toggleText = _window.MusicPlaying ? "暂停" : "播放";
            if (_toggle.Text != toggleText)
            {
                _toggle.Text = toggleText;
                Log.Write("tray: button " + toggleText);
            }
            _previous.Enabled = title != null;
            _next.Enabled = title != null;

            bool vidActive = _window.VideoDetachedActive;
            _videoSep.Visible = vidActive;
            _videoNow.Visible = vidActive;
            _videoToggle.Visible = vidActive;
            _videoNext.Visible = vidActive;
            _videoDanmaku.Visible = vidActive;
            _videoExit.Visible = vidActive;
            if (vidActive)
            {
                string vidLabel = _window.VideoIslandTitle ?? "影视播放中";
                if (vidLabel.Length > 48) vidLabel = vidLabel.Substring(0, 47) + "…";
                _videoNow.Text = vidLabel;
                _videoToggle.Text = _window.VideoDetachedPaused ? "继续播放影视" : "暂停影视";
                _videoDanmaku.Text = _window.VideoDetachedDanmakuOn ? "弹幕：开（点击关闭）" : "弹幕：关（点击开启）";
                _videoExit.Text = _window.VideoCastActive ? "退出投放恢复壁纸" : "关闭置顶小窗";
            }
        }

        public void ShowBalloon(string text, bool warn)
        {
            if (string.IsNullOrEmpty(text)) return;
            try
            {
                string body = text.Length > 220 ? text.Substring(0, 219) + "…" : text;
                _icon.ShowBalloonTip(3500, "Loom · 织境", body, warn ? WF.ToolTipIcon.Warning : WF.ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                Log.Write("tray: balloon failed: " + ex.Message);
            }
        }

        public void Dispose()
        {
            try
            {
                _icon.Visible = false;
                _icon.Dispose();
            }
            catch (Exception) { }
        }
    }
}
