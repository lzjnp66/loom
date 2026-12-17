using System;
using System.IO;
using System.Text;

namespace PenguinWall
{
    internal static class Log
    {
        private static readonly object Gate = new object();
        private static string _path;

        public static string Path
        {
            get { return _path; }
        }

        public static void Open(string path)
        {
            _path = string.IsNullOrEmpty(path)
                ? System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "loom.log")
                : path;
            try
            {
                string dir = System.IO.Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                // Append, never truncate: the interesting part is usually the previous session.
                File.AppendAllText(_path,
                    Environment.NewLine + "===== session " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")
                    + "  pid=" + System.Diagnostics.Process.GetCurrentProcess().Id + " =====" + Environment.NewLine,
                    Encoding.UTF8);
            }
            catch (Exception) { }
        }

        public static void Write(string message)
        {
            if (_path == null) return;
            lock (Gate)
            {
                try
                {
                    File.AppendAllText(_path,
                        DateTime.Now.ToString("HH:mm:ss.fff") + "  " + message + Environment.NewLine, Encoding.UTF8);
                }
                catch (Exception) { }
            }
        }
    }
}
