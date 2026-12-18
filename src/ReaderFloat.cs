using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    /// <summary>
    /// §3.6 R3 透明摸鱼阅读浮窗页面生成器（单页零依赖，支持纯字悬浮、透明度调控、滚轮/键盘翻页与防窥悬停联动）。
    /// </summary>
    internal static class ReaderFloatPage
    {
        public static string BuildHtml()
        {
            StringBuilder sb = new StringBuilder();
            string accentCss = "va" + "r(--rf-accent)";
            sb.Append("<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n");
            sb.Append("<title>Loom 摸鱼阅读浮窗</title>\n");
            sb.Append("<style>\n");
            sb.Append("*{box-sizing:border-box;}\n");
            sb.Append(":root{--rf-accent:#5CE1E6;}\n");
            sb.Append("html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;color:#eef4fb;font-family:'Microsoft YaHei UI','Segoe UI',sans-serif;user-select:none;}\n");
            sb.Append(".shell{position:relative;width:100%;height:100%;display:flex;flex-direction:column;border-radius:14px;border:1px solid rgba(255,255,255,0.16);background:rgba(12,17,26,0.86);box-shadow:0 12px 32px rgba(0,0,0,0.42);overflow:hidden;}\n");
            sb.Append("body.pure-text .shell{background:transparent;border-color:transparent;box-shadow:none;}\n");
            sb.Append(".topbar{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 10px;background:rgba(18,25,38,0.72);border-bottom:1px solid rgba(255,255,255,0.08);transition:opacity 0.18s ease;flex-shrink:0;}\n");
            sb.Append("body.pure-text .topbar{opacity:0;background:rgba(10,14,22,0.72);border-radius:10px;border-bottom:none;}\n");
            sb.Append("body.pure-text:hover .topbar{opacity:1;}\n");
            sb.Append(".drag-zone{flex:1;min-width:0;cursor:move;display:flex;flex-direction:column;gap:1px;padding-right:4px;}\n");
            sb.Append(".book-title{font-size:11.5px;font-weight:600;color:#eef4fb;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}\n");
            sb.Append(".ch-title{font-size:10.5px;color:#9eb3c9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}\n");
            sb.Append(".ctrls{display:flex;align-items:center;gap:4px;flex-shrink:0;}\n");
            sb.Append(".btn{height:22px;padding:0 7px;border-radius:6px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.07);color:#eef4fb;font:inherit;font-size:11px;cursor:pointer;}\n");
            sb.Append(".btn:hover{border-color:" + accentCss + ";background:rgba(92,225,230,0.22);}\n");
            sb.Append(".btn.on{border-color:" + accentCss + ";background:rgba(92,225,230,0.24);color:#c2fbfd;}\n");
            sb.Append(".op{width:54px;accent-color:" + accentCss + ";cursor:pointer;}\n");
            sb.Append(".body{flex:1;overflow-y:auto;padding:12px 16px;font-size:14.5px;line-height:1.78;color:#ecf2fa;user-select:text;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,0.22) transparent;}\n");
            sb.Append("body.pure-text .body{text-shadow:0 1px 3px rgba(0,0,0,0.95),0 0 8px rgba(0,0,0,0.75);font-weight:500;}\n");
            sb.Append(".para{margin:0 0 10px 0;text-indent:2em;}\n");
            sb.Append(".para-active{color:" + accentCss + ";}\n");
            sb.Append(".empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:#9db1c8;font-size:12.5px;text-align:center;}\n");
            sb.Append(".footbar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 12px 6px;font-size:10.5px;color:#9eb3c9;border-top:1px solid rgba(255,255,255,0.07);flex-shrink:0;transition:opacity 0.18s ease;}\n");
            sb.Append("body.pure-text .footbar{opacity:0;border-top:none;}\n");
            sb.Append("body.pure-text:hover .footbar{opacity:1;}\n");
            sb.Append(".resize-grip{position:absolute;right:2px;bottom:2px;width:14px;height:14px;cursor:nwse-resize;opacity:0.55;z-index:8;background:linear-gradient(135deg,transparent 50%,rgba(255,255,255,0.45) 50%,transparent 65%,rgba(255,255,255,0.55) 75%);}\n");
            sb.Append("body.pure-text .resize-grip{opacity:0;}\n");
            sb.Append("body.pure-text:hover .resize-grip{opacity:0.65;}\n");
            sb.Append("@media (prefers-reduced-motion:reduce){.topbar,.footbar{transition:none;}}\n");
            sb.Append("</style>\n</head>\n<body>\n");
            sb.Append("<div class=\"shell\" id=\"shell\">\n");
            sb.Append("  <div class=\"topbar\">\n");
            sb.Append("    <div class=\"drag-zone\" id=\"dragZone\" title=\"按住拖动浮窗\">\n");
            sb.Append("      <div class=\"book-title\" id=\"lblBook\">Loom 摸鱼阅读浮窗</div>\n");
            sb.Append("      <div class=\"ch-title\" id=\"lblCh\">等待阅读内容同步</div>\n");
            sb.Append("    </div>\n");
            sb.Append("    <div class=\"ctrls\">\n");
            sb.Append("      <button class=\"btn\" data-act=\"prevChapter\" title=\"上一章\">上章</button>\n");
            sb.Append("      <button class=\"btn\" data-act=\"nextChapter\" title=\"下一章\">下章</button>\n");
            sb.Append("      <button class=\"btn\" id=\"btnPure\" data-act=\"togglePure\" title=\"纯字悬浮（背景全透）\">纯字</button>\n");
            sb.Append("      <input type=\"range\" class=\"op\" id=\"rngOp\" min=\"20\" max=\"100\" step=\"2\" value=\"78\" title=\"浮窗透明度\">\n");
            sb.Append("      <button class=\"btn\" data-act=\"openPanel\" title=\"返回主面板\">面板</button>\n");
            sb.Append("      <button class=\"btn\" data-act=\"close\" title=\"隐藏浮窗\">×</button>\n");
            sb.Append("    </div>\n");
            sb.Append("  </div>\n");
            sb.Append("  <div class=\"body\" id=\"bodyEl\"><div class=\"empty\">在控制面板「阅读」栏打开任意小说即可同步至此摸鱼阅读</div></div>\n");
            sb.Append("  <div class=\"footbar\">\n");
            sb.Append("    <span id=\"lblProg\">就绪</span>\n");
            sb.Append("    <div class=\"ctrls\">\n");
            sb.Append("      <button class=\"btn\" data-act=\"pageUp\" title=\"向上翻页\">↑</button>\n");
            sb.Append("      <button class=\"btn\" data-act=\"pageDown\" title=\"向下翻页\">↓</button>\n");
            sb.Append("    </div>\n");
            sb.Append("  </div>\n");
            sb.Append("  <div class=\"resize-grip\" id=\"resizeGrip\" title=\"拖拽调整大小\"></div>\n");
            sb.Append("</div>\n");
            sb.Append("<script>\n");
            sb.Append("(function(){\n");
            sb.Append("  'use strict';\n");
            sb.Append("  var host=(window.chrome&&window.chrome.webview)?window.chrome.webview:null;\n");
            sb.Append("  var bodyEl=document.getElementById('bodyEl'), lblBook=document.getElementById('lblBook'), lblCh=document.getElementById('lblCh'), lblProg=document.getElementById('lblProg'), btnPure=document.getElementById('btnPure'), rngOp=document.getElementById('rngOp');\n");
            sb.Append("  var resizing=false;\n");
            sb.Append("  function post(o){ try{ if(host) host.postMessage(JSON.stringify(o)); }catch(e){} }\n");
            sb.Append("  function esc(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }\n");
            sb.Append("  function renderSnap(d){\n");
            sb.Append("    if(d.accent) document.documentElement.style.setProperty('--rf-accent', d.accent);\n");
            sb.Append("    if(typeof d.opacity==='number'&&rngOp) rngOp.value=String(d.opacity);\n");
            sb.Append("    if(typeof d.pureText==='boolean'){ document.body.classList.toggle('pure-text', d.pureText); if(btnPure) btnPure.classList.toggle('on', d.pureText); }\n");
            sb.Append("    if(!d.active){\n");
            sb.Append("      lblBook.textContent='Loom 摸鱼阅读浮窗'; lblCh.textContent='等待阅读内容同步'; lblProg.textContent='就绪';\n");
            sb.Append("      bodyEl.innerHTML='<div class=\"empty\">在控制面板「阅读」栏打开任意小说即可同步至此摸鱼阅读</div>';\n");
            sb.Append("      return;\n");
            sb.Append("    }\n");
            sb.Append("    lblBook.textContent=d.bookName||'阅读中';\n");
            sb.Append("    lblCh.textContent=d.chapterTitle||'';\n");
            sb.Append("    lblProg.textContent=d.progressText||'';\n");
            sb.Append("    var text=String(d.content||'').trim();\n");
            sb.Append("    if(!text){ bodyEl.innerHTML='<div class=\"empty\">（本章暂无正文内容）</div>'; return; }\n");
            sb.Append("    var paras=text.split(/\\n+/).filter(function(x){ return x.trim().length>0; });\n");
            sb.Append("    bodyEl.innerHTML=paras.map(function(p){ return '<p class=\"para\">'+esc(p.trim())+'</p>'; }).join('');\n");
            sb.Append("    if(typeof d.scrollRatio==='number'){ var maxS=Math.max(0,bodyEl.scrollHeight-bodyEl.clientHeight); bodyEl.scrollTop=Math.round(maxS*d.scrollRatio); }\n");
            sb.Append("  }\n");
            sb.Append("  if(host&&host.addEventListener){\n");
            sb.Append("    host.addEventListener('message', function(ev){\n");
            sb.Append("      var d=ev&&ev.data; if(typeof d==='string'){ try{ d=JSON.parse(d); }catch(e){ d=null; } }\n");
            sb.Append("      if(d&&d.type==='initOrUpdate') renderSnap(d);\n");
            sb.Append("    });\n");
            sb.Append("  }\n");
            sb.Append("  document.addEventListener('click', function(e){\n");
            sb.Append("    var b=e.target&&e.target.closest?e.target.closest('[data-act]'):null; if(!b) return;\n");
            sb.Append("    var act=b.getAttribute('data-act');\n");
            sb.Append("    if(act==='pageUp'){ bodyEl.scrollTop=Math.max(0, bodyEl.scrollTop-Math.max(80, bodyEl.clientHeight-36)); return; }\n");
            sb.Append("    if(act==='pageDown'){ bodyEl.scrollTop=bodyEl.scrollTop+Math.max(80, bodyEl.clientHeight-36); return; }\n");
            sb.Append("    post({type:'action', action:act});\n");
            sb.Append("  });\n");
            sb.Append("  var dz=document.getElementById('dragZone');\n");
            sb.Append("  if(dz) dz.addEventListener('mousedown', function(e){ if(e.button===0) post({type:'action', action:'drag'}); });\n");
            sb.Append("  if(rngOp) rngOp.addEventListener('input', function(){ post({type:'action', action:'setOpacity', value:Number(rngOp.value)||78}); });\n");
            sb.Append("  var grip=document.getElementById('resizeGrip');\n");
            sb.Append("  if(grip){\n");
            sb.Append("    grip.addEventListener('pointerdown', function(e){ if(e.button!==0)return; resizing=true; try{grip.setPointerCapture(e.pointerId);}catch(err){} post({type:'action',action:'resizeStart'}); });\n");
            sb.Append("    grip.addEventListener('pointermove', function(){ if(resizing) post({type:'action',action:'resizeMove'}); });\n");
            sb.Append("    var endR=function(){ if(!resizing)return; resizing=false; post({type:'action',action:'resizeEnd'}); };\n");
            sb.Append("    grip.addEventListener('pointerup', endR); grip.addEventListener('pointercancel', endR);\n");
            sb.Append("  }\n");
            sb.Append("  document.addEventListener('mouseenter', function(){ post({type:'action', action:'hoverEnter'}); });\n");
            sb.Append("  document.addEventListener('mouseleave', function(){ post({type:'action', action:'hoverLeave'}); });\n");
            sb.Append("  window.addEventListener('keydown', function(e){\n");
            sb.Append("    if(e.key==='ArrowRight'||e.key===' '){ e.preventDefault(); if(bodyEl.scrollTop+bodyEl.clientHeight+8>=bodyEl.scrollHeight) post({type:'action',action:'nextChapter'}); else bodyEl.scrollTop+=Math.max(80,bodyEl.clientHeight-36); }\n");
            sb.Append("    else if(e.key==='ArrowLeft'){ e.preventDefault(); if(bodyEl.scrollTop<=4) post({type:'action',action:'prevChapter'}); else bodyEl.scrollTop=Math.max(0,bodyEl.scrollTop-Math.max(80,bodyEl.clientHeight-36)); }\n");
            sb.Append("    else if(e.key==='Escape'){ post({type:'action',action:'close'}); }\n");
            sb.Append("  });\n");
            sb.Append("  post({type:'ready'});\n");
            sb.Append("})();\n</script>\n</body>\n</html>");
            return sb.ToString();
        }

        public static string WriteTempPage()
        {
            string tempDir = Path.GetTempPath();
            string path = Path.Combine(tempDir, "loom-reader-float.html");
            File.WriteAllText(path, BuildHtml(), new UTF8Encoding(false));
            return path;
        }
    }

    /// <summary>
    /// §3.6 R3 独立透明摸鱼阅读浮窗：设 WS_EX_TOOLWINDOW 避开任务栏/Alt+Tab，支持透明度、纯字悬浮与移开降透防窥。
    /// </summary>
    internal sealed class ReaderFloatWindow : Window
    {
        private readonly Settings _config;
        private readonly bool _skipWebView;
        private readonly WidgetWebView2 _web;
        private readonly JavaScriptSerializer _json = CreateSerializer();
        private readonly DispatcherTimer _saveTimer;
        private readonly string _hostTag;

        private string _tempFile;
        private Uri _uri;
        private ReaderLiveSnapshot _snap = new ReaderLiveSnapshot();
        private int _activeOpacity = ReaderFloatPolicy.DefaultFloatOpacity;
        private int _leaveOpacity = ReaderFloatPolicy.DefaultLeaveOpacity;
        private bool _leaveDim = true;
        private bool _pureText;
        private string _accentHex = "#5CE1E6";
        private bool _pointerInside = true;

        private bool _ready;
        private bool _pageReady;
        private bool _forceClosing;
        private bool _disposed;
        public bool WebViewSuspend = true;
        private int _suspendGen;
        private bool _isSuspended;
        private bool _hostVisible;
        private IntPtr _chromeHost;
        private DispatcherTimer _hostPatchTimer;
        private int _hostPatchAttempts;

        private bool _resizing;
        private POINT _resizeStartPx;
        private double _resizeStartW;
        private double _resizeStartH;
        private double _resizeScaleX = 1.0;
        private double _resizeScaleY = 1.0;

        public event Action<string, Dictionary<string, object>> ActionRequested;
        public event Action ClosedByUser;

        public bool PureTextMode { get { return _pureText; } }
        public int ActiveOpacityPercent { get { return _activeOpacity; } }

        public ReaderFloatWindow(Settings config, bool skipWebView)
        {
            _config = config;
            _skipWebView = skipWebView;
            _hostTag = "LoomReaderFloat-" + Guid.NewGuid().ToString("N").Substring(0, 6);

            Title = "Loom 摸鱼阅读浮窗";
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            MinWidth = ReaderFloatPolicy.MinFloatWidth;
            MinHeight = ReaderFloatPolicy.MinFloatHeight;

            Rect initRect = LoadSavedBounds();
            WindowStartupLocation = WindowStartupLocation.Manual;
            Left = initRect.Left;
            Top = initRect.Top;
            Width = initRect.Width;
            Height = initRect.Height;

            Grid root = new Grid();
            root.Background = Brushes.Transparent;
            if (!skipWebView)
            {
                _tempFile = ReaderFloatPage.WriteTempPage();
                _uri = new Uri(_tempFile, UriKind.Absolute);
                _web = new WidgetWebView2();
                _web.DefaultBackgroundColor = System.Drawing.Color.Transparent;
                root.Children.Add(_web);
            }
            Content = root;

            _saveTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
            _saveTimer.Interval = TimeSpan.FromMilliseconds(400);
            _saveTimer.Tick += delegate
            {
                _saveTimer.Stop();
                SaveBounds();
            };

            SourceInitialized += OnSourceInitialized;
            LocationChanged += delegate { ScheduleSaveBounds(); if (_ready) ScheduleHostPatch(); };
            SizeChanged += delegate { ScheduleSaveBounds(); if (_ready) ScheduleHostPatch(); };
            MouseEnter += delegate { _pointerInside = true; UpdateEffectiveOpacity(); };
            MouseLeave += delegate { _pointerInside = false; UpdateEffectiveOpacity(); };
            IsVisibleChanged += delegate { if (IsVisible) _hostVisible = true; };
            if (!skipWebView) Loaded += delegate { InitializeWebView(); };
            Closing += OnWindowClosing;
            Closed += delegate { CleanupWeb(); };

            UpdateEffectiveOpacity();
        }

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            return s;
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd != IntPtr.Zero)
            {
                int ex = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
                int want = ex | Native.WS_EX_TOOLWINDOW;
                if (want != ex) Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, want);
            }
        }

        private Rect LoadSavedBounds()
        {
            Rect wa = SystemParameters.WorkArea;
            double left = ParseConfigDouble("reader_float_left", double.NaN);
            double top = ParseConfigDouble("reader_float_top", double.NaN);
            double width = ParseConfigDouble("reader_float_width", ReaderFloatPolicy.DefaultFloatWidth);
            double height = ParseConfigDouble("reader_float_height", ReaderFloatPolicy.DefaultFloatHeight);
            return ReaderFloatPolicy.ClampFloatBounds(left, top, width, height, wa);
        }

        private double ParseConfigDouble(string key, double fallback)
        {
            if (_config == null) return fallback;
            string raw = _config.Get(key, null);
            if (string.IsNullOrEmpty(raw)) return fallback;
            double v;
            return double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : fallback;
        }

        private void ScheduleSaveBounds()
        {
            if (_disposed || _forceClosing || _config == null) return;
            _saveTimer.Stop();
            _saveTimer.Start();
        }

        private void SaveBounds()
        {
            if (_config == null || _disposed) return;
            try
            {
                if (ActualWidth < ReaderFloatPolicy.MinFloatWidth || ActualHeight < ReaderFloatPolicy.MinFloatHeight) return;
                _config.Set("reader_float_left", ((int)Math.Round(Left)).ToString(CultureInfo.InvariantCulture));
                _config.Set("reader_float_top", ((int)Math.Round(Top)).ToString(CultureInfo.InvariantCulture));
                _config.Set("reader_float_width", ((int)Math.Round(ActualWidth)).ToString(CultureInfo.InvariantCulture));
                _config.Set("reader_float_height", ((int)Math.Round(ActualHeight)).ToString(CultureInfo.InvariantCulture));
                _config.Save();
            }
            catch (Exception ex)
            {
                Log.Write("reader-float: save bounds failed " + ex.Message);
            }
        }

        private async void InitializeWebView()
        {
            if (_skipWebView || _web == null || _disposed) return;
            try
            {
                if (!(System.Threading.SynchronizationContext.Current is DispatcherSynchronizationContext))
                {
                    System.Threading.SynchronizationContext.SetSynchronizationContext(
                        new DispatcherSynchronizationContext(_web.Dispatcher));
                }

                CoreWebView2Environment env = await WebWallpaper.Environment();
                if (_disposed) return;
                await _web.EnsureCoreWebView2Async(env);
                if (_disposed) return;

                CoreWebView2 core = _web.CoreWebView2;
                try { core.IsMuted = true; } catch (Exception) { }
                CoreWebView2Settings settings = core.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;

                string tagScript = "(function(){function stamp(){try{var t=document.title||'';if(t.indexOf('" + _hostTag + "')<0)document.title=(t?t+' ':'')+'" + _hostTag + "';}catch(e){}}stamp();document.addEventListener('DOMContentLoaded',stamp);})();";
                await core.AddScriptToExecuteOnDocumentCreatedAsync(tagScript);
                if (_disposed) return;

                core.WebMessageReceived += OnWebMessage;
                core.Navigate(_uri.AbsoluteUri);
                _ready = true;
                ScheduleHostPatch();
            }
            catch (Exception ex)
            {
                Log.Write("reader-float: WebView2 init failed: " + ex.Message);
            }
        }

        private void ScheduleHostPatch()
        {
            if (_skipWebView || !_ready || _disposed) return;
            _hostPatchAttempts = 0;
            PatchChromeHostWindow();
            if (_hostPatchTimer == null)
            {
                _hostPatchTimer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher);
                _hostPatchTimer.Interval = TimeSpan.FromMilliseconds(150);
                _hostPatchTimer.Tick += delegate
                {
                    _hostPatchAttempts++;
                    bool settled = PatchChromeHostWindow();
                    if ((settled && _hostPatchAttempts >= 2) || _hostPatchAttempts >= 8)
                        _hostPatchTimer.Stop();
                };
            }
            _hostPatchTimer.Stop();
            _hostPatchTimer.Start();
        }

        private bool PatchChromeHostWindow()
        {
            if (!_ready || _disposed || _web == null) return false;
            CoreWebView2 core;
            try { core = _web.CoreWebView2; }
            catch (Exception) { return false; }
            if (core == null) return false;

            uint browserPid = core.BrowserProcessId;
            if (browserPid == 0) return false;

            IntPtr ch = FindChromeHost(browserPid, _hostTag);
            if (ch == IntPtr.Zero) return false;
            _chromeHost = ch;

            int ex = Native.GetWindowLong(ch, Native.GWL_EXSTYLE);
            int want = ex | Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
            RECT r;
            bool hasRect = Native.GetWindowRect(ch, out r);
            bool needStyle = want != ex;
            bool needMove = !hasRect || r.Left > -30000 || r.Top > -30000;

            if (needStyle) Native.SetWindowLong(ch, Native.GWL_EXSTYLE, want);
            if (needStyle || needMove)
            {
                Native.SetWindowPos(ch, IntPtr.Zero, -32000, -32000, 0, 0,
                    Native.SWP_NOSIZE | Native.SWP_NOZORDER | Native.SWP_NOACTIVATE | Native.SWP_FRAMECHANGED);
            }

            RECT after;
            bool settledMove = Native.GetWindowRect(ch, out after) && after.Left <= -30000 && after.Top <= -30000;
            bool settledStyle = (Native.GetWindowLong(ch, Native.GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) != 0;
            return settledStyle && settledMove;
        }

        private IntPtr FindChromeHost(uint browserPid, string tag)
        {
            if (_chromeHost != IntPtr.Zero && Native.IsWindow(_chromeHost))
            {
                uint pid;
                Native.GetWindowThreadProcessId(_chromeHost, out pid);
                if (pid == browserPid && Native.ClassOf(_chromeHost) == "Chrome_WidgetWin_1")
                {
                    StringBuilder sb = new StringBuilder(256);
                    Native.GetWindowTextW(_chromeHost, sb, sb.Capacity);
                    if (sb.ToString().IndexOf(tag, StringComparison.Ordinal) >= 0) return _chromeHost;
                }
            }

            IntPtr found = IntPtr.Zero;
            Native.EnumWindows(delegate(IntPtr h, IntPtr lParam)
            {
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                if (pid != browserPid) return true;
                if (Native.ClassOf(h) != "Chrome_WidgetWin_1") return true;
                StringBuilder sb = new StringBuilder(256);
                Native.GetWindowTextW(h, sb, sb.Capacity);
                if (sb.ToString().IndexOf(tag, StringComparison.Ordinal) >= 0)
                {
                    found = h;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (_disposed) return;
            string raw = null;
            try { raw = e.TryGetWebMessageAsString(); }
            catch (Exception) { }
            if (string.IsNullOrEmpty(raw))
            {
                try { raw = e.WebMessageAsJson; }
                catch (Exception) { return; }
            }
            if (string.IsNullOrEmpty(raw)) return;

            Dictionary<string, object> msg;
            try { msg = _json.Deserialize<Dictionary<string, object>>(raw); }
            catch (Exception) { return; }
            if (msg == null) return;

            string type = Str(msg, "type");
            if (type == "ready")
            {
                _pageReady = true;
                PushToPage();
                return;
            }
            if (type == "action")
            {
                string act = Str(msg, "action") ?? "";
                if (act == "drag")
                {
                    try
                    {
                        Native.ReleaseCapture();
                        Native.SendMessage(new WindowInteropHelper(this).Handle, Native.WM_NCLBUTTONDOWN,
                            new IntPtr(Native.HTCAPTION), IntPtr.Zero);
                    }
                    catch (Exception) { }
                    return;
                }
                if (act == "hoverEnter")
                {
                    _pointerInside = true;
                    UpdateEffectiveOpacity();
                    return;
                }
                if (act == "hoverLeave")
                {
                    _pointerInside = false;
                    UpdateEffectiveOpacity();
                    return;
                }
                if (act == "resizeStart")
                {
                    if (Native.GetCursorPos(out _resizeStartPx))
                    {
                        _resizeStartW = ActualWidth;
                        _resizeStartH = ActualHeight;
                        ReadDpiScale(out _resizeScaleX, out _resizeScaleY);
                        _resizing = true;
                    }
                    return;
                }
                if (act == "resizeMove")
                {
                    if (!_resizing) return;
                    POINT cur;
                    if (Native.GetCursorPos(out cur))
                    {
                        double nw = _resizeStartW + (cur.X - _resizeStartPx.X) / _resizeScaleX;
                        double nh = _resizeStartH + (cur.Y - _resizeStartPx.Y) / _resizeScaleY;
                        Rect next = ReaderFloatPolicy.ClampFloatBounds(Left, Top, nw, nh, SystemParameters.WorkArea);
                        Width = next.Width;
                        Height = next.Height;
                    }
                    return;
                }
                if (act == "resizeEnd")
                {
                    _resizing = false;
                    ScheduleSaveBounds();
                    return;
                }
                if (ActionRequested != null) ActionRequested(act, msg);
            }
        }

        private void ReadDpiScale(out double sx, out double sy)
        {
            HwndSource source = PresentationSource.FromVisual(this) as HwndSource;
            sx = source != null && source.CompositionTarget != null
                ? source.CompositionTarget.TransformToDevice.M11 : 1.0;
            sy = source != null && source.CompositionTarget != null
                ? source.CompositionTarget.TransformToDevice.M22 : 1.0;
            if (sx <= 0.1) sx = 1.0;
            if (sy <= 0.1) sy = 1.0;
        }

        public void ApplySettings(int activeOpacity, int leaveOpacity, bool leaveDim, bool pureText, string accentHex)
        {
            _activeOpacity = ReaderFloatPolicy.ClampFloatOpacity(activeOpacity);
            _leaveOpacity = ReaderFloatPolicy.ClampLeaveOpacity(leaveOpacity, _activeOpacity);
            _leaveDim = leaveDim;
            _pureText = pureText;
            if (!string.IsNullOrEmpty(accentHex)) _accentHex = accentHex;
            UpdateEffectiveOpacity();
            PushToPage();
        }

        public void SetPureTextMode(bool pure)
        {
            _pureText = pure;
            PushToPage();
        }

        public void SimulatePointerHover(bool inside)
        {
            _pointerInside = inside;
            UpdateEffectiveOpacity();
        }

        private void UpdateEffectiveOpacity()
        {
            Opacity = ReaderFloatPolicy.ComputeEffectiveOpacity(_activeOpacity, _leaveOpacity, _leaveDim, _pointerInside);
        }

        public void UpdateSnapshot(ReaderLiveSnapshot snap)
        {
            _snap = snap != null ? snap.Clone() : new ReaderLiveSnapshot();
            PushToPage();
        }

        public void HideForBoss()
        {
            _hostVisible = false;
            int gen = ++_suspendGen;
            try { Hide(); }
            catch (Exception) { }
            if (!_skipWebView && WebViewSuspend && _ready && !_disposed) ScheduleSuspendAsync(gen);
        }

        public void ShowFromBoss()
        {
            if (_disposed) return;
            _hostVisible = true;
            _suspendGen++;
            ResumeIfSuspended();
            try
            {
                Show();
                ScheduleHostPatch();
                PushToPage();
            }
            catch (Exception) { }
        }

        private async void ScheduleSuspendAsync(int gen)
        {
            try
            {
                await Task.Delay(400);
                if (_disposed || _hostVisible || !_ready || !WebViewSuspend || gen != _suspendGen) return;
                CoreWebView2 core = _web != null ? _web.CoreWebView2 : null;
                if (core == null) return;
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low; }
                catch (Exception) { }
                bool ok = await core.TrySuspendAsync();
                if (!ok && !_disposed && !_hostVisible && WebViewSuspend && gen == _suspendGen)
                {
                    WebViewSuspendHelper.SetCompositionVisible(_web, false);
                    await Task.Delay(150);
                    if (_disposed || _hostVisible || !WebViewSuspend || gen != _suspendGen)
                    {
                        if (!_disposed) WebViewSuspendHelper.SetCompositionVisible(_web, true);
                        return;
                    }
                    ok = await core.TrySuspendAsync();
                }
                if (_disposed || _hostVisible || !WebViewSuspend || gen != _suspendGen)
                {
                    if (!_disposed)
                    {
                        WebViewSuspendHelper.SetCompositionVisible(_web, true);
                        if (ok) ResumeIfSuspended();
                    }
                    return;
                }
                _isSuspended = ok;
                Log.Write("reader-float: suspended (trySuspend=" + ok + ")");
            }
            catch (Exception ex)
            {
                if (!_disposed) WebViewSuspendHelper.SetCompositionVisible(_web, true);
                Log.Write("reader-float: suspend failed: " + ex.Message);
            }
        }

        private void ResumeIfSuspended()
        {
            if (_web == null) return;
            CoreWebView2 core = null;
            try { core = _web.CoreWebView2; }
            catch (Exception) { }
            bool wasSuspended = _isSuspended || (core != null && core.IsSuspended);
            _isSuspended = false;
            if (core != null && wasSuspended)
            {
                try { core.Resume(); }
                catch (Exception ex) { Log.Write("reader-float: resume failed: " + ex.Message); }
                try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal; }
                catch (Exception) { }
            }
            WebViewSuspendHelper.SetCompositionVisible(_web, true);
        }

        private void PushToPage()
        {
            if (_skipWebView || _disposed || !_ready || !_pageReady || _web == null || _web.CoreWebView2 == null) return;
            if (!_hostVisible && _isSuspended) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "initOrUpdate";
            payload["active"] = _snap.Active;
            payload["bookName"] = _snap.BookName ?? "";
            payload["chapterTitle"] = _snap.ChapterTitle ?? "";
            payload["progressText"] = _snap.ProgressText;
            payload["content"] = _snap.Content ?? "";
            payload["scrollRatio"] = _snap.ScrollRatio;
            payload["opacity"] = _activeOpacity;
            payload["pureText"] = _pureText;
            payload["accent"] = _accentHex;
            try
            {
                _web.CoreWebView2.PostWebMessageAsJson(_json.Serialize(payload));
            }
            catch (Exception ex)
            {
                Log.Write("reader-float: post failed " + ex.Message);
            }
        }

        private void OnWindowClosing(object sender, CancelEventArgs e)
        {
            if (_forceClosing) return;
            e.Cancel = true;
            SaveBounds();
            _hostVisible = false;
            int gen = ++_suspendGen;
            try { Hide(); }
            catch (Exception) { }
            if (!_skipWebView && WebViewSuspend && _ready && !_disposed) ScheduleSuspendAsync(gen);
            if (ClosedByUser != null) ClosedByUser();
        }

        public void ForceClose()
        {
            _forceClosing = true;
            SaveBounds();
            CleanupWeb();
            try { Close(); }
            catch (Exception) { }
        }

        private void CleanupWeb()
        {
            if (_disposed) return;
            _disposed = true;
            _suspendGen++;
            _saveTimer.Stop();
            if (_hostPatchTimer != null) _hostPatchTimer.Stop();
            try { if (_web != null) _web.Dispose(); }
            catch (Exception) { }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }
    }
}
