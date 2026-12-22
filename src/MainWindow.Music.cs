using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>音乐搜索、歌单/收藏/榜单、壁纸参数与属性推送。</summary>
    internal sealed partial class MainWindow
    {
        // ---------------------------------------------------------------- music page

        /// <summary>
        /// Everything the music page sends. Search and play both go through the sidecar: the LX
        /// script turns the id into an address, and the platform search finds that id in the first
        /// place (LX scripts never do).
        /// </summary>
        private void MusicCommand(Dictionary<string, object> message)
        {
            string action = Str(message, "action") ?? "";
            MusicEngine music = _engine.Music;

            switch (action)
            {
                case "search":
                    SearchMusic(message);
                    return;

                case "play":
                    PlayFromPanel(message);
                    return;

                case "platforms":
                    LoadMusicPlatforms();
                    return;

                case "playlistUrl":
                    ResolvePlaylist(Str(message, "url"));
                    return;

                case "playlistImport":
                    ImportPlaylist(Str(message, "path"));
                    return;

                case "playlists":
                    LoadSavedPlaylists();
                    return;

                case "playlistOpen":
                    OpenSavedPlaylist(Str(message, "id"));
                    return;

                case "playlistRemove":
                    RemoveSavedPlaylist(Str(message, "id"));
                    return;

                case "playlistRename":
                    RenameSavedPlaylist(Str(message, "id"), Str(message, "name"));
                    return;

                case "favorites":
                    LoadFavorites();
                    return;

                case "charts":
                    LoadCharts();
                    return;

                case "chart":
                    PlayChart(Str(message, "source"), Str(message, "id"), Str(message, "name"));
                    return;

                case "favoriteToggle":
                    ToggleFavorite(message);
                    return;

                case "next":
                    AdvanceQueue(1, false);
                    return;

                case "prev":
                    AdvanceQueue(-1, false);
                    return;

                case "toggle":
                    ToggleMusic("panel");
                    return;

                case "seek":
                    double target = Num(message, "positionMs");
                    music.Seek(target);
                    Log.Write("music: panel seek " + ((int)Math.Round(target)) + "ms");
                    SendMusicState();
                    return;

                case "volume":
                    int volume = Math.Max(0, Math.Min(100, Int(message, "value")));
                    music.SetVolume(volume);
                    _engine.Config.Set("music_volume", volume);
                    _engine.Config.Save();
                    SendMusicState();
                    return;

                case "openLocal":
                    OpenLocalAudioFile(Str(message, "path"));
                    return;

                default:
                    Log.Write("ui: unknown music action '" + action + "'");
                    return;
            }
        }

        private void SearchMusic(Dictionary<string, object> message)
        {
            string query = Str(message, "query") ?? "";
            string source = Str(message, "source") ?? "wy";
            int limit = Int(message, "limit");
            if (limit <= 0) limit = 20;

            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                Log.Write("music: search needs the sidecar (node); it is off");
                SendSearchResult(query, null, "边车没在跑：搜索要用 node");
                return;
            }

            Log.Write("music: search \"" + query + "\" via " + source);
            core.Search(source, query, limit,
                delegate(List<Dictionary<string, object>> tracks, string error)
                {
                    Dispatcher.BeginInvoke((Action)delegate
                    {
                        Log.Write("music: search \"" + query + "\" -> "
                                  + (tracks == null ? "failed: " + error : tracks.Count + " track(s)"));
                        SendSearchResult(query, tracks, error);
                    });
                });
        }

        /// <summary>Every knob the current wallpaper declares (wallpaper.json), plus what it is set to.</summary>
        private Dictionary<string, object> PropertiesPayload()
        {
            WallpaperProperties set = _engine.Properties;
            List<object> items = new List<object>();
            foreach (WallpaperProperty property in set.Items) items.Add(property.ToPayload());

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["id"] = _engine.CurrentId;
            payload["items"] = items.ToArray();
            payload["values"] = _engine.PropertyValues;
            return payload;
        }

        /// <summary>One knob moved: the page already has it, the panel only needs the new value.</summary>
        private void SendPropertyState(string key)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "propertyState";
            message["key"] = key;
            message["values"] = _engine.PropertyValues;
            Send(message);
        }

        private void SendSearchResult(string query, List<Dictionary<string, object>> tracks, string error)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicSearch";
            message["query"] = query;
            message["tracks"] = tracks == null ? new object[0] : tracks.ToArray();
            message["error"] = error;
            Send(message);
        }

        /// <summary>The panel's platform picker asks once when the music page opens.</summary>
        private void LoadMusicPlatforms()
        {
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                SendMusicPlatforms(null, "边车没在跑：平台列表要问边车");
                return;
            }

            core.SearchPlatforms(delegate(List<Dictionary<string, object>> platforms, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null) Log.Write("music: platform list failed: " + error);
                    else Log.Write("music: platforms = "
                                   + string.Join(",", PlatformsText(platforms)));
                    SendMusicPlatforms(platforms, error);
                });
            });
        }

        private static string[] PlatformsText(List<Dictionary<string, object>> platforms)
        {
            if (platforms == null) return new string[0];
            List<string> text = new List<string>();
            foreach (Dictionary<string, object> platform in platforms)
                text.Add(Str(platform, "source") ?? "?");
            return text.ToArray();
        }

        private void SendMusicPlatforms(List<Dictionary<string, object>> platforms, string error)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicPlatforms";
            message["platforms"] = platforms == null ? new object[0] : platforms.ToArray();
            message["error"] = error;
            Send(message);
        }

        // ---------------------------------------------------------------- 歌单 / 我的喜欢

        /// <summary>解析/导入一个歌单要等平台，60 秒够用。</summary>
        private const int PlaylistTimeoutMs = 60000;

        private void ResolvePlaylist(string link)
        {
            if (string.IsNullOrEmpty(link))
            {
                SendPlaylist(null, "把歌单链接粘进来");
                return;
            }
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                SendPlaylist(null, "边车没在跑：解析歌单要用 node");
                return;
            }

            Log.Write("playlist: resolve " + link);
            core.GetJson("/v1/playlist/resolve?url=" + Uri.EscapeDataString(link),
                delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    Dictionary<string, object> playlist = PlaylistOf(json);
                    if (playlist == null)
                    {
                        Log.Write("playlist: resolve failed: " + error);
                        SendPlaylist(null, error ?? "没解析出歌单");
                        return;
                    }
                    Log.Write("playlist: \"" + (Str(playlist, "name") ?? "?") + "\" -> "
                              + TrackCount(playlist) + " track(s)");
                    SendPlaylist(playlist, null);
                    LoadSavedPlaylists();
                });
            });
        }

        /// <summary>导入 .lxmc / .json：文件在这儿读，边车只负责解（gzip 要在 node 里解）。</summary>
        private void ImportPlaylist(string path)
        {
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                SendPlaylist(null, "边车没在跑：解析歌单要用 node");
                return;
            }

            string picked = path;
            if (string.IsNullOrEmpty(picked))
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "导入歌单（LX 导出的 .lxmc，或同样的 JSON）";
                    dialog.Filter = "LX 歌单 (*.lxmc)|*.lxmc|JSON (*.json)|*.json|所有文件 (*.*)|*.*";
                    try
                    {
                        string music = Environment.GetFolderPath(Environment.SpecialFolder.MyMusic);
                        if (Directory.Exists(music)) dialog.InitialDirectory = music;
                    }
                    catch (Exception) { }
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                    picked = dialog.FileName;
                }
            }

            if (!File.Exists(picked))
            {
                SendPlaylist(null, "这个文件不在了：" + picked);
                return;
            }

            byte[] bytes;
            try { bytes = File.ReadAllBytes(picked); }
            catch (Exception ex)
            {
                SendPlaylist(null, "读不了这个文件：" + ex.Message);
                return;
            }

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["name"] = Path.GetFileName(picked);
            body["data"] = Convert.ToBase64String(bytes);
            Log.Write("playlist: import " + picked + " (" + bytes.Length + " bytes)");

            core.PostJson("/v1/playlist/import", body, PlaylistTimeoutMs,
                delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    Dictionary<string, object> playlist = PlaylistOf(json);
                    if (playlist == null)
                    {
                        Log.Write("playlist: import failed: " + error);
                        SendPlaylist(null, error ?? "这个文件里没有能认出来的歌");
                        return;
                    }
                    Log.Write("playlist: imported \"" + (Str(playlist, "name") ?? "?") + "\" -> "
                              + TrackCount(playlist) + " track(s)");
                    SendPlaylist(playlist, null);
                    LoadSavedPlaylists();
                });
            });
        }

        private void OpenSavedPlaylist(string id)
        {
            if (string.IsNullOrEmpty(id) || _engine.Core == null) return;
            _engine.Core.GetJson("/v1/playlists?id=" + Uri.EscapeDataString(id),
                delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    Dictionary<string, object> playlist = PlaylistOf(json);
                    if (playlist == null)
                    {
                        Log.Write("playlist: open " + id + " failed: " + error);
                        SendPlaylist(null, error ?? "这个歌单不在了");
                        return;
                    }
                    Log.Write("playlist: open \"" + (Str(playlist, "name") ?? "?") + "\" -> "
                              + TrackCount(playlist) + " track(s)");
                    SendPlaylist(playlist, null);
                });
            });
        }

        private void RemoveSavedPlaylist(string id)
        {
            if (string.IsNullOrEmpty(id) || _engine.Core == null) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["action"] = "remove";
            body["id"] = id;
            _engine.Core.PostJson("/v1/playlists", body, 15000,
                delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null)
                    {
                        Log.Write("playlist: remove " + id + " failed: " + error);
                        Toast("移不掉这个歌单：" + error, "warn");
                        return;
                    }
                    Log.Write("playlist: removed " + id);
                    SendPlaylists(ItemsOf(json, "playlists"));
                });
            });
        }

        /// <summary>只改名字：歌单 id 是「从哪来的」那个键，换了名字照样能重开、能放。</summary>
        private void RenameSavedPlaylist(string id, string name)
        {
            string trimmed = (name ?? "").Trim();
            if (string.IsNullOrEmpty(id)) return;
            if (trimmed.Length == 0)
            {
                Toast("歌单名不能是空的", "warn");
                return;
            }
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                Toast("改名要边车（node）才能存", "warn");
                return;
            }

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["action"] = "rename";
            body["id"] = id;
            body["name"] = trimmed;
            core.PostJson("/v1/playlists", body, 15000,
                delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null)
                    {
                        Log.Write("playlist: rename " + id + " failed: " + error);
                        Toast("改不了名：" + error, "warn");
                        return;
                    }
                    Log.Write("playlist: renamed " + id + " -> \"" + trimmed + "\"");
                    Toast("已改名为「" + trimmed + "」", "info");
                    SendPlaylists(ItemsOf(json, "playlists"));
                });
            });
        }

        private void LoadSavedPlaylists()
        {
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                SendPlaylists(null);
                return;
            }
            core.GetJson("/v1/playlists", delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null) Log.Write("playlist: list failed: " + error);
                    else Log.Write("playlist: saved " + ItemsOf(json, "playlists").Length);
                    SendPlaylists(ItemsOf(json, "playlists"));
                });
            });
        }

        private void LoadFavorites()
        {
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                SendFavorites(null);
                return;
            }
            core.GetJson("/v1/favorites", delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null) Log.Write("favorites: list failed: " + error);
                    else Log.Write("favorites: " + ItemsOf(json, "favorites").Length);
                    SendFavorites(ItemsOf(json, "favorites"));
                });
            });
        }

        /// <summary>行上的那颗心：有就删，没有就加。回来的永远是整份列表。</summary>
        private void ToggleFavorite(Dictionary<string, object> message)
        {
            string source = Str(message, "source") ?? "";
            string id = Str(message, "id") ?? "";
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id)) return;

            Dictionary<string, object> track = Track(source, id, Str(message, "name"),
                Str(message, "singer"), Str(message, "album"), Num(message, "durationMs"));
            bool remove = Bool(message, "remove");

            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                Toast("「我的喜欢」要边车（node）才能存", "warn");
                return;
            }

            Dictionary<string, object> body = new Dictionary<string, object>();
            body["action"] = remove ? "remove" : "add";
            body["track"] = track;
            core.PostJson("/v1/favorites", body, 15000, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null)
                    {
                        Log.Write("favorites: toggle " + source + ":" + id + " failed: " + error);
                        Toast("存不了：" + error, "warn");
                        return;
                    }
                    Log.Write("favorites: " + (remove ? "removed " : "added ") + source + ":" + id);
                    SendFavorites(ItemsOf(json, "favorites"));
                });
            });
        }

        private static Dictionary<string, object> PlaylistOf(Dictionary<string, object> json)
        {
            object raw;
            if (json == null || !json.TryGetValue("playlist", out raw) || raw == null) return null;
            return raw as Dictionary<string, object>;
        }

        private static int TrackCount(Dictionary<string, object> playlist)
        {
            object raw;
            if (playlist == null || !playlist.TryGetValue("tracks", out raw) || raw == null) return 0;
            System.Collections.IList list = raw as System.Collections.IList;
            return list == null ? 0 : list.Count;
        }

        /// <summary>JSON arrays may be ArrayLists here too: always go through IList.</summary>
        private static object[] ItemsOf(Dictionary<string, object> json, string key)
        {
            object raw;
            if (json == null || !json.TryGetValue(key, out raw) || raw == null) return new object[0];
            System.Collections.IList list = raw as System.Collections.IList;
            if (list == null) return new object[0];
            object[] copy = new object[list.Count];
            list.CopyTo(copy, 0);
            return copy;
        }

        /// <summary>
        /// 面板「正在播放」页要歌词：整份文档发过去，页面按 musicTick 的位置自己挑当前行。
        /// 和桌面那层是同一个 LyraDoc，所以两边的高亮永远对得上。
        /// </summary>
        private void SendLyricDoc()
        {
            SyncLyricTapperFormalLyric();
            if (!_uiReady) return;
            if (_panelDormant) { _dirtyLyric = true; _suppressedPushes++; return; }
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "lyricDoc";
            message["doc"] = _panelLyric ?? _engine.LyricDoc ?? Engine.EmptyLyric();
            Send(message);
        }

        private void SendPlaylist(Dictionary<string, object> playlist, string error)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicPlaylist";
            message["playlist"] = playlist;
            message["error"] = error;
            Send(message);
        }

        private void SendPlaylists(object[] rows)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicPlaylists";
            message["playlists"] = rows ?? new object[0];
            Send(message);
        }

        private void SendFavorites(object[] rows)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicFavorites";
            message["tracks"] = rows ?? new object[0];
            Send(message);
        }

        /// <summary>面板上那排「排行榜」按钮要的列表（哪个平台、哪个榜、叫什么）。</summary>
        private void LoadCharts()
        {
            CoreSidecar core = _engine.Core;
            if (core == null) { SendCharts(null); return; }
            core.GetJson("/v1/charts", delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    if (error != null) Log.Write("chart: list failed: " + error);
                    SendCharts(ItemsOf(json, "charts"));
                });
            });
        }

        /// <summary>
        /// 点一个榜单：整份曲子直接换掉当前队列，从第一首开始放。
        /// 队列换成它自己，所以「下一首」永远在这个榜里走，不会串到上一次的搜索或歌单。
        /// </summary>
        private void PlayChart(string source, string id, string name)
        {
            CoreSidecar core = _engine.Core;
            if (core == null)
            {
                Toast("排行榜要边车（node）才能取", "warn");
                SendChartFailed("边车没在跑");
                return;
            }
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(id)) return;

            string route = "/v1/chart?source=" + Uri.EscapeDataString(source)
                           + "&id=" + Uri.EscapeDataString(id);
            Log.Write("chart: load " + source + ":" + id + (name != null ? " (" + name + ")" : ""));
            core.GetJson(route, delegate(Dictionary<string, object> json, string error)
            {
                Dispatcher.BeginInvoke((Action)delegate
                {
                    object rawChart;
                    Dictionary<string, object> chart = json != null
                        && json.TryGetValue("chart", out rawChart) ? rawChart as Dictionary<string, object> : null;
                    List<Dictionary<string, object>> tracks = TracksOf(chart, "tracks");
                    if (error != null || chart == null || tracks == null || tracks.Count == 0)
                    {
                        string reason = error ?? "空榜单";
                        Log.Write("chart: load failed: " + reason);
                        Toast("这个榜单没拿到歌：" + reason, "warn");
                        SendChartFailed(reason);
                        return;
                    }

                    string title = Str(chart, "name") ?? (name ?? "排行榜");
                    Log.Write("chart: \"" + title + "\" -> " + tracks.Count + " track(s)");
                    _queue = tracks;
                    _queueLabel = title;
                    _queueIndex = 0;
                    SendChart(chart);
                    PlayAt(0);
                });
            });
        }

        private void SendCharts(object[] rows)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicCharts";
            message["charts"] = rows ?? new object[0];
            Send(message);
        }

        private void SendChart(Dictionary<string, object> chart)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicChart";
            message["chart"] = chart;
            Send(message);
        }

        /// <summary>取榜单失败：页面把「正在取…」换成原因，别一直卡在按钮上。</summary>
        private void SendChartFailed(string error)
        {
            if (!_uiReady) return;
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["type"] = "musicChart";
            message["error"] = error ?? "取不到";
            Send(message);
        }
    }
}
