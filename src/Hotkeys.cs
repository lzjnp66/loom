using System;
using System.Runtime.InteropServices;

namespace PenguinWall
{
    /// <summary>
    /// The media keys, grabbed with RegisterHotKey so the wallpaper can be driven from the keyboard
    /// while the panel is closed. This is a real global grab: while it is on, other players
    /// (网易云, Spotify, 浏览器) never see those keys. That is why it is a setting with a warning
    /// next to it, and why turning it off gives the keys straight back to Windows.
    /// </summary>
    internal sealed class Hotkeys : IDisposable
    {
        public const int WM_HOTKEY = 0x0312;

        /// <summary>WM_HOTKEY carries these back in wParam.</summary>
        public const int IdPlayPause = 11;
        public const int IdNext = 12;
        public const int IdPrevious = 13;
        public const int IdDesktopIcons = 14;
        public const int IdReaderBossKey = 15;
        public const int IdReaderFloatToggle = 16;
        public const int IdReaderIslandToggle = 17;
        public const int IdVideoCastToggle = 18;
        public const int IdVideoDanmakuToggle = 19;
        public const int IdRhythmToggle = 21;
        public const int IdPetToggle = 22;

        private const uint MOD_ALT = 0x0001;
        private const uint MOD_CONTROL = 0x0002;
        private const uint MOD_SHIFT = 0x0004;
        private const uint MOD_WIN = 0x0008;
        private const uint MOD_NOREPEAT = 0x4000;   // hold the key, get one press
        private const uint VK_MEDIA_NEXT_TRACK = 0xB0;
        private const uint VK_MEDIA_PREV_TRACK = 0xB1;
        private const uint VK_MEDIA_PLAY_PAUSE = 0xB3;

        private IntPtr _hwnd = IntPtr.Zero;
        private bool _enabled;
        private bool _registered;
        private readonly string _origin;
        private string _desktopIconsSpec = "off";
        private bool _desktopIconsRegistered;
        private string _readerBossSpec = "off";
        private bool _readerBossRegistered;
        private string _readerFloatSpec = "off";
        private bool _readerFloatRegistered;
        private string _readerIslandSpec = "off";
        private bool _readerIslandRegistered;
        private string _videoCastSpec = "off";
        private bool _videoCastRegistered;
        private string _videoDanmakuSpec = "off";
        private bool _videoDanmakuRegistered;
        private string _rhythmToggleSpec = "off";
        private bool _rhythmToggleRegistered;
        private string _petToggleSpec = "off";
        private bool _petToggleRegistered;

        public Hotkeys(bool enabled, string origin)
        {
            _enabled = enabled;
            _origin = origin;   // why they are off, when they are off
        }

        public bool Enabled { get { return _enabled; } }
        public string DesktopIconsHotkey { get { return _desktopIconsSpec; } }
        public bool DesktopIconsRegistered { get { return _desktopIconsRegistered; } }
        public string ReaderBossHotkey { get { return _readerBossSpec; } }
        public string ReaderFloatHotkey { get { return _readerFloatSpec; } }
        public string ReaderIslandHotkey { get { return _readerIslandSpec; } }
        public string VideoCastHotkey { get { return _videoCastSpec; } }
        public string VideoDanmakuHotkey { get { return _videoDanmakuSpec; } }
        public string RhythmToggleHotkey { get { return _rhythmToggleSpec; } }
        public string PetToggleHotkey { get { return _petToggleSpec; } }

        /// <summary>Registration needs an HWND to post WM_HOTKEY to: call once the panel exists.</summary>
        public void Attach(IntPtr hwnd)
        {
            _hwnd = hwnd;
            if (!_enabled)
            {
                Log.Write("hotkey: media keys off (" + (_origin ?? "setting") + ")"
                          + " - Windows and other players keep them");
            }
            else
            {
                Apply();
            }
            ApplyDesktopIconsHotkey();
            ApplyCustomComboHotkey(IdReaderBossKey, _readerBossSpec, "reader-boss", ref _readerBossRegistered);
            ApplyCustomComboHotkey(IdReaderFloatToggle, _readerFloatSpec, "reader-float-toggle", ref _readerFloatRegistered);
            ApplyCustomComboHotkey(IdReaderIslandToggle, _readerIslandSpec, "reader-island-toggle", ref _readerIslandRegistered);
            ApplyCustomComboHotkey(IdVideoCastToggle, _videoCastSpec, "video-cast", ref _videoCastRegistered);
            ApplyCustomComboHotkey(IdVideoDanmakuToggle, _videoDanmakuSpec, "video-danmaku", ref _videoDanmakuRegistered);
            ApplyCustomComboHotkey(IdRhythmToggle, _rhythmToggleSpec, "rhythm-toggle", ref _rhythmToggleRegistered);
            ApplyCustomComboHotkey(IdPetToggle, _petToggleSpec, "pet-toggle", ref _petToggleRegistered);
        }

        public void SetEnabled(bool enabled)
        {
            _enabled = enabled;
            Apply();
        }

        public bool SetDesktopIconsHotkey(string spec)
        {
            string trimmed = (spec ?? "").Trim();
            if (trimmed.Length == 0 || trimmed.Equals("off", StringComparison.OrdinalIgnoreCase))
            {
                _desktopIconsSpec = "off";
                ApplyDesktopIconsHotkey();
                return true;
            }
            uint mod, vk;
            if (!ParseCombo(trimmed, out mod, out vk))
            {
                Log.Write("hotkey: invalid desktop_icons_hotkey '" + spec + "', ignoring");
                return false;
            }
            _desktopIconsSpec = trimmed;
            return ApplyDesktopIconsHotkey();
        }

        public bool SetVideoCastHotkey(string spec)
        {
            string trimmed = (spec ?? "").Trim();
            if (trimmed.Length == 0 || trimmed.Equals("off", StringComparison.OrdinalIgnoreCase))
            {
                _videoCastSpec = "off";
                return ApplyCustomComboHotkey(IdVideoCastToggle, _videoCastSpec, "video-cast", ref _videoCastRegistered);
            }
            uint mod, vk;
            if (!ParseCombo(trimmed, out mod, out vk))
            {
                Log.Write("hotkey: invalid video_cast_hotkey '" + spec + "', ignoring");
                return false;
            }
            _videoCastSpec = trimmed;
            return ApplyCustomComboHotkey(IdVideoCastToggle, _videoCastSpec, "video-cast", ref _videoCastRegistered);
        }

        public bool SetVideoDanmakuHotkey(string spec)
        {
            string trimmed = (spec ?? "").Trim();
            if (trimmed.Length == 0 || trimmed.Equals("off", StringComparison.OrdinalIgnoreCase))
            {
                _videoDanmakuSpec = "off";
                return ApplyCustomComboHotkey(IdVideoDanmakuToggle, _videoDanmakuSpec, "video-danmaku", ref _videoDanmakuRegistered);
            }
            uint mod, vk;
            if (!ParseCombo(trimmed, out mod, out vk))
            {
                Log.Write("hotkey: invalid video_danmaku_hotkey '" + spec + "', ignoring");
                return false;
            }
            _videoDanmakuSpec = trimmed;
            return ApplyCustomComboHotkey(IdVideoDanmakuToggle, _videoDanmakuSpec, "video-danmaku", ref _videoDanmakuRegistered);
        }

        public bool SetReaderBossHotkey(string spec)
        {
            return SetCustomComboHotkey(IdReaderBossKey, spec, "reader_boss_hotkey", "reader-boss", ref _readerBossSpec, ref _readerBossRegistered);
        }

        public bool SetReaderFloatHotkey(string spec)
        {
            return SetCustomComboHotkey(IdReaderFloatToggle, spec, "reader_float_hotkey", "reader-float-toggle", ref _readerFloatSpec, ref _readerFloatRegistered);
        }

        public bool SetReaderIslandHotkey(string spec)
        {
            return SetCustomComboHotkey(IdReaderIslandToggle, spec, "reader_island_hotkey", "reader-island-toggle", ref _readerIslandSpec, ref _readerIslandRegistered);
        }

        public bool SetRhythmToggleHotkey(string spec)
        {
            return SetCustomComboHotkey(IdRhythmToggle, spec, "rhythm_hotkey", "rhythm-toggle", ref _rhythmToggleSpec, ref _rhythmToggleRegistered);
        }

        public bool SetPetToggleHotkey(string spec)
        {
            return SetCustomComboHotkey(IdPetToggle, spec, "pet_hotkey", "pet-toggle", ref _petToggleSpec, ref _petToggleRegistered);
        }

        private bool SetCustomComboHotkey(int id, string spec, string configName, string label, ref string fieldSpec, ref bool fieldRegistered)
        {
            string trimmed = (spec ?? "").Trim();
            if (trimmed.Length == 0 || trimmed.Equals("off", StringComparison.OrdinalIgnoreCase))
            {
                fieldSpec = "off";
                return ApplyCustomComboHotkey(id, fieldSpec, label, ref fieldRegistered);
            }
            uint mod, vk;
            if (!ParseCombo(trimmed, out mod, out vk))
            {
                Log.Write("hotkey: invalid " + configName + " '" + spec + "', ignoring");
                return false;
            }
            fieldSpec = trimmed;
            return ApplyCustomComboHotkey(id, fieldSpec, label, ref fieldRegistered);
        }

        public static bool ParseCombo(string spec, out uint modifiers, out uint vk)
        {
            modifiers = 0;
            vk = 0;
            if (string.IsNullOrEmpty(spec)) return false;
            string s = spec.Trim();
            if (s.Length == 0 || s.Equals("off", StringComparison.OrdinalIgnoreCase)) return false;

            string[] parts = s.Split('+');
            uint key = 0;
            foreach (string rawPart in parts)
            {
                string part = rawPart.Trim();
                if (part.Length == 0) return false;
                if (part.Equals("Ctrl", StringComparison.OrdinalIgnoreCase)
                    || part.Equals("Control", StringComparison.OrdinalIgnoreCase))
                {
                    modifiers |= MOD_CONTROL;
                }
                else if (part.Equals("Alt", StringComparison.OrdinalIgnoreCase))
                {
                    modifiers |= MOD_ALT;
                }
                else if (part.Equals("Shift", StringComparison.OrdinalIgnoreCase))
                {
                    modifiers |= MOD_SHIFT;
                }
                else if (part.Equals("Win", StringComparison.OrdinalIgnoreCase))
                {
                    modifiers |= MOD_WIN;
                }
                else
                {
                    if (key != 0) return false;
                    uint parsedKey;
                    if (!ParseKeyToken(part, out parsedKey)) return false;
                    key = parsedKey;
                }
            }
            if (modifiers == 0 || key == 0) return false;
            vk = key;
            return true;
        }

        private static bool ParseKeyToken(string token, out uint vk)
        {
            vk = 0;
            if (string.IsNullOrEmpty(token)) return false;
            if (token.Length == 1)
            {
                char ch = char.ToUpperInvariant(token[0]);
                if (ch >= 'A' && ch <= 'Z') { vk = (uint)ch; return true; }
                if (ch >= '0' && ch <= '9') { vk = (uint)ch; return true; }
                return false;
            }
            if ((token[0] == 'F' || token[0] == 'f') && token.Length >= 2)
            {
                int fn;
                if (int.TryParse(token.Substring(1), out fn) && fn >= 1 && fn <= 12)
                {
                    vk = (uint)(0x70 + (fn - 1));
                    return true;
                }
            }
            return false;
        }

        /// <summary>wParam of a WM_HOTKEY -> a name for the log.</summary>
        public static string NameOf(int id)
        {
            if (id == IdPlayPause) return "play/pause";
            if (id == IdNext) return "next";
            if (id == IdPrevious) return "previous";
            if (id == IdDesktopIcons) return "desktop-icons";
            if (id == IdReaderBossKey) return "reader-boss";
            if (id == IdReaderFloatToggle) return "reader-float-toggle";
            if (id == IdReaderIslandToggle) return "reader-island-toggle";
            if (id == IdVideoCastToggle) return "video-cast-toggle";
            if (id == IdVideoDanmakuToggle) return "video-danmaku-toggle";
            if (id == IdRhythmToggle) return "rhythm-toggle";
            if (id == IdPetToggle) return "pet-toggle";
            return "hotkey " + id;
        }

        private bool ApplyCustomComboHotkey(int id, string spec, string label, ref bool registered)
        {
            if (_hwnd == IntPtr.Zero) return true;
            if (registered)
            {
                try { UnregisterHotKey(_hwnd, id); }
                catch (Exception) { }
                registered = false;
                if (spec == "off") Log.Write("hotkey: " + label + " off");
            }
            if (spec == "off") return true;

            uint mod, vk;
            if (!ParseCombo(spec, out mod, out vk)) return false;
            if (RegisterHotKey(_hwnd, id, mod | MOD_NOREPEAT, vk))
            {
                registered = true;
                Log.Write("hotkey: " + label + " registered (" + spec + ")");
                return true;
            }
            Log.Write("hotkey: " + label + " RegisterHotKey failed for '" + spec
                      + "' (error " + Marshal.GetLastWin32Error() + ")");
            return false;
        }

        private bool ApplyDesktopIconsHotkey()
        {
            if (_hwnd == IntPtr.Zero) return true;
            if (_desktopIconsRegistered)
            {
                try { UnregisterHotKey(_hwnd, IdDesktopIcons); }
                catch (Exception) { }
                _desktopIconsRegistered = false;
                if (_desktopIconsSpec == "off") Log.Write("hotkey: desktop icons off");
            }
            if (_desktopIconsSpec == "off") return true;

            uint mod, vk;
            if (!ParseCombo(_desktopIconsSpec, out mod, out vk)) return false;
            if (RegisterHotKey(_hwnd, IdDesktopIcons, mod | MOD_NOREPEAT, vk))
            {
                _desktopIconsRegistered = true;
                Log.Write("hotkey: desktop icons registered (" + _desktopIconsSpec + ")");
                return true;
            }
            Log.Write("hotkey: desktop icons RegisterHotKey failed for '" + _desktopIconsSpec
                      + "' (error " + Marshal.GetLastWin32Error() + ")");
            return false;
        }

        private void Apply()
        {
            if (_hwnd == IntPtr.Zero) return;
            if (_enabled && !_registered) Register();
            else if (!_enabled && _registered) Unregister();
        }

        private void Register()
        {
            int failed = 0;
            if (!Bind(IdPlayPause, VK_MEDIA_PLAY_PAUSE)) failed++;
            if (!Bind(IdNext, VK_MEDIA_NEXT_TRACK)) failed++;
            if (!Bind(IdPrevious, VK_MEDIA_PREV_TRACK)) failed++;
            _registered = failed < 3;

            Log.Write("hotkey: media keys " + (_registered ? "on" : "off")
                      + " (play/pause, next, previous)"
                      + (failed > 0 ? ", " + failed + " could not be registered" : "")
                      + (failed > 0 ? " - another program probably has them" : ""));
        }

        private bool Bind(int id, uint vk)
        {
            if (RegisterHotKey(_hwnd, id, MOD_NOREPEAT, vk)) return true;
            Log.Write("hotkey: RegisterHotKey failed for 0x" + vk.ToString("X2")
                      + " (error " + Marshal.GetLastWin32Error() + ")");
            return false;
        }

        private void Unregister()
        {
            Unbind(IdPlayPause, VK_MEDIA_PLAY_PAUSE);
            Unbind(IdNext, VK_MEDIA_NEXT_TRACK);
            Unbind(IdPrevious, VK_MEDIA_PREV_TRACK);
            _registered = false;
            Log.Write("hotkey: media keys off (" + (_origin ?? "setting")
                      + ") - Windows and other players get them back");
        }

        private void Unbind(int id, uint vk)
        {
            try { UnregisterHotKey(_hwnd, id); }
            catch (Exception ex) { Log.Write("hotkey: UnregisterHotKey 0x" + vk.ToString("X2") + " failed: " + ex.Message); }
        }

        public void Dispose()
        {
            if (_registered) Unregister();
            if (_desktopIconsRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdDesktopIcons); }
                catch (Exception) { }
                _desktopIconsRegistered = false;
            }
            if (_videoCastRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdVideoCastToggle); }
                catch (Exception) { }
                _videoCastRegistered = false;
            }
            if (_videoDanmakuRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdVideoDanmakuToggle); }
                catch (Exception) { }
                _videoDanmakuRegistered = false;
            }
            if (_readerBossRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdReaderBossKey); }
                catch (Exception) { }
                _readerBossRegistered = false;
            }
            if (_readerFloatRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdReaderFloatToggle); }
                catch (Exception) { }
                _readerFloatRegistered = false;
            }
            if (_readerIslandRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdReaderIslandToggle); }
                catch (Exception) { }
                _readerIslandRegistered = false;
            }
            if (_rhythmToggleRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdRhythmToggle); }
                catch (Exception) { }
                _rhythmToggleRegistered = false;
            }
            if (_petToggleRegistered && _hwnd != IntPtr.Zero)
            {
                try { UnregisterHotKey(_hwnd, IdPetToggle); }
                catch (Exception) { }
                _petToggleRegistered = false;
            }
            _hwnd = IntPtr.Zero;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    }
}
