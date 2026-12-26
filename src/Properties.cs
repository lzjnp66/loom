using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Web.Script.Serialization;

namespace PenguinWall
{
    /// <summary>
    /// One knob a wallpaper exposes. The file that declares these is `wallpaper.json` in the
    /// wallpaper's own folder - the same idea as Wallpaper Engine's project.json, but ours only
    /// describes what the panel should draw:
    ///
    ///   { "properties": [
    ///       { "key": "speed", "label": "流速", "type": "slider", "min": 0, "max": 2, "step": 0.05, "default": 1 },
    ///       { "key": "hue",   "label": "色相", "type": "slider", "min": 0, "max": 360, "default": 180 },
    ///       { "key": "stars", "label": "星点", "type": "toggle", "default": true } ] }
    /// </summary>
    internal sealed class WallpaperProperty
    {
        public string Key;
        public string Label;
        public string Type = "slider";     // slider | toggle | text | select
        public double Min;
        public double Max = 1;
        public double Step = 0.01;
        public string Default = "";
        public List<string> Options = new List<string>();

        public bool IsSlider { get { return Type == "slider" || Type == "range"; } }
        public bool IsNumber { get { return Type == "number"; } }
        public bool IsNumeric { get { return IsSlider || IsNumber; } }
        public bool IsToggle { get { return Type == "toggle" || Type == "bool" || Type == "checkbox"; } }
        public bool IsSelect { get { return Type == "select" || Type == "choice"; } }

        public Dictionary<string, object> ToPayload()
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["key"] = Key;
            payload["label"] = string.IsNullOrEmpty(Label) ? Key : Label;
            payload["type"] = IsNumber ? "number" : (IsSlider ? "slider" : (IsToggle ? "toggle" : (IsSelect ? "select" : "text")));
            payload["min"] = Min;
            payload["max"] = Max;
            payload["step"] = Step;
            payload["default"] = Default;
            payload["options"] = Options.ToArray();
            return payload;
        }
    }

    internal sealed class WallpaperRhythmMeta
    {
        public string ModeId = "4k-fall";
        public string Input = "keyboard";
        public int Lanes = 4;
        public string[] DefaultKeys = new string[] { "D", "F", "J", "K" };
        public string PreferredChart = "beat";

        public Dictionary<string, object> ToPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["modeId"] = ModeId;
            d["input"] = Input;
            d["lanes"] = Lanes;
            d["defaultKeys"] = DefaultKeys;
            d["preferredChart"] = PreferredChart;
            return d;
        }
    }

    /// <summary>Everything one wallpaper declares, plus the values the user last left it at.</summary>
    internal sealed class WallpaperProperties
    {
        public const string FileName = "wallpaper.json";

        private readonly List<WallpaperProperty> _items = new List<WallpaperProperty>();

        public string SourceFile;
        public HashSet<string> Capabilities = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public WallpaperRhythmMeta Rhythm;

        public List<WallpaperProperty> Items { get { return _items; } }
        public bool Any { get { return _items.Count > 0; } }
        public bool HasCapability(string cap) { return !string.IsNullOrEmpty(cap) && Capabilities.Contains(cap); }

        public WallpaperProperty Find(string key)
        {
            foreach (WallpaperProperty property in _items)
                if (string.Equals(property.Key, key, StringComparison.OrdinalIgnoreCase)) return property;
            return null;
        }

        /// <summary>Declared defaults, before anything the user stored on top of them.</summary>
        public Dictionary<string, object> Defaults()
        {
            Dictionary<string, object> values = new Dictionary<string, object>();
            foreach (WallpaperProperty property in _items) values[property.Key] = Parse(property, property.Default);
            return values;
        }

        /// <summary>
        /// A value that came from the panel (a JSON number/bool/string) or from the ini (a string),
        /// coerced into the type the property declares. Null means "not usable, keep the old one".
        /// </summary>
        public object Coerce(WallpaperProperty property, object value)
        {
            if (property == null || value == null) return null;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            if (text == null) return null;
            if (property.IsToggle)
            {
                string lower = text.Trim().ToLowerInvariant();
                return lower == "1" || lower == "true" || lower == "on" || lower == "yes";
            }
            if (property.IsNumeric)
            {
                double number;
                if (!double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out number)) return null;
                if (number < property.Min) number = property.Min;
                if (number > property.Max) number = property.Max;
                return number;
            }
            if (property.IsSelect)
            {
                string trimmed = text.Trim();
                if (property.Options.Count > 0 && !property.Options.Contains(trimmed)) return null;
                return trimmed;
            }
            return text;
        }

        private static object Parse(WallpaperProperty property, string text)
        {
            if (property.IsToggle)
            {
                string lower = (text ?? "").Trim().ToLowerInvariant();
                return lower == "1" || lower == "true" || lower == "on" || lower == "yes";
            }
            if (property.IsNumeric)
            {
                double number;
                if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out number)) return number;
                return 0.0;
            }
            return text ?? "";
        }

        /// <summary>Reads the declaration next to the wallpaper. Never throws: no file, no knobs.</summary>
        public static WallpaperProperties Load(WallpaperItem item)
        {
            return LoadInternal(item, false);
        }

        /// <summary>Quiet metadata-only read for library scanning (avoids noisy props logs).</summary>
        public static WallpaperProperties LoadMeta(WallpaperItem item)
        {
            return LoadInternal(item, true);
        }

        private static WallpaperProperties LoadInternal(WallpaperItem item, bool quiet)
        {
            WallpaperProperties set = new WallpaperProperties();
            if (item == null) return set;
            string file = LocalFile(item);
            if (file == null || !File.Exists(file)) return set;
            set.SourceFile = file;
            try
            {
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = 1 << 20;
                Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
                if (root == null) return set;
                ReadCapabilitiesAndRhythm(root, set);
                if (quiet) return set;

                object raw;
                if (!root.TryGetValue("properties", out raw)) return set;
                System.Collections.IList list = raw as System.Collections.IList;
                if (list == null) return set;
                foreach (object entry in list)
                {
                    Dictionary<string, object> row = entry as Dictionary<string, object>;
                    if (row == null) continue;
                    WallpaperProperty property = Read(row);
                    if (property == null) continue;
                    if (set.Find(property.Key) != null) continue;   // first one wins
                    set._items.Add(property);
                }
                Log.Write("props: " + Path.GetFileName(Path.GetDirectoryName(file)) + " declares "
                          + set._items.Count + " propert" + (set._items.Count == 1 ? "y" : "ies")
                          + " (" + string.Join(",", Keys(set)) + ")");
            }
            catch (Exception ex)
            {
                if (!quiet) Log.Write("props: cannot read " + file + ": " + ex.Message);
            }
            return set;
        }

        private static void ReadCapabilitiesAndRhythm(Dictionary<string, object> root, WallpaperProperties set)
        {
            object rawCaps;
            if (root.TryGetValue("capabilities", out rawCaps) && rawCaps != null)
            {
                System.Collections.IList capList = rawCaps as System.Collections.IList;
                if (capList != null)
                {
                    foreach (object c in capList)
                    {
                        string s = Convert.ToString(c, CultureInfo.InvariantCulture);
                        if (!string.IsNullOrEmpty(s))
                        {
                            s = s.Trim().ToLowerInvariant();
                            if (s.Length > 0) set.Capabilities.Add(s);
                        }
                    }
                }
            }

            object rawRhythm;
            if (root.TryGetValue("rhythm", out rawRhythm) && rawRhythm != null)
            {
                Dictionary<string, object> rd = rawRhythm as Dictionary<string, object>;
                if (rd != null)
                {
                    WallpaperRhythmMeta meta = new WallpaperRhythmMeta();
                    object v;
                    if (rd.TryGetValue("modeId", out v) && v != null)
                    {
                        string mv = Convert.ToString(v, CultureInfo.InvariantCulture).Trim();
                        if (mv.Length > 0) meta.ModeId = mv;
                    }
                    if (rd.TryGetValue("input", out v) && v != null)
                    {
                        string iv = Convert.ToString(v, CultureInfo.InvariantCulture).Trim();
                        if (iv.Length > 0) meta.Input = iv;
                    }
                    if (rd.TryGetValue("preferredChart", out v) && v != null)
                    {
                        string pv = Convert.ToString(v, CultureInfo.InvariantCulture).Trim();
                        if (pv.Length > 0) meta.PreferredChart = pv;
                    }
                    int lanes = (int)Math.Round(Number(rd, "lanes", 4));
                    if (lanes < 1) lanes = 1;
                    if (lanes > 8) lanes = 8;
                    meta.Lanes = lanes;

                    if (rd.TryGetValue("defaultKeys", out v) && v != null)
                    {
                        System.Collections.IList kl = v as System.Collections.IList;
                        if (kl != null && kl.Count > 0)
                        {
                            List<string> keys = new List<string>();
                            foreach (object k in kl)
                            {
                                string ks = Convert.ToString(k, CultureInfo.InvariantCulture);
                                if (!string.IsNullOrEmpty(ks)) keys.Add(ks.Trim().ToUpperInvariant());
                            }
                            if (keys.Count > 0) meta.DefaultKeys = keys.ToArray();
                        }
                    }
                    set.Rhythm = meta;
                    set.Capabilities.Add("rhythm");
                }
            }
        }

        private static string[] Keys(WallpaperProperties set)
        {
            List<string> keys = new List<string>();
            foreach (WallpaperProperty property in set.Items) keys.Add(property.Key);
            return keys.ToArray();
        }

        private static WallpaperProperty Read(Dictionary<string, object> row)
        {
            WallpaperProperty property = new WallpaperProperty();
            object value;
            if (row.TryGetValue("key", out value) && value != null)
                property.Key = Convert.ToString(value, CultureInfo.InvariantCulture).Trim();
            else if (row.TryGetValue("id", out value) && value != null)
                property.Key = Convert.ToString(value, CultureInfo.InvariantCulture).Trim();
            if (property.Key == null || property.Key.Length == 0) return null;

            if (row.TryGetValue("label", out value) && value != null)
                property.Label = Convert.ToString(value, CultureInfo.InvariantCulture);
            if (row.TryGetValue("type", out value) && value != null)
            {
                string type = Convert.ToString(value, CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
                if (type.Length > 0) property.Type = type;
            }
            property.Min = Number(row, "min", 0);
            property.Max = Number(row, "max", 1);
            property.Step = Number(row, "step", 0.01);
            if (property.Max < property.Min) property.Max = property.Min + 1;
            if (row.TryGetValue("default", out value) && value != null)
                property.Default = Convert.ToString(value, CultureInfo.InvariantCulture);

            System.Collections.IList options;
            if (row.TryGetValue("options", out value) && value != null
                && (options = value as System.Collections.IList) != null)
                foreach (object option in options)
                    if (option != null) property.Options.Add(Convert.ToString(option, CultureInfo.InvariantCulture));

            return property;
        }

        private static double Number(Dictionary<string, object> row, string key, double fallback)
        {
            object value;
            if (!row.TryGetValue(key, out value) || value == null) return fallback;
            double number;
            if (double.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture),
                    NumberStyles.Float, CultureInfo.InvariantCulture, out number)) return number;
            return fallback;
        }

        /// <summary>
        /// Where the declaration lives: a project folder keeps wallpaper.json next to index.html,
        /// a loose file gets one beside it with the same name (rain.html -> rain.wallpaper.json so
        /// it cannot collide with a plain rain.json the page itself may fetch).
        /// </summary>
        private static string LocalFile(WallpaperItem item)
        {
            if (!string.IsNullOrEmpty(item.Folder))
            {
                string folderFile = Path.Combine(item.Folder, FileName);
                if (File.Exists(folderFile)) return folderFile;
            }
            string media = item.MediaPath;
            if (string.IsNullOrEmpty(media)) return null;
            string beside = Path.Combine(Path.GetDirectoryName(media),
                Path.GetFileNameWithoutExtension(media) + ".wallpaper.json");
            return File.Exists(beside) ? beside : null;
        }
    }
}
