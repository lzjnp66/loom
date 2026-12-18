using System;
using System.Collections.Generic;
using System.IO;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>LX 音源脚本管理与边车热重启。</summary>
    internal sealed partial class MainWindow
    {
        // ---------------------------------------------------------------- lx source scripts

        /// <summary>
        /// The panel's 音源脚本 block. Every change is a file operation plus a sidecar restart: the
        /// scripts are read once when node starts, so nothing is live until it comes back up.
        /// </summary>
        private void LxCommand(Dictionary<string, object> message)
        {
            string action = Str(message, "action") ?? "list";
            switch (action)
            {
                case "add":
                    _engine.EnsureCoreStarted("lx");
                    AddLxScript(Str(message, "path"));
                    return;

                case "addUrl":
                    _engine.EnsureCoreStarted("lx");
                    AddLxScriptFromUrl(Str(message, "url"));
                    return;

                case "toggle":
                    _engine.EnsureCoreStarted("lx");
                    SetLxScript(Str(message, "file"), Bool(message, "value"));
                    return;

                case "remove":
                    _engine.EnsureCoreStarted("lx");
                    RemoveLxScript(Str(message, "file"));
                    return;

                case "openFolder":
                    Native.OpenPath(LxScripts.Folder);
                    return;

                default:
                    SendLxState(0);
                    return;
            }
        }

        /// <summary>Copies the picked script(s) into our lx folder; a given `path` skips the dialog (tests).</summary>
        private void AddLxScript(string path)
        {
            List<string> picked = new List<string>();
            if (!string.IsNullOrEmpty(path)) picked.Add(path);
            else
            {
                using (WF.OpenFileDialog dialog = new WF.OpenFileDialog())
                {
                    dialog.Title = "选一个 LX 音源脚本";
                    dialog.Filter = "音源脚本 (*.js)|*.js|所有文件 (*.*)|*.*";
                    dialog.Multiselect = true;
                    try
                    {
                        Directory.CreateDirectory(LxScripts.Folder);
                        dialog.InitialDirectory = LxScripts.Folder;
                    }
                    catch (Exception) { }
                    if (Dialogs.ShowCommonDialog(dialog, this) != WF.DialogResult.OK) return;
                    picked.AddRange(dialog.FileNames);
                }
            }

            int added = 0;
            string last = null;
            foreach (string file in picked)
            {
                string error;
                string installed = LxScripts.Add(file, out error);
                if (installed == null) Toast(error, "warn");
                else { added++; last = installed; }
            }
            if (added == 0) return;

            RestartCore();
            SendLxPatch();
            Toast(added == 1
                ? "已装音源脚本：" + last + "（边车正在重载）"
                : "已装 " + added + " 个音源脚本（边车正在重载）", "info");
            SendLxState(3000);
        }

        private void SetLxScript(string file, bool enabled)
        {
            if (string.IsNullOrEmpty(file)) return;
            string error;
            if (!LxScripts.SetEnabled(file, enabled, out error))
            {
                Toast(error, "warn");
                return;
            }
            RestartCore();
            SendLxPatch();
            Toast((enabled ? "已启用 " : "已停用 ") + file + "（边车正在重载）", "info");
            SendLxState(2500);
        }

        private void RemoveLxScript(string file)
        {
            if (string.IsNullOrEmpty(file)) return;
            string error;
            if (!LxScripts.Remove(file, out error))
            {
                Toast(error, "warn");
                return;
            }
            RestartCore();
            SendLxPatch();
            Toast("已移到 lx\\removed（没有删掉，能拿回来）：" + file, "info");
            SendLxState(2500);
        }

        private void RestartCore()
        {
            if (_engine.Core != null) _engine.Core.Restart();
        }

        /// <summary>
        /// Asks the sidecar what it actually loaded and pushes it to the page. `delayMs` gives a
        /// restarted node time to announce its sources before the answer is worth anything.
        /// </summary>
        private void SendLxState(int delayMs)
        {
            if (_engine.Core == null) return;
            if (_engine.Core.LazyStandby)
            {
                Dictionary<string, object> standbyMsg = new Dictionary<string, object>();
                standbyMsg["type"] = "lxState";
                standbyMsg["loaded"] = new object[0];
                standbyMsg["error"] = null;
                Send(standbyMsg);
                return;
            }
            if (delayMs > 0)
            {
                System.Windows.Threading.DispatcherTimer timer = new System.Windows.Threading.DispatcherTimer();
                timer.Interval = TimeSpan.FromMilliseconds(delayMs);
                timer.Tick += delegate
                {
                    timer.Stop();
                    SendLxState(0);
                };
                timer.Start();
                return;
            }

            _engine.Core.LxSources(delegate(List<Dictionary<string, object>> scripts, string error)
            {
                // The callback runs on a pool thread; the WebView2 lives on the UI thread.
                Dispatcher.BeginInvoke(new Action(delegate
                {
                    Dictionary<string, object> message = new Dictionary<string, object>();
                    message["type"] = "lxState";
                    message["loaded"] = scripts == null ? (object)new object[0] : scripts.ToArray();
                    message["error"] = error;
                    Send(message);
                }));
            });
        }

        private Dictionary<string, object> LxPayload()
        {
            Dictionary<string, object> lx = new Dictionary<string, object>();
            lx["folder"] = LxScripts.Folder;
            lx["parked"] = LxScripts.ParkedFolder;
            lx["scripts"] = LxScripts.List().ToArray();
            lx["core"] = _engine.Core != null && _engine.Core.Ready;
            lx["urlImportEnabled"] = _engine.Config.GetBool("lx_url_import", true);
            lx["importingUrl"] = _lxUrlBusy;
            return lx;
        }
    }
}
