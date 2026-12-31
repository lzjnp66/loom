using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace PenguinWall
{
    /// <summary>
    /// The Node sidecar: music sources, the stream proxy and lyric parsing all live in a separate
    /// process, so a provider that hangs or a parser that throws cannot take the desktop down.
    /// This class only supervises it - spawn node with a fresh token, wait for the connection
    /// file, poll /v1/health once a second, restart with backoff, and shut down the pid it started.
    ///
    /// All of it runs on its own thread: the checks block on HTTP, and the UI thread is busy
    /// drawing the wallpaper.
    /// </summary>
    internal sealed class CoreSidecar : IDisposable
    {
        private const int MaxBackoffSeconds = 30;
        private const int HealthTimeoutMs = 900;
        /// <summary>How long node may take to start listening before it counts as a failed start.</summary>
        private const int StartTimeoutSeconds = 8;
        /// <summary>How long an LX script may take to announce its sources before we give up.</summary>
        private const int LxReadySeconds = 20;
        /// <summary>The sidecar itself gives an ask 25 s; this has to outlast that.</summary>
        private const int LxTimeoutMs = 32000;
        /// <summary>M31: grace on top of the sidecar's own llm_timeout (clamped 5..600 s,
        /// default 300 s) times the worst-case attempt count, so the kernel never hangs up
        /// before the sidecar's answer or its own timeout error arrives. M29 step 3
        /// (HANDOFF 4.5 item 14): the attempt count matters - an M24 quality retry is a
        /// second full request, and the old "one timeout + grace" window cut it off.</summary>
        private const int AnimationGraceMs = 60000;

        private readonly Settings _config;
        private readonly Thread _thread;
        private readonly JavaScriptSerializer _json = CreateJson();
        private readonly object _startLock = new object();
        private readonly ManualResetEvent _readySignal = new ManualResetEvent(false);

        private volatile bool _stopping;
        private volatile bool _startInvoked;
        private volatile string _status = "off";
        private volatile bool _restartWanted;
        private Process _process;
        private string _node;
        private string _ffmpeg;
        private string _audioTool;
        private string _doh;
        private string _script;
        private string _token;
        private string _lastProbeError = "";
        private int _port;
        private int _pid;
        private int _restarts;
        private bool _healthy;
        private DateTime _spawnedAt = DateTime.MinValue;
        private DateTime _healthyAt = DateTime.MinValue;

        /// <summary>Lazy-start hook invoked right before spawning the sidecar thread (e.g. start ReaderWebViewBridge).</summary>
        public Action BeforeStart;

        /// <summary>M22: the kernel's --no-audio, passed straight through to the sidecar so
        /// both halves agree (the sidecar also reads ini audio_reactive itself). Set before Start().</summary>
        public bool NoAudio;

        /// <summary>ini lyric_qs（默认关）：让边车在没有 yrc 逐字时去汽水要一份行内分布。
        /// 默认关是有意的——它会在播放路径上多打两个网络请求，宁可让人主动开。Set before Start().</summary>
        public bool LyricQs;

        /// <summary>ini lyric_manual_io（默认开）：歌词导出、独立手工歌词表与外部导入总开关。</summary>
        public bool LyricManualIo = true;

        /// <summary>ini lyric_kg_krc（默认开）：酷狗歌曲经官方接口直取并解密 KRC 逐字歌词。</summary>
        public bool LyricKgKrc = true;

        /// <summary>ini video_enabled（默认开）：影视引擎总闸，关闭时不挂载影视服务与子进程。</summary>
        public bool VideoEnabled = true;

        /// <summary>ini video_ad_filter（默认开）：m3u8 插播广告切片过滤。</summary>
        public bool VideoAdFilter = true;

        /// <summary>ini video_sniff（默认开）：源标 sniff 时启用隐藏 WebView2 嗅探。</summary>
        public bool VideoSniff = true;

        /// <summary>ini video_ai_assist（默认开）：写源工作台启用 AI 辅助写/修源。</summary>
        public bool VideoAiAssist = true;

        /// <summary>ini video_danmaku_api（默认空）：可选第三方弹幕接口。</summary>
        public string VideoDanmakuApi = "";

        /// <summary>ini reader_enabled（默认开）：阅读引擎总闸，关闭时不挂载阅读服务与建表。</summary>
        public bool ReaderEnabled = true;

        /// <summary>ini reader_cache_chapters（默认 3）：网文自动预缓存后续章节数。</summary>
        public int ReaderCacheChapters = 3;

        /// <summary>ini reader_tts_http（默认空）：可选自定义 HTTP TTS URL 模板。</summary>
        public string ReaderTtsHttp = "";

        /// <summary>ini rhythm_enabled（默认关）：§3.7 音游引擎底座开关。</summary>
        public bool RhythmEnabled;

        /// <summary>§3.6 WebView2 过盾代抓回环桥地址与每次启动随机 Token（仅 reader_enabled=1 时注入边车）。</summary>
        public string WebViewFetchUrl = "";
        public string WebViewFetchToken = "";

        /// <summary>ini core_proxy（默认 system）：system 自动跟随 Windows 系统代理/环境变量，off 禁用，或填 http://127.0.0.1:7890。</summary>
        public string CoreProxy = "system";

        public event Action ReadyChanged;

        public CoreSidecar(Settings config)
        {
            _config = config;
            _thread = new Thread(Supervise);
            _thread.IsBackground = true;
            _thread.Name = "penguin-core";
        }

        public bool Started { get { return _node != null; } }
        public bool LazyStandby { get { return !_startInvoked && !_stopping && _status == "standby"; } }
        public bool Ready { get { return _healthy; } }
        public int Port { get { return _port; } }
        public int Pid { get { return _pid; } }
        public string Token { get { return _token; } }
        public string Status { get { return _status; } }

        /// <summary>Where a caller (the panel, a diagnostics command) should send requests.</summary>
        public string BaseUrl
        {
            get { return _port > 0 ? "http://127.0.0.1:" + _port + "/" : null; }
        }

        /// <summary>
        /// Everything this program writes lives next to the exe - the ini and the log already do.
        /// Nothing goes into %LOCALAPPDATA% any more: the user's rule is "my own folder, not C:".
        /// </summary>
        public static string Folder()
        {
            return System.IO.Path.Combine(Root, "data");
        }

        /// <summary>The folder the exe sits in, with a trailing separator.</summary>
        public static string Root
        {
            get { return AppDomain.CurrentDomain.BaseDirectory; }
        }

        /// <summary>LX source scripts: one *.js per script, edited by hand whenever the user likes.</summary>
        public static string LxFolder
        {
            get { return System.IO.Path.Combine(Root, "lx"); }
        }

        /// <summary>Custom lyric renderers, including the one "用模板做一份" writes.</summary>
        public static string LyricFolder
        {
            get { return System.IO.Path.Combine(Root, "lyric"); }
        }

        /// <summary>User video source JSON files: &lt;exe&gt;\video\sources\*.json.</summary>
        public static string VideoSourcesFolder
        {
            get { return System.IO.Path.Combine(Root, "video", "sources"); }
        }

        /// <summary>User book source JSON files: &lt;exe&gt;\books\sources\*.json.</summary>
        public static string BookSourcesFolder
        {
            get { return System.IO.Path.Combine(Root, "books", "sources"); }
        }

        /// <summary>Scratch pages (the flattened panel, the generated media page); emptied on exit.</summary>
        public static string TempFolder
        {
            get { return System.IO.Path.Combine(Root, "tmp"); }
        }

        /// <summary>Audio conversions ffmpeg keeps, so a second play of the same ogg is instant.</summary>
        public static string AudioCacheFolder
        {
            get { return System.IO.Path.Combine(Folder(), "cache", "audio"); }
        }

        /// <summary>Where older builds kept everything - only read once, to move it out of C:.</summary>
        private static string LegacyFolder
        {
            get
            {
                return System.IO.Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "penguin-wall");
            }
        }

        /// <summary>Written by the sidecar once it listens: port, token, pid. Deleted by both sides.</summary>
        public static string ConnectionFile
        {
            get { return Path.Combine(Folder(), "core.json"); }
        }

        public static string DatabaseFile
        {
            get { return Path.Combine(Folder(), "core.db"); }
        }

        /// <summary>
        /// Kill node and let the supervisor start a fresh one. Needed after the LX scripts change:
        /// the sidecar reads them once at startup, so a restart is the only reload.
        /// </summary>
        public void Restart()
        {
            if (!_startInvoked)
            {
                Log.Write("core: restart skipped (standby; next start picks up changes)");
                return;
            }
            _restartWanted = true;
            Log.Write("core: restart requested");
        }

        /// <summary>What the sidecar loaded: [{name, version, alive, sources:{平台:动作}}]. Same threading rules as ResolveLx.</summary>
        public void LxSources(Action<List<Dictionary<string, object>>, string> done)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                string error = null;
                string body;
                List<Dictionary<string, object>> scripts = null;
                int status = Get("/v1/lx/sources", 5000, out body);
                if (status == 200)
                {
                    Dictionary<string, object> json = Json(body);
                    object raw;
                    if (json != null && json.TryGetValue("scripts", out raw))
                        scripts = ArrayOfObjects(raw);
                    if (scripts == null) error = "边车没有给出音源脚本列表";
                }
                else
                {
                    error = status == 0 ? "边车还没响应（" + _status + "）" : "边车返回 " + status;
                }
                if (done != null)
                {
                    try { done(scripts, error); }
                    catch (Exception ex) { Log.Write("core: lx sources callback failed: " + ex.Message); }
                }
            });
        }

        public void MarkStandby()
        {
            if (!_startInvoked && !_stopping) _status = "standby";
        }

        public void Start()
        {
            EnsureStarted("startup");
        }

        public bool EnsureStarted(string reason)
        {
            if (_stopping) return false;
            lock (_startLock)
            {
                if (_stopping) return false;
                if (_startInvoked) return _node != null && File.Exists(_script);
                _startInvoked = true;
                Action before = BeforeStart;
                if (before != null)
                {
                    try { before(); }
                    catch (Exception ex) { Log.Write("core: before-start hook failed: " + ex.Message); }
                }
                AdoptLegacyFolder();
                _node = FindTool(_config.Get("core_node", null), "node.exe");
                _script = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "core", "index.mjs");
                if (_node == null)
                {
                    _status = "no node";
                    try { _readySignal.Set(); } catch (Exception) { }
                    Log.Write("core: node.exe not found - set core_node=<full path to node.exe> in "
                              + "penguin-wall.ini; music sources, proxy and lyrics stay off");
                    return false;
                }
                if (!File.Exists(_script))
                {
                    _status = "no script";
                    try { _readySignal.Set(); } catch (Exception) { }
                    Log.Write("core: missing " + _script + " (build.cmd copies core\\ next to the exe)");
                    return false;
                }
                _ffmpeg = FindTool(_config.Get("ffmpeg_path", null), "ffmpeg.exe");
                _audioTool = FindTool(_config.Get("audio_tool_path", null), "loom-audio.exe");
                // Optional DNS-over-HTTPS endpoint: the local resolver black-holes some music hosts.
                _doh = _config.Get("dns_doh", null);
                _status = "starting";
                string nodeKind = IsBundledPath(_node) ? " (bundled)" : " (system)";
                Log.Write("core: node=" + _node + nodeKind + " reason=" + (reason ?? "startup")
                          + " script=" + _script + " db=" + DatabaseFile
                          + " audioTool=" + (_audioTool ?? "not found")
                          + " ffmpeg=" + (_ffmpeg ?? "not found") + " doh=" + (_doh ?? "default"));
                _thread.Start();
                return true;
            }
        }

        public bool WaitForReady(int timeoutMs)
        {
            if (_healthy && _port > 0) return true;
            if (_stopping || !_startInvoked || _status == "no node" || _status == "no script" || _status == "off")
                return false;
            try { _readySignal.WaitOne(Math.Max(0, timeoutMs)); }
            catch (Exception) { return false; }
            return _healthy && _port > 0;
        }

        /// <summary>
        /// One-time move out of %LOCALAPPDATA%\penguin-wall (where older builds kept the database,
        /// the audio cache, the source scripts and the lyric renderers). Nothing is ever deleted
        /// until it has been copied somewhere else: the database and the user's own *.js files are
        /// theirs, and a source script can carry a license key.
        /// </summary>
        private static void AdoptLegacyFolder()
        {
            string legacy = LegacyFolder;
            try
            {
                if (!Directory.Exists(legacy)) return;
                Directory.CreateDirectory(Folder());
                int moved = 0;

                foreach (string name in new string[] { "core.db", "core.db-wal", "core.db-shm" })
                    moved += MoveIfNew(Path.Combine(legacy, name), Path.Combine(Folder(), name));

                moved += MoveFolderIfNew(Path.Combine(legacy, "cache"), Path.Combine(Folder(), "cache"), null);

                // Scripts are the user's: loose *.js / *.js.off plus whatever they parked in removed\.
                moved += MoveFolderIfNew(Path.Combine(legacy, "lx"), LxFolder, new string[] { ".cache" });
                moved += MoveFolderIfNew(Path.Combine(legacy, "lyric"), LyricFolder, null);

                // A connection file from a dead process is worthless.
                try { File.Delete(Path.Combine(legacy, "core.json")); } catch (Exception) { }

                if (moved > 0) Log.Write("core: moved " + moved + " item(s) out of " + legacy + " to " + Root);
                RemoveIfEmpty(legacy);
                if (Directory.Exists(legacy)) Log.Write("core: still something in " + legacy
                    + " (in use?) - it is not read any more, you can delete it");
            }
            catch (Exception ex)
            {
                Log.Write("core: could not adopt " + legacy + ": " + ex.Message);
            }
        }

        private static int MoveIfNew(string from, string to)
        {
            try
            {
                if (!File.Exists(from) || File.Exists(to)) return 0;
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                File.Move(from, to);
                return 1;
            }
            catch (Exception ex)
            {
                Log.Write("core: cannot move " + from + ": " + ex.Message);
                return 0;
            }
        }

        private static int MoveFolderIfNew(string from, string to, string[] skip)
        {
            if (!Directory.Exists(from)) return 0;
            int moved = 0;
            try
            {
                Directory.CreateDirectory(to);
                foreach (string path in Directory.GetFiles(from))
                {
                    string name = Path.GetFileName(path);
                    if (skip != null && Array.IndexOf(skip, name) >= 0)
                    {
                        // A node-side cache: regenerated on the next start, nothing to keep.
                        try { File.Delete(path); } catch (Exception) { }
                        continue;
                    }
                    moved += MoveIfNew(path, Path.Combine(to, name));
                }
                foreach (string dir in Directory.GetDirectories(from))
                {
                    string name = Path.GetFileName(dir);
                    if (skip != null && Array.IndexOf(skip, name) >= 0)
                    {
                        try { Directory.Delete(dir, true); } catch (Exception) { }
                        continue;
                    }
                    moved += MoveFolderIfNew(dir, Path.Combine(to, name), null);
                }
            }
            catch (Exception ex)
            {
                Log.Write("core: cannot move " + from + ": " + ex.Message);
            }
            return moved;
        }

        /// <summary>Deletes the old tree only when it is empty all the way down.</summary>
        private static void RemoveIfEmpty(string path)
        {
            try
            {
                if (!Directory.Exists(path)) return;
                foreach (string dir in Directory.GetDirectories(path)) RemoveIfEmpty(dir);
                if (Directory.GetFileSystemEntries(path).Length == 0) Directory.Delete(path);
            }
            catch (Exception) { }
        }

        /// <summary>MediaPlayer needs Range/206 and often a Referer: remote bytes come through here.</summary>
        public string ProxyUrl(string remote)
        {
            return Endpoint("proxy", remote);
        }

        /// <summary>ffmpeg conversion, for containers Media Foundation will not open (Ogg).</summary>
        public string FallbackUrl(string remote)
        {
            return Endpoint("fallback", remote);
        }

        private string Endpoint(string route, string remote)
        {
            if (string.IsNullOrEmpty(remote)) return null;
            if (!_startInvoked && !_stopping && EnsureStarted("proxy")) WaitForReady(4000);
            int port = _port;
            string token = _token;
            if (port <= 0 || string.IsNullOrEmpty(token)) return null;
            return "http://127.0.0.1:" + port + "/" + route
                   + "?token=" + Uri.EscapeDataString(token)
                   + "&u=" + Uri.EscapeDataString(remote);
        }

        /// <summary>
        /// source + id -> a playable address, resolved by whatever LX script the sidecar loaded.
        /// `track` is the row the panel drew (name/singer/album/durationMs): the script's backends
        /// match on those, and 酷狗 needs the id under `hash`, 酷我/QQ under `songmid`. The id is
        /// handed over under all three names - a script reads them in that precedence order, so
        /// whichever one it picks gets the same value.
        /// done(url, error) is called exactly once, off the UI thread.
        /// </summary>
        public void ResolveLx(string source, string id, string quality, Action<string, string> done,
            Dictionary<string, object> track = null)
        {
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id))
            {
                Log.Write("core: lx url needs source:id, got " + (source ?? "?") + ":" + (id ?? "?"));
                if (done != null) done(null, "格式应为 源:ID[:音质]，例如 wy:347230:320k");
                return;
            }
            if (string.IsNullOrEmpty(quality)) quality = "320k";

            string path = BuildLxUrlPath(source, id, quality, track);
            Log.Write("core: lx ask " + source + ":" + id + " quality=" + quality);

            ThreadPool.QueueUserWorkItem(delegate
            {
                string error;
                string url = ResolveLxPathSync(path, out error);
                if (done != null)
                {
                    try { done(url, error); }
                    catch (Exception ex) { Log.Write("core: lx callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>Synchronous variant of ResolveLx for background worker threads (P2 audio download).</summary>
        public string ResolveLxSync(string source, string id, string quality, Dictionary<string, object> track,
            out string error)
        {
            error = null;
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id))
            {
                error = "缺少曲目 source 或 id";
                return null;
            }
            if (string.IsNullOrEmpty(quality)) quality = "320k";
            string path = BuildLxUrlPath(source, id, quality, track);
            Log.Write("core: lx ask sync " + source + ":" + id + " quality=" + quality);
            return ResolveLxPathSync(path, out error);
        }

        private static string BuildLxUrlPath(string source, string id, string quality, Dictionary<string, object> track)
        {
            return "/v1/lx/url?source=" + Uri.EscapeDataString(source)
                 + "&id=" + Uri.EscapeDataString(id)
                 + "&songmid=" + Uri.EscapeDataString(id)
                 + "&hash=" + Uri.EscapeDataString(id)
                 + "&quality=" + Uri.EscapeDataString(quality)
                 + TrackQuery(track);
        }

        private string ResolveLxPathSync(string path, out string error)
        {
            string url = null;
            Dictionary<string, object> json = RequestWithPending(path, out error);
            if (json != null)
            {
                object result;
                if (json.TryGetValue("result", out result) && result != null)
                    url = Convert.ToString(result, CultureInfo.InvariantCulture);
                if (string.IsNullOrEmpty(url)) error = "音源脚本没有给出地址";
            }
            return url;
        }

        private sealed class ResolveCancelToken
        {
            public volatile bool Cancelled;
            public readonly object ReqLock = new object();
            public HttpWebRequest ActiveReq;
        }

        /// <summary>
        /// Unified music resolver (POST /v1/music/resolve) with real-time HttpWebRequest.Abort()
        /// cancellation and cold-start WaitForReady race protection.
        /// </summary>
        public void ResolveMusic(Dictionary<string, object> payload, out Action cancel,
            Action<Dictionary<string, object>, string> done)
        {
            ResolveCancelToken tokenState = new ResolveCancelToken();
            string bodyJson = CreateJson().Serialize(payload ?? new Dictionary<string, object>());

            cancel = delegate
            {
                tokenState.Cancelled = true;
                HttpWebRequest reqToAbort = null;
                lock (tokenState.ReqLock)
                {
                    reqToAbort = tokenState.ActiveReq;
                    tokenState.ActiveReq = null;
                }
                if (reqToAbort != null)
                {
                    try { reqToAbort.Abort(); }
                    catch (Exception) { }
                }
            };

            ThreadPool.QueueUserWorkItem(delegate
            {
                lock (tokenState.ReqLock)
                {
                    if (tokenState.Cancelled || _stopping) return;
                }

                if (!_startInvoked && !_stopping) EnsureStarted("music");
                lock (tokenState.ReqLock)
                {
                    if (tokenState.Cancelled || _stopping) return;
                }

                if (_port <= 0 && _startInvoked && !_stopping && (_status == "starting" || _status == "spawned"))
                    WaitForReady(6000);

                lock (tokenState.ReqLock)
                {
                    if (tokenState.Cancelled || _stopping) return;
                }

                int port = _port;
                string authToken = _token;
                if (port <= 0 || string.IsNullOrEmpty(authToken))
                {
                    if (!tokenState.Cancelled && !_stopping && done != null)
                    {
                        try { done(null, "边车没有响应（" + _status + "）"); }
                        catch (Exception ex) { Log.Write("core: resolveMusic callback failed: " + ex.Message); }
                    }
                    return;
                }

                string respBody = null;
                int status = 0;
                try
                {
                    string url = "http://127.0.0.1:" + port + "/v1/music/resolve?token=" + Uri.EscapeDataString(authToken);
                    byte[] bytes = Encoding.UTF8.GetBytes(bodyJson);
                    HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                    request.Method = "POST";
                    request.Proxy = null;
                    request.Timeout = 25000;
                    request.ReadWriteTimeout = 25000;
                    request.KeepAlive = false;
                    request.ContentType = "application/json; charset=utf-8";
                    request.ContentLength = bytes.Length;

                    lock (tokenState.ReqLock)
                    {
                        if (tokenState.Cancelled || _stopping) return;
                        tokenState.ActiveReq = request;
                    }

                    using (Stream stream = request.GetRequestStream())
                    {
                        stream.Write(bytes, 0, bytes.Length);
                    }
                    using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                    {
                        status = (int)response.StatusCode;
                        respBody = ReadBody(response);
                    }
                }
                catch (WebException ex)
                {
                    if (tokenState.Cancelled || _stopping) return;
                    HttpWebResponse errResp = ex.Response as HttpWebResponse;
                    if (errResp != null)
                    {
                        try
                        {
                            status = (int)errResp.StatusCode;
                            respBody = ReadBody(errResp);
                        }
                        catch (Exception)
                        {
                            status = 0;
                        }
                        finally
                        {
                            try { errResp.Close(); } catch (Exception) { }
                        }
                    }
                }
                catch (Exception)
                {
                    if (tokenState.Cancelled || _stopping) return;
                    status = 0;
                }
                finally
                {
                    lock (tokenState.ReqLock)
                    {
                        tokenState.ActiveReq = null;
                    }
                }

                if (tokenState.Cancelled || _stopping) return;

                Dictionary<string, object> json = SafeDeserialize(respBody);
                string error = null;
                if (status == 200)
                {
                    if (json == null)
                    {
                        error = "边车回来的不是 JSON";
                    }
                    else
                    {
                        object okRaw;
                        if (json.TryGetValue("ok", out okRaw) && okRaw is bool && !(bool)okRaw)
                            error = Field(json, "error") ?? "解析失败";
                    }
                }
                else
                {
                    error = Field(json, "error") ?? (status == 0 ? "边车没有响应（" + _status + "）" : "边车返回 " + status);
                }

                if (done != null)
                {
                    try { done(json, error); }
                    catch (Exception ex) { Log.Write("core: resolveMusic callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>`&name=..&singer=..&album=..&interval=..` for a panel row, or "".</summary>
        private static string TrackQuery(Dictionary<string, object> track)
        {
            if (track == null) return "";
            System.Text.StringBuilder query = new System.Text.StringBuilder();
            AddField(query, "name", track, "name");
            AddField(query, "singer", track, "singer");
            AddField(query, "album", track, "album");
            object duration;
            if (track.TryGetValue("durationMs", out duration) && duration != null)
            {
                double ms = Convert.ToDouble(duration, CultureInfo.InvariantCulture);
                if (ms > 0)
                    query.Append("&interval=").Append(Math.Round(ms / 1000).ToString(CultureInfo.InvariantCulture));
            }
            return query.ToString();
        }

        private static string OriginQuery(Dictionary<string, object> track)
        {
            if (track == null) return "";
            System.Text.StringBuilder query = new System.Text.StringBuilder();
            AddField(query, "origSource", track, "origSource");
            AddField(query, "origId", track, "origId");
            return query.ToString();
        }

        private static void AddField(System.Text.StringBuilder query, string key,
            Dictionary<string, object> track, string field)
        {
            object value;
            if (!track.TryGetValue(field, out value) || value == null) return;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            if (text.Length == 0) return;
            query.Append('&').Append(key).Append('=').Append(Uri.EscapeDataString(text));
        }

        /// <summary>
        /// source + id -> the whole parsed lyric document, from the sidecar's cache or freshly
        /// asked from the script. Same threading rules as ResolveLx.
        /// </summary>
        public void ResolveLyric(string source, string id, Action<Dictionary<string, object>, string> done)
        {
            ResolveLyric(source, id, null, done);
        }

        /// <summary>
        /// 同上，但把这一行的 name/singer/interval 一起带上。逐字歌词的补充源（汽水）要按歌名
        /// 去搜，只给 id 是搜不到的 —— 内核本来就知道歌名，别让边车去猜。
        /// </summary>
        public void ResolveLyric(string source, string id, Dictionary<string, object> track,
            Action<Dictionary<string, object>, string> done)
        {
            ResolveLyric(source, id, track, null, done);
        }

        /// <summary>
        /// 同上，外加「歌词换源」那一档：qs 为空 = 按默认；"off" = 不用汽水；
        /// "auto" = 显式要求走汽水（不受 ini 默认影响）；其它 = 指定的汽水 id / 分享链接。
        /// 带了这个参数边车就不吃缓存——换源必须重取，否则点了没反应。
        /// </summary>
        public void ResolveLyric(string source, string id, Dictionary<string, object> track, string qs,
            Action<Dictionary<string, object>, string> done)
        {
            ResolveLyric(source, id, track, qs, false, done);
        }

        public void ResolveLyric(string source, string id, Dictionary<string, object> track, string qs,
            bool fromDefault, Action<Dictionary<string, object>, string> done)
        {
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id))
            {
                if (done != null) done(null, "没有音源，取不了歌词");
                return;
            }

            string path = "/v1/lyric?source=" + Uri.EscapeDataString(source)
                          + "&id=" + Uri.EscapeDataString(id)
                          + (source == "kg" ? "&hash=" + Uri.EscapeDataString(id) : "")
                          + TrackQuery(track)
                          + OriginQuery(track)
                          + (string.IsNullOrEmpty(qs) ? "" : "&qs=" + Uri.EscapeDataString(qs))
                          + (fromDefault && !string.IsNullOrEmpty(qs) ? "&fromDefault=1" : "");

            ThreadPool.QueueUserWorkItem(delegate
            {
                string error;
                Dictionary<string, object> doc = null;
                Dictionary<string, object> json = RequestWithPending(path, out error);
                if (json != null)
                {
                    object raw;
                    if (json.TryGetValue("doc", out raw)) doc = raw as Dictionary<string, object>;
                    if (doc == null) error = Field(json, "reason") ?? "音源没有给出歌词";
                }
                if (done != null)
                {
                    try { done(doc, error); }
                    catch (Exception ex) { Log.Write("core: lyric callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>
        /// Pure-memory parse of a local sibling lyric file (.yrc/.lrc/.krc/.vtt/.json) via POST /v1/lyric/parse.
        /// Never touches SQLite or disk.
        /// </summary>
        public void ParseLocalLyric(string content, string format, string fileName,
            Action<Dictionary<string, object>, string> done)
        {
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["content"] = content ?? "";
            if (!string.IsNullOrEmpty(format)) req["format"] = format;
            if (!string.IsNullOrEmpty(fileName)) req["fileName"] = fileName;

            PostJson("/v1/lyric/parse", req, 15000, delegate(Dictionary<string, object> json, string error)
            {
                Dictionary<string, object> doc = null;
                if (error == null && json != null)
                {
                    object raw;
                    if (json.TryGetValue("doc", out raw)) doc = raw as Dictionary<string, object>;
                    if (doc == null) error = Field(json, "error") ?? "边车没有返回歌词文档";
                }
                if (done != null)
                {
                    try { done(doc, error); }
                    catch (Exception ex) { Log.Write("core: local lyric callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>
        /// Song search. LX scripts only answer "this id -> an address", so the sidecar asks the
        /// platform itself (core/search.mjs) and hands back the flat track list the panel draws.
        /// Same threading rules as ResolveLx: the callback runs off the UI thread.
        /// </summary>
        public void Search(string source, string query, int limit, Action<List<Dictionary<string, object>>, string> done)
        {
            if (string.IsNullOrEmpty(query))
            {
                if (done != null) done(null, "先输入要搜的歌名或歌手");
                return;
            }
            if (string.IsNullOrEmpty(source)) source = "wy";
            if (limit <= 0) limit = 20;

            string path = "/v1/search?source=" + Uri.EscapeDataString(source)
                          + "&q=" + Uri.EscapeDataString(query)
                          + "&limit=" + limit.ToString(CultureInfo.InvariantCulture);

            ThreadPool.QueueUserWorkItem(delegate
            {
                string error;
                Dictionary<string, object> json = RequestWithPending(path, out error);
                List<Dictionary<string, object>> tracks = null;
                if (json != null)
                {
                    object raw;
                    if (json.TryGetValue("tracks", out raw))
                        tracks = ArrayOfObjects(raw);
                    if (tracks == null) error = Field(json, "error") ?? "搜索失败";
                }
                if (done != null)
                {
                    try { done(tracks, error); }
                    catch (Exception ex) { Log.Write("core: search callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>
        /// The platforms the panel may search, as [{source,label}] - the sidecar knows the list
        /// (core/search.mjs), so the page never has to hard-code it.
        /// </summary>
        public void SearchPlatforms(Action<List<Dictionary<string, object>>, string> done)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                string error;
                Dictionary<string, object> json = RequestWithPending("/v1/search?platforms=1", out error);
                List<Dictionary<string, object>> platforms = null;
                if (json != null)
                {
                    object raw;
                    if (json.TryGetValue("platforms", out raw)) platforms = ArrayOfObjects(raw);
                    if (platforms == null) error = Field(json, "error") ?? "边车没有给出平台列表";
                }
                if (done != null)
                {
                    try { done(platforms, error); }
                    catch (Exception ex) { Log.Write("core: platforms callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>
        /// JSON arrays may arrive as ArrayList instead of object[] (see Engine.AsArray) - and the
        /// difference silently turns a result list into nothing.
        /// </summary>
        private static List<Dictionary<string, object>> ArrayOfObjects(object value)
        {
            System.Collections.IList list = value as System.Collections.IList;
            if (list == null) return null;
            List<Dictionary<string, object>> items = new List<Dictionary<string, object>>();
            foreach (object entry in list)
            {
                Dictionary<string, object> row = entry as Dictionary<string, object>;
                if (row != null) items.Add(row);
            }
            return items;
        }

        /// <summary>
        /// 让边车去问一次大模型：歌词 + 参考渲染器进，一版新脚本出。走边车而不是面板，
        /// 是因为模型接口不给 CORS 的多，key 也不该落在页面里。回调在池线程上。
        /// </summary>
        public void GenerateAnimation(Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            LlmPost("/v1/llm/animation", request, done);
        }

        /// <summary>
        /// M29 C1 · Pass 1 情绪画像：同一份档案/超时口径，路由换成 /v1/llm/mood。
        /// 边车那边坏 JSON 会退启发式（几乎总是 200），这里只管把结果或错误交回 UI 线程。
        /// </summary>
        public void GenerateMood(Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            LlmPost("/v1/llm/mood", request, done);
        }

        /// <summary>§13.10 零 token 情绪参数化模板生成，走 /v1/llm/mood-template。</summary>
        public void GenerateMoodTemplate(Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            LlmPost("/v1/llm/mood-template", request, done);
        }

        /// <summary>§3.5 V4 写源工作台 AI 写/修源，走 /v1/llm/video-source。</summary>
        public void GenerateVideoSource(Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            LlmPost("/v1/llm/video-source", request, done);
        }

        /// <summary>§3.6 R4 书源工作台 AI 写/修源与 Legado 复杂规则改写，走 /v1/llm/book-source。</summary>
        public void GenerateBookSource(Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            LlmPost("/v1/llm/book-source", request, done);
        }

        /// <summary>§3.7 P3 企鹅伴侣桌宠短句 AI 对话，走 /v1/llm/pet-chat。</summary>
        public void PetChat(Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            PostJson("/v1/llm/pet-chat", request, 45000, done);
        }

        private void LlmPost(string route, Dictionary<string, object> request, Action<Dictionary<string, object>, string> done)
        {
            string payload = _json.Serialize(request);
            ThreadPool.QueueUserWorkItem(delegate
            {
                string error = null;
                Dictionary<string, object> result = null;
                string body;
                // M31: wait the sidecar's own timeout (the request's timeoutMs, clamped to
                // 5..600 s exactly like core/llm.mjs) plus a minute of grace. The old fixed
                // 240 s would have cut off the new 300 s default before the sidecar spoke.
                int sidecarMs = 300000;
                object timeoutRaw;
                if (request != null && request.TryGetValue("timeoutMs", out timeoutRaw) && timeoutRaw is int)
                {
                    sidecarMs = (int)timeoutRaw;
                    if (sidecarMs < 5000) sidecarMs = 5000;
                    if (sidecarMs > 600000) sidecarMs = 600000;
                }
                // M29 step 3 (HANDOFF 4.5 item 14): the window is sidecarMs * worst-case
                // attempts + grace, NOT one timeout + grace. llm_timeout bounds EACH gateway
                // request; the sidecar may lawfully issue more than one:
                //   - /v1/llm/mood (Pass 1): never retries -> 1 attempt.
                //   - /v1/llm/animation (Pass 2): M24 quality retry adds one request with the
                //     same prompt (2 attempts); M16.5 model-switch retry (request "retry" on
                //     and another model in "models") doubles that again (4 attempts).
                // Last round a 536.7 s first Pass 2 request plus its quality retry hit the
                // old 660.1 s window and the kernel gave up while the sidecar was still fine.
                int attempts = 1;
                if (route == "/v1/llm/animation" || route == "/v1/llm/video-source" || route == "/v1/llm/book-source")
                {
                    attempts = 2;   // M24 quality retry: at most one extra request
                    object retryRaw, modelsRaw, modelRaw;
                    bool retryOn = request != null && request.TryGetValue("retry", out retryRaw)
                                   && retryRaw is bool && (bool)retryRaw;
                    string[] models = null;
                    if (request != null && request.TryGetValue("models", out modelsRaw))
                        models = modelsRaw as string[];
                    string model = null;
                    if (request != null && request.TryGetValue("model", out modelRaw))
                        model = modelRaw as string;
                    if (retryOn && models != null)
                    {
                        for (int i = 0; i < models.Length; i++)
                        {
                            if (!string.IsNullOrEmpty(models[i]) && models[i] != model)
                            {
                                attempts = 4;   // model switch x quality retry
                                break;
                            }
                        }
                    }
                }
                int status = Post(route, payload, sidecarMs * attempts + AnimationGraceMs, out body);
                if (status == 200)
                {
                    result = Json(body);
                    if (result == null) error = "边车回来的不是 JSON";
                }
                else if (status == 0)
                {
                    error = "边车没有响应（" + _status + "）";
                }
                else
                {
                    Dictionary<string, object> json = Json(body);
                    error = Field(json, "error") ?? ("边车返回 " + status);
                }

                if (done != null)
                {
                    try { done(result, error); }
                    catch (Exception ex) { Log.Write("core: animation callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>
        /// A plain JSON GET on a pool thread: used by the playlist and favorites routes, which have
        /// no "pending" state - one answer, success or error.
        /// </summary>
        public void GetJson(string path, Action<Dictionary<string, object>, string> done)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                string body;
                int status = Get(path, LxTimeoutMs, out body);
                Dictionary<string, object> json = Json(body);
                string error = null;
                if (status != 200) error = Field(json, "error") ?? (status == 0 ? "边车没有响应（" + _status + "）" : "边车返回 " + status);
                else if (json == null) error = "边车回来的不是 JSON";
                if (done != null)
                {
                    try { done(error == null ? json : null, error); }
                    catch (Exception ex) { Log.Write("core: json callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>The same, for the routes that take a body (import, remove, favorites).</summary>
        public void PostJson(string path, Dictionary<string, object> request, int timeoutMs,
                             Action<Dictionary<string, object>, string> done)
        {
            string payload = _json.Serialize(request ?? new Dictionary<string, object>());
            ThreadPool.QueueUserWorkItem(delegate
            {
                string body;
                int status = Post(path, payload, timeoutMs, out body);
                Dictionary<string, object> json = Json(body);
                string error = null;
                if (status != 200) error = Field(json, "error") ?? (status == 0 ? "边车没有响应（" + _status + "）" : "边车返回 " + status);
                else if (json == null) error = "边车回来的不是 JSON";
                if (done != null)
                {
                    try { done(error == null ? json : null, error); }
                    catch (Exception ex) { Log.Write("core: post callback failed: " + ex.Message); }
                }
            });
        }

        /// <summary>
        /// A GET that understands the sidecar's "not yet" answer: a 404 with pending=true means a
        /// script has not announced its sources, so ask again until the deadline.
        /// </summary>
        private Dictionary<string, object> RequestWithPending(string path, out string error)
        {
            error = null;
            DateTime deadline = DateTime.UtcNow.AddSeconds(LxReadySeconds);

            while (!_stopping)
            {
                string body;
                int status = Get(path, LxTimeoutMs, out body);
                if (status == 0)
                {
                    // Node has not opened its port yet (cold start, or a restart between ticks).
                    if (DateTime.UtcNow < deadline) { Sleep(500); continue; }
                    error = "边车没有响应（" + _status + "）";
                    return null;
                }

                Dictionary<string, object> json = Json(body);
                if (status == 200) return json ?? new Dictionary<string, object>();

                string message = Field(json, "error") ?? body;
                object flag;
                bool waiting = json != null && json.TryGetValue("pending", out flag)
                               && flag is bool && (bool)flag;
                if (!waiting || DateTime.UtcNow >= deadline)
                {
                    error = message;
                    return null;
                }
                Sleep(500);   // a script still announcing its sources: ask again
            }
            error = "已停止";
            return null;
        }

        /// <summary>Synchronous JSON GET for background workers; always returns parsed JSON (if any) plus HTTP status.</summary>
        public Dictionary<string, object> GetJsonSync(string path, int timeoutMs, out int status, out string error)
        {
            error = null;
            string body;
            status = Get(path, timeoutMs, out body);
            Dictionary<string, object> json = SafeDeserialize(body);
            if (status != 200)
                error = Field(json, "error") ?? (status == 0 ? "边车没有响应（" + _status + "）" : "边车返回 " + status);
            else if (json == null)
                error = "边车回来的不是 JSON";
            return json;
        }

        /// <summary>Synchronous JSON POST for background workers; thread-safe serializer.</summary>
        public Dictionary<string, object> PostJsonSync(string path, Dictionary<string, object> request, int timeoutMs,
            out int status, out string error)
        {
            error = null;
            JavaScriptSerializer serializer = CreateJson();
            string payload = serializer.Serialize(request ?? new Dictionary<string, object>());
            string body;
            status = Post(path, payload, timeoutMs, out body);
            Dictionary<string, object> json = SafeDeserialize(body);
            if (status != 200)
                error = Field(json, "error") ?? (status == 0 ? "边车没有响应（" + _status + "）" : "边车返回 " + status);
            else if (json == null)
                error = "边车回来的不是 JSON";
            return json;
        }

        private static JavaScriptSerializer CreateJson()
        {
            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = 16 * 1024 * 1024;
            return json;
        }

        private static Dictionary<string, object> SafeDeserialize(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            try
            {
                return CreateJson().Deserialize<Dictionary<string, object>>(text);
            }
            catch (Exception)
            {
                return null;
            }
        }

        private Dictionary<string, object> Json(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            try { return _json.Deserialize<Dictionary<string, object>>(text); }
            catch (Exception) { return null; }
        }

        private static string Field(Dictionary<string, object> json, string key)
        {
            object value;
            if (json == null || !json.TryGetValue(key, out value) || value == null) return null;
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        /// <summary>GET on the sidecar; returns the status code, or 0 when the request never got one.</summary>
        private int Get(string path, int timeoutMs, out string body)
        {
            body = null;
            if (!_startInvoked && !_stopping) EnsureStarted("api");
            if (_port <= 0 && _startInvoked && !_stopping && (_status == "starting" || _status == "spawned"))
                WaitForReady(6000);
            int port = _port;
            string token = _token;
            if (port <= 0 || string.IsNullOrEmpty(token)) return 0;
            try
            {
                string url = "http://127.0.0.1:" + port + path
                             + (path.IndexOf('?') >= 0 ? "&" : "?")
                             + "token=" + Uri.EscapeDataString(token);
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "GET";
                request.Proxy = null;
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                request.KeepAlive = false;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                {
                    body = ReadBody(response);
                    return (int)response.StatusCode;
                }
            }
            catch (WebException ex)
            {
                // An error answer still carries the sidecar's own JSON - that text is the message.
                HttpWebResponse response = ex.Response as HttpWebResponse;
                if (response == null) return 0;
                try
                {
                    body = ReadBody(response);
                    return (int)response.StatusCode;
                }
                catch (Exception)
                {
                    return 0;
                }
            }
            catch (Exception)
            {
                return 0;
            }
        }

        /// <summary>POST JSON to the sidecar; same contract as Get (status, or 0 for "no answer").</summary>
        private int Post(string path, string json, int timeoutMs, out string body)
        {
            body = null;
            if (!_startInvoked && !_stopping) EnsureStarted("api");
            if (_port <= 0 && _startInvoked && !_stopping && (_status == "starting" || _status == "spawned"))
                WaitForReady(6000);
            int port = _port;
            string token = _token;
            if (port <= 0 || string.IsNullOrEmpty(token)) return 0;
            try
            {
                string url = "http://127.0.0.1:" + port + path
                             + (path.IndexOf('?') >= 0 ? "&" : "?")
                             + "token=" + Uri.EscapeDataString(token);
                byte[] bytes = Encoding.UTF8.GetBytes(json ?? "{}");
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "POST";
                request.Proxy = null;
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                request.KeepAlive = false;
                request.ContentType = "application/json; charset=utf-8";
                request.ContentLength = bytes.Length;
                using (Stream stream = request.GetRequestStream())
                {
                    stream.Write(bytes, 0, bytes.Length);
                }
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                {
                    body = ReadBody(response);
                    return (int)response.StatusCode;
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse response = ex.Response as HttpWebResponse;
                if (response == null) return 0;
                try
                {
                    body = ReadBody(response);
                    return (int)response.StatusCode;
                }
                catch (Exception)
                {
                    return 0;
                }
            }
            catch (Exception)
            {
                return 0;
            }
        }

        private static string ReadBody(HttpWebResponse response)
        {
            using (Stream stream = response.GetResponseStream())
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                return reader.ReadToEnd();
        }

        public void Dispose()
        {
            _stopping = true;
            try { _readySignal.Set(); } catch (Exception) { }
            Kill(_process);
            if (_startInvoked && _node != null && _thread != null && _thread.IsAlive)
            {
                try { _thread.Join(3000); } catch (Exception) { }
            }
            try { if (File.Exists(ConnectionFile)) File.Delete(ConnectionFile); } catch (Exception) { }
            try { _readySignal.Close(); } catch (Exception) { }
            if (_node != null) Log.Write("core: stopped");
            _status = "off";
        }

        // ---------------------------------------------------------------- supervisor

        private void Supervise()
        {
            while (!_stopping)
            {
                try
                {
                    if (_restartWanted) { _restartWanted = false; RestartNow(); }
                    else if (_process == null) Spawn();
                    else Poll();
                }
                catch (Exception ex)
                {
                    Log.Write("core: supervisor: " + ex.Message);
                }
                Sleep(1000);
            }
        }

        private void Spawn()
        {
            if (_stopping) return;
            string token = Guid.NewGuid().ToString("N");
            try { if (File.Exists(ConnectionFile)) File.Delete(ConnectionFile); } catch (Exception) { }

            ProcessStartInfo info = new ProcessStartInfo(_node);
            info.Arguments = Quote(_script)
                             + " --port 0 --token " + token
                             + " --file " + Quote(ConnectionFile)
                             + " --db " + Quote(DatabaseFile)
                             + " --cache " + Quote(AudioCacheFolder)
                             + " --lx-folder " + Quote(LxFolder)
                             + " --video-dir " + Quote(VideoSourcesFolder)
                             + " --books-dir " + Quote(BookSourcesFolder)
                             + " --reader-cache-chapters " + ReaderCacheChapters.ToString(CultureInfo.InvariantCulture)
                             + (_audioTool == null ? "" : " --audio-tool " + Quote(_audioTool))
                             + (_ffmpeg == null ? "" : " --ffmpeg " + Quote(_ffmpeg))
                             + (_doh == null ? "" : " --doh " + Quote(_doh))
                             + (NoAudio ? " --no-audio" : "")
                             + (LyricQs ? " --lyric-qs" : "")
                             + (LyricManualIo ? "" : " --no-lyric-manual-io")
                             + (LyricKgKrc ? "" : " --no-lyric-kg-krc")
                             + (VideoEnabled ? "" : " --no-video")
                             + (VideoAdFilter ? "" : " --no-video-ad-filter")
                             + (VideoSniff ? "" : " --no-video-sniff")
                             + (VideoAiAssist ? "" : " --no-video-ai-assist")
                             + (ReaderEnabled ? "" : " --no-reader")
                             + (RhythmEnabled ? " --rhythm-enabled" : "")
                             + (string.IsNullOrEmpty(ReaderTtsHttp) ? "" : " --reader-tts-http " + Quote(ReaderTtsHttp))
                             + (string.IsNullOrEmpty(VideoDanmakuApi) ? "" : " --video-danmaku-api " + Quote(VideoDanmakuApi));
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;   // kept open: EOF is how node learns we died
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            info.WorkingDirectory = Path.GetDirectoryName(_script);

            string resolvedProxy = ResolveCoreProxy(CoreProxy);
            if (!string.IsNullOrEmpty(resolvedProxy))
            {
                info.EnvironmentVariables["PENGUIN_HTTP_PROXY"] = resolvedProxy;
                if (!string.IsNullOrEmpty(resolvedProxy) && !string.Equals(resolvedProxy, "off", StringComparison.OrdinalIgnoreCase))
                    Log.Write("core: proxy=" + SanitizeProxyForLog(resolvedProxy));
            }
            if ((ReaderEnabled || VideoEnabled) && !string.IsNullOrEmpty(WebViewFetchUrl) && !string.IsNullOrEmpty(WebViewFetchToken))
            {
                info.EnvironmentVariables["PENGUIN_WEBVIEW_FETCH_URL"] = WebViewFetchUrl;
                info.EnvironmentVariables["PENGUIN_WEBVIEW_FETCH_TOKEN"] = WebViewFetchToken;
            }

            Process process = new Process();
            process.StartInfo = info;
            process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) Log.Write("core: " + e.Data);
            };
            process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) Log.Write("core: err " + e.Data);
            };

            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();

            _process = process;
            _token = token;
            _pid = process.Id;
            _port = 0;
            _healthy = false;
            try { _readySignal.Reset(); } catch (Exception) { }
            _spawnedAt = DateTime.UtcNow;
            _status = "spawned";
            Log.Write("core: spawned pid=" + _pid + " lx=" + LxFolder);
        }

        /// <summary>
        /// A restart the user asked for: no backoff (it was not a crash) and a fresh pid right away.
        /// Runs on the supervisor thread, like every other process operation here.
        /// </summary>
        private void RestartNow()
        {
            Process process = _process;
            _process = null;
            _port = 0;
            _pid = 0;
            _healthy = false;
            try { _readySignal.Reset(); } catch (Exception) { }
            _status = "restarting";
            RaiseReadyChanged();
            if (process != null)
            {
                Kill(process);
                try { process.Dispose(); } catch (Exception) { }
            }
            try { if (File.Exists(ConnectionFile)) File.Delete(ConnectionFile); } catch (Exception) { }
            Log.Write("core: restarting for the new source scripts");
            if (!_stopping) Spawn();
        }

        private void Poll()
        {
            Process process = _process;
            if (process == null) return;

            bool exited;
            try { exited = process.HasExited; }
            catch (Exception) { exited = true; }
            if (exited)
            {
                HandleExit();
                return;
            }

            if (_port <= 0)
            {
                int port;
                string token;
                if (ReadConnection(out port, out token))
                {
                    _port = port;
                    _token = token;
                }
                else if ((DateTime.UtcNow - _spawnedAt).TotalSeconds > StartTimeoutSeconds)
                {
                    Log.Write("core: no connection file after " + StartTimeoutSeconds
                              + "s, killing pid=" + _pid);
                    Kill(process);
                    return;
                }
                else return;
            }

            string body;
            if (TryGet("/v1/health", out body))
            {
                if (!_healthy)
                {
                    _healthy = true;
                    _healthyAt = DateTime.UtcNow;
                    _status = "ready";
                    try { _readySignal.Set(); } catch (Exception) { }
                    Log.Write("core: ready " + body.Trim());
                    RaiseReadyChanged();
                }
                else if (_restarts > 0 && (DateTime.UtcNow - _healthyAt).TotalSeconds > 30)
                {
                    // It stayed up: a later crash starts over at 1 s instead of the long backoff.
                    _restarts = 0;
                    Log.Write("core: up for 30s, backoff reset");
                }
            }
            else if (_healthy)
            {
                _healthy = false;
                try { _readySignal.Reset(); } catch (Exception) { }
                _status = "unhealthy";
                Log.Write("core: health check failed: " + _lastProbeError);
                RaiseReadyChanged();
            }
        }

        private void HandleExit()
        {
            Process process = _process;
            _process = null;
            _port = 0;
            _pid = 0;
            _healthy = false;
            try { _readySignal.Reset(); } catch (Exception) { }
            _status = "exited";

            int code = -1;
            if (process != null)
            {
                try { code = process.ExitCode; } catch (Exception) { }
                try { process.Dispose(); } catch (Exception) { }
            }
            try { if (File.Exists(ConnectionFile)) File.Delete(ConnectionFile); } catch (Exception) { }

            int delay = BackoffSeconds(_restarts);
            _restarts++;
            if (_stopping) return;
            Log.Write("core: exited (code=" + code + ") restarting in " + delay + "s");
            RaiseReadyChanged();
            Sleep(delay * 1000);
        }

        private void RaiseReadyChanged()
        {
            Action handler = ReadyChanged;
            if (handler != null)
            {
                try { handler(); }
                catch (Exception ex) { Log.Write("core: ready callback failed: " + ex.Message); }
            }
        }

        /// <summary>1, 2, 4, 8, 16, then 30 s - a crash loop must not spin the CPU.</summary>
        private static int BackoffSeconds(int restarts)
        {
            int seconds = 1 << Math.Min(restarts, 5);
            return Math.Min(MaxBackoffSeconds, seconds);
        }

        private void Sleep(int milliseconds)
        {
            int slept = 0;
            while (slept < milliseconds && !_stopping)
            {
                int slice = Math.Min(100, milliseconds - slept);
                Thread.Sleep(slice);
                slept += slice;
            }
        }

        private static void Kill(Process process)
        {
            if (process == null) return;
            try
            {
                if (!process.HasExited) process.Kill();
                process.WaitForExit(2000);
            }
            catch (Exception) { }
        }

        // ---------------------------------------------------------------- helpers

        private bool ReadConnection(out int port, out string token)
        {
            port = 0;
            token = null;
            try
            {
                if (!File.Exists(ConnectionFile)) return false;
                string text = File.ReadAllText(ConnectionFile, Encoding.UTF8);
                Dictionary<string, object> json = _json.Deserialize<Dictionary<string, object>>(text);
                if (json == null) return false;

                object raw;
                if (!json.TryGetValue("port", out raw) || raw == null) return false;
                port = Convert.ToInt32(raw, CultureInfo.InvariantCulture);
                if (json.TryGetValue("token", out raw) && raw != null)
                    token = Convert.ToString(raw, CultureInfo.InvariantCulture);
                return port > 0 && !string.IsNullOrEmpty(token);
            }
            catch (Exception)
            {
                // Half-written or already deleted: the next tick tries again.
                return false;
            }
        }

        private bool TryGet(string path, out string body)
        {
            body = null;
            try
            {
                string url = "http://127.0.0.1:" + _port + path + "?token=" + _token;
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "GET";
                // A system proxy (the ones people run for music sites) must never see loopback.
                request.Proxy = null;
                request.Timeout = HealthTimeoutMs;
                request.ReadWriteTimeout = HealthTimeoutMs;
                request.KeepAlive = false;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (Stream stream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    body = reader.ReadToEnd();
                    return true;
                }
            }
            catch (Exception ex)
            {
                _lastProbeError = ex.Message;
                return false;
            }
        }

        private static string Quote(string value)
        {
            return "\"" + value + "\"";
        }

        /// <summary>
        /// An external tool, in the order a user would expect: the ini override, bundled runtime/
        /// folders next to the exe, the usual install folders, then PATH. First hit wins.
        /// </summary>
        internal static string FindTool(string configured, string exeName)
        {
            if (!string.IsNullOrEmpty(configured))
            {
                if (File.Exists(configured)) return configured;
                Log.Write("core: " + exeName + " path in the ini does not exist: " + configured);
            }

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string[] bundledPaths = new string[]
            {
                Path.Combine(baseDir, exeName),
                Path.Combine(baseDir, "runtime", exeName),
                Path.Combine(baseDir, "runtime", "node", exeName),
                Path.Combine(baseDir, "runtime", "ffmpeg", exeName),
                Path.Combine(baseDir, "tools", exeName)
            };
            foreach (string candidate in bundledPaths)
            {
                try { if (File.Exists(candidate)) return candidate; }
                catch (Exception) { }
            }

            string[] fixedPaths = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", exeName),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", exeName),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                             "Programs", "nodejs", exeName)
            };
            foreach (string candidate in fixedPaths)
            {
                try { if (File.Exists(candidate)) return candidate; }
                catch (Exception) { }
            }

            string path = Environment.GetEnvironmentVariable("PATH");
            if (!string.IsNullOrEmpty(path))
            {
                foreach (string entry in path.Split(';'))
                {
                    string dir = entry.Trim().Trim('"');
                    if (dir.Length == 0) continue;
                    try
                    {
                        string candidate = Path.Combine(dir, exeName);
                        if (File.Exists(candidate)) return candidate;
                    }
                    catch (Exception) { }
                }
            }
            return null;
        }

        internal static bool IsBundledPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            try
            {
                string runtimeDir = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime"));
                string toolsDir = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tools"));
                string full = Path.GetFullPath(path);
                return full.StartsWith(runtimeDir, StringComparison.OrdinalIgnoreCase)
                    || full.StartsWith(toolsDir, StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                return false;
            }
        }

        internal static string FindBundledWebView2()
        {
            try
            {
                string folder = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "webview2");
                if (File.Exists(Path.Combine(folder, "msedgewebview2.exe"))) return folder;
            }
            catch (Exception) { }
            return null;
        }

        private static string ResolveCoreProxy(string configured)
        {
            string raw = (configured ?? "").Trim();
            if (string.Equals(raw, "off", StringComparison.OrdinalIgnoreCase)
                || string.Equals(raw, "none", StringComparison.OrdinalIgnoreCase)
                || raw == "0")
            {
                return "off";
            }

            if (raw.Length > 0 && !string.Equals(raw, "system", StringComparison.OrdinalIgnoreCase))
            {
                string cand = raw.Contains("://") ? raw : ("http://" + raw);
                Uri explicitUri;
                if (Uri.TryCreate(cand, UriKind.Absolute, out explicitUri) && explicitUri.Scheme == Uri.UriSchemeHttp)
                    return explicitUri.AbsoluteUri;
                return "";
            }

            string[] envNames = new string[] { "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy" };
            for (int i = 0; i < envNames.Length; i++)
            {
                string v = (Environment.GetEnvironmentVariable(envNames[i]) ?? "").Trim();
                if (v.Length == 0) continue;
                string cand = v.Contains("://") ? v : ("http://" + v);
                Uri envUri;
                if (Uri.TryCreate(cand, UriKind.Absolute, out envUri) && envUri.Scheme == Uri.UriSchemeHttp)
                    return envUri.AbsoluteUri;
            }

            try
            {
                IWebProxy sys = WebRequest.GetSystemWebProxy();
                if (sys != null)
                {
                    Uri probe = new Uri("https://www.example.com/");
                    if (!sys.IsBypassed(probe))
                    {
                        Uri p = sys.GetProxy(probe);
                        if (p != null && p.Scheme == Uri.UriSchemeHttp
                            && !string.Equals(p.Host, probe.Host, StringComparison.OrdinalIgnoreCase))
                        {
                            return p.AbsoluteUri;
                        }
                    }
                }
            }
            catch (Exception) { }
            return "";
        }

        private static string SanitizeProxyForLog(string raw)
        {
            Uri u;
            if (!Uri.TryCreate(raw, UriKind.Absolute, out u)) return "(proxy)";
            return u.Scheme + "://" + u.Host + (u.IsDefaultPort ? "" : ":" + u.Port.ToString(CultureInfo.InvariantCulture));
        }
    }
}
