using System;
using System.Windows;
using System.Windows.Interop;
using WF = System.Windows.Forms;

namespace PenguinWall
{
    /// <summary>
    /// Topmost / owner-bound dialog helpers (BUG-001). Prevents MessageBox and WinForms file/folder
    /// dialogs from slipping behind the control panel or topmost lyric windows.
    /// </summary>
    internal static class Dialogs
    {
        private sealed class Win32Window : WF.IWin32Window
        {
            private readonly IntPtr _handle;

            public Win32Window(IntPtr handle)
            {
                _handle = handle;
            }

            public IntPtr Handle
            {
                get { return _handle; }
            }
        }

        public static IntPtr ResolveOwnerHandle(Window owner)
        {
            try
            {
                if (owner == null)
                {
                    Application app = Application.Current;
                    if (app != null && app.Dispatcher != null && app.Dispatcher.CheckAccess())
                    {
                        owner = app.MainWindow;
                    }
                }
                if (owner != null && owner.Dispatcher != null && owner.Dispatcher.CheckAccess())
                {
                    if (owner.IsLoaded && owner.IsVisible && owner.WindowState != WindowState.Minimized)
                    {
                        IntPtr handle = new WindowInteropHelper(owner).Handle;
                        if (handle != IntPtr.Zero) return handle;
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Write("dialog: resolve owner failed: " + ex.Message);
            }
            return IntPtr.Zero;
        }

        public static void ShowMessage(string text, string caption, MessageBoxImage icon)
        {
            ShowMessage(null, text, caption, icon);
        }

        public static void ShowMessage(Window owner, string text, string caption, MessageBoxImage icon)
        {
            string body = text ?? "";
            string title = string.IsNullOrEmpty(caption) ? "Loom · 织境" : caption;
            uint flags = Native.MB_OK | Native.MB_TOPMOST | Native.MB_SETFOREGROUND;
            if (icon == MessageBoxImage.Error) flags |= Native.MB_ICONERROR;
            else if (icon == MessageBoxImage.Warning) flags |= Native.MB_ICONWARNING;
            else if (icon == MessageBoxImage.Information) flags |= Native.MB_ICONINFORMATION;

            IntPtr hwnd = ResolveOwnerHandle(owner);
            if (hwnd != IntPtr.Zero)
            {
                flags |= Native.MB_APPLMODAL;
                try { Native.SetForegroundWindow(hwnd); }
                catch (Exception) { }
            }
            else
            {
                flags |= Native.MB_TASKMODAL;
            }

            try
            {
                Native.MessageBoxW(hwnd, body, title, flags);
            }
            catch (Exception ex)
            {
                Log.Write("dialog: MessageBoxW failed: " + ex.Message);
                try
                {
                    MessageBox.Show(body, title, MessageBoxButton.OK, icon);
                }
                catch (Exception fallbackEx)
                {
                    Log.Write("dialog: MessageBox fallback failed: " + fallbackEx.Message);
                }
            }
        }

        public static WF.DialogResult ShowCommonDialog(WF.CommonDialog dialog, Window owner)
        {
            if (dialog == null) return WF.DialogResult.Cancel;
            IntPtr hwnd = ResolveOwnerHandle(owner);
            if (hwnd != IntPtr.Zero)
            {
                try { Native.SetForegroundWindow(hwnd); }
                catch (Exception) { }
                return dialog.ShowDialog(new Win32Window(hwnd));
            }
            return dialog.ShowDialog();
        }
    }
}
