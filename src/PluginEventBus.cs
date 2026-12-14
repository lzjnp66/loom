using System;
using System.Collections.Generic;

namespace PenguinWall
{
    /// <summary>
    /// §3.7 进程内插件事件总线（支持 music / rhythm / boss 等事件主题的线程安全订阅与分发）。
    /// </summary>
    internal sealed class PluginEventBus
    {
        public const string TopicMusicState = "music:state";
        public const string TopicRhythmState = "rhythm:state";
        public const string TopicRhythmJudge = "rhythm:judge";
        public const string TopicRhythmCombo = "rhythm:combo";
        public const string TopicRhythmResult = "rhythm:result";
        public const string TopicBossHide = "boss:hide";

        private readonly object _gate = new object();
        private readonly Dictionary<string, List<Action<string, Dictionary<string, object>>>> _topics =
            new Dictionary<string, List<Action<string, Dictionary<string, object>>>>(StringComparer.OrdinalIgnoreCase);

        private sealed class Subscription : IDisposable
        {
            private PluginEventBus _bus;
            private string _topic;
            private Action<string, Dictionary<string, object>> _handler;

            public Subscription(PluginEventBus bus, string topic, Action<string, Dictionary<string, object>> handler)
            {
                _bus = bus;
                _topic = topic;
                _handler = handler;
            }

            public void Dispose()
            {
                PluginEventBus bus = _bus;
                string topic = _topic;
                Action<string, Dictionary<string, object>> handler = _handler;
                _bus = null;
                _topic = null;
                _handler = null;
                if (bus != null && topic != null && handler != null)
                {
                    bus.Unsubscribe(topic, handler);
                }
            }
        }

        public IDisposable Subscribe(string topic, Action<string, Dictionary<string, object>> handler)
        {
            if (string.IsNullOrEmpty(topic) || handler == null) return new Subscription(null, null, null);
            lock (_gate)
            {
                List<Action<string, Dictionary<string, object>>> list;
                if (!_topics.TryGetValue(topic, out list))
                {
                    list = new List<Action<string, Dictionary<string, object>>>();
                    _topics[topic] = list;
                }
                if (!list.Contains(handler)) list.Add(handler);
            }
            return new Subscription(this, topic, handler);
        }

        private void Unsubscribe(string topic, Action<string, Dictionary<string, object>> handler)
        {
            lock (_gate)
            {
                List<Action<string, Dictionary<string, object>>> list;
                if (_topics.TryGetValue(topic, out list))
                {
                    list.Remove(handler);
                    if (list.Count == 0) _topics.Remove(topic);
                }
            }
        }

        public void Publish(string topic, Dictionary<string, object> payload)
        {
            if (string.IsNullOrEmpty(topic)) return;
            Action<string, Dictionary<string, object>>[] snapshot = null;
            lock (_gate)
            {
                List<Action<string, Dictionary<string, object>>> list;
                if (_topics.TryGetValue(topic, out list) && list.Count > 0)
                {
                    snapshot = list.ToArray();
                }
            }
            if (snapshot == null || snapshot.Length == 0) return;

            Dictionary<string, object> safePayload = payload ?? new Dictionary<string, object>();
            for (int i = 0; i < snapshot.Length; i++)
            {
                try
                {
                    snapshot[i](topic, safePayload);
                }
                catch (Exception ex)
                {
                    Log.Write("bus: handler failed for " + topic + ": " + ex.Message);
                }
            }
        }
    }
}
