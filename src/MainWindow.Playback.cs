using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Threading;

namespace PenguinWall
{
    /// <summary>曲目队列播放、多平台自动/手动换源、歌词解析与自动风格。</summary>
    internal sealed partial class MainWindow
    {
        private PlaybackSession _session;

        private void HookMusicEvents()
        {
            // A finished track advances the queue even when nobody is looking at the panel.
            _engine.Music.Ended += delegate { AdvanceQueue(1, true); };
            // MediaOpened / Play / Pause change Playing asynchronously; push musicState so UI accent updates immediately.
            _engine.Music.PlayingChanged += delegate
            {
                if (Dispatcher.CheckAccess()) SendMusicState();
                else Dispatcher.BeginInvoke(new Action(SendMusicState));
            };
            _engine.Music.MediaOpened += delegate(string target)
            {
                if (Dispatcher.CheckAccess()) OnMusicMediaOpened(target);
                else Dispatcher.BeginInvoke((Action)delegate { OnMusicMediaOpened(target); });
            };
            _engine.Music.MediaFailed += delegate(string target, string error, bool fallbackExhausted)
            {
                if (Dispatcher.CheckAccess()) OnMusicMediaFailed(target, error, fallbackExhausted);
                else Dispatcher.BeginInvoke((Action)delegate { OnMusicMediaFailed(target, error, fallbackExhausted); });
            };
        }
        /// <summary>panel "play": the page sends the whole result list as the queue, and an index.</summary>
        private void PlayFromPanel(Dictionary<string, object> message)
        {
            List<Dictionary<string, object>> queue = TracksOf(message, "queue");
            int index = Int(message, "index");

            if (queue == null || queue.Count == 0)
            {
                // No list (a single click without a search result): one track is the queue.
                string source = Str(message, "source");
                string id = Str(message, "id");
                if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id)) return;
                queue = new List<Dictionary<string, object>> { Track(source, id, Str(message, "name"),
                    Str(message, "singer"), Str(message, "album"), Num(message, "durationMs")) };
                index = 0;
            }

            _queue = queue;
            if (index < 0 || index >= _queue.Count) index = 0;
            _queueLabel = Str(message, "label") ?? "";
            if (_queueLabel.Length == 0) _queueLabel = "搜索结果";
            string listKind = (Str(message, "listKind") ?? "").Trim();
            bool explicitSourcePick = string.Equals(listKind, "results", StringComparison.OrdinalIgnoreCase);
            PlayAt(index, explicitSourcePick);
        }

        private void PlayAt(int index)
        {
            PlayAt(index, false);
        }

        private void PlayAt(int index, bool explicitSourcePick)
        {
            if (index < 0 || index >= _queue.Count) return;
            _queueIndex = index;
            Dictionary<string, object> copy = CloneTrack(_queue[index]);
            copy.Remove("triedSources");
            copy.Remove("skipPreferred");
            copy.Remove("fromPreferred");
            copy.Remove("explicitSourcePick");
            copy.Remove("rememberSource");
            copy.Remove("prevSource");
            copy.Remove("prevId");
            copy.Remove("origSinger");
            if (explicitSourcePick)
            {
                copy["explicitSourcePick"] = true;
                copy["rememberSource"] = true;
            }
            PlayTrack(copy, index, 0);
        }

        /// <summary>
        /// 放一首歌。统一经 PlaybackSession 与边车 /v1/music/resolve 解析并探活后开播。
        /// </summary>
        private void PlayTrack(Dictionary<string, object> track, int index, int attempt)
        {
            int gen = ++_playGen;
            if (_session != null)
            {
                _session.Cancel();
                _session = null;
            }
            if (track == null) return;
            track.Remove("trial");
            track.Remove("resolvedBy");

            string source = SourcePrefsStore.NormalizeSource(Str(track, "source"));
            string id = (Str(track, "id") ?? "").Trim();
            string name = Str(track, "name") ?? id;
            string singer = Str(track, "singer") ?? "";
            bool explicitPick = Bool(track, "explicitSourcePick");
            bool skipPreferred = Bool(track, "skipPreferred");
            bool isSwitched = track.ContainsKey("switchFrom");

            // 这首歌以前选过/换过平台？先按那个平台放（同一首歌不同平台确实不一样）。
            // 本地文件、显式从搜索结果选平台点播、或已标记 skipPreferred/switchFrom 时不走偏好。
            if (source != "file" && !explicitPick && !skipPreferred && !isSwitched)
            {
                SourcePrefEntry pref = SourcePrefs().Lookup(track);
                if (pref != null && !string.IsNullOrEmpty(pref.Source)
                    && !string.Equals(pref.Source, source, StringComparison.OrdinalIgnoreCase))
                {
                    if (!string.IsNullOrEmpty(pref.Id))
                    {
                        Log.Write("music: preferred source " + pref.Source + ":" + pref.Id
                                  + " for \"" + name + "\" (was " + source + ":" + id + ")");
                        Dictionary<string, object> preferredTrack = new Dictionary<string, object>();
                        preferredTrack["source"] = pref.Source;
                        preferredTrack["id"] = pref.Id;
                        preferredTrack["songmid"] = pref.Id;
                        preferredTrack["hash"] = pref.Id;
                        if (!string.IsNullOrEmpty(pref.MediaMid)) preferredTrack["mediaMid"] = pref.MediaMid;
                        preferredTrack["name"] = name;
                        preferredTrack["singer"] = singer;
                        preferredTrack["album"] = Str(track, "album") ?? "";
                        preferredTrack["durationMs"] = pref.DurationMs > 0 ? pref.DurationMs : Num(track, "durationMs");
                        preferredTrack["origSource"] = Str(track, "origSource") ?? source;
                        preferredTrack["origId"] = Str(track, "origId") ?? id;
                        preferredTrack["fromPreferred"] = true;
                        track = preferredTrack;
                        source = pref.Source;
                        id = pref.Id;
                    }
                    else
                    {
                        _now = track;
                        _lyricQs = null;                        // 换歌 = 换源选择作废
                        _panelLyric = Engine.EmptyLyric();      // 上一首的词先撤掉，面板别停在旧歌上
                        _engine.Music.StopForSwitch();          // 立刻停掉上一首并归零位置，防止异步取流期间继续推旧歌进度
                        OnMusicPlaybackStarted();
                        SendLyricDoc();
                        SendMusicState();
                        SyncLyricLibrary(track);                // 换歌换动画（M17）：只在渲染器真的变了时重建页面

                        Log.Write("music: preferred source " + pref.Source + " (search) for \"" + name + "\" (was " + source + ")");
                        Dictionary<string, object> original = CloneTrack(track);
                        original["skipPreferred"] = true;
                        int at = index, tries = attempt;
                        ManualSwitchSource(pref.Source, delegate
                        {
                            if (gen != _playGen) return;
                            PlayTrack(original, at, tries);
                        }, true);
                        return;
                    }
                }
            }

            _now = track;
            _lyricQs = null;                        // 换歌 = 换源选择作废
            _panelLyric = Engine.EmptyLyric();      // 上一首的词先撤掉，面板别停在旧歌上
            _engine.Music.StopForSwitch();          // 立刻停掉上一首并归零位置，防止异步取流期间继续推旧歌进度
            OnMusicPlaybackStarted();
            SendLyricDoc();

            if (source == "file")
            {
                SyncLyricLibrary(track);                // 本地文件曲目已最终确定
                SendMusicState();
                Log.Write("music: panel play file " + id);
                _engine.Music.Open(id, true);
                // M22: analyse the local file too (the sidecar fingerprints sha256+mtime).
                _engine.Audio.Request(SongKey.TrackKey(track), id, Num(track, "durationMs"));
                if (_engine.Core != null) ResolveLyrics(source, id);
                return;
            }

            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                SendMusicState();
                Log.Write("music: panel play " + source + ":" + id + " needs the sidecar (node); it is off");
                Toast("播放要靠边车：请确认 node 可用", "warn");
                return;
            }

            Log.Write("music: panel play " + source + ":" + id + " " + name
                      + (singer.Length > 0 ? " - " + singer : "") + " (index " + index
                      + " in \"" + _queueLabel + "\")");

            PlaybackSession session = new PlaybackSession(gen, track, index, explicitPick);
            _session = session;
            session.State = PlaybackState.Resolving;
            SendMusicState();
            StartResolveSession(core, session);
        }

        private void StartResolveSession(CoreSidecar core, PlaybackSession session)
        {
            if (core == null || session == null) return;
            string quality = MusicAccountQuality();
            string priority = MusicAccountPriority();
            bool accountEnabled = MusicAccountEnabled();
            bool autoSwitch = _engine.Config.GetBool("auto_switch_source", true);
            Dictionary<string, object> payload = session.BuildResolvePayload(
                quality, priority, accountEnabled, autoSwitch);

            ThreadPool.QueueUserWorkItem(delegate
            {
                if (session.State == PlaybackState.Cancelled) return;
                if (!core.Ready)
                {
                    core.EnsureStarted("music");
                    core.WaitForReady(6000);
                }
                if (session.State == PlaybackState.Cancelled) return;

                if (accountEnabled && _musicAccounts != null && core.Ready)
                {
                    for (int i = 0; i < AccountPlatforms.Length; i++)
                    {
                        if (session.State == PlaybackState.Cancelled) return;
                        string plat = AccountPlatforms[i];
                        if (!_musicAccounts.Has(plat)) continue;
                        string syncErr;
                        EnsureAccountSessionSyncedSync(core, plat, out syncErr);
                    }
                }
                if (session.State == PlaybackState.Cancelled) return;

                Action cancel;
                core.ResolveMusic(payload, out cancel, delegate(Dictionary<string, object> res, string err)
                {
                    Dispatcher.BeginInvoke((Action)delegate
                    {
                        OnResolveCompleted(session, core, res, err);
                    });
                });
                session.SetCancelResolve(cancel);
            });
        }

        private void HandleExpiredAccountsFromResolve(CoreSidecar core, Dictionary<string, object> res)
        {
            if (core == null || res == null) return;
            object raw;
            if (!res.TryGetValue("expiredAccounts", out raw) || raw == null) return;
            System.Collections.IList list = raw as System.Collections.IList;
            if (list == null) return;
            for (int i = 0; i < list.Count; i++)
            {
                string plat = Convert.ToString(list[i], CultureInfo.InvariantCulture);
                if (plat == "wy" || plat == "tx")
                    HandleAccountExpired(core, plat, "expired");
            }
        }

        private void OnResolveCompleted(PlaybackSession session, CoreSidecar core,
            Dictionary<string, object> res, string err)
        {
            if (session.State != PlaybackState.Cancelled)
                HandleExpiredAccountsFromResolve(core, res);

            if (session != _session || session.State != PlaybackState.Resolving) return;

            bool ok = res != null && Bool(res, "ok");
            string url = res == null ? null : Str(res, "url");
            if (!ok || string.IsNullOrEmpty(url))
            {
                session.State = PlaybackState.Failed;
                string failErr = err ?? (res == null ? null : Str(res, "error")) ?? "取不到地址";
                Log.Write("music: resolve failed " + (Str(session.Track, "source") ?? "?")
                          + ":" + (Str(session.Track, "id") ?? "?") + " -> " + failErr);
                SendMusicState();
                Toast("取不到地址：" + failErr, "warn");
                return;
            }

            Dictionary<string, object> origTrack = session.Track ?? new Dictionary<string, object>();
            Dictionary<string, object> resolvedTrack = MapOf(res, "resolvedTrack");
            bool switched = Bool(res, "switched");
            string switchFrom = Str(res, "switchFrom") ?? "";
            bool isTrial = Bool(res, "trial");
            string resolvedBy = Str(res, "resolvedBy") ?? "lx";

            Dictionary<string, object> finalTrack = CloneTrack(origTrack);
            if (resolvedTrack != null)
            {
                string rSource = SourcePrefsStore.NormalizeSource(Str(resolvedTrack, "source"));
                string rId = (Str(resolvedTrack, "id") ?? "").Trim();
                if (rSource.Length > 0) finalTrack["source"] = rSource;
                if (rId.Length > 0)
                {
                    finalTrack["id"] = rId;
                    finalTrack["songmid"] = rId;
                    finalTrack["hash"] = rId;
                }
                string rMediaMid = (Str(resolvedTrack, "mediaMid") ?? "").Trim();
                if (rMediaMid.Length > 0) finalTrack["mediaMid"] = rMediaMid;
                double rDur = Num(resolvedTrack, "durationMs");
                if (rDur > 0) finalTrack["durationMs"] = rDur;
                string rAlbum = Str(resolvedTrack, "album") ?? "";
                if (rAlbum.Length > 0 && string.IsNullOrEmpty(Str(finalTrack, "album")))
                    finalTrack["album"] = rAlbum;
                if (string.IsNullOrEmpty(Str(finalTrack, "name")))
                    finalTrack["name"] = Str(resolvedTrack, "name") ?? rId;
                if (string.IsNullOrEmpty(Str(finalTrack, "singer")))
                {
                    string rSinger = Str(resolvedTrack, "singer") ?? "";
                    if (rSinger.Length > 0)
                    {
                        finalTrack["singer"] = rSinger;
                        if (!finalTrack.ContainsKey("origSinger")) finalTrack["origSinger"] = "";
                    }
                }
            }
            if (switched)
            {
                string origSrc = Str(origTrack, "origSource") ?? SourcePrefsStore.NormalizeSource(Str(origTrack, "source"));
                string origId = Str(origTrack, "origId") ?? (Str(origTrack, "id") ?? "").Trim();
                if (string.IsNullOrEmpty(switchFrom)) switchFrom = SourcePrefsStore.NormalizeSource(Str(origTrack, "source"));
                finalTrack["switchFrom"] = switchFrom;
                finalTrack["origSource"] = origSrc;
                finalTrack["origId"] = origId;
                finalTrack["prevSource"] = SourcePrefsStore.NormalizeSource(Str(origTrack, "source"));
                finalTrack["prevId"] = (Str(origTrack, "id") ?? "").Trim();
            }
            finalTrack["trial"] = isTrial;
            finalTrack["resolvedBy"] = resolvedBy;

            string finalSource = SourcePrefsStore.NormalizeSource(Str(finalTrack, "source"));
            string finalId = (Str(finalTrack, "id") ?? "").Trim();

            _now = finalTrack;
            session.Track = finalTrack;
            session.CurrentUrl = url;
            session.State = PlaybackState.Opening;

            Log.Write("music: resolved " + finalSource + ":" + finalId + " via " + resolvedBy
                      + (switched ? " (switched from " + switchFrom + ")" : "")
                      + (isTrial ? " [trial]" : "") + " -> " + url);

            SyncLyricLibrary(finalTrack);
            _engine.Music.Open(url, true);
            if (session != _session || session.State == PlaybackState.Failed || session.State == PlaybackState.Cancelled)
                return;

            // M22: the sidecar analyses the original remote url through its own proxy.
            _engine.Audio.Request(SongKey.TrackKey(finalSource, finalId), url, Num(finalTrack, "durationMs"));
            SendMusicState();

            // 最终曲目确定后取一次歌词（面板「正在播放」页也要显示，桌面那层由 ResolveLyrics 决定推不推）。
            ResolveLyrics(finalSource, finalId);

            if (switched) Toast("换了个源：" + switchFrom + " 取不到，改用 " + finalSource, "info");
            if (isTrial) Toast("当前歌曲仅支持 30s 试听（无完整版权/备用音源）", "warn");
        }

        private bool TryReplayFailedOrStoppedTrack(string origin)
        {
            if (_engine.Music.IsOpen || !string.IsNullOrEmpty(_engine.Music.Target) || _now == null)
                return false;
            if (_session != null && (_session.State == PlaybackState.Resolving || _session.State == PlaybackState.Opening))
                return false;
            Log.Write("music: " + origin + " replay failed/stopped track");
            PlayTrack(CloneTrack(_now), _queueIndex, 0);
            return true;
        }

        private void OnMusicMediaOpened(string target)
        {
            if (_session == null || _session.State != PlaybackState.Opening) return;
            if (!string.Equals(_session.CurrentUrl, target, StringComparison.OrdinalIgnoreCase)) return;
            if (_session.PreferenceRemembered) return;

            _session.State = PlaybackState.Playing;
            _session.PreferenceRemembered = true;

            Dictionary<string, object> track = _session.Track;
            if (track != null)
            {
                string source = SourcePrefsStore.NormalizeSource(Str(track, "source"));
                string id = (Str(track, "id") ?? "").Trim();
                bool isTrial = Bool(track, "trial");
                if (!isTrial && !string.IsNullOrEmpty(source) && source != "file" && !string.IsNullOrEmpty(id))
                {
                    bool fromPref = Bool(track, "fromPreferred");
                    bool isSwitched = track.ContainsKey("switchFrom");
                    bool shouldRemember = Bool(track, "rememberSource") || (isSwitched && !fromPref);
                    if (shouldRemember || (fromPref && !isSwitched))
                    {
                        SourcePrefs().Remember(track, source, id, Str(track, "mediaMid") ?? "", Num(track, "durationMs"));
                    }
                }
            }
            SendMusicState();
        }

        private void OnMusicMediaFailed(string target, string error, bool fallbackExhausted)
        {
            if (_session == null || _session.State == PlaybackState.Cancelled) return;
            if (!string.Equals(_session.CurrentUrl, target, StringComparison.OrdinalIgnoreCase)) return;

            if (!string.IsNullOrEmpty(target))
                _session.ExcludeUrls.Add(target);

            CoreSidecar core = _engine.Core;
            if (fallbackExhausted && core != null && _session.CanRetryOnMediaFail())
            {
                _session.RetryCount++;
                _session.CurrentUrl = null;
                _session.State = PlaybackState.Resolving;
                Log.Write("music: media failed (" + (error ?? "?") + "), retrying resolve #" + _session.RetryCount);
                SendMusicState();
                StartResolveSession(core, _session);
                return;
            }

            _session.State = PlaybackState.Failed;
            SendMusicState();
            Toast("播放失败：" + (string.IsNullOrEmpty(error) ? "音频流不可用" : error), "warn");
        }

        /// <summary>
        /// 换源要的是「同一首歌」，不是「搜到的第一首」：名字归一化后必须完全一样（去掉空格、
        /// 标点、括号里的尾巴），歌手只要有一个对得上就行。都不对就宁可不放，也不偷偷换一首。
        /// </summary>
        /// <summary>
        /// 手动换平台播放：拿当前这首的「歌名 + 歌手」去目标平台搜，认准同一首歌才切。
        /// 与失败自动换源共用 SameSong 的判定，避免"换到一首同名的别的歌"。
        /// </summary>
        private void ManualSwitchSource(string want)
        {
            ManualSwitchSource(want, null, false);
        }

        private void ManualSwitchSource(string want, Action onMissing)
        {
            ManualSwitchSource(want, onMissing, false);
        }

        private void ManualSwitchSource(string want, Action onMissing, bool isAutoPreferred)
        {
            int gen = _playGen;
            want = SourcePrefsStore.NormalizeSource(want);
            Dictionary<string, object> track = _now;
            if (track == null)
            {
                Toast("还没在放歌", "warn");
                if (onMissing != null) onMissing();
                return;
            }
            string curSource = SourcePrefsStore.NormalizeSource(Str(track, "source"));
            string curId = (Str(track, "id") ?? "").Trim();
            string name = Str(track, "name") ?? "";
            string singer = Str(track, "singer") ?? "";
            // CLI 自动播放那种只有 id 的曲目，歌名就是 id —— 拿它去搜只会搜到空气；真实数字歌名（如 "2002"）放行。
            if (name.Length == 0 || (name == curId && System.Text.RegularExpressions.Regex.IsMatch(name, "^[0-9]+$")))
            {
                if (!isAutoPreferred) Toast("这首歌没有歌名，没法去别的平台找", "warn");
                Log.Write("music: switch to " + want + " by hand -> no title");
                if (onMissing != null) onMissing();
                return;
            }
            if (want.Length == 0 || want == curSource)
            {
                if (onMissing != null) onMissing();
                return;
            }
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                if (onMissing != null) onMissing();
                return;
            }

            string query = (name + " " + singer).Trim();
            Log.Write("music: switch to " + want + (isAutoPreferred ? " (preferred)" : " by hand") + " for \"" + query + "\"");
            if (!isAutoPreferred) Toast("正在 " + want + " 上找这首歌…", "info");
            core.Search(want, query, 5, delegate(List<Dictionary<string, object>> hits, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (gen != _playGen) return;
                    Dictionary<string, object> hit = SameSong(hits, name, singer);
                    if (hit == null)
                    {
                        Log.Write("music: switch to " + want + (isAutoPreferred ? " (preferred)" : " by hand") + " -> not found ("
                                  + ((hits == null) ? (error ?? "空") : hits.Count + " hit(s)") + ")");
                        if (!isAutoPreferred) Toast(want + " 上没有同一首歌", "warn");
                        if (onMissing != null) onMissing();
                        return;
                    }
                    Dictionary<string, object> merged = new Dictionary<string, object>();
                    merged["source"] = Str(hit, "source") ?? want;
                    merged["id"] = Str(hit, "id") ?? "";
                    merged["songmid"] = Str(hit, "id") ?? "";
                    merged["hash"] = Str(hit, "id") ?? "";
                    string hitMediaMid = Str(hit, "mediaMid") ?? "";
                    if (hitMediaMid.Length > 0) merged["mediaMid"] = hitMediaMid;
                    merged["name"] = name;
                    merged["singer"] = singer.Length > 0 ? singer : (Str(hit, "singer") ?? "");
                    if (singer.Length == 0) merged["origSinger"] = "";
                    merged["album"] = Str(hit, "album") ?? "";
                    merged["durationMs"] = Num(hit, "durationMs");
                    merged["switchFrom"] = curSource;
                    merged["prevSource"] = curSource;
                    merged["prevId"] = curId;
                    merged["origSource"] = Str(track, "origSource") ?? curSource;
                    merged["origId"] = Str(track, "origId") ?? curId;
                    merged["rememberSource"] = true;
                    if (isAutoPreferred) merged["fromPreferred"] = true;
                    Log.Write("music: switch to " + merged["source"] + ":" + merged["id"]
                              + (isAutoPreferred ? " (preferred)" : " by hand"));
                    PlayTrack(merged, _queueIndex, 0);
                });
            });
        }

        // ---------------------------------------------------------------- 播放源偏好
        // 同一首歌在不同平台是不同版本（时长、编曲、甚至歌词都不一样），所以"这首歌我要从哪家听"
        // 得记住。具体匹配与读写收口在 SourcePrefs.cs（data\source_prefs.json）。

        private SourcePrefsStore _sourcePrefsStore;

        private static string SourcePrefsPath()
        {
            string dir = Path.GetDirectoryName(CoreSidecar.DatabaseFile);
            return Path.Combine(dir, "source_prefs.json");
        }

        private SourcePrefsStore SourcePrefs()
        {
            if (_sourcePrefsStore == null) _sourcePrefsStore = new SourcePrefsStore(SourcePrefsPath());
            return _sourcePrefsStore;
        }

        private static Dictionary<string, object> CloneTrack(Dictionary<string, object> track)
        {
            if (track == null) return new Dictionary<string, object>();
            return new Dictionary<string, object>(track);
        }

        private static Dictionary<string, object> SameSong(List<Dictionary<string, object>> hits, string name)
        {
            return SameSong(hits, name, "");
        }

        private static Dictionary<string, object> SameSong(List<Dictionary<string, object>> hits, string name, string singer)
        {
            if (hits == null) return null;
            string wanted = SongKey.TitleKey(name);
            if (wanted.Length == 0) return null;
            Dictionary<string, object> firstTitleHit = null;
            for (int i = 0; i < hits.Count; i++)
            {
                if (SongKey.TitleKey(Str(hits[i], "name") ?? "") != wanted) continue;
                if (!string.IsNullOrEmpty(singer) && SourcePrefsStore.SingerMatches(singer, Str(hits[i], "singer") ?? ""))
                    return hits[i];
                if (firstTitleHit == null) firstTitleHit = hits[i];
            }
            return firstTitleHit;
        }

        /// <summary>
        /// 换歌换动画（M17）：库按「来源绑定 → 同歌名 → 默认 → 内置」挑一份，引擎只在渲染器真的
        /// 变了时重建页面。桌面歌词关着也照样挑：ini 里记下正确的那份，用户一开歌词就是对的。
        /// </summary>
        private void SyncLyricLibrary(Dictionary<string, object> track)
        {
            if (_library == null) return;
            if (!_library.Enabled)
            {
                Log.Write("library: off (lyric_library=0), keeping the one lyric_layer");
                return;
            }

            string matchedBy;
            LyricEntry entry;
            string layer = _library.Resolve(track, out matchedBy, out entry);
            _libraryMatchedBy = matchedBy;
            _libraryCurrentId = layer == null || entry == null ? "" : entry.Id;
            Log.Write(_library.Describe(track));

            // M23：换歌先清掉上一首的自动风格决定；分析已就绪（缓存命中）就当场挑，
            // 没就绪走原默认逻辑，等 AnalysisReady 事件回来再挑（OnAudioReadyForAutoStyle）。
            _autoStyleKey = "";
            _autoStyle = null;
            if (TryAutoStyle(track)) return;

            string why = layer == null ? "builtin"
                : (matchedBy == "bound" ? "bound " + SongKey.TrackKey(track) : matchedBy);
            _engine.SelectLyricLayer(layer, why);
            SyncTaskbarMoodColor();
            SendSettingsPatch();                            // 面板显示"这首歌匹配到了哪份"
        }

        private static string StyleMoodHexFallback(string style)
        {
            if (string.IsNullOrEmpty(style)) return "";
            string trimmed = style.Trim();
            int cut = trimmed.IndexOfAny(new char[] { '·', '/', ' ', '\t', '(', '（' });
            string lead = cut > 0 ? trimmed.Substring(0, cut) : trimmed;
            if (lead.IndexOf("燃", StringComparison.Ordinal) >= 0) return "#ff7a1a";
            if (lead.IndexOf("躁", StringComparison.Ordinal) >= 0) return "#ff3a6a";
            if (lead.IndexOf("甜", StringComparison.Ordinal) >= 0) return "#f5a8c0";
            if (lead.IndexOf("怅", StringComparison.Ordinal) >= 0) return "#8a9ab0";
            if (lead.IndexOf("悲", StringComparison.Ordinal) >= 0) return "#6fa8b8";
            if (lead.IndexOf("静", StringComparison.Ordinal) >= 0) return "#a8b0b8";
            return "";
        }

        private void SyncTaskbarMoodColor()
        {
            string hex = "";
            if (_library != null && !string.IsNullOrEmpty(_libraryCurrentId))
            {
                LyricEntry entry = _library.FindById(_libraryCurrentId);
                if (entry != null && entry.Mood != null)
                {
                    List<string> palette = StringList(entry.Mood, "palette");
                    if (palette.Count >= 2 && !string.IsNullOrEmpty(palette[1])) hex = palette[1];
                    else if (palette.Count >= 1 && !string.IsNullOrEmpty(palette[0])) hex = palette[0];
                }
                if (hex.Length == 0 && entry != null && !string.IsNullOrEmpty(entry.Style))
                {
                    hex = StyleMoodHexFallback(entry.Style);
                }
            }
            _engine.SetTaskbarMoodColor(hex);
            if (_engine.Rhythm != null) _engine.Rhythm.SetAccentColor(hex);
        }

        /// <summary>
        /// M23（v1 §5.10）：没有专属动画（Resolve 落到默认/内置档）时，用分析结果挑一份更合适的
        /// 默认——打了 tier 标记的条目里挑与档位匹配的那份；没有候选就保留用户的默认（或内置），
        /// 只把强度写进条目 audioReactive。判断依据（BPM/能量/亮度实际值 + 挑中哪份 + 为什么）进日志。
        /// 红线：bound/title 两档在这里直接返回 false，自动风格永远不抢它们（D11 优先级）。
        /// 分析未就绪 / auto_style=0 / 老边车没有 autoStyle 时同样返回 false，走原有默认逻辑。
        /// 返回 true = 已挑好并 SelectLyricLayer + SendState，调用方不要再选一遍。
        /// </summary>
        private bool TryAutoStyle(Dictionary<string, object> track)
        {
            if (_library == null || !_library.Enabled || track == null) return false;
            string key = SongKey.TrackKey(track);
            if (key.Length == 0 || _autoStyleKey == key) return false;
            Audio audio = _engine.Audio;
            if (!audio.Ready || audio.TrackKey != key) return false;

            if (!_engine.Config.GetBool("auto_style", true))
            {
                _autoStyleKey = key;
                Log.Write("autostyle: off (auto_style=0), keeping the default for " + key);
                return false;
            }
            AudioStyle style = audio.Style;
            if (style == null) return false;   // 没就绪/边车关着/老边车：不乱挑

            string matchedBy;
            LyricEntry entry;
            string layer = _library.Resolve(track, out matchedBy, out entry);
            if (matchedBy == "bound" || matchedBy == "title")
            {
                _autoStyleKey = key;
                audio.SetStyleApplied(false);   // M23：边车建议不许漏进绑定/歌名档的 tick（D11 优先级保护）
                Log.Write("autostyle: " + key + " skipped (matched by " + matchedBy
                          + ", binding/title priority protected)");
                return false;
            }

            LyricEntry pick = _library.FindAutoStyleCandidate(style.Tier);
            LyricEntry used = pick ?? entry;
            string why = pick != null ? "picked " + pick.File + " (tier " + style.Tier + " match)"
                : (entry != null ? "kept default " + entry.File + " (no tier candidate)"
                                 : "builtin (no tier candidate)");
            if (used != null && Math.Abs(used.AudioReactive - style.Intensity) > 0.005)
            {
                used.AudioReactive = style.Intensity;
                _library.Save();
            }
            Log.Write("autostyle: " + key + " bpm=" + style.Bpm.ToString(CultureInfo.InvariantCulture)
                      + " energy=" + style.Energy.ToString("0.0", CultureInfo.InvariantCulture)
                      + " brightness=" + style.Brightness.ToString("0.000", CultureInfo.InvariantCulture)
                      + " -> " + style.Tier + " intensity=" + style.Intensity.ToString("0.00", CultureInfo.InvariantCulture)
                      + " (" + why + "); " + style.Reason);

            _autoStyleKey = key;
            _libraryCurrentId = used == null ? "" : used.Id;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["tier"] = style.Tier;
            payload["intensity"] = style.Intensity;
            payload["bpm"] = style.Bpm;
            payload["energy"] = style.Energy;
            payload["brightness"] = style.Brightness;
            payload["reason"] = style.Reason;
            payload["entryId"] = _libraryCurrentId;
            payload["file"] = used == null ? null : used.File;
            payload["matchedBy"] = matchedBy;
            _autoStyle = payload;

            audio.SetStyleApplied(true);   // M23：默认/内置档真用上了这份强度，tick 才发 styleIntensity
            _engine.SelectLyricLayer(used == null ? null : _library.PathOf(used), "auto-style " + style.Tier);
            SyncTaskbarMoodColor();
            SendSettingsPatch();
            return true;
        }

        /// <summary>M23：分析就绪事件（dispatcher 线程）。只为正在放的这首歌重挑默认档。</summary>
        private void OnAudioReadyForAutoStyle()
        {
            if (_now == null) return;
            TryAutoStyle(_now);
        }

        /// <summary>
        /// 手动选一份渲染器 = "设为默认动画"（M17）：登记进库、设为默认，然后立刻换上。
        /// 以前这个操作是全局换一份，现在它只影响"没有专属动画的歌"。
        /// </summary>
        private void UseDefaultRenderer(string path, string source)
        {
            if (_library != null && _library.Enabled)
            {
                if (string.IsNullOrEmpty(path))
                {
                    if (_library.SetDefault("")) Log.Write("library: default cleared (built-in)");
                }
                else
                {
                    LyricEntry entry = _library.Register(path, source, _now);
                    if (entry != null && _library.SetDefault(entry.Id))
                        Log.Write("library: default -> " + entry.File + " (" + source + ")");
                }
            }
            _engine.SetLyricLayer(path);
        }

        /// <summary>
        /// source + id -> the parsed lyric document -> every surface. Called when a track starts and
        /// again when the user turns the desktop lyrics back on while something is already playing.
        /// </summary>
        /// <summary>_now 正好是这首歌时返回它（带 name/singer/interval），否则 null。</summary>
        /// <summary>「歌词换源」的单曲选择：null=按默认，off=不用汽水，auto=要求走汽水，
        /// 其它=指定的汽水 id / 分享链接。换歌时清空。</summary>
        private string _lyricQs;

        /// <summary>默认歌词源（ini lyric_source：auto / lrc / qs）。每首歌都可以被单曲选择覆盖。
        /// 每次都从 ini 现读，改设置立刻生效，不用重启边车。</summary>
        private string LyricSourceMode()
        {
            string mode = (_engine.Config.Get("lyric_source", "auto") ?? "auto").Trim().ToLowerInvariant();
            return (mode == "lrc" || mode == "qs") ? mode : "auto";
        }

        private string LyricQsParam()
        {
            if (!string.IsNullOrEmpty(_lyricQs)) return _lyricQs;
            string mode = LyricSourceMode();
            if (mode == "lrc") return "off";      // 只画平台那份
            if (mode == "qs") return "auto";      // 明确要求走汽水
            return "";                            // 自动：交给边车的 ini lyric_qs
        }

        private Dictionary<string, object> TrackIfCurrent(string source, string id)
        {
            if (_now == null) return null;
            if ((Str(_now, "id") ?? "") != (id ?? "")) return null;
            if ((Str(_now, "source") ?? "") != (source ?? "")) return null;
            return _now;
        }

        private void ResolveLyrics(string source, string id)
        {
            CoreSidecar core = _engine.Core;
            if (core == null || string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id)) return;
            Log.Write("lyric: asking " + source + ":" + id);
            bool fromDefault = string.IsNullOrEmpty(_lyricQs);
            core.ResolveLyric(source, id, TrackIfCurrent(source, id), LyricQsParam(), fromDefault, delegate(Dictionary<string, object> doc, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (TrackIfCurrent(source, id) == null) return;
                    if (doc == null)
                    {
                        if (source == "file" && _engine.Config.GetBool("local_sibling_lyrics", true))
                        {
                            LocalLyrics.TryLoadSibling(core, id, delegate(Dictionary<string, object> sibDoc, string sibPath, string sibErr)
                            {
                                Dispatcher.BeginInvoke((Action)delegate
                                {
                                    if (TrackIfCurrent(source, id) == null) return;
                                    if (sibDoc != null)
                                    {
                                        Log.Write("lyric: local sibling loaded " + sibPath);
                                        _panelLyric = sibDoc;
                                        if (_engine.LyricsEnabled || _engine.LyricTopmost) _engine.ApplyLyricDoc(sibDoc);
                                        SendLyricDoc();
                                        SendSettingsPatch();
                                        return;
                                    }
                                    Log.Write("lyric: no doc for " + source + ":" + id + ": " + (sibErr ?? error));
                                    _panelLyric = Engine.EmptyLyric();
                                    if (_engine.LyricsEnabled || _engine.LyricTopmost) _engine.ApplyLyricDoc(_panelLyric);
                                    SendLyricDoc();
                                });
                            });
                            return;
                        }
                        Log.Write("lyric: no doc for " + source + ":" + id + ": " + error);
                        _panelLyric = Engine.EmptyLyric();
                        if (_engine.LyricsEnabled || _engine.LyricTopmost) _engine.ApplyLyricDoc(_panelLyric);
                        SendLyricDoc();
                        return;
                    }
                    _panelLyric = doc;
                    if (_engine.LyricsEnabled || _engine.LyricTopmost) _engine.ApplyLyricDoc(doc);
                    SendLyricDoc();
                });
            });
        }

        private void OnEngineLyricDocChanged()
        {
            if (_tapperPreviewApplying) return;
            Dictionary<string, object> doc = _engine.LyricDoc;
            if (doc == null || LineCount(doc) <= 0) return;
            if (_panelLyric != null && LineCount(_panelLyric) > 0) return;
            _panelLyric = doc;
            SendLyricDoc();
        }

        /// <summary>The same for whatever the queue is on right now (used when lyrics are switched on).</summary>
        private void ResolveLyricsForCurrent()
        {
            if (_now == null) return;
            ResolveLyrics(Str(_now, "source"), Str(_now, "id"));
        }

        private void AdvanceQueue(int delta, bool automatic)
        {
            AdvanceQueue(delta, automatic, "panel");
        }

        private void AdvanceQueue(int delta, bool automatic, string origin)
        {
            if (_queue.Count == 0)
            {
                if (automatic) Log.Write("music: ended, the queue is empty");
                else Toast("队列里还没有歌", "info");
                SendMusicState();
                return;
            }

            int next = _queueIndex + delta;
            if (next < 0 || next >= _queue.Count)
            {
                if (automatic)
                {
                    Log.Write("music: queue finished at index " + _queueIndex);
                    SendMusicState();
                    return;
                }
                next = (next + _queue.Count) % _queue.Count;   // wrap for a manual next/prev
            }

            Log.Write("music: " + (automatic ? "auto" : origin) + " "
                      + (delta > 0 ? "next" : "prev") + " -> index " + next);
            PlayAt(next);
        }

        /// <summary>Reads an array of track objects (the page's JSON arrays may be ArrayLists).</summary>
        private static List<Dictionary<string, object>> TracksOf(Dictionary<string, object> message, string key)
        {
            object raw;
            if (!message.TryGetValue(key, out raw) || raw == null) return null;
            System.Collections.IList list = raw as System.Collections.IList;
            if (list == null) return null;
            List<Dictionary<string, object>> tracks = new List<Dictionary<string, object>>();
            foreach (object entry in list)
            {
                Dictionary<string, object> row = entry as Dictionary<string, object>;
                if (row != null) tracks.Add(row);
            }
            return tracks;
        }

        private static Dictionary<string, object> Track(string source, string id, string name,
                                                        string singer, string album, double durationMs)
        {
            Dictionary<string, object> track = new Dictionary<string, object>();
            track["source"] = source ?? "";
            track["id"] = id ?? "";
            track["name"] = name ?? (id ?? "");
            track["singer"] = singer ?? "";
            track["album"] = album ?? "";
            track["durationMs"] = durationMs;
            return track;
        }

        /// <summary>What the music page draws: now-playing, queue, transport state.</summary>
        private Dictionary<string, object> MusicPayload()
        {
            MusicEngine music = _engine.Music;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["playing"] = music.Playing;
            payload["paused"] = music.IsPausedByUser;
            payload["open"] = music.IsOpen;
            payload["positionMs"] = music.PositionMs;
            payload["durationMs"] = music.DurationMs;
            payload["volume"] = music.VolumePercent;
            payload["track"] = _now;
            payload["queue"] = _queue.ToArray();
            payload["queueLabel"] = _queueLabel ?? "";
            payload["index"] = _queueIndex;
            payload["core"] = _engine.Core != null;
            bool resolving = _session != null && _session.State == PlaybackState.Resolving;
            string resolveStatus = "";
            if (_session != null)
            {
                if (_session.State == PlaybackState.Resolving)
                    resolveStatus = _session.RetryCount > 0 ? "链接不可用，正在尝试备用音源…" : "正在解析播放地址…";
                else if (_session.State == PlaybackState.Opening)
                    resolveStatus = "正在打开音频流…";
            }
            payload["resolving"] = resolving;
            payload["resolveStatus"] = resolveStatus;
            if (Math.Abs(music.SpeedRatio - 1.0) > 0.001) payload["speed"] = Math.Round(music.SpeedRatio, 3);
            return payload;
        }

        private void SendMusicState()
        {
            Action changed = MusicStateChanged;
            if (changed != null) changed();

            if (!_uiReady) return;
            if (_panelDormant) { _dirtyMusic = true; _suppressedPushes++; return; }
            Dictionary<string, object> payload = MusicPayload();
            payload["type"] = "musicState";
            Send(payload);
        }

        /// <summary>Every music_tick_ms (default 250 ms) while the page is up: position and play
        /// state only, never a full redraw. The panel interpolates between ticks (M25 C2).</summary>
        private void SendMusicTick()
        {
            if (!_uiReady || _panelDormant) return;
            MusicEngine music = _engine.Music;
            Dictionary<string, object> tick = new Dictionary<string, object>();
            tick["type"] = "musicTick";
            tick["positionMs"] = music.PositionMs;
            tick["durationMs"] = music.DurationMs;
            tick["playing"] = music.Playing;
            tick["clockHz"] = _engine.ClockHz;   // M25: diagnostics only; the panel never derives its rate from it
            if (Math.Abs(music.SpeedRatio - 1.0) > 0.001) tick["speed"] = Math.Round(music.SpeedRatio, 3);
            // M22 (§2.4 同源): the panel reads the SAME cached frames through the SAME
            // FrameAt as the desktop layers - one analysis, one audioIndex rule everywhere.
            _engine.Audio.AddFields(tick, music.PositionMs);
            Send(tick);
        }

        /// <summary>M25 (§8.3): ini music_tick_ms, default 250, clamped to 100..1000 (1000 = the old 1 Hz).</summary>
        private int PanelTickMs()
        {
            int ms = _engine.Config.GetInt("music_tick_ms", 250);
            if (ms < 100) ms = 100;
            if (ms > 1000) ms = 1000;
            return ms;
        }

        private void SetMusicTickMs(int ms)
        {
            if (ms < 100) ms = 100;
            if (ms > 1000) ms = 1000;
            _engine.Config.Set("music_tick_ms", ms);
            _engine.Config.Save();
            if (_musicTimer != null) _musicTimer.Interval = TimeSpan.FromMilliseconds(ms);
            Log.Write("music: panel tick_ms=" + ms);
        }

        private void StartMusicTimer()
        {
            if (_musicTimer != null) return;
            int ms = PanelTickMs();
            // M25: Normal priority. DispatcherTimer (WM_TIMER) is quantised to the 15.625 ms
            // system interrupt on Win11 24H2: the default 250 ms and the rollback 1000 ms are
            // exact multiples, so they stay honest; only the 100 ms tuning end rounds to
            // 109.4 ms (~9 Hz, measured 90 ticks/10 s). The high-rate clock lives in MusicEngine
            // on a high-resolution waitable timer instead.
            _musicTimer = new System.Windows.Threading.DispatcherTimer(
                System.Windows.Threading.DispatcherPriority.Normal, Dispatcher);
            _musicTimer.Interval = TimeSpan.FromMilliseconds(ms);
            _musicTimer.Tick += delegate { SendMusicTick(); };
            if (!_panelDormant) _musicTimer.Start();
            Log.Write("music: panel tick_ms=" + ms);
        }
    }
}
