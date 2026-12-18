using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace PenguinWall
{
    internal sealed class WebViewFetchRequest
    {
        public string Url = "";
        public string Method = "GET";
        public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public string BodyBase64 = "";
        public List<string> AllowedHosts = new List<string>();
        public string SourceId = "";
        public string SourceName = "";
        public int TimeoutMs = 15000;
        public bool Interactive = true;
        public bool ForceInteractive = false;
        public bool DirectShield = false;
    }

    internal sealed class VisibleShieldWindowParts
    {
        public Window Window;
        public WebView2 WebView;
        public TextBlock TipText;
        public Button ContinueButton;
        public Button CancelButton;
    }

    internal sealed class WebViewFetchResponse
    {
        public bool Ok;
        public int StatusCode;
        public string Url = "";
        public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public string BodyBase64 = "";
        public bool CfChallenge;
        public bool ShieldCancelled;
        public bool ViaWebView = true;
        public string BlockedHost = "";
        public string Error = "";
    }

    /// <summary>
    /// §3.6 阅读书源 Cloudflare 过盾与同内核代抓桥接器：
    /// 1. 仅监听 127.0.0.1:0 回环端口并校验每次启动生成的随机 X-Bridge-Token；
    /// 2. 复用 WebWallpaper.Environment()，实现可见人工过盾弹窗与离屏代抓 WebView2 共享 Cookie/TLS/UA；
    /// 3. 纯按需懒创建 WebView2，离屏空闲 60 秒自动销毁释放内存；严禁自动点击或绕过验证码。
    /// </summary>
    internal sealed class ReaderWebViewBridge : IDisposable
    {
        private const int MaxHttpHeaderBytes = 64 * 1024;
        private const int MaxHttpBodyBytes = 8 * 1024 * 1024;
        private const int MaxResponseBytes = 16 * 1024 * 1024;
        private const int OffscreenIdleSeconds = 180;
        private const int InteractiveTimeoutSeconds = 120;
        private const int CancelCooldownSeconds = 60;
        private const int RecentPassedSeconds = 15;

        public static readonly string[] CloudflareExtraHosts = new string[]
        {
            "challenges.cloudflare.com",
            "*.challenges.cloudflare.com",
            "static.cloudflareinsights.com",
            "hcaptcha.com",
            "*.hcaptcha.com",
            "www.recaptcha.net",
            "www.gstatic.com",
            "*.geetest.com",
            "*.captcha.qq.com",
            "*.captcha.gtimg.com",
            "g.alicdn.com",
            "aeis.alicdn.com"
        };

        private static readonly Regex TitleTagRegex = new Regex(
            @"<title[^>]*>([^<]{1,120})</title>",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex HumanVerifyTitleRegex = new Regex(
            @"^(?:人机(?:身份)?验证|正在进行人机验证|安全(?:验证|校验|检查)|访问(?:安全)?验证|防刷验证|滑动验证|行为验证|human verification|verify you are human|bot verification|security verification)(?:\s*[-–—|·_].*)?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly string[] ChallengeBodyMarkers = new string[]
        {
            "challenges.cloudflare.com",
            "window._cf_chl_opt",
            "cdn-cgi/challenge-platform",
            "id=\"challenge-running\"",
            "id=\"challenge-form\"",
            "<title>just a moment...",
            "<title>attention required!"
        };

        private readonly Dispatcher _dispatcher;
        private readonly string _token;
        private readonly SemaphoreSlim _gate = new SemaphoreSlim(1, 1);
        private readonly object _cooldownLock = new object();
        private readonly Dictionary<string, DateTime> _cancelCooldownUtc = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, DateTime> _recentPassedUtc = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);

        private TcpListener _listener;
        private Thread _acceptThread;
        private volatile bool _disposed;
        private int _port;

        // 离屏代抓 WebView2（UI 线程独占）
        private Window _offscreenWin;
        private WebView2 _offscreenWeb;
        private CoreWebView2Environment _offscreenEnv;
        private DispatcherTimer _idleTimer;
        private string _offscreenOrigin = "";
        private OffscreenOp _activeOp;

        // 当前可见过盾窗（UI 线程独占）
        private Window _interactiveWin;
        private WebView2 _interactiveWeb;

        private sealed class OffscreenOp
        {
            public bool IsNavMode;
            public bool IsBinaryTarget;
            public string TargetUrl = "";
            public List<string> AllowedHosts = new List<string>();
            public Dictionary<string, string> CustomHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            public string BlockedHost = "";
            public string LastNavUrl = "";
            public readonly HashSet<string> DocUrls = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            public bool Captured;
            public int StatusCode;
            public string FinalUrl = "";
            public Dictionary<string, string> ResponseHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            public Task<byte[]> BodyTask;
            public TaskCompletionSource<bool> CaptureTcs;
            public TaskCompletionSource<bool> NavDoneTcs;
            public string PendingFetchId = "";
            public TaskCompletionSource<string> FetchMsgTcs;
        }

        private sealed class ShieldDialogResult
        {
            public bool Passed;
            public bool Cancelled;
            public string BlockedHost = "";
            public string Error = "";
        }

        public ReaderWebViewBridge(Dispatcher dispatcher)
        {
            if (dispatcher == null) throw new ArgumentNullException("dispatcher");
            _dispatcher = dispatcher;
            _token = Guid.NewGuid().ToString("N");
        }

        public int Port { get { return _port; } }
        public string Token { get { return _token; } }
        public string EndpointUrl
        {
            get { return _port > 0 ? ("http://127.0.0.1:" + _port.ToString(CultureInfo.InvariantCulture) + "/fetch") : ""; }
        }

        public void Start()
        {
            if (_disposed || _listener != null) return;
            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            _listener = listener;
            _port = ((IPEndPoint)listener.LocalEndpoint).Port;
            _acceptThread = new Thread(AcceptLoop);
            _acceptThread.IsBackground = true;
            _acceptThread.Name = "penguin-reader-wv-bridge";
            _acceptThread.Start();
            Log.Write("reader: webview bridge listening on 127.0.0.1:" + _port.ToString(CultureInfo.InvariantCulture));
        }

        // ---------------------------------------------------------------- 纯静态安全与特征工具

        public static bool IsSubresourceAllowed(string rawHost, IList<string> allowedHosts)
        {
            if (VideoSniffer.IsHostAllowed(rawHost, allowedHosts)) return true;
            if (VideoSniffer.IsPrivateOrLoopbackHost(rawHost)) return false;
            if (VideoSniffer.IsHostAllowed(rawHost, CloudflareExtraHosts)) return true;
            return false;
        }

        private static bool IsHtmlContentType(string ct)
        {
            string s = (ct ?? "").Trim().ToLowerInvariant();
            if (s.Length == 0) return true;
            return s.IndexOf("text/html", StringComparison.Ordinal) >= 0
                || s.IndexOf("application/xhtml", StringComparison.Ordinal) >= 0;
        }

        private static bool HasHumanVerifyTitle(string headRaw)
        {
            if (string.IsNullOrEmpty(headRaw)) return false;
            Match m = TitleTagRegex.Match(headRaw);
            if (!m.Success) return false;
            string title = Regex.Replace(m.Groups[1].Value, @"\s+", " ").Trim();
            return title.Length > 0 && HumanVerifyTitleRegex.IsMatch(title);
        }

        public static bool IsCloudflareChallengeResponse(int statusCode, IDictionary<string, string> headers, byte[] bodyBytes)
        {
            if (statusCode != 200 && statusCode != 403 && statusCode != 503 && statusCode != 429) return false;

            string cfMitigated = "";
            string server = "";
            string contentType = "";
            if (headers != null)
            {
                foreach (KeyValuePair<string, string> kv in headers)
                {
                    if (string.Equals(kv.Key, "cf-mitigated", StringComparison.OrdinalIgnoreCase))
                        cfMitigated = kv.Value ?? "";
                    else if (string.Equals(kv.Key, "server", StringComparison.OrdinalIgnoreCase))
                        server = kv.Value ?? "";
                    else if (string.Equals(kv.Key, "content-type", StringComparison.OrdinalIgnoreCase))
                        contentType = kv.Value ?? "";
                }
            }

            if (statusCode != 200 && cfMitigated.IndexOf("challenge", StringComparison.OrdinalIgnoreCase) >= 0) return true;

            if (bodyBytes == null || bodyBytes.Length == 0) return false;
            int sampleLen = Math.Min(bodyBytes.Length, 8192);
            string headRaw = Encoding.UTF8.GetString(bodyBytes, 0, sampleLen);
            if (IsHtmlContentType(contentType) && HasHumanVerifyTitle(headRaw)) return true;
            if (statusCode == 200) return false;

            string head = headRaw.ToLowerInvariant();
            bool hasCfServer = server.IndexOf("cloudflare", StringComparison.OrdinalIgnoreCase) >= 0;
            bool hasMarker = false;
            for (int i = 0; i < ChallengeBodyMarkers.Length; i++)
            {
                if (head.IndexOf(ChallengeBodyMarkers[i], StringComparison.Ordinal) >= 0)
                {
                    hasMarker = true;
                    break;
                }
            }
            return hasMarker && (hasCfServer || head.IndexOf("cloudflare", StringComparison.Ordinal) >= 0);
        }

        public static Dictionary<string, string> SanitizeResponseHeaders(IDictionary<string, string> raw)
        {
            Dictionary<string, string> clean = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (raw == null) return clean;
            foreach (KeyValuePair<string, string> kv in raw)
            {
                string key = (kv.Key ?? "").Trim().ToLowerInvariant();
                if (key.Length == 0) continue;
                if (key == "content-encoding" || key == "content-length" || key == "transfer-encoding" || key == "set-cookie")
                    continue;
                clean[key] = kv.Value ?? "";
            }
            return clean;
        }

        private static bool IsNetworkScheme(Uri uri)
        {
            if (uri == null) return false;
            return string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)
                || string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase);
        }

        private static int ClampTimeoutMs(int raw)
        {
            if (raw <= 0) return 15000;
            if (raw < 1000) return 1000;
            if (raw > 60000) return 60000;
            return raw;
        }

        private bool IsInCancelCooldown(string host)
        {
            if (string.IsNullOrEmpty(host)) return false;
            lock (_cooldownLock)
            {
                DateTime ts;
                if (!_cancelCooldownUtc.TryGetValue(host, out ts)) return false;
                if ((DateTime.UtcNow - ts).TotalSeconds < CancelCooldownSeconds) return true;
                _cancelCooldownUtc.Remove(host);
                return false;
            }
        }

        private void RecordCancelCooldown(string host)
        {
            if (string.IsNullOrEmpty(host)) return;
            lock (_cooldownLock)
            {
                _cancelCooldownUtc[host] = DateTime.UtcNow;
            }
        }

        private void ClearCancelCooldown(string host)
        {
            if (string.IsNullOrEmpty(host)) return;
            lock (_cooldownLock)
            {
                _cancelCooldownUtc.Remove(host);
            }
        }

        private void RecordRecentPassed(string host)
        {
            if (string.IsNullOrEmpty(host)) return;
            lock (_cooldownLock)
            {
                _recentPassedUtc[host] = DateTime.UtcNow;
            }
        }

        private bool IsRecentlyPassed(string host)
        {
            if (string.IsNullOrEmpty(host)) return false;
            lock (_cooldownLock)
            {
                DateTime ts;
                if (!_recentPassedUtc.TryGetValue(host, out ts)) return false;
                if ((DateTime.UtcNow - ts).TotalSeconds < RecentPassedSeconds) return true;
                _recentPassedUtc.Remove(host);
                return false;
            }
        }

        // ---------------------------------------------------------------- 回环 HTTP 服务

        private void AcceptLoop()
        {
            while (!_disposed)
            {
                try
                {
                    TcpListener listener = _listener;
                    if (listener == null) break;
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(delegate { HandleClient(client); });
                }
                catch (SocketException)
                {
                    if (_disposed) break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    if (!_disposed) Log.Write("reader: webview bridge accept err: " + ex.Message);
                }
            }
        }

        private void HandleClient(TcpClient client)
        {
            using (client)
            {
                try
                {
                    client.ReceiveTimeout = 10000;
                    client.SendTimeout = 15000;
                    NetworkStream stream = client.GetStream();

                    string method;
                    string path;
                    Dictionary<string, string> headers;
                    byte[] bodyBytes;
                    string parseErr;
                    if (!ReadHttpRequest(stream, out method, out path, out headers, out bodyBytes, out parseErr))
                    {
                        WriteJsonResponse(stream, 400, new WebViewFetchResponse { Ok = false, Error = parseErr ?? "无效请求" });
                        return;
                    }

                    if (!string.Equals(path, "/fetch", StringComparison.Ordinal))
                    {
                        WriteJsonResponse(stream, 404, new WebViewFetchResponse { Ok = false, Error = "not found" });
                        return;
                    }
                    if (!string.Equals(method, "POST", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteJsonResponse(stream, 405, new WebViewFetchResponse { Ok = false, Error = "method not allowed" });
                        return;
                    }

                    string reqToken;
                    if (!headers.TryGetValue("x-bridge-token", out reqToken) || !string.Equals(reqToken, _token, StringComparison.Ordinal))
                    {
                        WriteJsonResponse(stream, 403, new WebViewFetchResponse { Ok = false, Error = "unauthorized" });
                        return;
                    }

                    WebViewFetchRequest req = ParseFetchRequest(bodyBytes);
                    if (req == null)
                    {
                        WriteJsonResponse(stream, 400, new WebViewFetchResponse { Ok = false, Error = "无效 JSON 请求体" });
                        return;
                    }

                    WebViewFetchResponse resp = FetchAsync(req).GetAwaiter().GetResult();
                    WriteJsonResponse(stream, 200, resp);
                }
                catch (Exception ex)
                {
                    try
                    {
                        WriteJsonResponse(client.GetStream(), 500, new WebViewFetchResponse
                        {
                            Ok = false,
                            Error = "桥接处理失败：" + ex.Message
                        });
                    }
                    catch (Exception) { }
                }
            }
        }

        private static bool ReadHttpRequest(
            NetworkStream stream,
            out string method,
            out string path,
            out Dictionary<string, string> headers,
            out byte[] bodyBytes,
            out string error)
        {
            method = "";
            path = "";
            headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            bodyBytes = new byte[0];
            error = null;

            byte[] buf = new byte[8192];
            using (MemoryStream ms = new MemoryStream())
            {
                int headerEnd = -1;
                while (headerEnd < 0)
                {
                    int read = stream.Read(buf, 0, buf.Length);
                    if (read <= 0)
                    {
                        error = "连接提前关闭";
                        return false;
                    }
                    ms.Write(buf, 0, read);
                    if (ms.Length > MaxHttpHeaderBytes)
                    {
                        error = "请求头过大";
                        return false;
                    }
                    byte[] cur = ms.ToArray();
                    headerEnd = FindHeaderTerminator(cur);
                    if (headerEnd >= 0)
                    {
                        string headerText = Encoding.ASCII.GetString(cur, 0, headerEnd);
                        string[] lines = headerText.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                        if (lines.Length == 0)
                        {
                            error = "缺少请求行";
                            return false;
                        }
                        string[] parts = lines[0].Split(' ');
                        if (parts.Length < 2)
                        {
                            error = "请求行格式无效";
                            return false;
                        }
                        method = parts[0].Trim();
                        string rawTarget = parts[1].Trim();
                        int qIdx = rawTarget.IndexOf('?');
                        path = qIdx >= 0 ? rawTarget.Substring(0, qIdx) : rawTarget;

                        for (int i = 1; i < lines.Length; i++)
                        {
                            int colon = lines[i].IndexOf(':');
                            if (colon <= 0) continue;
                            string k = lines[i].Substring(0, colon).Trim().ToLowerInvariant();
                            string v = lines[i].Substring(colon + 1).Trim();
                            headers[k] = v;
                        }

                        int contentLen = 0;
                        string lenStr;
                        if (headers.TryGetValue("content-length", out lenStr))
                        {
                            if (!int.TryParse(lenStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out contentLen) || contentLen < 0)
                            {
                                error = "无效 Content-Length";
                                return false;
                            }
                        }
                        if (contentLen > MaxHttpBodyBytes)
                        {
                            error = "请求体过大";
                            return false;
                        }

                        int bodyStart = headerEnd + 4;
                        int already = cur.Length - bodyStart;
                        bodyBytes = new byte[contentLen];
                        int copied = Math.Min(already, contentLen);
                        if (copied > 0) Buffer.BlockCopy(cur, bodyStart, bodyBytes, 0, copied);

                        int offset = copied;
                        while (offset < contentLen)
                        {
                            int r = stream.Read(bodyBytes, offset, contentLen - offset);
                            if (r <= 0)
                            {
                                error = "请求体未接收完整";
                                return false;
                            }
                            offset += r;
                        }
                        return true;
                    }
                }
            }
            return false;
        }

        private static int FindHeaderTerminator(byte[] data)
        {
            for (int i = 0; i <= data.Length - 4; i++)
            {
                if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10)
                    return i;
            }
            return -1;
        }

        private static WebViewFetchRequest ParseFetchRequest(byte[] bodyBytes)
        {
            if (bodyBytes == null || bodyBytes.Length == 0) return null;
            try
            {
                string json = Encoding.UTF8.GetString(bodyBytes);
                JavaScriptSerializer ser = new JavaScriptSerializer();
                ser.MaxJsonLength = 32 * 1024 * 1024;
                Dictionary<string, object> map = ser.DeserializeObject(json) as Dictionary<string, object>;
                if (map == null) return null;

                WebViewFetchRequest req = new WebViewFetchRequest();
                req.Url = GetStr(map, "url");
                string m = GetStr(map, "method");
                req.Method = string.IsNullOrEmpty(m) ? "GET" : m.ToUpperInvariant();
                req.BodyBase64 = GetStr(map, "bodyBase64");
                req.SourceId = GetStr(map, "sourceId");
                req.SourceName = GetStr(map, "sourceName");
                req.TimeoutMs = ClampTimeoutMs(GetInt(map, "timeoutMs", 15000));
                req.Interactive = GetBool(map, "interactive", true);
                req.ForceInteractive = GetBool(map, "forceInteractive", false);
                req.DirectShield = GetBool(map, "directShield", false);

                object rawHosts;
                if (map.TryGetValue("allowedHosts", out rawHosts) && rawHosts is object[])
                {
                    object[] arr = (object[])rawHosts;
                    for (int i = 0; i < arr.Length; i++)
                    {
                        string h = arr[i] == null ? "" : Convert.ToString(arr[i], CultureInfo.InvariantCulture);
                        if (!string.IsNullOrEmpty(h)) req.AllowedHosts.Add(h);
                    }
                }

                object rawHdrs;
                if (map.TryGetValue("headers", out rawHdrs) && rawHdrs is Dictionary<string, object>)
                {
                    foreach (KeyValuePair<string, object> kv in (Dictionary<string, object>)rawHdrs)
                    {
                        if (!string.IsNullOrEmpty(kv.Key) && kv.Value != null)
                            req.Headers[kv.Key] = Convert.ToString(kv.Value, CultureInfo.InvariantCulture);
                    }
                }
                return req;
            }
            catch (Exception)
            {
                return null;
            }
        }

        private static void WriteJsonResponse(NetworkStream stream, int httpCode, WebViewFetchResponse resp)
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = 32 * 1024 * 1024;

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["ok"] = resp.Ok;
            payload["statusCode"] = resp.StatusCode;
            payload["url"] = resp.Url ?? "";
            payload["headers"] = resp.Headers ?? new Dictionary<string, string>();
            payload["bodyBase64"] = resp.BodyBase64 ?? "";
            payload["cfChallenge"] = resp.CfChallenge;
            payload["shieldCancelled"] = resp.ShieldCancelled;
            payload["viaWebView"] = resp.ViaWebView;
            payload["blockedHost"] = resp.BlockedHost ?? "";
            payload["error"] = resp.Error ?? "";

            byte[] jsonBytes = Encoding.UTF8.GetBytes(ser.Serialize(payload));
            string statusText = httpCode == 200 ? "OK" : (httpCode == 403 ? "Forbidden" : (httpCode == 404 ? "Not Found" : "Error"));
            string hdr = "HTTP/1.1 " + httpCode.ToString(CultureInfo.InvariantCulture) + " " + statusText + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + jsonBytes.Length.ToString(CultureInfo.InvariantCulture) + "\r\n"
                + "Connection: close\r\n\r\n";
            byte[] hdrBytes = Encoding.ASCII.GetBytes(hdr);
            stream.Write(hdrBytes, 0, hdrBytes.Length);
            stream.Write(jsonBytes, 0, jsonBytes.Length);
            stream.Flush();
        }

        // ---------------------------------------------------------------- 核心抓取与过盾调度

        public async Task<WebViewFetchResponse> FetchAsync(WebViewFetchRequest req)
        {
            if (_disposed)
                return new WebViewFetchResponse { Ok = false, Error = "桥接服务已关闭" };
            if (req == null || string.IsNullOrEmpty(req.Url))
                return new WebViewFetchResponse { Ok = false, Error = "缺少目标 URL" };

            Uri uri;
            if (!Uri.TryCreate(req.Url.Trim(), UriKind.Absolute, out uri) || !IsNetworkScheme(uri))
                return new WebViewFetchResponse { Ok = false, Error = "无效的目标 URL：" + req.Url };

            string targetHost = VideoSniffer.NormalizeHost(uri.Host);
            List<string> allowedHosts = VideoSniffer.BuildAllowedHosts("", req.AllowedHosts);
            if (!VideoSniffer.IsHostAllowed(targetHost, allowedHosts))
            {
                Log.Write("reader: webview blocked host " + targetHost + " (source " + (req.SourceId ?? "") + ")");
                return new WebViewFetchResponse
                {
                    Ok = false,
                    BlockedHost = targetHost,
                    Error = "域名 " + targetHost + " 不在白名单 allowedHosts 内"
                };
            }
            req.AllowedHosts = allowedHosts;
            req.Url = uri.ToString();

            await _gate.WaitAsync().ConfigureAwait(false);
            try
            {
                if (_disposed)
                    return new WebViewFetchResponse { Ok = false, Error = "桥接服务已关闭" };

                TaskCompletionSource<WebViewFetchResponse> tcs = new TaskCompletionSource<WebViewFetchResponse>();
                DispatcherOperation dispatchOp = _dispatcher.BeginInvoke((Action)delegate
                {
                    RunFetchOnUiAsync(req, uri, targetHost, tcs);
                });
                if (dispatchOp == null)
                {
                    tcs.TrySetResult(new WebViewFetchResponse { Ok = false, Url = req.Url, Error = "无法调度到 UI 线程" });
                }
                return await tcs.Task.ConfigureAwait(false);
            }
            finally
            {
                _gate.Release();
            }
        }

        private async void RunFetchOnUiAsync(
            WebViewFetchRequest req,
            Uri uri,
            string targetHost,
            TaskCompletionSource<WebViewFetchResponse> tcs)
        {
            try
            {
                EnsureDispatcherSyncContext();
                StopIdleTimerOnUi();

                if (req.ForceInteractive)
                {
                    ShieldDialogResult manualRes = await ShowInteractiveShieldOnUiAsync(req, uri, targetHost);
                    if (manualRes.Cancelled)
                    {
                        RecordCancelCooldown(targetHost);
                        tcs.TrySetResult(new WebViewFetchResponse
                        {
                            Ok = false,
                            StatusCode = 403,
                            Url = req.Url,
                            CfChallenge = true,
                            ShieldCancelled = true,
                            Error = manualRes.Error ?? ("已取消 " + targetHost + " 的人机验证")
                        });
                        return;
                    }
                    if (!manualRes.Passed)
                    {
                        tcs.TrySetResult(new WebViewFetchResponse
                        {
                            Ok = false,
                            StatusCode = 403,
                            Url = req.Url,
                            CfChallenge = true,
                            BlockedHost = manualRes.BlockedHost ?? "",
                            Error = manualRes.Error ?? "人机验证未完成"
                        });
                        return;
                    }
                    ClearCancelCooldown(targetHost);
                    RecordRecentPassed(targetHost);
                    _offscreenOrigin = "";
                    WebViewFetchResponse afterManual = await FetchOffscreenOnUiAsync(req, uri);
                    tcs.TrySetResult(afterManual);
                    return;
                }

                if (req.DirectShield)
                {
                    if (IsRecentlyPassed(targetHost))
                    {
                        WebViewFetchResponse fastReuse = await FetchOffscreenOnUiAsync(req, uri);
                        if (!fastReuse.CfChallenge)
                        {
                            tcs.TrySetResult(fastReuse);
                            return;
                        }
                    }

                    if (!req.Interactive)
                    {
                        tcs.TrySetResult(new WebViewFetchResponse
                        {
                            Ok = false,
                            StatusCode = 403,
                            Url = req.Url,
                            CfChallenge = true,
                            Error = "目标站 " + targetHost + " 开启了人机验证，请点击「过盾」在可见窗口中完成验证"
                        });
                        return;
                    }

                    if (IsInCancelCooldown(targetHost))
                    {
                        tcs.TrySetResult(new WebViewFetchResponse
                        {
                            Ok = false,
                            StatusCode = 403,
                            Url = req.Url,
                            CfChallenge = true,
                            ShieldCancelled = true,
                            Error = "已暂缓弹出 " + targetHost + " 验证窗口，请点击「过盾」手动验证"
                        });
                        return;
                    }

                    ShieldDialogResult directRes = await ShowInteractiveShieldOnUiAsync(req, uri, targetHost);
                    if (directRes.Cancelled)
                    {
                        RecordCancelCooldown(targetHost);
                        tcs.TrySetResult(new WebViewFetchResponse
                        {
                            Ok = false,
                            StatusCode = 403,
                            Url = req.Url,
                            CfChallenge = true,
                            ShieldCancelled = true,
                            Error = directRes.Error ?? ("已取消 " + targetHost + " 的人机验证")
                        });
                        return;
                    }
                    if (!directRes.Passed)
                    {
                        tcs.TrySetResult(new WebViewFetchResponse
                        {
                            Ok = false,
                            StatusCode = 403,
                            Url = req.Url,
                            CfChallenge = true,
                            BlockedHost = directRes.BlockedHost ?? "",
                            Error = directRes.Error ?? "人机验证未通过"
                        });
                        return;
                    }

                    ClearCancelCooldown(targetHost);
                    RecordRecentPassed(targetHost);
                    _offscreenOrigin = "";
                    WebViewFetchResponse afterDirect = await FetchOffscreenOnUiAsync(req, uri);
                    tcs.TrySetResult(afterDirect);
                    return;
                }

                WebViewFetchResponse first = await FetchOffscreenOnUiAsync(req, uri);
                if (!first.CfChallenge || !req.Interactive)
                {
                    tcs.TrySetResult(first);
                    return;
                }

                if (IsInCancelCooldown(targetHost))
                {
                    first.ShieldCancelled = true;
                    first.Error = "已暂缓弹出 " + targetHost + " 验证窗口，请点击「过盾」手动验证";
                    tcs.TrySetResult(first);
                    return;
                }

                ShieldDialogResult shieldRes = await ShowInteractiveShieldOnUiAsync(req, uri, targetHost);
                if (shieldRes.Cancelled)
                {
                    RecordCancelCooldown(targetHost);
                    tcs.TrySetResult(new WebViewFetchResponse
                    {
                        Ok = false,
                        StatusCode = first.StatusCode > 0 ? first.StatusCode : 403,
                        Url = req.Url,
                        CfChallenge = true,
                        ShieldCancelled = true,
                        Error = shieldRes.Error ?? ("已取消 " + targetHost + " 的人机验证")
                    });
                    return;
                }
                if (!shieldRes.Passed)
                {
                    tcs.TrySetResult(new WebViewFetchResponse
                    {
                        Ok = false,
                        StatusCode = first.StatusCode > 0 ? first.StatusCode : 403,
                        Url = req.Url,
                        CfChallenge = true,
                        BlockedHost = shieldRes.BlockedHost ?? "",
                        Error = shieldRes.Error ?? "人机验证未通过"
                    });
                    return;
                }

                ClearCancelCooldown(targetHost);
                RecordRecentPassed(targetHost);
                _offscreenOrigin = "";
                WebViewFetchResponse retry = await FetchOffscreenOnUiAsync(req, uri);
                tcs.TrySetResult(retry);
            }
            catch (Exception ex)
            {
                Log.Write("reader: webview bridge fetch err: " + ex.Message);
                tcs.TrySetResult(new WebViewFetchResponse
                {
                    Ok = false,
                    Url = req.Url,
                    Error = "WebView2 代抓异常：" + ex.Message
                });
            }
            finally
            {
                ScheduleIdleCleanupOnUi();
            }
        }

        private void EnsureDispatcherSyncContext()
        {
            if (!(SynchronizationContext.Current is DispatcherSynchronizationContext))
            {
                SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(_dispatcher));
            }
        }

        // ---------------------------------------------------------------- 离屏 WebView2 管理与抓取

        private async Task<CoreWebView2> EnsureOffscreenOnUiAsync()
        {
            if (_disposed) return null;
            if (_offscreenWeb != null && _offscreenWeb.CoreWebView2 != null)
                return _offscreenWeb.CoreWebView2;

            EnsureDispatcherSyncContext();
            CoreWebView2Environment env = await WebWallpaper.Environment();
            if (_disposed) return null;
            _offscreenEnv = env;

            Window win = new Window();
            win.Width = 800;
            win.Height = 600;
            win.WindowStyle = WindowStyle.None;
            win.ResizeMode = ResizeMode.NoResize;
            win.ShowInTaskbar = false;
            win.ShowActivated = false;
            win.Left = -4000;
            win.Top = 0;
            win.Title = "penguin-reader-fetcher";

            WebView2 web = new WebView2();
            win.Content = web;
            _offscreenWin = win;
            _offscreenWeb = web;
            win.Show();

            await web.EnsureCoreWebView2Async(env);
            if (_disposed || _offscreenWeb != web)
            {
                DisposeOffscreenOnUi();
                return null;
            }

            CoreWebView2 core = web.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            try { core.IsMuted = true; } catch (Exception) { }

            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
            {
                e.Handled = true;
            };

            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e)
            {
                OffscreenOp op = _activeOp;
                if (op == null) return;
                if (string.Equals(e.Uri, "about:blank", StringComparison.OrdinalIgnoreCase)) return;

                Uri navUri;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out navUri) || !IsNetworkScheme(navUri)) return;
                string host = VideoSniffer.NormalizeHost(navUri.Host);
                if (!VideoSniffer.IsHostAllowed(host, op.AllowedHosts))
                {
                    e.Cancel = true;
                    if (string.IsNullOrEmpty(op.BlockedHost)) op.BlockedHost = host;
                    Log.Write("reader: webview nav blocked host " + host);
                    if (op.NavDoneTcs != null && !op.NavDoneTcs.Task.IsCompleted)
                        op.NavDoneTcs.TrySetResult(false);
                    return;
                }
                op.LastNavUrl = e.Uri;
                op.DocUrls.Add(e.Uri);
            };

            core.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs e)
            {
                OffscreenOp op = _activeOp;
                if (op == null || _offscreenEnv == null) return;
                string url = e.Request != null ? e.Request.Uri : "";
                Uri resUri;
                if (!Uri.TryCreate(url, UriKind.Absolute, out resUri) || !IsNetworkScheme(resUri)) return;

                string host = VideoSniffer.NormalizeHost(resUri.Host);
                if (!IsSubresourceAllowed(host, op.AllowedHosts))
                {
                    e.Response = _offscreenEnv.CreateWebResourceResponse(null, 403, "Blocked", "");
                    bool isPrimaryTarget = op.IsNavMode
                        ? (e.ResourceContext == CoreWebView2WebResourceContext.Document
                            || (op.IsBinaryTarget && e.ResourceContext == CoreWebView2WebResourceContext.Image))
                        : (e.ResourceContext == CoreWebView2WebResourceContext.Fetch
                            || e.ResourceContext == CoreWebView2WebResourceContext.XmlHttpRequest);
                    if (isPrimaryTarget && string.IsNullOrEmpty(op.BlockedHost))
                        op.BlockedHost = host;
                    return;
                }

                if (e.ResourceContext == CoreWebView2WebResourceContext.Document)
                {
                    op.DocUrls.Add(url);
                }
                else if (!op.IsBinaryTarget && !VideoSniffer.IsHostAllowed(host, CloudflareExtraHosts))
                {
                    if (e.ResourceContext == CoreWebView2WebResourceContext.Image
                        || e.ResourceContext == CoreWebView2WebResourceContext.Media
                        || e.ResourceContext == CoreWebView2WebResourceContext.Font)
                    {
                        e.Response = _offscreenEnv.CreateWebResourceResponse(null, 204, "Skipped", "");
                    }
                }
            };

            core.WebResourceResponseReceived += delegate(object sender, CoreWebView2WebResourceResponseReceivedEventArgs e)
            {
                OffscreenOp op = _activeOp;
                if (op == null || !op.IsNavMode || op.Captured) return;
                string url = e.Request != null ? e.Request.Uri : "";
                if (string.IsNullOrEmpty(url)) return;

                int sc = e.Response != null ? e.Response.StatusCode : 0;
                if (sc >= 300 && sc < 400) return; // 跳过中间重定向响应

                bool isDoc = op.DocUrls.Contains(url)
                    || string.Equals(url, op.LastNavUrl, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(url, op.TargetUrl, StringComparison.OrdinalIgnoreCase);
                if (!isDoc) return;

                op.Captured = true;
                op.StatusCode = sc;
                op.FinalUrl = url;
                op.ResponseHeaders = ExtractWebViewResponseHeaders(e.Response);
                op.BodyTask = ReadWebViewResponseBytesAsync(e.Response);
                if (op.CaptureTcs != null && !op.CaptureTcs.Task.IsCompleted)
                    op.CaptureTcs.TrySetResult(true);
            };

            core.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs e)
            {
                OffscreenOp op = _activeOp;
                if (op != null && op.IsNavMode && op.NavDoneTcs != null && !op.NavDoneTcs.Task.IsCompleted)
                {
                    op.NavDoneTcs.TrySetResult(e.IsSuccess);
                }
            };

            core.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
            {
                OffscreenOp op = _activeOp;
                if (op == null || string.IsNullOrEmpty(op.PendingFetchId)) return;
                try
                {
                    string msgJson = e.TryGetWebMessageAsString();
                    if (string.IsNullOrEmpty(msgJson)) return;
                    JavaScriptSerializer ser = new JavaScriptSerializer();
                    ser.MaxJsonLength = 32 * 1024 * 1024;
                    Dictionary<string, object> obj = ser.DeserializeObject(msgJson) as Dictionary<string, object>;
                    if (obj == null) return;
                    if (!string.Equals(GetStr(obj, "__pwFetchId"), op.PendingFetchId, StringComparison.Ordinal)) return;
                    if (op.FetchMsgTcs != null && !op.FetchMsgTcs.Task.IsCompleted)
                        op.FetchMsgTcs.TrySetResult(msgJson);
                }
                catch (Exception) { }
            };

            return core;
        }

        private async Task<WebViewFetchResponse> FetchOffscreenOnUiAsync(WebViewFetchRequest req, Uri targetUri)
        {
            CoreWebView2 core = await EnsureOffscreenOnUiAsync();
            if (core == null)
                return new WebViewFetchResponse { Ok = false, Url = req.Url, Error = "离屏 WebView2 初始化失败" };

            string targetOrigin = targetUri.GetLeftPart(UriPartial.Authority);
            bool isGetOrHead = string.Equals(req.Method, "GET", StringComparison.OrdinalIgnoreCase)
                || string.Equals(req.Method, "HEAD", StringComparison.OrdinalIgnoreCase);

            // 1. 若当前已在同源页面，优先走页面内 fetch（零整页重载，保留二进制/GBK 原字节）
            if (string.Equals(_offscreenOrigin, targetOrigin, StringComparison.OrdinalIgnoreCase))
            {
                WebViewFetchResponse fast = await FetchViaInPageScriptAsync(core, req);
                if (fast != null) return fast;
            }

            // 2. 非同源 POST 请求：先导航到同源首页建立上下文，再走页面内 fetch
            if (!isGetOrHead)
            {
                WebViewFetchRequest anchorReq = new WebViewFetchRequest
                {
                    Url = targetOrigin + "/",
                    Method = "GET",
                    Headers = req.Headers,
                    AllowedHosts = req.AllowedHosts,
                    SourceId = req.SourceId,
                    TimeoutMs = req.TimeoutMs
                };
                WebViewFetchResponse anchorResp = await FetchByNavigateOnUiAsync(core, anchorReq, targetOrigin);
                if (!anchorResp.Ok || anchorResp.CfChallenge)
                    return anchorResp;

                WebViewFetchResponse postRes = await FetchViaInPageScriptAsync(core, req);
                if (postRes != null) return postRes;
                return new WebViewFetchResponse { Ok = false, Url = req.Url, Error = "POST 请求无法在浏览器上下文中执行" };
            }

            // 3. 首次或跨域 GET：直接导航并捕获主文档原始响应字节
            return await FetchByNavigateOnUiAsync(core, req, targetOrigin);
        }

        private async Task<WebViewFetchResponse> FetchViaInPageScriptAsync(CoreWebView2 core, WebViewFetchRequest req)
        {
            OffscreenOp op = new OffscreenOp();
            op.TargetUrl = req.Url;
            op.AllowedHosts = req.AllowedHosts;
            op.IsBinaryTarget = true;
            op.PendingFetchId = Guid.NewGuid().ToString("N");
            op.FetchMsgTcs = new TaskCompletionSource<string>();
            _activeOp = op;

            try
            {
                JavaScriptSerializer ser = new JavaScriptSerializer();
                Dictionary<string, string> safeHdrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                if (req.Headers != null)
                {
                    foreach (KeyValuePair<string, string> kv in req.Headers)
                    {
                        string k = (kv.Key ?? "").Trim();
                        if (k.Length == 0) continue;
                        // 禁止覆盖 User-Agent / Cookie / Host 等受保护浏览器头
                        if (string.Equals(k, "user-agent", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(k, "cookie", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(k, "host", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(k, "referer", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(k, "origin", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(k, "content-length", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(k, "accept-encoding", StringComparison.OrdinalIgnoreCase))
                            continue;
                        safeHdrs[k] = kv.Value ?? "";
                    }
                }

                string js = "(function(){"
                    + "var id=" + ser.Serialize(op.PendingFetchId) + ";"
                    + "var url=" + ser.Serialize(req.Url) + ";"
                    + "var method=" + ser.Serialize(req.Method) + ";"
                    + "var hdrs=" + ser.Serialize(safeHdrs) + ";"
                    + "var bodyB64=" + ser.Serialize(req.BodyBase64 ?? "") + ";"
                    + "(async function(){"
                    + "try{"
                    + "var opts={method:method,credentials:'include',redirect:'follow',headers:hdrs};"
                    + "if(bodyB64&&method!=='GET'&&method!=='HEAD'){"
                    + "var bin=atob(bodyB64);var arr=new Uint8Array(bin.length);"
                    + "for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);"
                    + "opts.body=arr;"
                    + "}"
                    + "var r=await fetch(url,opts);"
                    + "var rh={};r.headers.forEach(function(v,k){rh[k]=v;});"
                    + "var buf=new Uint8Array(await r.arrayBuffer());"
                    + "var chunks=[];for(var j=0;j<buf.length;j+=8192){"
                    + "chunks.push(String.fromCharCode.apply(null,buf.subarray(j,j+8192)));"
                    + "}"
                    + "var outB64=btoa(chunks.join(''));"
                    + "window.chrome.webview.postMessage(JSON.stringify({__pwFetchId:id,ok:true,statusCode:r.status,url:r.url||url,headers:rh,bodyBase64:outB64}));"
                    + "}catch(err){"
                    + "window.chrome.webview.postMessage(JSON.stringify({__pwFetchId:id,ok:false,error:String(err&&err.message||err)}));"
                    + "}"
                    + "})();"
                    + "return 'ok';"
                    + "})();";

                await core.ExecuteScriptAsync(js);
                Task done = await Task.WhenAny(op.FetchMsgTcs.Task, Task.Delay(req.TimeoutMs));
                if (!string.IsNullOrEmpty(op.BlockedHost))
                {
                    return new WebViewFetchResponse
                    {
                        Ok = false,
                        BlockedHost = op.BlockedHost,
                        Error = "白名单拦截重定向域名：" + op.BlockedHost
                    };
                }
                if (done != op.FetchMsgTcs.Task)
                    return null;

                string msgJson = await op.FetchMsgTcs.Task;
                if (!string.IsNullOrEmpty(op.BlockedHost))
                {
                    return new WebViewFetchResponse
                    {
                        Ok = false,
                        Url = req.Url,
                        BlockedHost = op.BlockedHost,
                        Error = "白名单拦截重定向域名：" + op.BlockedHost
                    };
                }
                ser.MaxJsonLength = 32 * 1024 * 1024;
                Dictionary<string, object> parsed = ser.DeserializeObject(msgJson) as Dictionary<string, object>;
                if (parsed == null || !GetBool(parsed, "ok", false))
                    return null; // CORS 或脚本拦截时自动回退到导航捕获

                int statusCode = GetInt(parsed, "statusCode", 0);
                string finalUrl = GetStr(parsed, "url");
                if (string.IsNullOrEmpty(finalUrl)) finalUrl = req.Url;
                string bodyB64 = GetStr(parsed, "bodyBase64");
                byte[] bodyBytes = string.IsNullOrEmpty(bodyB64) ? new byte[0] : Convert.FromBase64String(bodyB64);

                Dictionary<string, string> rawHdrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                object rhObj;
                if (parsed.TryGetValue("headers", out rhObj) && rhObj is Dictionary<string, object>)
                {
                    foreach (KeyValuePair<string, object> kv in (Dictionary<string, object>)rhObj)
                        rawHdrs[kv.Key] = kv.Value == null ? "" : Convert.ToString(kv.Value, CultureInfo.InvariantCulture);
                }

                bool isCf = IsCloudflareChallengeResponse(statusCode, rawHdrs, bodyBytes);
                return new WebViewFetchResponse
                {
                    Ok = !isCf && statusCode > 0,
                    StatusCode = statusCode,
                    Url = finalUrl,
                    Headers = SanitizeResponseHeaders(rawHdrs),
                    BodyBase64 = bodyB64,
                    CfChallenge = isCf,
                    ViaWebView = true
                };
            }
            catch (Exception)
            {
                return null;
            }
            finally
            {
                if (_activeOp == op) _activeOp = null;
            }
        }

        private async Task<WebViewFetchResponse> FetchByNavigateOnUiAsync(CoreWebView2 core, WebViewFetchRequest req, string targetOrigin)
        {
            OffscreenOp op = new OffscreenOp();
            op.IsNavMode = true;
            op.TargetUrl = req.Url;
            op.LastNavUrl = req.Url;
            op.AllowedHosts = req.AllowedHosts;
            op.IsBinaryTarget = req.Headers != null && req.Headers.ContainsKey("accept")
                && req.Headers["accept"].IndexOf("image/", StringComparison.OrdinalIgnoreCase) >= 0;
            op.CaptureTcs = new TaskCompletionSource<bool>();
            op.NavDoneTcs = new TaskCompletionSource<bool>();
            op.DocUrls.Add(req.Url);
            _activeOp = op;

            try
            {
                NavigateWithOptionalReferer(core, _offscreenEnv, req.Url, req.Headers);

                Task waitDone = await Task.WhenAny(op.CaptureTcs.Task, op.NavDoneTcs.Task, Task.Delay(req.TimeoutMs));
                if (!string.IsNullOrEmpty(op.BlockedHost))
                {
                    return new WebViewFetchResponse
                    {
                        Ok = false,
                        Url = req.Url,
                        BlockedHost = op.BlockedHost,
                        Error = "白名单拦截重定向域名：" + op.BlockedHost
                    };
                }

                if (!op.Captured && waitDone != op.CaptureTcs.Task && waitDone != op.NavDoneTcs.Task)
                {
                    try { core.Stop(); } catch (Exception) { }
                    return new WebViewFetchResponse
                    {
                        Ok = false,
                        Url = req.Url,
                        Error = "WebView2 请求超时（" + (req.TimeoutMs / 1000).ToString(CultureInfo.InvariantCulture) + "s）"
                    };
                }

                // 稍等响应事件落地
                if (!op.Captured)
                {
                    await Task.Delay(120);
                }

                if (!op.Captured)
                {
                    return new WebViewFetchResponse
                    {
                        Ok = false,
                        Url = req.Url,
                        Error = "WebView2 未捕获到页面响应"
                    };
                }

                byte[] bodyBytes = new byte[0];
                if (op.BodyTask != null)
                {
                    Task bodyWait = await Task.WhenAny(op.BodyTask, Task.Delay(5000));
                    if (bodyWait == op.BodyTask)
                        bodyBytes = await op.BodyTask;
                }
                try { core.Stop(); } catch (Exception) { }

                string finalUrl = string.IsNullOrEmpty(op.FinalUrl) ? req.Url : op.FinalUrl;
                Uri finalUri;
                if (Uri.TryCreate(finalUrl, UriKind.Absolute, out finalUri) && IsNetworkScheme(finalUri))
                    _offscreenOrigin = finalUri.GetLeftPart(UriPartial.Authority);
                else
                    _offscreenOrigin = targetOrigin;

                bool isCf = IsCloudflareChallengeResponse(op.StatusCode, op.ResponseHeaders, bodyBytes);
                if (isCf) _offscreenOrigin = "";

                return new WebViewFetchResponse
                {
                    Ok = !isCf && op.StatusCode > 0,
                    StatusCode = op.StatusCode,
                    Url = finalUrl,
                    Headers = SanitizeResponseHeaders(op.ResponseHeaders),
                    BodyBase64 = bodyBytes.Length > 0 ? Convert.ToBase64String(bodyBytes) : "",
                    CfChallenge = isCf,
                    ViaWebView = true
                };
            }
            finally
            {
                if (_activeOp == op) _activeOp = null;
            }
        }

        private static void NavigateWithOptionalReferer(
            CoreWebView2 core,
            CoreWebView2Environment env,
            string url,
            Dictionary<string, string> headers)
        {
            string referer = "";
            if (headers != null)
            {
                foreach (KeyValuePair<string, string> kv in headers)
                {
                    if (string.Equals(kv.Key, "referer", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(kv.Value))
                    {
                        referer = kv.Value;
                        break;
                    }
                }
            }
            if (!string.IsNullOrEmpty(referer) && env != null)
            {
                CoreWebView2WebResourceRequest navReq = env.CreateWebResourceRequest(url, "GET", null, "Referer: " + referer);
                core.NavigateWithWebResourceRequest(navReq);
            }
            else
            {
                core.Navigate(url);
            }
        }

        private static Dictionary<string, string> ExtractWebViewResponseHeaders(CoreWebView2WebResourceResponseView response)
        {
            Dictionary<string, string> outMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (response == null || response.Headers == null) return outMap;
            try
            {
                foreach (KeyValuePair<string, string> cur in response.Headers)
                {
                    if (!string.IsNullOrEmpty(cur.Key))
                    {
                        string existing;
                        if (outMap.TryGetValue(cur.Key, out existing))
                            outMap[cur.Key] = existing + "; " + (cur.Value ?? "");
                        else
                            outMap[cur.Key] = cur.Value ?? "";
                    }
                }
            }
            catch (Exception) { }
            return outMap;
        }

        private static async Task<byte[]> ReadWebViewResponseBytesAsync(CoreWebView2WebResourceResponseView response)
        {
            if (response == null) return new byte[0];
            try
            {
                using (Stream s = await response.GetContentAsync())
                {
                    if (s == null) return new byte[0];
                    using (MemoryStream ms = new MemoryStream())
                    {
                        byte[] buf = new byte[16384];
                        int total = 0;
                        int read;
                        while ((read = await s.ReadAsync(buf, 0, buf.Length)) > 0)
                        {
                            total += read;
                            if (total > MaxResponseBytes) break;
                            ms.Write(buf, 0, read);
                        }
                        return ms.ToArray();
                    }
                }
            }
            catch (Exception)
            {
                return new byte[0];
            }
        }

        // ---------------------------------------------------------------- 可见人工过盾弹窗

        public static VisibleShieldWindowParts CreateVisibleShieldWindow(
            string title,
            string tipText,
            bool showContinueButton)
        {
            Window win = new Window();
            win.Width = 960;
            win.Height = 680;
            win.MinWidth = 640;
            win.MinHeight = 480;
            win.WindowStartupLocation = WindowStartupLocation.CenterScreen;
            win.ShowInTaskbar = true;
            win.Topmost = false;
            win.Title = title ?? "人机验证";

            DockPanel root = new DockPanel();
            Border banner = new Border();
            banner.Background = new SolidColorBrush(Color.FromRgb(245, 247, 250));
            banner.BorderBrush = new SolidColorBrush(Color.FromRgb(220, 226, 234));
            banner.BorderThickness = new Thickness(0, 0, 0, 1);
            banner.Padding = new Thickness(12, 8, 12, 8);
            DockPanel.SetDock(banner, Dock.Top);

            DockPanel bar = new DockPanel();
            StackPanel btns = new StackPanel();
            btns.Orientation = Orientation.Horizontal;
            DockPanel.SetDock(btns, Dock.Right);

            Button btnContinue = null;
            if (showContinueButton)
            {
                btnContinue = new Button();
                btnContinue.Content = "我已完成验证，继续";
                btnContinue.Padding = new Thickness(12, 5, 12, 5);
                btnContinue.Margin = new Thickness(0, 0, 8, 0);
                btns.Children.Add(btnContinue);
            }

            Button btnCancel = new Button();
            btnCancel.Content = "取消";
            btnCancel.Padding = new Thickness(12, 5, 12, 5);
            btns.Children.Add(btnCancel);

            TextBlock tip = new TextBlock();
            tip.Text = tipText ?? "";
            tip.VerticalAlignment = VerticalAlignment.Center;
            tip.TextWrapping = TextWrapping.Wrap;
            tip.Margin = new Thickness(0, 0, 12, 0);
            tip.Foreground = new SolidColorBrush(Color.FromRgb(45, 55, 72));

            bar.Children.Add(btns);
            bar.Children.Add(tip);
            banner.Child = bar;

            WebView2 web = new WebView2();
            root.Children.Add(banner);
            root.Children.Add(web);
            win.Content = root;

            return new VisibleShieldWindowParts
            {
                Window = win,
                WebView = web,
                TipText = tip,
                ContinueButton = btnContinue,
                CancelButton = btnCancel
            };
        }

        private async Task<ShieldDialogResult> ShowInteractiveShieldOnUiAsync(WebViewFetchRequest req, Uri startUri, string targetHost)
        {
            EnsureDispatcherSyncContext();
            CoreWebView2Environment env = await WebWallpaper.Environment();
            if (_disposed)
                return new ShieldDialogResult { Cancelled = true, Error = "应用已关闭" };

            TaskCompletionSource<ShieldDialogResult> doneTcs = new TaskCompletionSource<ShieldDialogResult>();
            DispatcherTimer probeTimer = null;
            DispatcherTimer timeoutTimer = null;
            int lastMainStatus = 0;
            int stablePasses = 0;
            bool finished = false;

            string label = string.IsNullOrEmpty(req.SourceName) ? targetHost : req.SourceName;
            VisibleShieldWindowParts parts = CreateVisibleShieldWindow(
                "人机验证 - " + label + " (" + targetHost + ")",
                "检测到网站人机验证，请在下方手动完成验证；验证通过后会自动关闭并继续抓取。",
                true);
            Window win = parts.Window;
            WebView2 web = parts.WebView;
            Button btnContinue = parts.ContinueButton;
            Button btnCancel = parts.CancelButton;

            _interactiveWin = win;
            _interactiveWeb = web;

            Action<ShieldDialogResult> finish = delegate(ShieldDialogResult r)
            {
                if (finished) return;
                finished = true;
                if (probeTimer != null) { try { probeTimer.Stop(); } catch (Exception) { } }
                if (timeoutTimer != null) { try { timeoutTimer.Stop(); } catch (Exception) { } }
                DisposeInteractiveOnUi();
                doneTcs.TrySetResult(r);
            };

            btnContinue.Click += delegate
            {
                finish(new ShieldDialogResult { Passed = true });
            };
            btnCancel.Click += delegate
            {
                finish(new ShieldDialogResult { Cancelled = true, Error = "已取消 " + targetHost + " 的人机验证" });
            };
            win.Closing += delegate
            {
                if (!finished)
                {
                    finish(new ShieldDialogResult { Cancelled = true, Error = "已关闭 " + targetHost + " 人机验证窗口" });
                }
            };

            try
            {
                win.Show();
                win.Activate();

                await web.EnsureCoreWebView2Async(env);
                if (finished || _disposed)
                {
                    DisposeInteractiveOnUi();
                    return await doneTcs.Task;
                }

                CoreWebView2 core = web.CoreWebView2;
                try { core.IsMuted = true; } catch (Exception) { }
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.IsStatusBarEnabled = true;
                core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);

                core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
                {
                    e.Handled = true;
                };

                core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e)
                {
                    Uri navUri;
                    if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out navUri) || !IsNetworkScheme(navUri)) return;
                    string host = VideoSniffer.NormalizeHost(navUri.Host);
                    if (!IsSubresourceAllowed(host, req.AllowedHosts))
                    {
                        e.Cancel = true;
                        Log.Write("reader: shield window blocked nav host " + host);
                    }
                };

                core.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs e)
                {
                    string url = e.Request != null ? e.Request.Uri : "";
                    Uri resUri;
                    if (!Uri.TryCreate(url, UriKind.Absolute, out resUri) || !IsNetworkScheme(resUri)) return;
                    string host = VideoSniffer.NormalizeHost(resUri.Host);
                    if (!IsSubresourceAllowed(host, req.AllowedHosts))
                    {
                        e.Response = env.CreateWebResourceResponse(null, 403, "Blocked", "");
                    }
                };

                core.WebResourceResponseReceived += delegate(object sender, CoreWebView2WebResourceResponseReceivedEventArgs e)
                {
                    string url = e.Request != null ? e.Request.Uri : "";
                    Uri resUri;
                    if (!Uri.TryCreate(url, UriKind.Absolute, out resUri) || !IsNetworkScheme(resUri)) return;
                    string host = VideoSniffer.NormalizeHost(resUri.Host);
                    if (!VideoSniffer.IsHostAllowed(host, req.AllowedHosts)) return;

                    int sc = e.Response != null ? e.Response.StatusCode : 0;
                    if (sc > 0 && (sc < 300 || sc >= 400))
                    {
                        if (string.Equals(url, core.Source, StringComparison.OrdinalIgnoreCase)
                            || string.Equals(url, req.Url, StringComparison.OrdinalIgnoreCase))
                        {
                            lastMainStatus = sc;
                            if (sc == 403 || sc == 503 || sc == 429) stablePasses = 0;
                        }
                    }
                };

                // 只读状态探测：绝不修改 DOM 或自动点击页面元素
                Func<Task> probeOnce = async delegate
                {
                    if (finished || _disposed || _interactiveWeb == null || _interactiveWeb.CoreWebView2 == null) return;
                    try
                    {
                        string curSrc = _interactiveWeb.CoreWebView2.Source ?? "";
                        Uri curUri;
                        if (!Uri.TryCreate(curSrc, UriKind.Absolute, out curUri) || !IsNetworkScheme(curUri)) return;
                        string curHost = VideoSniffer.NormalizeHost(curUri.Host);
                        if (!VideoSniffer.IsHostAllowed(curHost, req.AllowedHosts)) return;

                        string probeScript = "(function(){"
                            + "var rawTitle=(document.title||'').replace(/\\s+/g,' ').trim();"
                            + "var t=rawTitle.toLowerCase();"
                            + "var titleChl=/^(?:人机(?:身份)?验证|正在进行人机验证|安全(?:验证|校验|检查)|访问(?:安全)?验证|防刷验证|滑动验证|行为验证|human verification|verify you are human|bot verification|security verification)(?:\\s*[-–—|·_].*)?$/i.test(rawTitle);"
                            + "var hasChl=!!(titleChl"
                            + "||document.getElementById('challenge-running')"
                            + "||document.getElementById('challenge-form')"
                            + "||document.querySelector('iframe[src*=\"challenges.cloudflare.com\"]')"
                            + "||typeof window._cf_chl_opt!=='undefined'"
                            + "||t.indexOf('just a moment')>=0"
                            + "||t.indexOf('attention required')>=0);"
                            + "return JSON.stringify({ready:document.readyState||'',hasChl:hasChl});"
                            + "})();";

                        string raw = await _interactiveWeb.CoreWebView2.ExecuteScriptAsync(probeScript);
                        if (finished || string.IsNullOrEmpty(raw) || raw == "null") return;

                        JavaScriptSerializer ser = new JavaScriptSerializer();
                        string inner = ser.Deserialize<string>(raw);
                        if (string.IsNullOrEmpty(inner)) return;
                        Dictionary<string, object> info = ser.DeserializeObject(inner) as Dictionary<string, object>;
                        if (info == null) return;

                        bool hasChl = GetBool(info, "hasChl", true);
                        string ready = GetStr(info, "ready");
                        bool readyOk = string.Equals(ready, "interactive", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(ready, "complete", StringComparison.OrdinalIgnoreCase);

                        if (!hasChl && readyOk && lastMainStatus >= 200 && lastMainStatus < 400)
                        {
                            stablePasses++;
                            if (stablePasses >= 2)
                            {
                                finish(new ShieldDialogResult { Passed = true });
                            }
                        }
                        else
                        {
                            stablePasses = 0;
                        }
                    }
                    catch (Exception) { }
                };

                core.NavigationCompleted += async delegate(object sender, CoreWebView2NavigationCompletedEventArgs e)
                {
                    if (e.IsSuccess && lastMainStatus == 0) lastMainStatus = 200;
                    await probeOnce();
                };

                probeTimer = new DispatcherTimer(DispatcherPriority.Normal, _dispatcher);
                probeTimer.Interval = TimeSpan.FromMilliseconds(800);
                probeTimer.Tick += async delegate
                {
                    await probeOnce();
                };
                probeTimer.Start();

                timeoutTimer = new DispatcherTimer(DispatcherPriority.Normal, _dispatcher);
                timeoutTimer.Interval = TimeSpan.FromSeconds(InteractiveTimeoutSeconds);
                timeoutTimer.Tick += delegate
                {
                    finish(new ShieldDialogResult { Cancelled = true, Error = "人机验证超时（120 秒未完成）" });
                };
                timeoutTimer.Start();

                // 过盾优先打开目标页（POST 源则先打开同源根页面过盾）
                string shieldUrl = string.Equals(req.Method, "GET", StringComparison.OrdinalIgnoreCase)
                    ? startUri.ToString()
                    : (startUri.GetLeftPart(UriPartial.Authority) + "/");
                NavigateWithOptionalReferer(core, env, shieldUrl, req.Headers);

                return await doneTcs.Task;
            }
            catch (Exception ex)
            {
                ShieldDialogResult failRes = new ShieldDialogResult
                {
                    Cancelled = false,
                    Error = "打开人机验证窗口失败：" + ex.Message
                };
                finish(failRes);
                return failRes;
            }
        }

        // ---------------------------------------------------------------- 空闲与资源清理

        private void StopIdleTimerOnUi()
        {
            if (_idleTimer != null)
            {
                try { _idleTimer.Stop(); } catch (Exception) { }
            }
        }

        private void ScheduleIdleCleanupOnUi()
        {
            if (_disposed || _offscreenWeb == null) return;
            if (_idleTimer == null)
            {
                _idleTimer = new DispatcherTimer(DispatcherPriority.Background, _dispatcher);
                _idleTimer.Interval = TimeSpan.FromSeconds(OffscreenIdleSeconds);
                _idleTimer.Tick += delegate
                {
                    _idleTimer.Stop();
                    if (_activeOp == null) DisposeOffscreenOnUi();
                };
            }
            _idleTimer.Stop();
            _idleTimer.Start();
        }

        private void DisposeOffscreenOnUi()
        {
            StopIdleTimerOnUi();
            _offscreenOrigin = "";
            _offscreenEnv = null;
            WebView2 web = _offscreenWeb;
            _offscreenWeb = null;
            Window win = _offscreenWin;
            _offscreenWin = null;
            if (web != null) { try { web.Dispose(); } catch (Exception) { } }
            if (win != null) { try { win.Close(); } catch (Exception) { } }
        }

        private void DisposeInteractiveOnUi()
        {
            WebView2 web = _interactiveWeb;
            _interactiveWeb = null;
            Window win = _interactiveWin;
            _interactiveWin = null;
            if (web != null) { try { web.Dispose(); } catch (Exception) { } }
            if (win != null) { try { win.Close(); } catch (Exception) { } }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            TcpListener listener = _listener;
            _listener = null;
            if (listener != null)
            {
                try { listener.Stop(); } catch (Exception) { }
            }
            try
            {
                if (_dispatcher.CheckAccess())
                {
                    DisposeInteractiveOnUi();
                    DisposeOffscreenOnUi();
                }
                else
                {
                    _dispatcher.BeginInvoke((Action)delegate
                    {
                        DisposeInteractiveOnUi();
                        DisposeOffscreenOnUi();
                    });
                }
            }
            catch (Exception) { }
            try { _gate.Dispose(); } catch (Exception) { }
        }

        // ---------------------------------------------------------------- JSON 辅助

        private static string GetStr(Dictionary<string, object> map, string key)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return "";
            return Convert.ToString(val, CultureInfo.InvariantCulture) ?? "";
        }

        private static int GetInt(Dictionary<string, object> map, string key, int fallback)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return fallback;
            try { return Convert.ToInt32(val, CultureInfo.InvariantCulture); }
            catch (Exception) { return fallback; }
        }

        private static bool GetBool(Dictionary<string, object> map, string key, bool fallback)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return fallback;
            if (val is bool) return (bool)val;
            bool parsed;
            if (bool.TryParse(Convert.ToString(val, CultureInfo.InvariantCulture), out parsed)) return parsed;
            return fallback;
        }
    }
}
