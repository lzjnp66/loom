using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Web.Script.Serialization;

namespace PenguinWall
{
    /// <summary>One entry of the read-only provider catalogue (assets\llm-providers.json).</summary>
    internal sealed class LlmProvider
    {
        public string Id;
        public string Name;
        public string Base;
        public bool KeyRequired = true;
        /// <summary>One short line for the dropdown ("一个密钥 · 多个上游"), optional.</summary>
        public string Note;
        /// <summary>Offline defaults. The real list comes from /models; this is what works without
        /// a network round trip (and what the panel still shows when /models fails).</summary>
        public readonly List<string> Models = new List<string>();
        /// <summary>Not from the catalogue: "custom" (the user typed a base) or "legacy" (migrated
        /// out of penguin-wall.ini). It shows up in the same dropdown.</summary>
        public bool Custom;
    }

    /// <summary>What the user picked for one provider: base, model, moodModel, and the last model list.</summary>
    internal sealed class LlmProfile
    {
        public string Id;
        public string Base;
        public string Model;
        public string MoodModel;
        public string Label;
        public readonly List<string> Models = new List<string>();
    }

    /// <summary>
    /// "Which AI endpoint, which model, which key" (M16). Providers are a read-only catalogue that
    /// ships with the program; what the user changes lives in data\llm.json (no secrets) and the
    /// keys live in data\llm-keys.dat through <see cref="SecretVault"/> (DPAPI).
    ///
    /// The ini keys llm_base / llm_model / llm_key are migrated once: the ini is copied to
    /// data\penguin-wall.ini.bak-&lt;time&gt; first, the key goes into the vault, and llm_key is
    /// removed from the ini. llm_hint / llm_tokens / llm_temperature100 / llm_timeout stay in the
    /// ini - they are knobs, not credentials, and an older build keeps understanding them.
    /// </summary>
    internal sealed class LlmConfig
    {
        public const string CustomId = "custom";
        public const string LegacyId = "legacy";

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        private readonly Settings _ini;
        private readonly SecretVault _vault;
        private readonly Dictionary<string, LlmProfile> _profiles =
            new Dictionary<string, LlmProfile>(StringComparer.OrdinalIgnoreCase);
        private readonly List<LlmProvider> _providers = new List<LlmProvider>();
        private string _active;

        public string File { get; private set; }
        public SecretVault Vault { get { return _vault; } }
        public string Active { get { return _active; } }

        /// <summary>One human sentence for the panel when the ini migration could not finish
        /// (vault write failed). Null when everything is fine. Never contains a key.</summary>
        public string MigrationError { get; private set; }

        private LlmConfig(Settings ini)
        {
            _ini = ini;
            File = Path.Combine(CoreSidecar.Folder(), "llm.json");
            _vault = new SecretVault(CoreSidecar.Folder());
        }

        public static LlmConfig Load(Settings ini)
        {
            LlmConfig config = new LlmConfig(ini);
            config.LoadProviders();
            config.LoadProfiles();
            config.MigrateFromIni();
            return config;
        }

        // ---------------------------------------------------------------- providers

        /// <summary>
        /// assets\llm-providers.json next to the exe; the built-in table is the fallback so a
        /// missing asset never leaves the panel empty.
        /// </summary>
        private void LoadProviders()
        {
            string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "assets", "llm-providers.json");
            List<LlmProvider> loaded = null;
            try
            {
                if (System.IO.File.Exists(path))
                    loaded = ParseProviders(System.IO.File.ReadAllText(path));
            }
            catch (Exception ex)
            {
                Log.Write("llm: cannot read " + path + ": " + ex.Message);
            }
            if (loaded == null || loaded.Count == 0)
            {
                Log.Write("llm: using the built-in provider table (" + path + " missing or empty)");
                loaded = ParseProviders(BuiltInProviders);
            }
            _providers.AddRange(loaded);
        }

        private static List<LlmProvider> ParseProviders(string text)
        {
            List<LlmProvider> list = new List<LlmProvider>();
            object parsed = Json.DeserializeObject(text);
            IEnumerable<object> rows = parsed as IEnumerable<object>;
            if (parsed is System.Collections.IEnumerable && rows == null)
            {
                List<object> boxed = new List<object>();
                foreach (object one in (System.Collections.IEnumerable)parsed) boxed.Add(one);
                rows = boxed;
            }
            if (rows == null) return list;
            foreach (object row in rows)
            {
                Dictionary<string, object> map = row as Dictionary<string, object>;
                if (map == null) continue;
                LlmProvider provider = new LlmProvider();
                provider.Id = Str(map, "id");
                provider.Name = Str(map, "name");
                provider.Base = Str(map, "base");
                provider.Note = Str(map, "note");
                object keyRequired;
                if (map.TryGetValue("keyRequired", out keyRequired) && keyRequired is bool)
                    provider.KeyRequired = (bool)keyRequired;
                object models;
                if (map.TryGetValue("models", out models) && models is System.Collections.IEnumerable)
                    foreach (object model in (System.Collections.IEnumerable)models)
                        if (model is string && ((string)model).Length > 0) provider.Models.Add((string)model);
                // An empty base is allowed on purpose: a self-hosted gateway (M16.5 Magpie) has an
                // address only the user knows, so the entry ships as a placeholder to fill in.
                // M31: magpie is keyRequired:false like ollama/lmstudio - a local gateway in
                // keyless-trust mode needs only a base; a token can still be given and is sent.
                if (!string.IsNullOrEmpty(provider.Id)) list.Add(provider);
            }
            return list;
        }

        /// <summary>Only used when assets\llm-providers.json is missing (a hand-assembled folder).
        /// Keep in sync with that file (M31 flipped magpie to keyRequired:false in both).</summary>
        private const string BuiltInProviders = @"[
  { ""id"": ""magpie"", ""name"": ""Magpie 聚合中转"", ""base"": """", ""keyRequired"": false,
    ""models"": [], ""note"": ""一个密钥 · 多个上游"" },
  { ""id"": ""deepseek"", ""name"": ""DeepSeek"", ""base"": ""https://api.deepseek.com/v1"",
    ""keyRequired"": true, ""models"": [""deepseek-chat"", ""deepseek-reasoner""] },
  { ""id"": ""openai"", ""name"": ""OpenAI"", ""base"": ""https://api.openai.com/v1"",
    ""keyRequired"": true, ""models"": [""gpt-4o-mini"", ""gpt-4o"", ""gpt-4.1-mini""] },
  { ""id"": ""moonshot"", ""name"": ""Kimi / Moonshot"", ""base"": ""https://api.moonshot.cn/v1"",
    ""keyRequired"": true, ""models"": [""moonshot-v1-8k"", ""moonshot-v1-32k""] },
  { ""id"": ""zhipu"", ""name"": ""智谱 GLM"", ""base"": ""https://open.bigmodel.cn/api/paas/v4"",
    ""keyRequired"": true, ""models"": [""glm-4-plus"", ""glm-4-flash""] },
  { ""id"": ""dashscope"", ""name"": ""通义千问（兼容模式）"", ""base"": ""https://dashscope.aliyuncs.com/compatible-mode/v1"",
    ""keyRequired"": true, ""models"": [""qwen-plus"", ""qwen-max""] },
  { ""id"": ""siliconflow"", ""name"": ""硅基流动"", ""base"": ""https://api.siliconflow.cn/v1"",
    ""keyRequired"": true, ""models"": [] },
  { ""id"": ""openrouter"", ""name"": ""OpenRouter"", ""base"": ""https://openrouter.ai/api/v1"",
    ""keyRequired"": true, ""models"": [] },
  { ""id"": ""ollama"", ""name"": ""本地 Ollama"", ""base"": ""http://127.0.0.1:11434/v1"",
    ""keyRequired"": false, ""models"": [] },
  { ""id"": ""lmstudio"", ""name"": ""本地 LM Studio"", ""base"": ""http://127.0.0.1:1234/v1"",
    ""keyRequired"": false, ""models"": [] }
]";

        // ---------------------------------------------------------------- profiles

        private void LoadProfiles()
        {
            try
            {
                if (!System.IO.File.Exists(File)) return;
                Dictionary<string, object> root = Json.Deserialize<Dictionary<string, object>>(
                    System.IO.File.ReadAllText(File));
                if (root == null) return;
                _active = Str(root, "active");
                object profiles;
                if (root.TryGetValue("profiles", out profiles) && profiles is IDictionary<string, object>)
                {
                    foreach (KeyValuePair<string, object> pair in (IDictionary<string, object>)profiles)
                    {
                        Dictionary<string, object> map = pair.Value as Dictionary<string, object>;
                        if (map == null) continue;
                        LlmProfile profile = new LlmProfile();
                        profile.Id = pair.Key;
                        profile.Base = Str(map, "base");
                        profile.Model = Str(map, "model");
                        profile.MoodModel = Str(map, "moodModel");
                        profile.Label = Str(map, "label");
                        object models;
                        if (map.TryGetValue("models", out models) && models is System.Collections.IEnumerable)
                            foreach (object model in (System.Collections.IEnumerable)models)
                                if (model is string && ((string)model).Length > 0) profile.Models.Add((string)model);
                        _profiles[profile.Id] = profile;
                    }
                }
                Log.Write("llm: " + _profiles.Count + " profile(s) in " + File
                          + ", active=" + (_active ?? "none"));
            }
            catch (Exception ex)
            {
                Log.Write("llm: cannot read " + File + ": " + ex.Message);
            }
        }

        /// <summary>
        /// The one-time move out of the ini: copy the ini for rollback, import the key, delete it
        /// from the ini - but ONLY after the vault confirmed the write (m33): a failed vault write
        /// keeps the ini untouched and retries on the next start, so the only plain copy of the
        /// key is never deleted on a guess. Runs only when the JSON does not exist yet, so it can
        /// never clobber a profile list the user already made.
        /// </summary>
        private void MigrateFromIni()
        {
            string baseUrl = _ini.Get("llm_base", null);
            string model = _ini.Get("llm_model", null);
            string key = _ini.Get("llm_key", null);
            bool hasOld = !string.IsNullOrEmpty(baseUrl) || !string.IsNullOrEmpty(model)
                          || !string.IsNullOrEmpty(key);

            if (_profiles.Count == 0 && hasOld && !System.IO.File.Exists(File))
            {
                string backup = null;
                try
                {
                    backup = Path.Combine(CoreSidecar.Folder(), "loom.ini.bak-"
                        + DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture));
                    if (System.IO.File.Exists(_ini.Path))
                    {
                        Directory.CreateDirectory(CoreSidecar.Folder());
                        System.IO.File.Copy(_ini.Path, backup, true);
                    }
                    LlmProfile profile = new LlmProfile();
                    profile.Id = LegacyId;
                    profile.Label = "原来的接口";
                    profile.Base = string.IsNullOrEmpty(baseUrl) ? null : baseUrl;
                    profile.Model = string.IsNullOrEmpty(model) ? null : model;
                    _profiles[profile.Id] = profile;
                    _active = LegacyId;
                    bool keySaved = true;
                    if (!string.IsNullOrEmpty(key))
                    {
                        keySaved = _vault.Set(LegacyId, key);
                        if (keySaved)
                            Log.Write("llm: moved the key from loom.ini into data\\llm-keys.dat");
                    }
                    if (!keySaved)
                    {
                        // m33 (HANDOFF §4.5 item 9): the vault write failed (disk full / file in
                        // use / permissions). The ini still holds the ONLY plain copy of the key,
                        // so keep the ini exactly as it is, write no llm.json, and let the next
                        // start retry. Deleting llm_key here would lose the key for good.
                        _profiles.Remove(profile.Id);
                        _active = null;
                        MigrationError = "旧的 AI 设置没迁移成：密钥库 data\\llm-keys.dat 写不进去"
                            + "（磁盘满 / 文件被占用 / 权限，原因见日志）。loom.ini 里的 llm_key 已原样保留，"
                            + "修好后重启会自动再试。";
                        Log.Write("llm: migration paused - the key vault could not be written;"
                                  + " loom.ini keeps llm_key untouched, will retry on next start");
                        // The backup is a copy of the still-intact ini: redundant, and it holds
                        // the plain key. Drop it; the ini itself is the rollback copy now.
                        try { if (backup != null && System.IO.File.Exists(backup)) System.IO.File.Delete(backup); }
                        catch (Exception) { }
                    }
                    else
                    {
                        _ini.Remove("llm_key");
                        _ini.Save();
                        Save();
                        Log.Write("llm: migrated the old AI settings into " + File
                                  + " (ini backup: " + backup + ")");
                        return;
                    }
                }
                catch (Exception ex)
                {
                    Log.Write("llm: migration failed, keeping the ini values: " + ex.Message);
                }
            }

            if (string.IsNullOrEmpty(_active) || !_profiles.ContainsKey(_active ?? ""))
            {
                // Nothing saved yet: start on the first catalogue entry that already knows its
                // address so "生成" has a target. Entries with an empty base (M16.5 Magpie: only
                // the user knows the URL) are offered first in the dropdown but never become the
                // default before somebody fills the address in.
                LlmProvider first = null;
                foreach (LlmProvider provider in _providers)
                {
                    if (string.IsNullOrEmpty(provider.Base)) continue;
                    first = provider;
                    break;
                }
                if (first == null && _providers.Count > 0) first = _providers[0];
                if (first != null)
                {
                    _active = first.Id;
                    LlmProfile profile = Profile(first.Id);
                    if (string.IsNullOrEmpty(profile.Base)) profile.Base = first.Base;
                    if (string.IsNullOrEmpty(profile.Model) && first.Models.Count > 0)
                        profile.Model = first.Models[0];
                }
            }
        }

        /// <summary>The profile for one provider id, created empty when it does not exist yet.</summary>
        public LlmProfile Profile(string id)
        {
            if (string.IsNullOrEmpty(id)) id = _active;
            LlmProfile profile;
            if (id != null && _profiles.TryGetValue(id, out profile)) return profile;
            profile = new LlmProfile();
            profile.Id = id ?? CustomId;
            LlmProvider provider = ProviderBase(profile.Id);
            if (provider != null)
            {
                profile.Base = provider.Base;
                if (provider.Models.Count > 0) profile.Model = provider.Models[0];
            }
            _profiles[profile.Id] = profile;
            return profile;
        }

        public LlmProfile Current { get { return Profile(_active); } }

        private LlmProvider ProviderBase(string id)
        {
            foreach (LlmProvider provider in _providers)
                if (string.Equals(provider.Id, id, StringComparison.OrdinalIgnoreCase)) return provider;
            return null;
        }

        /// <summary>The catalogue plus the profiles that are not in it (custom / legacy).</summary>
        public List<LlmProvider> Providers()
        {
            List<LlmProvider> list = new List<LlmProvider>(_providers);
            foreach (KeyValuePair<string, LlmProfile> pair in _profiles)
            {
                if (ProviderBase(pair.Key) != null) continue;
                LlmProvider synthesized = new LlmProvider();
                synthesized.Id = pair.Key;
                synthesized.Name = string.IsNullOrEmpty(pair.Value.Label)
                    ? (pair.Key == LegacyId ? "原来的接口" : "自定义接口")
                    : pair.Value.Label;
                synthesized.Base = pair.Value.Base;
                synthesized.KeyRequired = pair.Key != CustomId;   // a custom base may be keyless
                synthesized.Custom = true;
                list.Add(synthesized);
            }
            // "自定义" is always offered, even before the user has typed a base.
            bool hasCustom = false;
            foreach (LlmProvider provider in list)
                if (string.Equals(provider.Id, CustomId, StringComparison.OrdinalIgnoreCase)) hasCustom = true;
            if (!hasCustom)
            {
                LlmProvider custom = new LlmProvider();
                custom.Id = CustomId;
                custom.Name = "自定义接口";
                custom.Base = "";
                custom.KeyRequired = false;
                custom.Custom = true;
                list.Add(custom);
            }
            return list;
        }

        public bool KeyRequired(string id)
        {
            LlmProfile profile = Profile(id);
            LlmProvider provider = ProviderBase(profile.Id);
            if (provider != null) return provider.KeyRequired;
            return profile.Id != CustomId;    // legacy expects a key; a custom base may not
        }

        public string Key(string id)
        {
            return _vault.Get(Profile(id).Id);
        }

        /// <summary>False when the vault write failed - the panel must say so, not "已保存".</summary>
        public bool SetKey(string id, string key)
        {
            return _vault.Set(Profile(id).Id, key);
        }

        /// <summary>False when the vault write failed - the key is still there.</summary>
        public bool ClearKey(string id)
        {
            return _vault.Clear(Profile(id).Id);
        }

        public void Use(string id)
        {
            if (string.IsNullOrEmpty(id)) return;
            Profile(id);
            _active = id;
            Save();
        }

        public void SetBase(string id, string baseUrl)
        {
            LlmProfile profile = Profile(id);
            profile.Base = string.IsNullOrEmpty(baseUrl) ? null : baseUrl.Trim();
            Save();
        }

        public void SetModel(string id, string model)
        {
            LlmProfile profile = Profile(id);
            profile.Model = string.IsNullOrEmpty(model) ? null : model.Trim();
            Save();
        }

        public void SetMoodModel(string id, string model)
        {
            LlmProfile profile = Profile(id);
            profile.MoodModel = string.IsNullOrEmpty(model) ? null : model.Trim();
            Save();
        }

        public void SetModels(string id, IEnumerable<string> models)
        {
            LlmProfile profile = Profile(id);
            profile.Models.Clear();
            if (models != null)
                foreach (string model in models)
                    if (!string.IsNullOrEmpty(model) && !profile.Models.Contains(model))
                        profile.Models.Add(model);
            Save();
        }

        /// <summary>Model names for the panel: what /models gave us, plus the catalogue defaults,
        /// plus whatever the user typed (so a hand-typed name is still in the list).</summary>
        public List<string> ModelChoices(string id)
        {
            LlmProfile profile = Profile(id);
            List<string> list = new List<string>();
            foreach (string model in profile.Models) if (!list.Contains(model)) list.Add(model);
            LlmProvider provider = ProviderBase(profile.Id);
            if (provider != null)
                foreach (string model in provider.Models) if (!list.Contains(model)) list.Add(model);
            if (!string.IsNullOrEmpty(profile.Model) && !list.Contains(profile.Model))
                list.Insert(0, profile.Model);
            return list;
        }

        public void Save()
        {
            try
            {
                Dictionary<string, object> profiles = new Dictionary<string, object>();
                foreach (KeyValuePair<string, LlmProfile> pair in _profiles)
                {
                    Dictionary<string, object> one = new Dictionary<string, object>();
                    one["base"] = pair.Value.Base;
                    one["model"] = pair.Value.Model;
                    if (!string.IsNullOrEmpty(pair.Value.MoodModel)) one["moodModel"] = pair.Value.MoodModel;
                    one["label"] = pair.Value.Label;
                    one["models"] = pair.Value.Models.ToArray();
                    profiles[pair.Key] = one;
                }
                Dictionary<string, object> root = new Dictionary<string, object>();
                root["version"] = 1;
                root["active"] = _active;
                root["profiles"] = profiles;
                root["savedAt"] = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);

                string folder = Path.GetDirectoryName(File);
                if (!string.IsNullOrEmpty(folder) && !Directory.Exists(folder)) Directory.CreateDirectory(folder);
                string temp = File + ".tmp";
                System.IO.File.WriteAllText(temp, Json.Serialize(root), new System.Text.UTF8Encoding(false));
                if (System.IO.File.Exists(File)) System.IO.File.Replace(temp, File, null);
                else System.IO.File.Move(temp, File);
            }
            catch (Exception ex)
            {
                Log.Write("llm: cannot write " + File + ": " + ex.Message);
            }
        }

        /// <summary>What the panel sees. Never anything that could be used as a key.</summary>
        public Dictionary<string, object> PayloadForPanel()
        {
            LlmProfile profile = Current;
            LlmProvider provider = ProviderBase(profile.Id);
            Dictionary<string, object> current = new Dictionary<string, object>();
            current["id"] = profile.Id;
            current["name"] = provider != null ? provider.Name
                : (string.IsNullOrEmpty(profile.Label) ? "自定义接口" : profile.Label);
            current["note"] = provider != null ? provider.Note : null;
            current["base"] = profile.Base ?? "";
            current["model"] = profile.Model ?? "";
            current["moodModel"] = profile.MoodModel ?? "";
            current["keyRequired"] = KeyRequired(profile.Id);
            current["keySet"] = _vault.Has(profile.Id);
            current["keyMasked"] = _vault.Mask(profile.Id);
            current["models"] = ModelChoices(profile.Id).ToArray();
            current["custom"] = provider == null;

            List<object> providers = new List<object>();
            foreach (LlmProvider one in Providers())
            {
                LlmProfile theirs = _profiles.ContainsKey(one.Id) ? _profiles[one.Id] : null;
                Dictionary<string, object> row = new Dictionary<string, object>();
                row["id"] = one.Id;
                row["name"] = one.Name;
                row["note"] = one.Note;
                row["base"] = theirs != null && !string.IsNullOrEmpty(theirs.Base) ? theirs.Base : one.Base;
                row["model"] = theirs != null ? (theirs.Model ?? "") : (one.Models.Count > 0 ? one.Models[0] : "");
                row["keyRequired"] = one.KeyRequired;
                row["keySet"] = _vault.Has(one.Id);
                row["custom"] = one.Custom;
                providers.Add(row);
            }

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["active"] = profile.Id;
            payload["provider"] = current;
            payload["providers"] = providers.ToArray();
            payload["keyReentry"] = _vault.NeedsReentry;
            payload["migrationError"] = MigrationError;
            payload["keysFile"] = _vault.File;
            payload["configFile"] = File;
            return payload;
        }

        /// <summary>"DeepSeek · deepseek-chat": one line for the log and the status.</summary>
        public string Describe()
        {
            LlmProfile profile = Current;
            LlmProvider provider = ProviderBase(profile.Id);
            return (provider != null ? provider.Name
                    : (string.IsNullOrEmpty(profile.Label) ? profile.Id : profile.Label))
                   + " · " + (profile.Model ?? "（没有模型名）");
        }

        private static string Str(IDictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value) || value == null) return null;
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }
    }
}
