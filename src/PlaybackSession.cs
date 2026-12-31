using System;
using System.Collections.Generic;
using System.Globalization;

namespace PenguinWall
{
    internal enum PlaybackState
    {
        Idle = 0,
        Resolving = 1,
        Opening = 2,
        Playing = 3,
        Failed = 4,
        Cancelled = 5
    }

    internal sealed class PlaybackSession
    {
        private readonly object _lock = new object();
        private PlaybackState _state = PlaybackState.Idle;

        public readonly int Gen;
        public Dictionary<string, object> Track;
        public int QueueIndex;
        public readonly HashSet<string> ExcludeSources = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public readonly HashSet<string> ExcludeUrls = new HashSet<string>(StringComparer.Ordinal);
        public int RetryCount;
        public string CurrentUrl;
        public Action CancelResolve;
        public bool ExplicitSourcePick;
        public bool PreferenceRemembered;

        public PlaybackSession(int gen, Dictionary<string, object> track, int queueIndex, bool explicitSourcePick)
        {
            Gen = gen;
            Track = track;
            QueueIndex = queueIndex;
            ExplicitSourcePick = explicitSourcePick;
        }

        public PlaybackState State
        {
            get { lock (_lock) { return _state; } }
            set { lock (_lock) { _state = value; } }
        }

        public void SetCancelResolve(Action cancel)
        {
            bool alreadyCancelled = false;
            lock (_lock)
            {
                if (_state == PlaybackState.Cancelled)
                {
                    alreadyCancelled = true;
                }
                else
                {
                    CancelResolve = cancel;
                }
            }
            if (alreadyCancelled && cancel != null)
            {
                try { cancel(); }
                catch (Exception) { }
            }
        }

        public void Cancel()
        {
            Action cancel;
            lock (_lock)
            {
                _state = PlaybackState.Cancelled;
                cancel = CancelResolve;
                CancelResolve = null;
            }
            if (cancel != null)
            {
                try { cancel(); }
                catch (Exception) { }
            }
        }

        public bool CanRetryOnMediaFail()
        {
            return State != PlaybackState.Cancelled && RetryCount < 1;
        }

        public Dictionary<string, object> BuildResolvePayload(
            string quality, string accountPriority, bool accountEnabled, bool autoSwitch)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["track"] = BuildTrackPayload(Track);
            payload["quality"] = string.IsNullOrEmpty(quality) ? "exhigh" : quality;
            payload["accountPriority"] = string.IsNullOrEmpty(accountPriority) ? "account_first" : accountPriority;
            payload["accountEnabled"] = accountEnabled;
            payload["autoSwitch"] = autoSwitch;
            payload["excludeSources"] = CopySet(ExcludeSources);
            payload["excludeUrls"] = CopySet(ExcludeUrls);
            return payload;
        }

        private static Dictionary<string, object> BuildTrackPayload(Dictionary<string, object> sourceTrack)
        {
            Dictionary<string, object> info = new Dictionary<string, object>();
            if (sourceTrack == null) return info;

            CopyStr(sourceTrack, info, "source");
            CopyStr(sourceTrack, info, "id");
            CopyStr(sourceTrack, info, "mediaMid");
            CopyStr(sourceTrack, info, "name");
            CopyStr(sourceTrack, info, "singer");
            CopyStr(sourceTrack, info, "album");
            CopyStr(sourceTrack, info, "origSource");
            CopyStr(sourceTrack, info, "origId");

            object rawDur;
            if (sourceTrack.TryGetValue("durationMs", out rawDur) && rawDur != null)
            {
                double ms = 0;
                try { ms = Convert.ToDouble(rawDur, CultureInfo.InvariantCulture); }
                catch (Exception) { ms = 0; }
                if (ms > 0) info["durationMs"] = ms;
            }
            return info;
        }

        private static void CopyStr(Dictionary<string, object> from, Dictionary<string, object> to, string key)
        {
            object value;
            if (!from.TryGetValue(key, out value) || value == null) return;
            string s = Convert.ToString(value, CultureInfo.InvariantCulture);
            if (!string.IsNullOrEmpty(s)) to[key] = s;
        }

        private static string[] CopySet(HashSet<string> set)
        {
            if (set == null || set.Count == 0) return new string[0];
            string[] arr = new string[set.Count];
            set.CopyTo(arr);
            return arr;
        }
    }
}
