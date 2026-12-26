using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>§3.7 P2/P3 企鹅桌宠宿主控制面板命令、AI 气泡对话、语音槽位与皮肤导入绑定。</summary>
    internal sealed partial class MainWindow
    {
        private void HookDesktopPetEvents()
        {
            if (_engine == null || _engine.DesktopPet == null) return;
            _engine.DesktopPet.Notice += delegate(string text, string level)
            {
                Toast(text, level);
            };
            _engine.DesktopPet.Changed += delegate
            {
                SendSettingsPatch();
            };
            _engine.DesktopPet.RequestOpenPanel += delegate
            {
                Raise();
                Dictionary<string, object> msg = new Dictionary<string, object>();
                msg["type"] = "openDesktopWidgetsTab";
                Send(msg);
            };
            _engine.DesktopPet.HotkeySyncNeeded = SyncPetHotkey;
            _engine.DesktopPet.IsReaderTtsBusy = IsAnyReaderTtsPlaying;
            _engine.DesktopPet.GetReaderVoiceName = delegate { return _engine.Config.Get("reader_tts_voice", "") ?? ""; };
            _engine.DesktopPet.GetReaderTtsRate = delegate { return _engine.Config.GetInt("reader_tts_rate", 0); };
            _engine.DesktopPet.AiChatExecutor = ExecutePetAiChat;
        }

        private void ExecutePetAiChat(
            string message,
            List<Dictionary<string, string>> history,
            Dictionary<string, object> context,
            Action<string, string> done)
        {
            if (_llm == null)
            {
                if (done != null) done(null, "AI 配置未就绪");
                return;
            }
            LlmProfile profile = _llm.Current;
            if (profile == null)
            {
                if (done != null) done(null, "请先在 AI 工作台选择模型服务商");
                return;
            }
            string key = _llm.Key(profile.Id) ?? "";
            string baseUrl = profile.Base ?? "";
            string model = profile.Model ?? "";
            bool keyRequired = _llm.KeyRequired(profile.Id);
            if (baseUrl.Length == 0)
            {
                if (done != null) done(null, "还没填 AI 接口地址（AI 工作台 → 接口）");
                return;
            }
            if (model.Length == 0)
            {
                if (done != null) done(null, "还没填模型名（AI 工作台 → 模型）");
                return;
            }
            if (key.Length == 0 && keyRequired)
            {
                if (done != null) done(null, "先在 AI 工作台填好 API 密钥");
                return;
            }
            if (_engine == null || _engine.Core == null || !_engine.Core.Ready)
            {
                if (done != null) done(null, "边车服务尚未就绪，稍后再试");
                return;
            }

            Dictionary<string, object> request = new Dictionary<string, object>();
            request["base"] = baseUrl;
            if (key.Length > 0) request["key"] = key;
            request["keyRequired"] = keyRequired;
            request["model"] = model;
            request["models"] = _llm.ModelChoices(profile.Id).ToArray();
            request["retry"] = _engine.Config.GetInt("llm_magpie_retry", 1) != 0;
            request["message"] = message;
            request["history"] = history != null ? history.ToArray() : new object[0];
            request["context"] = context ?? new Dictionary<string, object>();
            request["aiChatEnabled"] = _engine.DesktopPet != null && _engine.DesktopPet.AiChatEnabled;
            request["timeoutMs"] = 30000;

            _engine.Core.PetChat(request, delegate(Dictionary<string, object> json, string error)
            {
                string reply = json != null ? Str(json, "reply") : null;
                if (error == null && string.IsNullOrEmpty(reply))
                {
                    error = "模型没有返回回复内容";
                }
                if (done != null) done(reply, error);
            });
        }

        private void InitPetHotkeys(Hotkeys hotkeys)
        {
            if (hotkeys == null || _engine == null || _engine.DesktopPet == null) return;
            hotkeys.SetPetToggleHotkey(_engine.DesktopPet.Enabled ? _engine.DesktopPet.Hotkey : "off");
        }

        private void SyncPetHotkey()
        {
            if (_hotkeys == null || _engine == null || _engine.DesktopPet == null) return;
            _hotkeys.SetPetToggleHotkey(_engine.DesktopPet.Enabled ? _engine.DesktopPet.Hotkey : "off");
        }

        public void TogglePetHotkey(string origin)
        {
            if (_engine == null || _engine.DesktopPet == null) return;
            if (!_engine.DesktopPet.Enabled)
            {
                string msg = _engine.DesktopPet.SetEnabled(true);
                Toast(msg, "info");
            }
            else
            {
                bool next = !_engine.DesktopPet.ClickThrough;
                _engine.DesktopPet.SetClickThrough(next);
                Toast(next ? "企鹅桌宠已锁定鼠标穿透" : "企鹅桌宠已恢复实体交互", "info");
            }
            SendSettingsPatch();
        }

        private void PetCommand(Dictionary<string, object> message)
        {
            if (_engine == null || _engine.DesktopPet == null) return;
            string action = (Str(message, "action") ?? "").Trim();
            switch (action)
            {
                case "setEnabled":
                {
                    string msg = _engine.DesktopPet.SetEnabled(Bool(message, "enabled"));
                    Toast(msg, "info");
                    break;
                }
                case "setSkin":
                    _engine.DesktopPet.SetSkin(Str(message, "skin"));
                    break;
                case "setScale":
                    _engine.DesktopPet.SetScale(Int(message, "scale"));
                    break;
                case "setClickThrough":
                    _engine.DesktopPet.SetClickThrough(Bool(message, "clickThrough"));
                    break;
                case "setHotkey":
                    _engine.DesktopPet.SetHotkey(Str(message, "hotkey"));
                    break;
                case "setAiChat":
                    _engine.DesktopPet.SetAiChatEnabled(Bool(message, "enabled"));
                    break;
                case "setGazeTracking":
                    _engine.DesktopPet.SetGazeTracking(Bool(message, "enabled"));
                    break;
                case "setLipSync":
                    _engine.DesktopPet.SetLipSync(Bool(message, "enabled"));
                    break;
                case "setVoiceMode":
                    _engine.DesktopPet.SetVoiceMode(Str(message, "voiceMode"));
                    break;
                case "pat":
                    _engine.DesktopPet.Pat();
                    break;
                case "feed":
                    _engine.DesktopPet.Feed();
                    break;
                case "resetPosition":
                    _engine.DesktopPet.ResetPosition();
                    break;
                case "reload":
                    _engine.DesktopPet.Reload();
                    Toast("已重新加载企鹅桌宠皮肤", "info");
                    break;
                case "rescanSkins":
                {
                    int count = _engine.DesktopPet.RescanSkins();
                    Toast("已扫描桌宠皮肤目录，共 " + count + " 套皮肤", "info");
                    break;
                }
                case "chat":
                {
                    string text = (Str(message, "text") ?? "").Trim();
                    if (text.Length == 0)
                    {
                        Toast("先输入要对小企鹅说的话", "warn");
                        return;
                    }
                    _engine.DesktopPet.SendChat(text);
                    break;
                }
                case "clearChat":
                    _engine.DesktopPet.ClearChatHistory();
                    Toast("已清空企鹅桌宠对话上下文", "info");
                    break;
                case "openChat":
                    _engine.DesktopPet.OpenChat();
                    break;
                case "testVoice":
                    Toast(_engine.DesktopPet.TestVoice(), "info");
                    break;
                case "importSkin":
                    ImportPetSkinFromDialog();
                    break;
                case "openSkinsFolder":
                    OpenPetSkinsFolder();
                    break;
                default:
                    Log.Write("pet: unknown command action " + action);
                    return;
            }
            SendSettingsPatch();
        }

        private void ImportPetSkinFromDialog()
        {
            using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
            {
                dialog.Title = "导入桌宠皮肤（Live2D / OpenRig / 压缩包 / 动态图 / skin.json）";
                dialog.Filter = "所有支持的桌宠皮肤 (*.model3.json;rig.json;*.openrig.json;skin.json;*.zip;*.gif;*.webp)|*.model3.json;rig.json;*.openrig.json;skin.json;*.zip;*.gif;*.webp|Live2D 模型 (*.model3.json)|*.model3.json|OpenRig 模型 (rig.json;*.openrig.json)|rig.json;*.openrig.json|皮肤压缩包 (*.zip)|*.zip|动态图片 (*.gif;*.webp)|*.gif;*.webp|桌宠皮肤清单 (skin.json)|skin.json";
                if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;

                string msg;
                bool ok = _engine.DesktopPet.ImportSkinFromPath(dialog.FileName, out msg);
                Toast(msg, ok ? "info" : "warn");
            }
        }

        private void OpenPetSkinsFolder()
        {
            string skinsDir = DesktopPetStore.DefaultSkinsDir(DesktopPetStore.DefaultPetDir());
            try
            {
                if (!Directory.Exists(skinsDir)) Directory.CreateDirectory(skinsDir);
                Process.Start("explorer.exe", skinsDir);
            }
            catch (Exception ex)
            {
                Toast("无法打开皮肤目录：" + ex.Message, "warn");
            }
        }
    }
}
