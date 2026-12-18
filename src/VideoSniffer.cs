using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;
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
    internal sealed class VideoSniffRequest
    {
        public string ReqId = "";
        public string SourceId = "";
        public string PageUrl = "";
        public string Match = "";
        public int TimeoutMs = 15000;
        public bool Interactive;
        public List<string> AllowedHosts = new List<string>();
        public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    }

    internal sealed class VideoSniffResult
    {
        public string ReqId = "";
        public bool Ok;
        public string Url = "";
        public string ContentType = "";
        public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public string Error = "";
        public string BlockedHost = "";
        public bool ChallengeRequired;
    }

    /// <summary>
    /// §3.5 V2 隐藏 WebView2 嗅探器：
    /// 复用 WebWallpaper.Environment() 在离屏隐藏窗口内加载目标页，
    /// 对主导航与全部子资源执行与 Node 边车同构的纯严格静态 allowedHosts 白名单，
    /// 命中媒体直链或超时后立即销毁窗口与控制器释放内存，不在后台常驻。
    /// </summary>
    internal sealed class VideoSniffer : IDisposable
    {
        private static readonly string[] ForwardHeaderNames = new string[]
        {
            "Referer", "User-Agent", "Origin", "Cookie", "Authorization"
        };

        private static readonly Regex DefaultMediaUrlRegex = new Regex(
            @"(?:\.(?:m3u8|mp4|flv)(?:$|[?#]))|(?:/hls/.*\.m3u8)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex WrapperParserQueryRegex = new Regex(
            @"(?:^|[?&])(?:url|v|play|src|link)=https?(?::\/\/|%3a%2f%2f)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex QueryFilenameMediaRegex = new Regex(
            @"(?:^|[?&;])filename\*?=(?:UTF-8'')?[^&#""';\s]*\.(?:m3u8|mp4|flv|webm)(?:[&#""';\s]|$)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex ContentDispositionMediaRegex = new Regex(
            @"\.(?:m3u8|mp4|flv|webm)(?:[""';\s]|$)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex HumanVerifyTitleRegex = new Regex(
            @"(?:人机验证|安全验证|滑块验证|访问验证|Just a moment|Attention Required|Verify you are human|Checking your browser|One more step)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex NonVideoExtRegex = new Regex(
            @"\.(?:html?|php|aspx?|jsp|js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|json|xml|txt)(?:$|[?#])",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private const int AutoPromoteAfterNavMs = 4500;
        private const int AutoPromoteHardMs = 8000;

        private readonly Dispatcher _dispatcher;
        private bool _disposed;
        private int _activeGen;
        private int _completingGen;
        private Window _window;
        private WebView2 _web;
        private DispatcherTimer _timer;
        private DispatcherTimer _promoteTimer;
        private TaskCompletionSource<VideoSniffResult> _tcs;

        public event Action<string, string> InteractivePromoted;

        public VideoSniffer(Dispatcher dispatcher)
        {
            _dispatcher = dispatcher;
        }

        // ---------------------------------------------------------------- 纯静态白名单与匹配工具

        public static string NormalizeHost(string raw)
        {
            string h = (raw ?? "").Trim().ToLowerInvariant();
            if (h.Length == 0) return "";
            if (h.StartsWith("[", StringComparison.Ordinal) && h.EndsWith("]", StringComparison.Ordinal) && h.Length > 2)
                h = h.Substring(1, h.Length - 2);
            int colon = h.IndexOf(':');
            if (colon > 0 && h.IndexOf(':', colon + 1) < 0)
                h = h.Substring(0, colon);
            return h.TrimEnd('.');
        }

        public static bool IsPrivateOrLoopbackHost(string rawHost)
        {
            string host = NormalizeHost(rawHost);
            if (host.Length == 0) return true;
            if (host == "localhost" || host.EndsWith(".localhost", StringComparison.Ordinal)) return true;

            IPAddress ip;
            if (!IPAddress.TryParse(host, out ip)) return false;

            if (ip.AddressFamily == AddressFamily.InterNetwork)
                return IsPrivateIPv4Bytes(ip.GetAddressBytes());

            if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.IPv6None)) return true;
                byte[] b = ip.GetAddressBytes();
                // IPv4-mapped ::ffff:a.b.c.d
                bool isMapped = true;
                for (int i = 0; i < 10; i++)
                {
                    if (b[i] != 0) { isMapped = false; break; }
                }
                if (isMapped && b[10] == 0xff && b[11] == 0xff)
                {
                    byte[] v4 = new byte[] { b[12], b[13], b[14], b[15] };
                    return IsPrivateIPv4Bytes(v4);
                }
                // fc00::/7 (ULA)
                if ((b[0] & 0xfe) == 0xfc) return true;
                // fe80::/10 (link-local)
                if (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) return true;
                // :: unspecified
                bool allZero = true;
                for (int i = 0; i < b.Length; i++)
                {
                    if (b[i] != 0) { allZero = false; break; }
                }
                if (allZero) return true;
            }
            return false;
        }

        private static bool IsPrivateIPv4Bytes(byte[] b)
        {
            if (b == null || b.Length != 4) return true;
            byte a = b[0];
            byte c = b[1];
            if (a == 0) return true;                               // 0.0.0.0/8
            if (a == 10) return true;                              // 10.0.0.0/8
            if (a == 127) return true;                             // 127.0.0.0/8
            if (a == 169 && c == 254) return true;                 // 169.254.0.0/16
            if (a == 172 && c >= 16 && c <= 31) return true;       // 172.16.0.0/12
            if (a == 192 && c == 168) return true;                 // 192.168.0.0/16
            if (a == 100 && c >= 64 && c <= 127) return true;      // 100.64.0.0/10
            return false;
        }

        public static List<string> BuildAllowedHosts(string pageUrl, IList<string> rawHosts)
        {
            List<string> outList = new List<string>();
            if (rawHosts != null)
            {
                for (int i = 0; i < rawHosts.Count; i++)
                {
                    string h = NormalizeHost(rawHosts[i]);
                    if (h.Length > 0 && !outList.Contains(h)) outList.Add(h);
                }
            }
            Uri pageUri;
            if (!string.IsNullOrEmpty(pageUrl) && Uri.TryCreate(pageUrl, UriKind.Absolute, out pageUri))
            {
                string ph = NormalizeHost(pageUri.Host);
                if (ph.Length > 0 && !outList.Contains(ph)) outList.Add(ph);
            }
            return outList;
        }

        public static bool IsHostAllowed(string rawHost, IList<string> allowedHosts)
        {
            string host = NormalizeHost(rawHost);
            if (host.Length == 0 || allowedHosts == null || allowedHosts.Count == 0) return false;
            bool isPriv = IsPrivateOrLoopbackHost(host);
            for (int i = 0; i < allowedHosts.Count; i++)
            {
                string pat = NormalizeHost(allowedHosts[i]);
                if (pat.Length == 0) continue;
                if (pat == host) return true;
                if (pat.StartsWith("*.", StringComparison.Ordinal) && pat.Length > 2)
                {
                    if (isPriv) continue; // 通配符禁止匹配私网/回环 IP
                    string suffix = pat.Substring(1); // ".domain.com"
                    if (host.EndsWith(suffix, StringComparison.Ordinal) && host.Length > suffix.Length)
                        return true;
                }
            }
            return false;
        }

        public static string StripQueryAndFragment(string url)
        {
            string u = (url ?? "").Trim();
            if (u.Length == 0) return "";
            Uri parsed;
            if (Uri.TryCreate(u, UriKind.Absolute, out parsed))
                return parsed.GetLeftPart(UriPartial.Path);
            int cut = u.IndexOfAny(new char[] { '?', '#' });
            return cut >= 0 ? u.Substring(0, cut) : u;
        }

        private static string NormalizeMediaType(string contentType)
        {
            string ct = (contentType ?? "").Trim().ToLowerInvariant();
            if (ct.Length == 0) return "";
            int semi = ct.IndexOf(';');
            if (semi >= 0) ct = ct.Substring(0, semi).Trim();
            return ct;
        }

        public static bool IsMediaContentType(string contentType)
        {
            string ct = NormalizeMediaType(contentType);
            if (ct.Length == 0) return false;
            return ct.Contains("mpegurl")
                || ct.StartsWith("video/", StringComparison.Ordinal)
                || ct == "application/mp4"
                || ct == "application/dash+xml";
        }

        public static bool IsDisallowedContentType(string contentType)
        {
            string ct = NormalizeMediaType(contentType);
            if (ct.Length == 0) return false;
            if (ct == "text/html"
                || ct == "application/xhtml+xml"
                || ct == "text/css"
                || ct == "application/json"
                || ct.EndsWith("+json", StringComparison.Ordinal)
                || ct.Contains("javascript")
                || ct.Contains("ecmascript")
                || ct.StartsWith("image/", StringComparison.Ordinal)
                || ct.StartsWith("font/", StringComparison.Ordinal)
                || ct == "application/xml"
                || ct == "text/xml")
                return true;
            return false;
        }

        private static bool IsNonMediaResourceContext(CoreWebView2WebResourceContext ctx)
        {
            return ctx == CoreWebView2WebResourceContext.Document
                || ctx == CoreWebView2WebResourceContext.Stylesheet
                || ctx == CoreWebView2WebResourceContext.Script
                || ctx == CoreWebView2WebResourceContext.Image
                || ctx == CoreWebView2WebResourceContext.Font;
        }

        private static bool IsSamePageWithoutFragment(string a, string b)
        {
            string sa = (a ?? "").Trim();
            string sb = (b ?? "").Trim();
            int ha = sa.IndexOf('#');
            if (ha >= 0) sa = sa.Substring(0, ha);
            int hb = sb.IndexOf('#');
            if (hb >= 0) sb = sb.Substring(0, hb);
            return string.Equals(sa, sb, StringComparison.Ordinal);
        }

        public static bool IsWrapperParserUrl(string url)
        {
            string u = (url ?? "").Trim();
            if (u.IndexOf('?') < 0) return false;
            return WrapperParserQueryRegex.IsMatch(u);
        }

        public static bool HasMediaContentDisposition(string contentDisposition)
        {
            string cd = (contentDisposition ?? "").Trim();
            if (cd.Length == 0) return false;
            return ContentDispositionMediaRegex.IsMatch(cd);
        }

        public static bool IsHumanVerifyTitle(string title)
        {
            string t = (title ?? "").Trim();
            if (t.Length == 0) return false;
            return HumanVerifyTitleRegex.IsMatch(t);
        }

        public static bool IsLargeRangeMediaStream(int statusCode, string contentType, bool hasRangeReq, string contentRange)
        {
            if (statusCode != 206 || !hasRangeReq || IsDisallowedContentType(contentType)) return false;
            string ct = NormalizeMediaType(contentType);
            bool allowCt = ct.Length == 0
                || ct == "application/octet-stream"
                || ct == "binary/octet-stream"
                || ct.StartsWith("video/", StringComparison.Ordinal);
            if (!allowCt) return false;

            string cr = (contentRange ?? "").Trim();
            int slash = cr.LastIndexOf('/');
            if (slash < 0 || slash + 1 >= cr.Length) return false;
            string totalPart = cr.Substring(slash + 1).Trim();
            long totalSize;
            if (!long.TryParse(totalPart, NumberStyles.Integer, CultureInfo.InvariantCulture, out totalSize))
                return false;
            return totalSize >= 1024L * 1024L;
        }

        public static bool MatchesMediaUrl(string url, string contentType, string matchPattern)
        {
            if (IsDisallowedContentType(contentType))
                return false;
            if (IsMediaContentType(contentType))
                return true;

            string u = (url ?? "").Trim();
            if (u.Length == 0) return false;
            string pathUrl = StripQueryAndFragment(u);
            if (pathUrl.Length == 0) return false;
            if (!string.IsNullOrEmpty(matchPattern))
            {
                try
                {
                    if (Regex.IsMatch(pathUrl, matchPattern, RegexOptions.IgnoreCase)) return true;
                }
                catch (Exception) { }
            }
            if (DefaultMediaUrlRegex.IsMatch(pathUrl))
                return true;

            if (!IsWrapperParserUrl(u))
            {
                if (!string.IsNullOrEmpty(matchPattern))
                {
                    try
                    {
                        if (Regex.IsMatch(u, matchPattern, RegexOptions.IgnoreCase)) return true;
                    }
                    catch (Exception) { }
                }
                if (QueryFilenameMediaRegex.IsMatch(u)) return true;
            }
            return false;
        }

        public static bool LooksLikeM3u8Bytes(byte[] bytes)
        {
            if (bytes == null || bytes.Length < 7) return false;
            int idx = 0;
            if (bytes.Length >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf)
                idx = 3;
            while (idx < bytes.Length && (bytes[idx] == 0x20 || bytes[idx] == 0x09 || bytes[idx] == 0x0d || bytes[idx] == 0x0a))
                idx++;
            if (idx + 7 > bytes.Length) return false;
            return bytes[idx] == '#' && bytes[idx + 1] == 'E' && bytes[idx + 2] == 'X'
                && bytes[idx + 3] == 'T' && bytes[idx + 4] == 'M'
                && bytes[idx + 5] == '3' && bytes[idx + 6] == 'U';
        }

        private static bool ShouldProbeM3u8Body(string url, string ct, long contentLength, bool isNonMediaContext)
        {
            if (isNonMediaContext || IsDisallowedContentType(ct)) return false;
            if (contentLength > 2 * 1024 * 1024) return false;
            string lowCt = NormalizeMediaType(ct);
            string lowUrl = (url ?? "").ToLowerInvariant();
            return lowCt.Length == 0
                || lowCt == "text/plain"
                || lowCt == "application/octet-stream"
                || lowCt.Contains("vnd.")
                || lowUrl.Contains("m3u8")
                || lowUrl.Contains("hls")
                || lowUrl.Contains("play");
        }

        internal static string BuildAutoPlayProbeScript(bool interactive)
        {
            string interFlag = interactive ? "true" : "false";
            return "(function(){if(window.__pwSniffInjected)return;window.__pwSniffInjected=true;"
                + "var sent={};var chlSent=false;var interactive=" + interFlag + ";var startTs=Date.now();"
                + "window.__pwSniffErrs=window.__pwSniffErrs||[];"
                + "window.addEventListener('error',function(ev){try{"
                + "var m=ev&&ev.message?String(ev.message):(ev&&ev.target&&(ev.target.src||ev.target.href)?'load fail':'err');"
                + "if(window.__pwSniffErrs.length<5)window.__pwSniffErrs.push(m.slice(0,80));"
                + "}catch(e){}},true);"
                + "function postTopHost(obj){try{if(window.chrome&&window.chrome.webview){window.chrome.webview.postMessage(JSON.stringify(obj));return true;}}catch(e){}return false;}"
                + "function emit(payload){try{"
                + "if(window===window.top){postTopHost(payload);}"
                + "else{"
                + "try{if(window.top)window.top.postMessage(Object.assign({__pwSniffBridge:1},payload),'*');}catch(e){}"
                + "postTopHost(payload);"
                + "}"
                + "}catch(e){}}"
                + "if(window===window.top){window.addEventListener('message',function(ev){try{var d=ev&&ev.data;if(d&&d.__pwSniffBridge===1&&(d.__pwSniffUrl||d.__pwSniffChallenge))postTopHost(d);}catch(e){}});}"
                + "function getRefPolicy(v){try{var rp=(v&&v.referrerPolicy)||'';if(!rp){var m=document.querySelector('meta[name=\"referrer\"]');if(m)rp=m.getAttribute('content')||'';}return String(rp||'').trim().toLowerCase();}catch(e){return '';}}"
                + "function collectAll(root,sel){var out=[];function walk(n){if(!n||!n.querySelectorAll)return;try{var ms=n.querySelectorAll(sel);for(var i=0;i<ms.length;i++)out.push(ms[i]);}catch(e){}try{var all=n.querySelectorAll('*');for(var j=0;j<all.length;j++){if(all[j].shadowRoot)walk(all[j].shadowRoot);}}catch(e){}}walk(root||document);return out;}"
                + "function isVerifyPage(){try{"
                + "var t=String(document.title||'').trim();"
                + "if(/(?:人机验证|安全验证|滑块验证|访问验证|Just a moment|Attention Required|Verify you are human|Checking your browser|One more step)/i.test(t))return true;"
                + "if(document.getElementById('challenge-running')||document.getElementById('challenge-form')||document.querySelector('iframe[src*=\"challenges.cloudflare.com\"],iframe[src*=\"turnstile\"],iframe[src*=\"captcha\"],[class*=\"geetest\"],[id*=\"captcha\"],[class*=\"verify-wrap\"]'))return true;"
                + "}catch(e){}return false;}"
                + "function report(u,fv,rp){if(!u||typeof u!=='string')return;var s=u.trim();"
                + "if(!/^https?:\\/\\//i.test(s)||sent[s])return;sent[s]=1;"
                + "emit({__pwSniffUrl:s,fromVideo:!!fv,frameUrl:String(location.href||''),refPolicy:String(rp||'')});}"
                + "function decodePa(pa){if(!pa||typeof pa!=='object'||!pa.url)return '';var raw=String(pa.url||'').trim();var enc=Number(pa.encrypt)||0;try{if(enc===1)raw=unescape(raw);else if(enc===2)raw=unescape(atob(raw));}catch(e){}return raw;}"
                + "function scanVid(v){try{var rp=getRefPolicy(v);if(v.currentSrc)report(v.currentSrc,true,rp);if(v.src)report(v.src,true,rp);"
                + "var srcs=v.querySelectorAll('source');for(var j=0;j<srcs.length;j++){if(srcs[j].src)report(srcs[j].src,true,rp);}}catch(e){}}"
                + "function poke(){try{"
                + "var verify=isVerifyPage();"
                + "if(!chlSent&&verify){chlSent=true;emit({__pwSniffChallenge:String(document.title||'人机验证').trim()});}"
                + "var iframes=document.querySelectorAll('iframe');"
                + "for(var f=0;f<iframes.length;f++){try{if(iframes[f].getAttribute('loading')==='lazy')iframes[f].removeAttribute('loading');if(!iframes[f].__pwScrolled){iframes[f].__pwScrolled=true;iframes[f].scrollIntoView();}}catch(e){}}"
                + "try{var mp=window.MacPlayer;var mpUrl=mp&&(mp.PlayUrl||mp.url);if(typeof mpUrl==='string'&&/^https?:\\/\\//i.test(mpUrl))report(mpUrl,false,getRefPolicy(null));"
                + "var gList=[window.player_aaaa,window.player_data,window.player_config,window.cms_player];"
                + "for(var gi=0;gi<gList.length;gi++){var gu=decodePa(gList[gi]);if(/^https?:\\/\\//i.test(gu))report(gu,false,getRefPolicy(null));}}catch(e){}"
                + "var canKick=!verify&&(!interactive||(Date.now()-startTs>=700));"
                + "var vids=collectAll(document,'video');var hasPlaying=false;"
                + "for(var i=0;i<vids.length;i++){var v=vids[i];"
                + "if(!v.__pwBound){v.__pwBound=true;var fn=(function(el){return function(){scanVid(el);};})(v);v.addEventListener('loadedmetadata',fn);v.addEventListener('play',fn);v.addEventListener('loadstart',fn);v.addEventListener('canplay',fn);v.addEventListener('playing',fn);v.addEventListener('durationchange',fn);}"
                + "if(!v.paused&&!v.ended&&Number(v.readyState)>=2)hasPlaying=true;"
                + "if(canKick&&v.paused&&!v.ended){try{if(v.preload==='none')v.preload='auto';if(Number(v.readyState)===0&&!v.__pwLoaded&&(v.currentSrc||v.src||(v.querySelector&&v.querySelector('source')))){v.__pwLoaded=1;try{if(v.load)v.load();}catch(e){}}v.muted=true;var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}}scanVid(v);}"
                + "var anyBtnClicked=false;"
                + "if(canKick&&!hasPlaying){"
                + "var playSel='.dplayer-mobile-play,.dplayer-bezel-icon,.dplayer-play-icon,.art-state,.art-icon-state,.vjs-big-play-button,.plyr__control--overlaid,.xgplayer-start,.xgplayer-icon-play,.prism-big-play-btn,.ck-bar-play,.jw-display-icon-container,.yzmplayer-play-icon,.ec-play,[class*=\"big-play\"],[class*=\"play-btn\"],[class*=\"playBtn\"],[class*=\"play-icon\"],[class*=\"start-btn\"],button[aria-label*=\"Play\"],button[aria-label*=\"播放\"],[title*=\"播放\"]';"
                + "var btns=collectAll(document,playSel);"
                + "for(var k=0;k<btns.length;k++){var b=btns[k];if(!b||b.__pwClicked)continue;try{"
                + "if(b.tagName==='A'&&b.getAttribute&&b.getAttribute('href'))continue;"
                + "if(b.closest&&b.closest('.dplayer-playing,.art-playing,.vjs-playing'))continue;"
                + "var sig=((b.className||'')+' '+(b.getAttribute?((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('title')||'')):'')).toLowerCase();"
                + "if(/(?:pause|暂停|mute|静音|fullscreen|全屏|setting|设置|\\bad\\b|广告)/.test(sig))continue;"
                + "b.__pwClicked=1;b.click();anyBtnClicked=true;"
                + "}catch(e){}}"
                + "if(!anyBtnClicked&&(Date.now()-startTs>=1500)){for(var vi=0;vi<vids.length;vi++){var vv=vids[vi];if(!vv||vv.__pwSelfClicked||!vv.paused||vv.ended)continue;try{var r=vv.getBoundingClientRect?vv.getBoundingClientRect():null;if(!r||(r.width>=120&&r.height>=80)){vv.__pwSelfClicked=1;if(vv.click)vv.click();}}catch(e){}}}"
                + "}"
                + "}catch(e){}}"
                + "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',poke);"
                + "setTimeout(poke,350);setInterval(poke,1200);"
                + "})();";
        }

        private static string BuildTimeoutDomDiagScript()
        {
            return "(function(){try{"
                + "function hp(u){try{var x=new URL(u,location.href);return x.host+x.pathname;}catch(e){return '';}}"
                + "var ifs=[];var sub=[];var nodes=document.querySelectorAll('iframe');"
                + "for(var i=0;i<nodes.length&&ifs.length<5;i++){var s=nodes[i].getAttribute('src')||'';ifs.push(s?hp(s):'(empty-src)');"
                + "try{var d=nodes[i].contentDocument;if(d){var w=nodes[i].contentWindow;"
                + "var v=d.querySelector('video');var vs='';if(v){var rs=v.currentSrc||v.src||'';if(rs)vs=hp(rs);}"
                + "var bt=d.body?String(d.body.innerText||'').replace(/\\s+/g,' ').trim():'';"
                + "sub.push({src:s?hp(s):'',title:String(d.title||'').slice(0,60),videos:d.querySelectorAll('video').length,vSrc:vs,textLen:bt.length,textHint:bt.slice(0,80),errs:(w&&w.__pwSniffErrs)||[]});"
                + "}}catch(e){}}"
                + "var pa=null;if(window.player_aaaa&&typeof window.player_aaaa==='object'){"
                + "var raw=String(window.player_aaaa.url||'');var enc=Number(window.player_aaaa.encrypt)||0;var dec=raw;"
                + "try{if(enc===1)dec=unescape(raw);else if(enc===2)dec=unescape(atob(raw));}catch(e){}"
                + "pa={from:String(window.player_aaaa.from||''),encrypt:enc,urlHostPath:/^https?:\\/\\//i.test(dec)?hp(dec):'len:'+dec.length};}"
                + "var vids=document.querySelectorAll('video'),pausedVideos=0;for(var pv=0;pv<vids.length;pv++){if(vids[pv].paused)pausedVideos++;}"
                + "return JSON.stringify({iframes:ifs,videos:vids.length,pausedVideos:pausedVideos,pa:pa,errs:window.__pwSniffErrs||[],sub:sub});"
                + "}catch(e){return '{}';}})()";
        }

        private static bool IsNetworkScheme(Uri uri)
        {
            if (uri == null) return false;
            string s = (uri.Scheme ?? "").ToLowerInvariant();
            return s == "http" || s == "https" || s == "ws" || s == "wss";
        }

        // ---------------------------------------------------------------- 嗅探执行

        public Task<VideoSniffResult> SniffAsync(VideoSniffRequest req)
        {
            if (_disposed || req == null)
            {
                TaskCompletionSource<VideoSniffResult> empty = new TaskCompletionSource<VideoSniffResult>();
                empty.SetResult(new VideoSniffResult
                {
                    ReqId = req != null ? req.ReqId : "",
                    Ok = false,
                    Error = "嗅探器已关闭"
                });
                return empty.Task;
            }

            TaskCompletionSource<VideoSniffResult> outer = new TaskCompletionSource<VideoSniffResult>();
            _dispatcher.BeginInvoke(new Action(delegate
            {
                StartOnUiAsync(req, outer);
            }));
            return outer.Task;
        }

        public void CancelCurrent()
        {
            if (_dispatcher != null && !_dispatcher.CheckAccess())
            {
                _dispatcher.BeginInvoke(new Action(CancelCurrentOnUi));
                return;
            }
            CancelCurrentOnUi();
        }

        private void StopPromoteTimer()
        {
            if (_promoteTimer != null)
            {
                try { _promoteTimer.Stop(); } catch (Exception) { }
                _promoteTimer = null;
            }
        }

        private void CancelCurrentOnUi()
        {
            _activeGen++;
            _completingGen = 0;
            StopPromoteTimer();
            if (_timer != null)
            {
                try { _timer.Stop(); } catch (Exception) { }
                _timer = null;
            }
            if (_tcs != null && !_tcs.Task.IsCompleted)
            {
                _tcs.TrySetResult(new VideoSniffResult
                {
                    ReqId = "",
                    Ok = false,
                    Error = "已取消嗅探"
                });
            }
            _tcs = null;
            DisposeWindowAndWebView();
        }

        private void StartOnUiAsync(VideoSniffRequest req, TaskCompletionSource<VideoSniffResult> outer)
        {
            StartOnUiAsync(req, outer, true);
        }

        private async void StartOnUiAsync(VideoSniffRequest req, TaskCompletionSource<VideoSniffResult> outer, bool cancelExisting)
        {
            if (cancelExisting) CancelCurrentOnUi();
            int gen = ++_activeGen;
            _completingGen = 0;
            _tcs = outer;

            string reqId = req.ReqId ?? "";
            string sourceId = req.SourceId ?? "";
            string pageUrl = (req.PageUrl ?? "").Trim();
            string matchPattern = (req.Match ?? "").Trim();
            bool interactive = req.Interactive;
            int timeoutMs = interactive
                ? Math.Min(180000, Math.Max(15000, req.TimeoutMs > 0 ? req.TimeoutMs : 120000))
                : Math.Min(30000, Math.Max(3000, req.TimeoutMs > 0 ? req.TimeoutMs : 15000));
            List<string> allowedHosts = BuildAllowedHosts(pageUrl, req.AllowedHosts);

            Uri startUri;
            if (!Uri.TryCreate(pageUrl, UriKind.Absolute, out startUri) ||
                (startUri.Scheme != "http" && startUri.Scheme != "https"))
            {
                Complete(gen, new VideoSniffResult
                {
                    ReqId = reqId,
                    Ok = false,
                    Error = "无效的嗅探页面地址"
                });
                return;
            }

            string startHost = NormalizeHost(startUri.Host);
            if (!IsHostAllowed(startHost, allowedHosts))
            {
                Log.Write("video: sniff blocked host " + startHost + " (source " + sourceId + ")");
                Complete(gen, new VideoSniffResult
                {
                    ReqId = reqId,
                    Ok = false,
                    BlockedHost = startHost,
                    Error = "白名单拦截嗅探入口域名：" + startHost
                });
                return;
            }

            string firstBlockedHost = "";
            int reqCount = 0;
            int respCount = 0;
            string lastTitle = "";
            string lastNavInfo = "";
            List<string> diagSamples = new List<string>();
            bool challengeNotified = false;
            try
            {
                Log.Write("video: sniff start " + startUri.Host + startUri.AbsolutePath + " (source=" + sourceId + ", timeout=" + timeoutMs + "ms, interactive=" + interactive + ")");
                CoreWebView2Environment env = await WebWallpaper.Environment();
                if (_disposed || gen != _activeGen) return;

                Window win;
                WebView2 web;
                if (interactive)
                {
                    VisibleShieldWindowParts parts = ReaderWebViewBridge.CreateVisibleShieldWindow(
                        "网页过盾与辅助嗅探 - " + startHost,
                        "检测到网站人机验证或需手动操作，请在下方完成验证（或点击播放）；捕获到视频流后将自动关闭窗口并开播。",
                        false);
                    win = parts.Window;
                    web = parts.WebView;

                    parts.CancelButton.Click += delegate
                    {
                        if (gen == _activeGen && _completingGen != gen)
                        {
                            Complete(gen, new VideoSniffResult
                            {
                                ReqId = reqId,
                                Ok = false,
                                ChallengeRequired = true,
                                Error = "已取消网页过盾与辅助嗅探，可点击「可见窗口过盾/嗅探」重试"
                            });
                        }
                    };
                    win.Closing += delegate
                    {
                        if (gen == _activeGen && _completingGen != gen)
                        {
                            Complete(gen, new VideoSniffResult
                            {
                                ReqId = reqId,
                                Ok = false,
                                ChallengeRequired = true,
                                Error = "已取消网页过盾与辅助嗅探，可点击「可见窗口过盾/嗅探」重试"
                            });
                        }
                    };

                    _window = win;
                    _web = web;
                    win.Show();
                    win.Activate();
                }
                else
                {
                    win = new Window();
                    web = new WebView2();
                    win.Width = 1280;
                    win.Height = 720;
                    win.WindowStyle = WindowStyle.None;
                    win.ResizeMode = ResizeMode.NoResize;
                    win.ShowInTaskbar = false;
                    win.ShowActivated = false;
                    win.Left = -4000;
                    win.Top = 0;
                    win.Title = "penguin-video-sniffer";
                    win.Content = web;
                    _window = win;
                    _web = web;
                    win.Show();
                }

                await web.EnsureCoreWebView2Async(env);
                if (_disposed || gen != _activeGen)
                {
                    DisposeWindowAndWebView();
                    return;
                }

                CoreWebView2 core = web.CoreWebView2;
                core.Settings.AreDefaultContextMenusEnabled = interactive;
                core.Settings.IsStatusBarEnabled = false;
                string coreUa = "";
                try { coreUa = core.Settings.UserAgent ?? ""; } catch (Exception) { }
                try { core.IsMuted = true; } catch (Exception) { }

                core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
                try { await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildAutoPlayProbeScript(interactive)); } catch (Exception) { }

                Action checkHumanVerifyTitle = delegate
                {
                    if (interactive || gen != _activeGen || _completingGen == gen || challengeNotified) return;
                    string curTitle = "";
                    try { curTitle = (core.DocumentTitle ?? "").Trim(); } catch (Exception) { }
                    if (curTitle.Length > 0) lastTitle = curTitle;
                    if (!IsHumanVerifyTitle(curTitle)) return;

                    challengeNotified = true;
                    string capturedTitle = curTitle;
                    DispatcherTimer chTimer = new DispatcherTimer(DispatcherPriority.Normal, _dispatcher);
                    chTimer.Interval = TimeSpan.FromMilliseconds(500);
                    chTimer.Tick += delegate
                    {
                        chTimer.Stop();
                        if (gen != _activeGen || _completingGen == gen) return;
                        string latestTitle = "";
                        try { latestTitle = (core.DocumentTitle ?? "").Trim(); } catch (Exception) { }
                        if (latestTitle.Length > 0) lastTitle = latestTitle;
                        if (IsHumanVerifyTitle(latestTitle))
                        {
                            PromoteToInteractiveOnUi(gen, req, outer, latestTitle);
                        }
                    };
                    chTimer.Start();
                };

                bool navPromoteArmed = false;
                if (!interactive)
                {
                    DispatcherTimer promoteTimer = new DispatcherTimer(DispatcherPriority.Normal, _dispatcher);
                    promoteTimer.Interval = TimeSpan.FromMilliseconds(AutoPromoteHardMs);
                    promoteTimer.Tick += delegate
                    {
                        promoteTimer.Stop();
                        if (_promoteTimer == promoteTimer) _promoteTimer = null;
                        if (gen != _activeGen || _completingGen == gen || challengeNotified) return;
                        challengeNotified = true;
                        PromoteToInteractiveOnUi(gen, req, outer, "网页播放器需在可见窗口完成验证或加载");
                    };
                    StopPromoteTimer();
                    _promoteTimer = promoteTimer;
                    promoteTimer.Start();
                }

                core.DocumentTitleChanged += delegate(object sender, object args)
                {
                    if (gen != _activeGen || _completingGen == gen) return;
                    checkHumanVerifyTitle();
                };

                core.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs e)
                {
                    if (gen != _activeGen || _completingGen == gen) return;
                    lastNavInfo = (e.IsSuccess ? "ok" : "fail:" + e.WebErrorStatus) + " http=" + e.HttpStatusCode;
                    checkHumanVerifyTitle();
                    if (!interactive && e.IsSuccess && !challengeNotified && !navPromoteArmed && _promoteTimer != null)
                    {
                        navPromoteArmed = true;
                        _promoteTimer.Stop();
                        _promoteTimer.Interval = TimeSpan.FromMilliseconds(AutoPromoteAfterNavMs);
                        _promoteTimer.Start();
                    }
                };

                core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
                {
                    e.Handled = true;
                };

                core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e)
                {
                    if (gen != _activeGen) return;
                    Uri navUri;
                    if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out navUri) || !IsNetworkScheme(navUri)) return;
                    string host = NormalizeHost(navUri.Host);
                    if (IsPrivateOrLoopbackHost(host) && !IsHostAllowed(host, allowedHosts))
                    {
                        e.Cancel = true;
                        if (string.IsNullOrEmpty(firstBlockedHost)) firstBlockedHost = host;
                        Log.Write("video: sniff blocked host " + host + " (source " + sourceId + ")");
                        Complete(gen, new VideoSniffResult
                        {
                            ReqId = reqId,
                            Ok = false,
                            BlockedHost = host,
                            Error = "白名单拦截私网/回环嗅探导航域名：" + host
                        });
                    }
                };

                HashSet<string> nonMediaUrls = new HashSet<string>(StringComparer.Ordinal);
                HashSet<string> documentUrls = new HashSet<string>(StringComparer.Ordinal);
                Dictionary<string, string> pendingReqs = new Dictionary<string, string>(StringComparer.Ordinal);
                core.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs e)
                {
                    if (gen != _activeGen) return;
                    reqCount++;
                    string url = e.Request != null ? e.Request.Uri : "";
                    Uri resUri;
                    if (!Uri.TryCreate(url, UriKind.Absolute, out resUri) || !IsNetworkScheme(resUri)) return;
                    if (e.ResourceContext == CoreWebView2WebResourceContext.Document)
                        documentUrls.Add(url);
                    if (IsNonMediaResourceContext(e.ResourceContext))
                    {
                        nonMediaUrls.Add(url);
                    }
                    else
                    {
                        nonMediaUrls.Remove(url);
                    }

                    string host = NormalizeHost(resUri.Host);
                    if (pendingReqs.Count < 200)
                        pendingReqs[url] = e.ResourceContext.ToString() + "|" + host + resUri.AbsolutePath;
                    if (IsPrivateOrLoopbackHost(host) && !IsHostAllowed(host, allowedHosts))
                    {
                        e.Response = env.CreateWebResourceResponse(null, 403, "Blocked", "");
                        if (string.IsNullOrEmpty(firstBlockedHost)) firstBlockedHost = host;
                        Log.Write("video: sniff blocked host " + host + " (source " + sourceId + ")");
                        string reqMethod = e.Request != null ? (e.Request.Method ?? "") : "";
                        if (!IsNonMediaResourceContext(e.ResourceContext)
                            && !string.Equals(reqMethod, "OPTIONS", StringComparison.OrdinalIgnoreCase)
                            && MatchesMediaUrl(url, "", matchPattern))
                        {
                            Complete(gen, new VideoSniffResult
                            {
                                ReqId = reqId,
                                Ok = false,
                                BlockedHost = host,
                                Error = "白名单拦截私网/回环媒体域名：" + host
                            });
                        }
                        return;
                    }
                };

                core.WebResourceResponseReceived += delegate(object sender, CoreWebView2WebResourceResponseReceivedEventArgs e)
                {
                    if (gen != _activeGen || _completingGen == gen) return;
                    respCount++;
                    string url = e.Request != null ? e.Request.Uri : "";
                    pendingReqs.Remove(url);
                    Uri resUri;
                    if (!Uri.TryCreate(url, UriKind.Absolute, out resUri) || !IsNetworkScheme(resUri)) return;
                    string host = NormalizeHost(resUri.Host);
                    if (IsPrivateOrLoopbackHost(host) && !IsHostAllowed(host, allowedHosts)) return;

                    string method = e.Request != null ? (e.Request.Method ?? "") : "";
                    int statusCode = e.Response != null ? e.Response.StatusCode : 0;

                    string ct = "";
                    string contentDisposition = "";
                    string contentRange = "";
                    string cfMitigated = "";
                    long contentLength = -1;
                    try
                    {
                        if (e.Response != null && e.Response.Headers != null)
                        {
                            if (e.Response.Headers.Contains("Content-Type"))
                                ct = e.Response.Headers.GetHeader("Content-Type") ?? "";
                            if (e.Response.Headers.Contains("Content-Disposition"))
                                contentDisposition = e.Response.Headers.GetHeader("Content-Disposition") ?? "";
                            if (e.Response.Headers.Contains("Content-Range"))
                                contentRange = e.Response.Headers.GetHeader("Content-Range") ?? "";
                            if (e.Response.Headers.Contains("cf-mitigated"))
                                cfMitigated = e.Response.Headers.GetHeader("cf-mitigated") ?? "";
                            if (e.Response.Headers.Contains("Content-Length"))
                            {
                                long parsedLen;
                                if (long.TryParse(e.Response.Headers.GetHeader("Content-Length"), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsedLen))
                                    contentLength = parsedLen;
                            }
                        }
                    }
                    catch (Exception) { }

                    bool isNonMedia = nonMediaUrls.Contains(url);
                    bool isSubDoc = documentUrls.Contains(url) && !IsSamePageWithoutFragment(url, startUri.ToString());
                    if (diagSamples.Count < 20 && (!isNonMedia || isSubDoc || !string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase) || statusCode >= 300 || statusCode == 0))
                    {
                        diagSamples.Add(method + ":" + statusCode + "|" + NormalizeMediaType(ct) + "|" + host + resUri.AbsolutePath);
                    }

                    if (!interactive && !challengeNotified
                        && (statusCode == 403 || statusCode == 503 || statusCode == 429)
                        && cfMitigated.IndexOf("challenge", StringComparison.OrdinalIgnoreCase) >= 0
                        && IsSamePageWithoutFragment(url, startUri.ToString()))
                    {
                        challengeNotified = true;
                        PromoteToInteractiveOnUi(gen, req, outer, "Cloudflare 人机验证");
                        return;
                    }

                    if (!string.IsNullOrEmpty(method) && !string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase))
                        return;
                    if (!((statusCode >= 200 && statusCode < 300) || statusCode == 304))
                        return;

                    if (IsSamePageWithoutFragment(url, startUri.ToString()) && !IsMediaContentType(ct))
                        return;

                    bool hasRangeReq = false;
                    try { hasRangeReq = e.Request != null && e.Request.Headers != null && e.Request.Headers.Contains("Range"); }
                    catch (Exception) { }

                    Dictionary<string, string> captured = ExtractCapturedHeaders(e.Request != null ? e.Request.Headers : null, req.Headers, coreUa);
                    bool matchedByUrl = MatchesMediaUrl(url, ct, matchPattern);
                    bool matchedByCd = !IsDisallowedContentType(ct) && HasMediaContentDisposition(contentDisposition);
                    bool matchedByRange = !isNonMedia && IsLargeRangeMediaStream(statusCode, ct, hasRangeReq, contentRange);
                    if (matchedByUrl || matchedByCd || matchedByRange)
                    {
                        string effCt = !string.IsNullOrEmpty(ct) ? ct : (matchedByRange ? "video/mp4" : "");
                        CompleteWithCapturedStreamAsync(gen, core, reqId, sourceId, url, effCt, statusCode, captured, allowedHosts);
                        return;
                    }

                    if (!IsSamePageWithoutFragment(url, startUri.ToString()) && ShouldProbeM3u8Body(url, ct, contentLength, isNonMedia))
                    {
                        ProbeM3u8ResponseAsync(gen, core, reqId, sourceId, url, statusCode, e.Response, captured, allowedHosts);
                    }
                };

                Action<CoreWebView2WebMessageReceivedEventArgs> handleWebMessage = delegate(CoreWebView2WebMessageReceivedEventArgs e)
                {
                    if (gen != _activeGen || _completingGen == gen) return;
                    try
                    {
                        string rawMsg = e.TryGetWebMessageAsString();
                        if (string.IsNullOrEmpty(rawMsg)) return;
                        JavaScriptSerializer ser = new JavaScriptSerializer();
                        Dictionary<string, object> obj = ser.DeserializeObject(rawMsg) as Dictionary<string, object>;
                        if (obj == null) return;

                        if (obj.ContainsKey("__pwSniffChallenge") && obj["__pwSniffChallenge"] != null)
                        {
                            if (!interactive && !challengeNotified)
                            {
                                challengeNotified = true;
                                string chlTitle = Convert.ToString(obj["__pwSniffChallenge"], CultureInfo.InvariantCulture).Trim();
                                if (chlTitle.Length == 0) chlTitle = "人机验证";
                                DispatcherTimer subChTimer = new DispatcherTimer(DispatcherPriority.Normal, _dispatcher);
                                subChTimer.Interval = TimeSpan.FromMilliseconds(500);
                                subChTimer.Tick += delegate
                                {
                                    subChTimer.Stop();
                                    if (gen != _activeGen || _completingGen == gen) return;
                                    PromoteToInteractiveOnUi(gen, req, outer, chlTitle);
                                };
                                subChTimer.Start();
                            }
                            return;
                        }

                        if (!obj.ContainsKey("__pwSniffUrl") || obj["__pwSniffUrl"] == null) return;
                        string sniffUrl = Convert.ToString(obj["__pwSniffUrl"], CultureInfo.InvariantCulture).Trim();
                        bool fromVideo = obj.ContainsKey("fromVideo") && obj["fromVideo"] is bool && (bool)obj["fromVideo"];
                        string frameUrl = obj.ContainsKey("frameUrl") && obj["frameUrl"] != null
                            ? Convert.ToString(obj["frameUrl"], CultureInfo.InvariantCulture).Trim() : "";
                        string refPolicy = obj.ContainsKey("refPolicy") && obj["refPolicy"] != null
                            ? Convert.ToString(obj["refPolicy"], CultureInfo.InvariantCulture).Trim().ToLowerInvariant() : "";
                        Uri mediaUri;
                        if (!Uri.TryCreate(sniffUrl, UriKind.Absolute, out mediaUri) || !IsNetworkScheme(mediaUri)) return;
                        string host = NormalizeHost(mediaUri.Host);
                        if (IsPrivateOrLoopbackHost(host) && !IsHostAllowed(host, allowedHosts)) return;
                        bool directMatch = MatchesMediaUrl(sniffUrl, "", matchPattern);
                        bool videoElementFallback = fromVideo
                            && !IsSamePageWithoutFragment(sniffUrl, startUri.ToString())
                            && !IsWrapperParserUrl(sniffUrl)
                            && !NonVideoExtRegex.IsMatch(StripQueryAndFragment(sniffUrl));
                        if (!directMatch && !videoElementFallback) return;
                        Dictionary<string, string> captured = BuildDomCapturedHeaders(frameUrl, refPolicy, startUri.ToString(), mediaUri, coreUa);
                        CompleteWithCapturedStreamAsync(gen, core, reqId, sourceId, sniffUrl, fromVideo && !directMatch ? "video/mp4" : "", 200, captured, allowedHosts);
                    }
                    catch (Exception) { }
                };

                core.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    handleWebMessage(e);
                };

                core.FrameCreated += delegate(object sender, CoreWebView2FrameCreatedEventArgs fe)
                {
                    if (gen != _activeGen || fe == null || fe.Frame == null) return;
                    fe.Frame.WebMessageReceived += delegate(object fs, CoreWebView2WebMessageReceivedEventArgs fme)
                    {
                        handleWebMessage(fme);
                    };
                };

                DispatcherTimer timer = new DispatcherTimer(DispatcherPriority.Normal, _dispatcher);
                timer.Interval = TimeSpan.FromMilliseconds(timeoutMs);
                timer.Tick += async delegate
                {
                    timer.Stop();
                    if (gen != _activeGen) return;
                    string domDiag = "{}";
                    try
                    {
                        Task<string> scriptTask = core.ExecuteScriptAsync(BuildTimeoutDomDiagScript());
                        Task done = await Task.WhenAny(scriptTask, Task.Delay(1000));
                        if (done == scriptTask && !scriptTask.IsFaulted && !scriptTask.IsCanceled)
                            domDiag = scriptTask.Result ?? "{}";
                    }
                    catch (Exception) { }
                    if (gen != _activeGen) return;

                    List<string> pendingList = new List<string>();
                    foreach (string pv in pendingReqs.Values)
                    {
                        if (pendingList.Count >= 5) break;
                        pendingList.Add(pv);
                    }
                    Log.Write("video: sniff timeout (" + timeoutMs + "ms, source=" + sourceId + ", title=" + lastTitle + ", nav=" + lastNavInfo + ", reqs=" + reqCount + ", resps=" + respCount + ", pending=" + string.Join("; ", pendingList.ToArray()) + ", samples=" + string.Join("; ", diagSamples.ToArray()) + ", dom=" + domDiag + ")");
                    string err = string.IsNullOrEmpty(firstBlockedHost)
                        ? "网页嗅探超时（" + (timeoutMs / 1000) + " 秒内未捕获到媒体流）"
                        : "网页嗅探超时，且已拦截越界域名：" + firstBlockedHost;
                    Complete(gen, new VideoSniffResult
                    {
                        ReqId = reqId,
                        Ok = false,
                        BlockedHost = firstBlockedHost,
                        Error = err
                    });
                };
                _timer = timer;
                timer.Start();

                List<string> hdrLines = new List<string>();
                if (req.Headers != null && req.Headers.Count > 0)
                {
                    foreach (KeyValuePair<string, string> kv in req.Headers)
                    {
                        string hk = (kv.Key ?? "").Trim();
                        if (hk.Length == 0 || kv.Value == null) continue;
                        if (string.Equals(hk, "Host", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(hk, "Connection", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(hk, "Content-Length", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(hk, "Transfer-Encoding", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(hk, "Accept-Encoding", StringComparison.OrdinalIgnoreCase))
                            continue;
                        if (string.Equals(hk, "Cookie", StringComparison.OrdinalIgnoreCase) && kv.Value.Trim().Length == 0)
                            continue;
                        hdrLines.Add(hk + ": " + kv.Value);
                    }
                }
                if (hdrLines.Count > 0)
                {
                    try
                    {
                        CoreWebView2WebResourceRequest navReq = env.CreateWebResourceRequest(
                            startUri.ToString(), "GET", null, string.Join("\r\n", hdrLines.ToArray()));
                        core.NavigateWithWebResourceRequest(navReq);
                    }
                    catch (Exception)
                    {
                        core.Navigate(startUri.ToString());
                    }
                }
                else
                {
                    core.Navigate(startUri.ToString());
                }
            }
            catch (Exception ex)
            {
                Complete(gen, new VideoSniffResult
                {
                    ReqId = reqId,
                    Ok = false,
                    BlockedHost = firstBlockedHost,
                    Error = "嗅探初始化失败：" + ex.Message
                });
            }
        }

        private async void ProbeM3u8ResponseAsync(
            int gen,
            CoreWebView2 core,
            string reqId,
            string sourceId,
            string url,
            int statusCode,
            CoreWebView2WebResourceResponseView response,
            Dictionary<string, string> captured,
            List<string> allowedHosts)
        {
            if (response == null || gen != _activeGen || _completingGen == gen) return;
            try
            {
                using (Stream stream = await response.GetContentAsync())
                {
                    if (stream == null || gen != _activeGen || _completingGen == gen) return;
                    byte[] buf = new byte[256];
                    int offset = 0;
                    while (offset < buf.Length)
                    {
                        int n = await stream.ReadAsync(buf, offset, buf.Length - offset);
                        if (n <= 0) break;
                        offset += n;
                    }
                    if (offset <= 0 || gen != _activeGen || _completingGen == gen) return;
                    byte[] head = new byte[offset];
                    Buffer.BlockCopy(buf, 0, head, 0, offset);
                    if (LooksLikeM3u8Bytes(head))
                    {
                        CompleteWithCapturedStreamAsync(gen, core, reqId, sourceId, url, "application/vnd.apple.mpegurl", statusCode, captured, allowedHosts);
                    }
                }
            }
            catch (Exception) { }
        }

        private async void CompleteWithCapturedStreamAsync(
            int gen,
            CoreWebView2 core,
            string reqId,
            string sourceId,
            string url,
            string ct,
            int statusCode,
            Dictionary<string, string> captured,
            List<string> allowedHosts)
        {
            if (gen != _activeGen || _completingGen == gen) return;
            _completingGen = gen;
            StopPromoteTimer();

            try
            {
                if (core != null && core.CookieManager != null && !captured.ContainsKey("Cookie"))
                {
                    IReadOnlyList<CoreWebView2Cookie> cookies = await core.CookieManager.GetCookiesAsync(url);
                    if (cookies != null && cookies.Count > 0)
                    {
                        List<string> pairs = new List<string>();
                        for (int i = 0; i < cookies.Count; i++)
                        {
                            CoreWebView2Cookie ck = cookies[i];
                            if (ck != null && !string.IsNullOrEmpty(ck.Name))
                                pairs.Add(ck.Name + "=" + (ck.Value ?? ""));
                        }
                        if (pairs.Count > 0)
                            captured["Cookie"] = string.Join("; ", pairs.ToArray());
                    }
                }
            }
            catch (Exception) { }

            if (gen != _activeGen) return;

            Uri mediaUri;
            string host = Uri.TryCreate(url, UriKind.Absolute, out mediaUri) ? NormalizeHost(mediaUri.Host) : "";
            if (!IsHostAllowed(host, allowedHosts))
            {
                Log.Write("video: sniff hit unallowed host " + host + " (source " + sourceId + ")");
                Complete(gen, new VideoSniffResult
                {
                    ReqId = reqId,
                    Ok = false,
                    Url = url,
                    ContentType = ct,
                    Headers = captured,
                    BlockedHost = host,
                    Error = "检测到播放域名 " + host + " 未在白名单中，请确认放行后重试"
                });
                return;
            }

            Log.Write("video: sniff hit response " + url + " (status=" + statusCode + ", ct=" + ct + ")");
            Complete(gen, new VideoSniffResult
            {
                ReqId = reqId,
                Ok = true,
                Url = url,
                ContentType = ct,
                Headers = captured
            });
        }

        private static Dictionary<string, string> ExtractCapturedHeaders(
            CoreWebView2HttpRequestHeaders reqHeaders,
            Dictionary<string, string> defaults,
            string fallbackUserAgent)
        {
            Dictionary<string, string> outMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (reqHeaders != null)
            {
                for (int i = 0; i < ForwardHeaderNames.Length; i++)
                {
                    string name = ForwardHeaderNames[i];
                    try
                    {
                        if (reqHeaders.Contains(name))
                        {
                            string val = reqHeaders.GetHeader(name);
                            if (!string.IsNullOrEmpty(val)) outMap[name] = val;
                        }
                    }
                    catch (Exception) { }
                }
            }
            else if (defaults != null)
            {
                foreach (KeyValuePair<string, string> kv in defaults)
                {
                    if (!string.IsNullOrEmpty(kv.Key) && !string.IsNullOrEmpty(kv.Value)
                        && !string.Equals(kv.Key, "Referer", StringComparison.OrdinalIgnoreCase))
                    {
                        outMap[kv.Key] = kv.Value;
                    }
                }
            }
            if (!outMap.ContainsKey("User-Agent") && !string.IsNullOrEmpty(fallbackUserAgent))
            {
                outMap["User-Agent"] = fallbackUserAgent;
            }
            return outMap;
        }

        private static Dictionary<string, string> BuildDomCapturedHeaders(
            string frameUrl,
            string refPolicy,
            string startUrl,
            Uri mediaUri,
            string userAgent)
        {
            Dictionary<string, string> outMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(userAgent)) outMap["User-Agent"] = userAgent;

            if (refPolicy == "no-referrer") return outMap;

            Uri frameUri;
            string effectiveRef = Uri.TryCreate(frameUrl, UriKind.Absolute, out frameUri) && IsNetworkScheme(frameUri)
                ? frameUri.ToString()
                : startUrl;
            if (refPolicy == "same-origin")
            {
                Uri refUri;
                if (!Uri.TryCreate(effectiveRef, UriKind.Absolute, out refUri) || mediaUri == null
                    || !string.Equals(NormalizeHost(refUri.Host), NormalizeHost(mediaUri.Host), StringComparison.OrdinalIgnoreCase))
                    return outMap;
            }
            if (!string.IsNullOrEmpty(effectiveRef)) outMap["Referer"] = effectiveRef;
            return outMap;
        }

        private static VideoSniffRequest CloneRequestForInteractive(VideoSniffRequest orig)
        {
            VideoSniffRequest copy = new VideoSniffRequest();
            copy.ReqId = orig != null ? (orig.ReqId ?? "") : "";
            copy.SourceId = orig != null ? (orig.SourceId ?? "") : "";
            copy.PageUrl = orig != null ? (orig.PageUrl ?? "") : "";
            copy.Match = orig != null ? (orig.Match ?? "") : "";
            copy.TimeoutMs = 120000;
            copy.Interactive = true;
            if (orig != null && orig.AllowedHosts != null)
            {
                for (int i = 0; i < orig.AllowedHosts.Count; i++) copy.AllowedHosts.Add(orig.AllowedHosts[i]);
            }
            if (orig != null && orig.Headers != null)
            {
                foreach (KeyValuePair<string, string> kv in orig.Headers) copy.Headers[kv.Key] = kv.Value;
            }
            return copy;
        }

        private void PromoteToInteractiveOnUi(
            int gen,
            VideoSniffRequest origReq,
            TaskCompletionSource<VideoSniffResult> outer,
            string reasonTitle)
        {
            if (_disposed || gen != _activeGen || _completingGen == gen || outer == null || outer.Task.IsCompleted) return;
            _activeGen++;
            StopPromoteTimer();
            if (_timer != null)
            {
                try { _timer.Stop(); } catch (Exception) { }
                _timer = null;
            }
            DisposeWindowAndWebView();

            VideoSniffRequest promoted = CloneRequestForInteractive(origReq);
            Log.Write("video: sniff challenge detected, auto-promoting to visible shield window (source=" + promoted.SourceId + ", title=" + (reasonTitle ?? "") + ")");
            Action<string, string> handler = InteractivePromoted;
            if (handler != null)
            {
                try { handler(promoted.ReqId, reasonTitle ?? ""); } catch (Exception) { }
            }
            StartOnUiAsync(promoted, outer, false);
        }

        private void Complete(int gen, VideoSniffResult result)
        {
            if (gen != _activeGen) return;
            _activeGen++;
            StopPromoteTimer();
            if (_timer != null)
            {
                try { _timer.Stop(); } catch (Exception) { }
                _timer = null;
            }
            TaskCompletionSource<VideoSniffResult> tcs = _tcs;
            _tcs = null;
            DisposeWindowAndWebView();
            if (tcs != null && !tcs.Task.IsCompleted) tcs.TrySetResult(result);
        }

        private void DisposeWindowAndWebView()
        {
            WebView2 web = _web;
            _web = null;
            Window win = _window;
            _window = null;
            if (web != null)
            {
                try { web.Dispose(); } catch (Exception) { }
            }
            if (win != null)
            {
                try { win.Close(); } catch (Exception) { }
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            CancelCurrent();
        }
    }
}
