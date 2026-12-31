using System;
using System.Globalization;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;
using System.Windows.Media;
using System.Windows.Threading;

namespace PenguinWall
{
    /// <summary>
    /// The single audio player. WPF's MediaPlayer draws nothing and needs no visual tree, which is
    /// exactly what a clock source needs: one instance, one Position, no per-monitor copies.
    /// The wallpaper WebView2 runs with --mute-audio, so sound can only come from here.
    /// </summary>
    internal sealed class MusicEngine : IDisposable
    {
        private readonly MediaPlayer _player = new MediaPlayer();
        private readonly Dispatcher _dispatcher;
        private readonly bool _pauseOnLock;

        // M25: the clock is a high-resolution waitable timer on its own thread, NOT a
        // DispatcherTimer. Measured on Windows 11 24H2: WM_TIMER (which DispatcherTimer rides)
        // is quantised to the 15.625 ms system interrupt and timeBeginPeriod no longer lifts it -
        // a "30 Hz" DispatcherTimer pumped 21.3 Hz, "60 Hz" pumped ~30 Hz (clean-process probe,
        // no app load). CreateWaitableTimerExW with HIGH_RESOLUTION keeps 1000/clock_hz honest
        // (probe: 33.28 ms / 17.26 ms) without any global timer-resolution side effect. The thread
        // only signals; Pump itself still runs on the dispatcher thread via BeginInvoke.
        private IntPtr _clockTimer;
        private Thread _clockThread;
        private volatile bool _clockRunning;
        private int _pumpQueued;         // Interlocked: never pile pumps up when the dispatcher stalls

        private string _target;          // what the user (or the panel) asked for - what logs show
        private string _address;         // what MediaPlayer was actually given (may be loopback)
        private string _pending;         // a remote target waiting for the sidecar's proxy
        private DateTime _pendingAt;
        private bool _fallbackTried;
        private bool _opened;
        private bool _autoplayPending;
        private bool _seekZeroOnOpen;
        private bool _userPaused;
        private bool _policyPaused;
        private bool _lastNotifiedPlaying;
        private int _ticks;
        private int _hz = 25;            // nominal clock rate; Engine hands the ini value over (M25)
        private double _volume = 0.8;
        private double _duckScale = 1.0;
        private double _speedRatio = 1.0;

        public MusicEngine(Dispatcher dispatcher, Settings config)
        {
            _dispatcher = dispatcher;
            _pauseOnLock = config.GetBool("music_pause_on_lock", true);

            _player.MediaOpened += delegate
            {
                _opened = true;
                if (_seekZeroOnOpen)
                {
                    _seekZeroOnOpen = false;
                    try { _player.Position = TimeSpan.Zero; } catch (Exception) { }
                }
                if (Math.Abs(_speedRatio - 1.0) > 0.001)
                {
                    try { _player.SpeedRatio = _speedRatio; } catch (Exception) { }
                }
                Log.Write(string.Format(CultureInfo.InvariantCulture,
                    "music: opened duration={0} hasAudio={1} target={2}",
                    _player.NaturalDuration.HasTimeSpan ? _player.NaturalDuration.TimeSpan.ToString() : "?",
                    _player.HasAudio, _target));

                // A queued "user pressed pause" must survive the asynchronous open.
                if (_userPaused || _policyPaused)
                {
                    _autoplayPending = false;
                    try { _player.Pause(); } catch (Exception) { }
                }
                else if (_autoplayPending)
                {
                    _autoplayPending = false;
                    try { _player.Play(); } catch (Exception ex) { Log.Write("music: play failed: " + ex.Message); }
                }
                NotifyPlayingChanged();
                Action<string> opened = MediaOpened;
                if (opened != null) opened(_target);
            };
            _player.MediaFailed += delegate(object sender, ExceptionEventArgs e)
            {
                _opened = false;
                NotifyPlayingChanged();
                string target = _target;
                string errMsg = e.ErrorException == null ? "?" : e.ErrorException.Message;
                Log.Write("music: failed target=" + target + ": " + errMsg);

                if (IsNetworkOrHttpError(e.ErrorException))
                {
                    Action<string, string, bool> netFailed = MediaFailed;
                    if (netFailed != null) netFailed(target, errMsg, true);
                    return;
                }

                // Media Foundation has no Ogg decoder (and friends). Ask the sidecar for a
                // converted copy once instead of leaving the desktop silent.
                if (!_fallbackTried && target != null)
                {
                    Func<string, string> fallback = FallbackUrl;
                    if (fallback != null && IsRemote(target))
                    {
                        string address = fallback(target);
                        if (address != null)
                        {
                            _fallbackTried = true;
                            Log.Write("music: fallback transcode " + target);
                            PlayAddress(address, true);
                            return;
                        }
                    }
                }

                Action<string, string, bool> mediaFailed = MediaFailed;
                if (mediaFailed != null) mediaFailed(target, errMsg, true);
            };
            _player.MediaEnded += delegate
            {
                _opened = false;
                NotifyPlayingChanged();
                Log.Write("music: ended " + _target);
                StopClock();
                if (Ended != null) Ended();
            };

            SetVolume(config.GetInt("music_volume", 80));
        }

        /// <summary>positionMs, playing, durationMs - read from the player, never accumulated.</summary>
        public event Action<double, bool, double> Tick;
        public event Action Ended;
        public event Action TargetOpened;
        public event Action PlayingChanged;
        public event Action<string> MediaOpened;
        public event Action<string, string, bool> MediaFailed;

        internal static bool IsNetworkOrHttpError(Exception ex)
        {
            for (Exception cur = ex; cur != null; cur = cur.InnerException)
            {
                if (cur is WebException) return true;
                string msg = cur.Message ?? "";
                if (msg.Length == 0) continue;
                string[] markers = new string[]
                {
                    "403", "404", "500", "502", "503", "522", "HTTP ",
                    "timed out", "timeout", "connection", "无法连接",
                    "找不到服务器", "name not resolved", "0x800C",
                    "0x80072EE", "0x80072EF"
                };
                for (int i = 0; i < markers.Length; i++)
                {
                    if (msg.IndexOf(markers[i], StringComparison.OrdinalIgnoreCase) >= 0)
                        return true;
                }
            }
            return false;
        }

        private void NotifyPlayingChanged()
        {
            bool now = Playing;
            if (now == _lastNotifiedPlaying) return;
            _lastNotifiedPlaying = now;
            if (PlayingChanged != null) PlayingChanged();
        }

        /// <summary>
        /// Remote address -> loopback address that supplies Range/206 and a Referer. Null from the
        /// delegate means the sidecar is not up yet; the player waits for it.
        /// </summary>
        public Func<string, string> ProxyUrl;

        /// <summary>Remote address -> converted copy (ffmpeg), used when the player cannot decode.</summary>
        public Func<string, string> FallbackUrl;

        public string Target { get { return _target; } }

        /// <summary>What MediaPlayer is actually reading - the loopback proxy for remote tracks.</summary>
        public string Address { get { return _address; } }
        public bool IsOpen { get { return _opened; } }
        public bool Playing { get { return _opened && !_userPaused && !_policyPaused; } }

        public double PositionMs
        {
            get { return _opened ? _player.Position.TotalMilliseconds : 0; }
        }

        public double DurationMs
        {
            get { return _opened && _player.NaturalDuration.HasTimeSpan ? _player.NaturalDuration.TimeSpan.TotalMilliseconds : 0; }
        }

        public int VolumePercent
        {
            get { return (int)Math.Round(_volume * 100); }
        }

        public bool IsDucked
        {
            get { return _duckScale < 0.999; }
        }

        public int EffectiveVolumePercent
        {
            get { return (int)Math.Round(_volume * _duckScale * 100); }
        }

        public double SpeedRatio
        {
            get { return _speedRatio; }
        }

        public double SetSpeedRatio(double ratio)
        {
            if (double.IsNaN(ratio) || double.IsInfinity(ratio)) ratio = 1.0;
            if (ratio < 0.5) ratio = 0.5;
            if (ratio > 1.25) ratio = 1.25;
            bool changed = Math.Abs(_speedRatio - ratio) > 0.0001;
            _speedRatio = ratio;
            if (_opened)
            {
                try { _player.SpeedRatio = _speedRatio; }
                catch (Exception ex) { Log.Write("music: speed failed: " + ex.Message); }
            }
            if (changed)
            {
                Log.Write(string.Format(CultureInfo.InvariantCulture, "music: speed={0:0.###}", _speedRatio));
            }
            return _speedRatio;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateWaitableTimerExW(IntPtr attributes, IntPtr name, uint flags, uint access);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetWaitableTimer(IntPtr handle, ref long dueTime, int period,
            IntPtr completionRoutine, IntPtr argToCompletionRoutine, bool resume);
        [DllImport("kernel32.dll")]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);

        private const uint TimerHighResolution = 0x2;   // CREATE_WAITABLE_TIMER_HIGH_RESOLUTION (Win10 1803+)
        private const uint TimerAllAccess = 0x1F0003;

        private void StartClock()
        {
            if (_clockRunning) return;
            if (_clockTimer == IntPtr.Zero)
            {
                _clockTimer = CreateWaitableTimerExW(IntPtr.Zero, IntPtr.Zero, TimerHighResolution, TimerAllAccess);
                if (_clockTimer == IntPtr.Zero)   // pre-1803: a plain waitable timer still beats WM_TIMER
                    _clockTimer = CreateWaitableTimerExW(IntPtr.Zero, IntPtr.Zero, 0, TimerAllAccess);
                if (_clockTimer == IntPtr.Zero)
                {
                    Log.Write("music: cannot create clock timer, err=" + Marshal.GetLastWin32Error());
                    return;
                }
            }
            ArmClock();
            _clockRunning = true;
            _clockThread = new Thread(ClockLoop);
            _clockThread.IsBackground = true;
            _clockThread.Name = "PenguinMusicClock";
            _clockThread.Start();
        }

        /// <summary>(Re)arms the periodic signal at the current _hz; safe from any thread.</summary>
        private void ArmClock()
        {
            long due = -10000;   // first signal 1 ms from now (relative, 100 ns units)
            // Truncate, don't round: the signal period is whole ms, and the BeginInvoke hop to
            // the dispatcher adds ~1-2 ms per tick. Rounding 16.67 up to 17 capped 60 Hz at
            // 58.8 before latency (measured ~55); 16 ms + latency lands on ~60.
            int period = (int)(1000.0 / _hz);
            if (period < 1) period = 1;
            if (!SetWaitableTimer(_clockTimer, ref due, period, IntPtr.Zero, IntPtr.Zero, false))
                Log.Write("music: cannot arm clock timer, err=" + Marshal.GetLastWin32Error());
        }

        private void StopClock()
        {
            _clockRunning = false;
            Thread thread = _clockThread;
            // The loop notices the flag within its 100 ms wait timeout; it never waits on the
            // dispatcher synchronously (BeginInvoke is async), so joining here cannot deadlock.
            if (thread != null && thread.IsAlive) thread.Join(500);
            _clockThread = null;
        }

        private void ClockLoop()
        {
            while (_clockRunning)
            {
                WaitForSingleObject(_clockTimer, 100);
                if (!_clockRunning) break;
                // One pump in flight at most: a stalled dispatcher must not grow an unbounded queue.
                if (Interlocked.CompareExchange(ref _pumpQueued, 1, 0) == 0)
                    _dispatcher.BeginInvoke(DispatcherPriority.Normal, (Action)Pump);
            }
        }

        /// <summary>
        /// M25: the clock message rate (ini clock_hz, whitelist checked by the engine). Only the
        /// signal period and the log modulus change - the player itself is never touched, so a
        /// rate switch cannot interrupt the music.
        /// </summary>
        public void SetClockHz(int hz)
        {
            if (hz <= 0) return;
            _hz = hz;
            if (_clockRunning && _clockTimer != IntPtr.Zero) ArmClock();
        }

        public void SetVolume(int percent)
        {
            if (percent < 0) percent = 0;
            if (percent > 100) percent = 100;
            _volume = percent / 100.0;
            ApplyPlayerVolume();
            Log.Write("music: volume=" + percent);
        }

        public void SetDuckVolumePercent(int percent)
        {
            int clamped = ReaderAudioPolicy.ClampDuckVolume(percent);
            _duckScale = clamped / 100.0;
            ApplyPlayerVolume();
            Log.Write("music: duck=" + clamped + "% effective=" + EffectiveVolumePercent + "%");
        }

        public void ClearDuck()
        {
            if (!IsDucked) return;
            _duckScale = 1.0;
            ApplyPlayerVolume();
            Log.Write("music: duck cleared");
        }

        private void ApplyPlayerVolume()
        {
            double target = _volume * _duckScale;
            if (target < 0.0) target = 0.0;
            if (target > 1.0) target = 1.0;
            try { _player.Volume = target; } catch (Exception) { }
        }

        public void StopForSwitch()
        {
            Close();
            _target = null;
            _address = null;
            _fallbackTried = false;
            _userPaused = false;
            _policyPaused = false;
            _autoplayPending = false;
            _seekZeroOnOpen = false;
            _speedRatio = 1.0;
            _ticks = 0;
            NotifyPlayingChanged();
        }

        public void Open(string pathOrUrl, bool autoplay)
        {
            Uri uri;
            if (!Uri.TryCreate(pathOrUrl, UriKind.Absolute, out uri))
            {
                Log.Write("music: bad target " + pathOrUrl);
                Action<string, string, bool> failed = MediaFailed;
                if (failed != null) failed(pathOrUrl, "无效音频地址", true);
                return;
            }

            Close();
            _target = pathOrUrl;
            _address = null;
            _fallbackTried = false;
            _userPaused = false;
            _policyPaused = false;
            _speedRatio = 1.0;
            _opened = false;
            _ticks = 0;
            if (TargetOpened != null) TargetOpened();

            // A remote track goes through the sidecar's proxy: Media Foundation opens with
            // `Range: bytes=0-`, needs 206, and many hosts refuse without their own Referer.
            // At startup the sidecar is still coming up, so wait for it instead of failing.
            if (IsRemote(pathOrUrl))
            {
                _pending = pathOrUrl;
                _pendingAt = DateTime.UtcNow;
                StartClock();
                TryStartPending(autoplay);
                return;
            }

            PlayAddress(pathOrUrl, autoplay);
        }

        /// <summary>Starts a remote track once the proxy can answer; otherwise the next tick tries again.</summary>
        private void TryStartPending(bool autoplay)
        {
            if (_pending == null) return;
            string address = null;
            Func<string, string> proxy = ProxyUrl;
            if (proxy != null) address = proxy(_pending);

            if (address == null)
            {
                // Six seconds covers a cold sidecar start; after that play it the hard way, so a
                // missing sidecar degrades to a plain (possibly unseekable) connection.
                if ((DateTime.UtcNow - _pendingAt).TotalSeconds < 6) return;
                address = _pending;
                Log.Write("music: no proxy after 6s, opening " + _pending + " directly");
            }
            else
            {
                Log.Write("music: via proxy " + _pending);
            }

            _pending = null;
            PlayAddress(address, autoplay);
        }

        private void PlayAddress(string address, bool autoplay)
        {
            Uri uri;
            if (!Uri.TryCreate(address, UriKind.Absolute, out uri))
            {
                Log.Write("music: bad address " + address);
                Action<string, string, bool> failed = MediaFailed;
                if (failed != null) failed(_target ?? address, "无效播放地址", true);
                return;
            }
            _address = address;
            _opened = false;
            _autoplayPending = autoplay;
            _seekZeroOnOpen = true;
            NotifyPlayingChanged();
            try
            {
                _player.Open(uri);
            }
            catch (Exception ex)
            {
                Log.Write("music: open threw for " + _target + ": " + ex.Message);
                Action<string, string, bool> failed = MediaFailed;
                if (failed != null) failed(_target ?? address, ex.Message, true);
                return;
            }
            StartClock();
            Log.Write("music: open " + _target);
        }

        private static bool IsRemote(string target)
        {
            return target.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                   || target.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
        }

        public void Play()
        {
            _userPaused = false;
            _policyPaused = false;
            _autoplayPending = true;
            if (_target == null) { NotifyPlayingChanged(); return; }
            if (_opened)
            {
                _autoplayPending = false;
                try { _player.Play(); } catch (Exception ex) { Log.Write("music: play failed: " + ex.Message); }
            }
            StartClock();
            NotifyPlayingChanged();
        }

        public void Pause()
        {
            if (IsPausedByUser) return;
            _userPaused = true;
            _autoplayPending = false;
            try { _player.Pause(); } catch (Exception) { }
            Log.Write("music: paused by user");
            NotifyPlayingChanged();
        }

        public bool IsPausedByUser { get { return _userPaused; } }

        public void Toggle()
        {
            if (IsPausedByUser) Play(); else Pause();
        }

        public void Seek(double positionMs)
        {
            if (_target == null) return;
            _seekZeroOnOpen = false;
            if (positionMs < 0) positionMs = 0;
            if (DurationMs > 0 && positionMs > DurationMs) positionMs = DurationMs;
            try
            {
                _player.Position = TimeSpan.FromMilliseconds(positionMs);
                Log.Write(string.Format(CultureInfo.InvariantCulture, "music: seek {0:0}ms", positionMs));
            }
            catch (Exception ex) { Log.Write("music: seek failed: " + ex.Message); }
        }

        /// <summary>Policy suspension (lock screen): remembers whether it may resume later.</summary>
        public void Suspend()
        {
            if (_policyPaused || _userPaused || _target == null) return;
            _policyPaused = true;
            try { _player.Pause(); } catch (Exception) { }
            Log.Write("music: paused by policy");
            NotifyPlayingChanged();
        }

        public void Unsuspend()
        {
            if (!_policyPaused) return;
            _policyPaused = false;
            if (_userPaused) { NotifyPlayingChanged(); return; }
            try { _player.Play(); } catch (Exception) { }
            Log.Write("music: resumed from policy");
            NotifyPlayingChanged();
        }

        public bool PausesOnLock { get { return _pauseOnLock; } }

        private void Pump()
        {
            Interlocked.Exchange(ref _pumpQueued, 0);
            if (_pending != null)
            {
                TryStartPending(!_userPaused);
                return;
            }
            if (!_opened) return;
            if (Tick != null)
            {
                try { Tick(PositionMs, Playing, DurationMs); }
                catch (Exception ex) { Log.Write("music: tick handler failed: " + ex.Message); }
            }
            _ticks++;
            if (_ticks % _hz == 0)   // one line per second at any clock_hz, not one per tick
            {
                Log.Write(string.Format(CultureInfo.InvariantCulture,
                    "music: tick position={0:hh\\:mm\\:ss\\.ff} playing={1}", _player.Position, Playing));
            }
        }

        private void Close()
        {
            StopClock();
            _pending = null;
            try
            {
                _player.Stop();
                _player.Close();
            }
            catch (Exception) { }
            _opened = false;
            NotifyPlayingChanged();
        }

        public void Dispose()
        {
            Close();
            if (_clockTimer != IntPtr.Zero)
            {
                CloseHandle(_clockTimer);
                _clockTimer = IntPtr.Zero;
            }
            try { _player.Close(); } catch (Exception) { }
        }
    }
}
