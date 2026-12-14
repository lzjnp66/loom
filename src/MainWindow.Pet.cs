using System;
using System.Collections.Generic;

namespace PenguinWall
{
    /// <summary>§3.7 P2 企鹅桌宠宿主控制面板命令、热键桥与通知绑定。</summary>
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
                default:
                    Log.Write("pet: unknown command action " + action);
                    return;
            }
            SendSettingsPatch();
        }
    }
}
