using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using Microsoft.Win32;

namespace PenguinWall
{
    /// <summary>Key=value file next to the exe. No registry for state, no dependencies.</summary>
    internal sealed class Settings
    {
        private readonly Dictionary<string, string> _map =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public string Path { get; private set; }

        public static Settings Load(string path)
        {
            Settings s = new Settings();
            s.Path = path;
            try
            {
                if (File.Exists(path))
                {
                    foreach (string line in File.ReadAllLines(path))
                    {
                        int eq = line.IndexOf('=');
                        if (eq <= 0) continue;
                        s._map[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Write("settings: load failed " + ex.Message);
            }
            return s;
        }

        public string Get(string key, string fallback)
        {
            string v;
            return _map.TryGetValue(key, out v) ? v : fallback;
        }

        public int GetInt(string key, int fallback)
        {
            int v;
            string raw = Get(key, null);
            if (raw != null && int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out v)) return v;
            return fallback;
        }

        public bool GetBool(string key, bool fallback)
        {
            string raw = Get(key, null);
            if (raw == null) return fallback;
            return raw == "1" || raw.Equals("true", StringComparison.OrdinalIgnoreCase);
        }

        public void Set(string key, string value)
        {
            _map[key] = value ?? "";
        }

        public void Set(string key, bool value)
        {
            _map[key] = value ? "1" : "0";
        }

        public void Set(string key, int value)
        {
            _map[key] = value.ToString(CultureInfo.InvariantCulture);
        }

        /// <summary>Drop a key entirely (the old ini llm_key is deleted once it lives in the vault).</summary>
        public void Remove(string key)
        {
            _map.Remove(key);
        }

        public void Save()
        {
            try
            {
                string dir = System.IO.Path.GetDirectoryName(Path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                List<string> lines = new List<string>();
                foreach (KeyValuePair<string, string> kv in _map) lines.Add(kv.Key + "=" + kv.Value);
                File.WriteAllLines(Path, lines.ToArray());
            }
            catch (Exception ex)
            {
                Log.Write("settings: save failed " + ex.Message);
            }
        }

        // ---------------------------------------------------------------- autostart

        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValue = "Loom";
        private const string LegacyRunValue = "PenguinWall";

        private static string CurrentEntryExePath()
        {
            System.Reflection.Assembly entry = System.Reflection.Assembly.GetEntryAssembly();
            return entry != null ? (entry.Location ?? "") : "";
        }

        public static string ParseAutostartExePath(string rawCommand)
        {
            string trimmed = (rawCommand ?? "").Trim();
            if (trimmed.Length == 0) return "";
            if (trimmed[0] == '"')
            {
                int close = trimmed.IndexOf('"', 1);
                if (close > 1) return trimmed.Substring(1, close - 1).Trim();
                return trimmed.Trim('"').Trim();
            }
            int space = trimmed.IndexOf(' ');
            return space > 0 ? trimmed.Substring(0, space).Trim() : trimmed;
        }

        public static string EvaluateAutostartStatus(string rawCommand, string currentExePath, Func<string, bool> fileExists)
        {
            string regExe = ParseAutostartExePath(rawCommand);
            if (string.IsNullOrEmpty(regExe)) return "off";
            if (fileExists == null || !fileExists(regExe)) return "invalid";
            if (string.IsNullOrEmpty(currentExePath)) return "invalid";
            try
            {
                string left = System.IO.Path.GetFullPath(regExe);
                string right = System.IO.Path.GetFullPath(currentExePath);
                return string.Equals(left, right, StringComparison.OrdinalIgnoreCase) ? "ok" : "invalid";
            }
            catch (Exception)
            {
                return string.Equals(regExe, currentExePath, StringComparison.OrdinalIgnoreCase) ? "ok" : "invalid";
            }
        }

        public static string AutostartStatus(out string registeredPath)
        {
            registeredPath = "";
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey))
                {
                    if (k == null) return "off";
                    string v = (k.GetValue(RunValue) as string) ?? (k.GetValue(LegacyRunValue) as string);
                    registeredPath = ParseAutostartExePath(v);
                    return EvaluateAutostartStatus(v, CurrentEntryExePath(), File.Exists);
                }
            }
            catch (Exception) { return "off"; }
        }

        public static bool AutostartEnabled()
        {
            string ignored;
            return AutostartStatus(out ignored) == "ok";
        }

        public static bool SetAutostart(bool on)
        {
            string ignored;
            return SetAutostart(on, out ignored);
        }

        public static bool SetAutostart(bool on, out string error)
        {
            error = null;
            try
            {
                if (on)
                {
                    string exe = CurrentEntryExePath();
                    if (string.IsNullOrEmpty(exe) || !File.Exists(exe))
                    {
                        error = "找不到当前程序路径";
                        Log.Write("autostart: failed " + error);
                        return false;
                    }
                    using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
                    {
                        if (k == null)
                        {
                            error = "无法打开开机启动注册表键";
                            Log.Write("autostart: failed " + error);
                            return false;
                        }
                        string cmd = "\"" + exe + "\" --tray --silent-if-running";
                        k.SetValue(RunValue, cmd, RegistryValueKind.String);
                        k.DeleteValue(LegacyRunValue, false);
                        string check = k.GetValue(RunValue) as string;
                        if (!string.Equals(check, cmd, StringComparison.Ordinal))
                        {
                            error = "注册表写入校验未通过";
                            Log.Write("autostart: failed " + error);
                            return false;
                        }
                        Log.Write("autostart: enabled -> " + cmd);
                        return true;
                    }
                }
                else
                {
                    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, true))
                    {
                        if (k != null)
                        {
                            k.DeleteValue(RunValue, false);
                            k.DeleteValue(LegacyRunValue, false);
                            if (k.GetValue(RunValue) != null || k.GetValue(LegacyRunValue) != null)
                            {
                                error = "注册表项未能删除";
                                Log.Write("autostart: failed " + error);
                                return false;
                            }
                        }
                    }
                    Log.Write("autostart: disabled");
                    return true;
                }
            }
            catch (Exception ex)
            {
                error = ex.Message;
                Log.Write("autostart: failed " + ex.Message);
                return false;
            }
        }
    }
}
