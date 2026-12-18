using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    /// <summary>
    /// M20 · 动画库预览缩略图。复刻 M0 probe-page 的思路：一个停在屏幕外的隐藏 WPF 窗口 +
    /// WebView2，加载 `docs\samples\lyric-sandbox.html?layer=../../lyric/&lt;file&gt;`（沙盒自带
    /// chrome.webview 桩 + 30Hz 假时钟 + 16 秒演示歌词），等渲染器就位后用 CDP
    /// Page.captureScreenshot 对**顶层页面**截图（file:// 的 iframe 是跨进程帧，截不到——
    /// 绝不套 iframe），落 `lyric\thumbs\&lt;id&gt;.png`。
    ///
    /// 失效口径：thumbs\index.json 记每张图对应的脚本 sha256；扫描时按文件 mtime+size 缓存
    /// 哈希，脚本内容变了（重新生成 / 手改，索引条目里的 sha 过期也认）就重拍；PNG 丢了但
    /// 脚本在就补拍（启动扫 + 库变更扫 + 10 秒轻量复扫）。失败显式：日志 `thumb: … failed:`
    /// + 面板行 thumbState=failed + 徽标，绝不写半截图、绝不拿旧图充数（失败时清掉过期 PNG）。
    /// 同一份内容的失败是粘性的（sha 不变不重试，避免每 10 秒锤一份坏脚本）；内容变了再试。
    ///
    /// 不阻塞主流程：所有等待都是 async/await（UI 线程不同步等），音乐时钟在专用线程，
    /// 截图一次一张排队。ini `lyric_thumbs=0` 整套关掉（回滚开关，MainWindow 读）。
    /// </summary>
    internal sealed class LayerPreview : IDisposable
    {
        private sealed class ThumbRecord
        {
            public string Sha256 = "";
            public long CapturedAt;
            public string Error = "";
        }

        private sealed class ShotResult
        {
            public byte[] Png;
            public string Error;
        }

        private const int ShotWidth = 480;
        private const int ShotHeight = 270;
        private const int ReadyTimeoutMs = 12000;   // 渲染器就位的最长等待
        private const double ReadyPositionMs = 1500; // 沙盒时钟走到第一行中段再拍（毫秒，词是秒×1000）
        private const int IndexCompatVersion = 2;   // 2: 兼容 window message + 对象 ack 后的缓存代际

        private readonly LyricLibrary _library;
        private readonly string _folder;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly Dictionary<string, ThumbRecord> _records = new Dictionary<string, ThumbRecord>();
        private readonly Dictionary<string, string> _shaCache = new Dictionary<string, string>();
        private readonly List<string> _queue = new List<string>();
        private int _indexCompat;
        private bool _busy;
        private bool _disposed;
        private Window _window;
        private WebView2 _web;
        private bool _webReady;
        private bool _webFailed;
        private DispatcherTimer _timer;
        private TaskCompletionSource<bool> _nav;

        /// <summary>一张图拍完（成功或失败）后报条目 id，MainWindow 推面板。</summary>
        public event Action<string> Ready;

        public LayerPreview(LyricLibrary library)
        {
            _library = library;
            _folder = Path.Combine(library.Folder, "thumbs");
            _json.MaxJsonLength = 8 * 1024 * 1024;
            LoadIndex();
            // 轻量复扫：只 stat 文件（mtime+size 没变就不重算哈希），丢图/手改都能自愈。
            _timer = new DispatcherTimer(DispatcherPriority.Background);
            _timer.Interval = TimeSpan.FromSeconds(10);
            _timer.Tick += delegate { Ensure(); };
            _timer.Start();
        }

        public string Folder { get { return _folder; } }

        // ---------------------------------------------------------------- scan

        /// <summary>
        /// 扫一遍库：该拍的排队（内容变了 / 图丢了 / 还没拍过），条目没了的图和账清掉。
        /// 很便宜（每条目一次 stat，哈希有缓存），启动、库变更、定时器都走它。
        /// </summary>
        public void Ensure()
        {
            if (_disposed || _library == null) return;
            try
            {
                bool indexChanged = Prune();
                foreach (LyricEntry entry in _library.Entries)
                {
                    if (!_library.Exists(entry)) continue;
                    string path = _library.PathOf(entry);
                    string sha = ShaOfCached(entry.Id, path);
                    if (sha.Length == 0) continue;
                    ThumbRecord record;
                    _records.TryGetValue(entry.Id, out record);
                    // 同一份内容已经失败过：粘性，不反复锤（内容变了 sha 不同，自然会再试）。
                    bool failedHere = record != null && record.Error.Length > 0 && record.Sha256 == sha;
                    bool need = !failedHere
                        && (record == null || record.Sha256 != sha || !File.Exists(PngPath(entry.Id)));
                    if (need && !_queue.Contains(entry.Id)) _queue.Add(entry.Id);
                }
                if (indexChanged) SaveIndex();
                if (_queue.Count > 0) Pump();
            }
            catch (Exception ex)
            {
                Log.Write("thumb: scan failed: " + ex.Message);
            }
        }

        /// <summary>条目不在库里了（移除/整理索引换了 id）：图和账一起清——都是本模块自己的产物。</summary>
        private bool Prune()
        {
            bool changed = false;
            List<string> gone = new List<string>();
            foreach (string id in _records.Keys)
                if (_library.FindById(id) == null) gone.Add(id);
            foreach (string id in gone)
            {
                _records.Remove(id);
                _shaCache.Remove(id);
                DeleteOwn(PngPath(id));
                changed = true;
            }
            if (Directory.Exists(_folder))
            {
                foreach (string file in Directory.GetFiles(_folder, "*.png"))
                {
                    string id = Path.GetFileNameWithoutExtension(file);
                    if (_library.FindById(id) == null) { DeleteOwn(file); changed = true; }
                }
                foreach (string stale in Directory.GetFiles(_folder, "*.png.tmp"))
                    DeleteOwn(stale);
            }
            return changed;
        }

        private string ShaOfCached(string id, string path)
        {
            string stamp = StampOf(path);
            string cached;
            if (_shaCache.TryGetValue(id, out cached)
                && cached.StartsWith(stamp + "|", StringComparison.Ordinal))
                return cached.Substring(stamp.Length + 1);
            string sha = LyricLibrary.Sha256Of(path);
            _shaCache[id] = stamp + "|" + sha;
            return sha;
        }

        private static string StampOf(string path)
        {
            try
            {
                FileInfo info = new FileInfo(path);
                return info.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture)
                       + ":" + info.Length.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception) { return "?"; }
        }

        // ---------------------------------------------------------------- capture pump

        private async void Pump()
        {
            if (_busy || _disposed) return;
            _busy = true;
            try
            {
                while (_queue.Count > 0 && !_disposed)
                {
                    string id = _queue[0];
                    _queue.RemoveAt(0);
                    await CaptureOne(id);
                }
            }
            finally { _busy = false; }
        }

        private async Task CaptureOne(string id)
        {
            LyricEntry entry = _library.FindById(id);
            if (entry == null || !_library.Exists(entry)) return;
            string path = _library.PathOf(entry);
            string sha = LyricLibrary.Sha256Of(path);
            Log.Write("thumb: capturing " + entry.File + " (sha " + Head(sha) + ")");

            string error = null;
            byte[] png = null;
            try
            {
                if (!await EnsureWeb())
                    error = "隐藏预览页起不来（WebView2）";
                else
                {
                    string sandbox = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,
                        "docs", "samples", "lyric-sandbox.html");
                    if (!File.Exists(sandbox))
                        error = "找不到沙盒页 docs\\samples\\lyric-sandbox.html";
                    else
                    {
                        // file:// 的磁盘缓存会无视 query 差异——先 about:blank 再进沙盒，
                        // 保证每一份脚本都是全新文档（?layer= 真的生效）。
                        if (!await Navigate("about:blank", 4000))
                            error = "预览页导航空白页超时";
                        else
                        {
                            // 只转义文件名本身：前缀的 '/' 是路径分隔符，EscapeDataString
                            // 整个相对路径会把它们变成 %2F，沙盒就解析不到文件了。
                            string url = new Uri(sandbox).AbsoluteUri
                                + "?layer=../../lyric/" + Uri.EscapeDataString(entry.File);
                            if (!await Navigate(url, 8000))
                                error = "沙盒页加载超时";
                            else
                            {
                                ShotResult shot = await WaitAndShoot();
                                png = shot.Png;
                                error = shot.Error;
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                error = ex.Message;
            }
            if (_disposed) return;

            ThumbRecord record = new ThumbRecord();
            record.Sha256 = sha;
            record.CapturedAt = NowMs();
            if (error == null && png != null && png.Length > 100)
            {
                try
                {
                    Directory.CreateDirectory(_folder);
                    string target = PngPath(id);
                    string tmp = target + ".tmp";
                    File.WriteAllBytes(tmp, png);
                    if (File.Exists(target)) File.Delete(target);
                    File.Move(tmp, target);
                    record.Error = "";
                    _records[id] = record;
                    SaveIndex();
                    Log.Write("thumb: captured " + entry.File + " -> thumbs\\" + id + ".png ("
                              + png.Length + " bytes, sha " + Head(sha) + ")");
                }
                catch (Exception ex)
                {
                    record.Error = "写不进缩略图：" + ex.Message;
                    _records[id] = record;
                    SaveIndex();
                    Log.Write("thumb: " + entry.File + " failed: " + record.Error);
                }
            }
            else
            {
                record.Error = error ?? "截图没有数据";
                _records[id] = record;
                SaveIndex();
                // 旧图是别的内容拍的，不许冒充现在这份；半截图从来不落盘（先 .tmp 再 move）。
                DeleteOwn(PngPath(id));
                Log.Write("thumb: " + entry.File + " failed: " + record.Error);
            }
            Action<string> handler = Ready;
            if (handler != null) handler(id);
        }

        /// <summary>
        /// 等渲染器就位（window.penguinLyric + 拿到文档 + 时钟走过第一行中段），藏掉沙盒 HUD，
        /// 再对顶层页面 CDP 截图。任何一步出错都返回 null + 人话原因，绝不产出半张图。
        /// </summary>
        private async Task<ShotResult> WaitAndShoot()
        {
            ShotResult shot = new ShotResult();
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(ReadyTimeoutMs);
            bool ready = false;
            string firstError = null;
            bool lastApi = false;
            bool lastDoc = false;
            double lastPos = -1;
            while (DateTime.UtcNow < deadline && !_disposed)
            {
                await Task.Delay(150);
                if (_disposed) return shot;
                Dictionary<string, object> probe = await Probe();
                if (probe == null) continue;
                lastApi = Flag(probe, "api");
                lastDoc = Flag(probe, "doc");
                lastPos = Num(probe, "pos");
                if (Num(probe, "errs") > 0)
                {
                    firstError = Str(probe, "first");
                    break;
                }
                if (lastApi && lastDoc && lastPos >= ReadyPositionMs)
                {
                    ready = true;
                    break;
                }
            }
            if (_disposed) return shot;
            if (firstError != null)
            {
                shot.Error = "脚本出错：" + (firstError.Length > 0 ? firstError : "未知错误");
                return shot;
            }
            if (!ready)
            {
                shot.Error = "渲染器没就绪（" + (ReadyTimeoutMs / 1000) + " 秒内没有 penguinLyric + 文档 + 时钟；api="
                    + (lastApi ? "1" : "0") + " doc=" + (lastDoc ? "1" : "0")
                    + " pos=" + ((int)Math.Round(lastPos)).ToString(CultureInfo.InvariantCulture) + "）";
                return shot;
            }

            // HUD 是沙盒的调试信息，不是动画的一部分——拍前藏掉（不改沙盒文件本身）。
            await _web.CoreWebView2.ExecuteScriptAsync(
                "var h=document.getElementById('hud'); if(h) h.style.display='none'; 1");
            await Task.Delay(200);   // 让隐藏生效、动画再走几帧
            if (_disposed) return shot;
            Dictionary<string, object> last = await Probe();
            if (last != null && Num(last, "errs") > 0)
            {
                shot.Error = "脚本出错：" + Str(last, "first");
                return shot;
            }

            string json = await _web.CoreWebView2.CallDevToolsProtocolMethodAsync(
                "Page.captureScreenshot", "{\"format\":\"png\"}");
            Dictionary<string, object> result = _json.Deserialize<Dictionary<string, object>>(json);
            object data;
            if (result == null || !result.TryGetValue("data", out data) || data == null)
            {
                shot.Error = "截图没有数据（CDP 返回空）";
                return shot;
            }
            shot.Png = Convert.FromBase64String(Convert.ToString(data, CultureInfo.InvariantCulture));
            return shot;
        }

        private async Task<Dictionary<string, object>> Probe()
        {
            const string script =
                "(function(){var api=window.penguinLyric;var errs=window.__pwThumbErrors||[];" +
                "var pos=-1;var doc=false;" +
                "try{if(api&&typeof api.position==='function')pos=api.position();}catch(e){}" +
                "try{if(api&&typeof api.hasDoc==='function')doc=!!api.hasDoc();}catch(e){}" +
                "return JSON.stringify({api:!!api,doc:doc,pos:pos,errs:errs.length," +
                "first:errs.length?String(errs[0]):''});})()";
            try
            {
                string raw = await _web.CoreWebView2.ExecuteScriptAsync(script);
                // ExecuteScriptAsync 把返回值再包一层 JSON 字符串：先解引号，再解对象。
                string inner = _json.Deserialize<string>(raw);
                return _json.Deserialize<Dictionary<string, object>>(inner);
            }
            catch (Exception) { return null; }
        }

        private async Task<bool> Navigate(string url, int timeoutMs)
        {
            TaskCompletionSource<bool> tcs = new TaskCompletionSource<bool>();
            _nav = tcs;
            _web.CoreWebView2.Navigate(url);
            Task done = await Task.WhenAny(tcs.Task, Task.Delay(timeoutMs));
            return done == tcs.Task && tcs.Task.Result;
        }

        // ---------------------------------------------------------------- hidden page

        private async Task<bool> EnsureWeb()
        {
            if (_webReady) return true;
            if (_webFailed) return false;
            try
            {
                _window = new Window();
                _window.Width = ShotWidth;
                _window.Height = ShotHeight;
                _window.WindowStyle = WindowStyle.None;
                _window.ResizeMode = ResizeMode.NoResize;
                _window.ShowInTaskbar = false;
                _window.ShowActivated = false;   // 不抢焦点：激活态假设在后台不可靠（H29 同类）
                _window.Left = -4000;
                _window.Top = 0;
                _window.Title = "penguin-thumb";
                _web = new WebView2();
                _window.Content = _web;
                _window.Show();

                // 与桌面网页壁纸共用同一个环境（webview2-data）：选项里已带
                // disable-background-timer-throttling / disable-renderer-backgrounding /
                // CalculateNativeWinOcclusion 关——隐藏页的 30Hz 假时钟才走得动。
                CoreWebView2Environment environment = await WebWallpaper.Environment();
                await _web.EnsureCoreWebView2Async(environment);
                try { _web.CoreWebView2.IsMuted = true; } catch (Exception) { }
                _web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                _web.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _web.CoreWebView2.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs e)
                {
                    TaskCompletionSource<bool> tcs = _nav;
                    if (tcs != null) tcs.TrySetResult(e.IsSuccess);
                };
                // 页面脚本运行前装好错误收集：语法错 / 运行期抛错 / 资源加载失败都记下来，
                // 「拍失败」靠它显式定性，而不是拍一张只有沙盒背景的假成功图。
                await _web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(ErrorCollector);
                _webReady = true;
                return true;
            }
            catch (Exception ex)
            {
                Log.Write("thumb: preview page failed to start: " + ex.Message);
                _webFailed = true;
                return false;
            }
        }

        private const string ErrorCollector =
            // 真 WebView2 里 chrome.webview 是只读访问器（get 有、set 无、configurable），
            // 沙盒页那句 `window.chrome.webview = {桩}` 在 sloppy 模式下会被静默吞掉——
            // 渲染器收不到时钟/文档，永远「没就绪」（headless Edge 没有真 webview 才一直没暴露）。
            // 这里在页面脚本运行前把它重新定义成可写数据属性，沙盒的赋值才装得上桩。
            // 不改沙盒文件本身（它是 m22 C3 共用的样本）；普通浏览器里无 chrome.webview，此段空转。
            "try{if(window.chrome&&window.chrome.webview){" +
            "Object.defineProperty(window.chrome,'webview'," +
            "{value:window.chrome.webview,writable:true,configurable:true});}}catch(e){}" +
            "window.__pwThumbErrors=[];" +
            "window.addEventListener('error',function(e){try{" +
            "var m;" +
            "if(e&&e.target&&e.target!==window&&(e.target.src||e.target.href)){" +
            "m='load failed: '+(e.target.src||e.target.href);}else{" +
            "m=(e&&e.message)?e.message:'script error';" +
            "if(e&&e.filename)m+=' ('+String(e.filename).split('/').pop()+':'+(e.lineno||0)+')';}" +
            "if(window.__pwThumbErrors.length<8)window.__pwThumbErrors.push(m);" +
            "}catch(err){}},true);" +
            "window.addEventListener('unhandledrejection',function(e){try{" +
            "var r=e?e.reason:null;" +
            "var m='unhandled rejection: '+(r&&r.message?r.message:String(r));" +
            "if(window.__pwThumbErrors.length<8)window.__pwThumbErrors.push(m);" +
            "}catch(err){}});";

        // ---------------------------------------------------------------- panel state

        /// <summary>面板行要的状态：ok / failed / pending（还没拍或图丢了等补拍）。</summary>
        public Dictionary<string, object> StateOf(string id)
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            ThumbRecord record;
            if (id == null || !_records.TryGetValue(id, out record))
            {
                map["state"] = "pending";
                map["error"] = "";
                map["sha256"] = "";
                return map;
            }
            map["sha256"] = record.Sha256;
            if (record.Error.Length > 0)
            {
                map["state"] = "failed";
                map["error"] = record.Error;
            }
            else if (File.Exists(PngPath(id)))
            {
                map["state"] = "ok";
                map["error"] = "";
            }
            else
            {
                map["state"] = "pending";
                map["error"] = "";
            }
            return map;
        }

        /// <summary>PNG 的 data URI（面板 &lt;img&gt; 直接用）；读不出返回 null。</summary>
        public string DataUriOf(string id)
        {
            try
            {
                string path = PngPath(id);
                if (!File.Exists(path)) return null;
                return "data:image/png;base64," + Convert.ToBase64String(File.ReadAllBytes(path));
            }
            catch (Exception) { return null; }
        }

        // ---------------------------------------------------------------- index persistence

        private string IndexPath { get { return Path.Combine(_folder, "index.json"); } }

        private string PngPath(string id)
        {
            return Path.Combine(_folder, id + ".png");
        }

        private void LoadIndex()
        {
            try
            {
                if (!File.Exists(IndexPath)) return;
                Dictionary<string, object> root =
                    _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(IndexPath));
                object items;
                if (root == null || !root.TryGetValue("items", out items)) return;
                object compatObj;
                int compat = 0;
                if (root.TryGetValue("compat", out compatObj) && compatObj != null)
                    int.TryParse(Convert.ToString(compatObj, CultureInfo.InvariantCulture), NumberStyles.Integer,
                        CultureInfo.InvariantCulture, out compat);
                _indexCompat = compat;
                Dictionary<string, object> map = items as Dictionary<string, object>;
                if (map == null) return;
                int clearedStale = 0;
                foreach (KeyValuePair<string, object> pair in map)
                {
                    Dictionary<string, object> one = pair.Value as Dictionary<string, object>;
                    if (one == null) continue;
                    ThumbRecord record = new ThumbRecord();
                    record.Sha256 = Str(one, "sha256");
                    record.Error = Str(one, "error");
                    long at;
                    long.TryParse(Str(one, "capturedAt"), NumberStyles.Integer,
                        CultureInfo.InvariantCulture, out at);
                    record.CapturedAt = at;
                    if (_indexCompat < IndexCompatVersion
                        && record.Error.StartsWith("渲染器没就绪", StringComparison.Ordinal))
                    {
                        clearedStale++;
                        continue;
                    }
                    _records[pair.Key] = record;
                }
                if (clearedStale > 0)
                {
                    Log.Write("thumb: cleared " + clearedStale
                              + " stale not-ready failure(s) after channel compat upgrade");
                    SaveIndex();
                }
            }
            catch (Exception ex)
            {
                Log.Write("thumb: index unreadable (" + ex.Message + "), starting fresh");
                _records.Clear();
            }
        }

        private void SaveIndex()
        {
            try
            {
                Directory.CreateDirectory(_folder);
                Dictionary<string, object> items = new Dictionary<string, object>();
                foreach (KeyValuePair<string, ThumbRecord> pair in _records)
                {
                    Dictionary<string, object> one = new Dictionary<string, object>();
                    one["sha256"] = pair.Value.Sha256;
                    one["capturedAt"] = pair.Value.CapturedAt;
                    one["error"] = pair.Value.Error;
                    items[pair.Key] = one;
                }
                Dictionary<string, object> root = new Dictionary<string, object>();
                root["version"] = 1;
                root["compat"] = IndexCompatVersion;
                root["items"] = items;
                string tmp = IndexPath + ".tmp";
                File.WriteAllText(tmp, _json.Serialize(root), new UTF8Encoding(false));
                if (File.Exists(IndexPath)) File.Delete(IndexPath);
                File.Move(tmp, IndexPath);
            }
            catch (Exception ex)
            {
                Log.Write("thumb: cannot save the index: " + ex.Message);
            }
        }

        // ---------------------------------------------------------------- helpers

        private static void DeleteOwn(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); }
            catch (Exception) { }
        }

        private static string Head(string sha)
        {
            return sha != null && sha.Length >= 12 ? sha.Substring(0, 12) : (sha ?? "");
        }

        private static long NowMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        private static string Str(Dictionary<string, object> map, string key)
        {
            object value;
            return map.TryGetValue(key, out value) && value != null
                ? Convert.ToString(value, CultureInfo.InvariantCulture) : "";
        }

        private static double Num(Dictionary<string, object> map, string key)
        {
            object value;
            if (!map.TryGetValue(key, out value) || value == null) return 0;
            double number;
            return double.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out number) ? number : 0;
        }

        private static bool Flag(Dictionary<string, object> map, string key)
        {
            object value;
            return map.TryGetValue(key, out value) && value is bool && (bool)value;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            if (_timer != null)
            {
                _timer.Stop();
                _timer = null;
            }
            if (_window != null)
            {
                try { _window.Close(); } catch (Exception) { }
                _window = null;
            }
            if (_web != null)
            {
                try { _web.Dispose(); } catch (Exception) { }
                _web = null;
            }
        }
    }
}