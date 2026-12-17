using System;
using System.IO;

namespace PenguinWall
{
    /// <summary>
    /// A low integrity process can never parent a window into Explorer's desktop (UIPI refuses
    /// SetParent with error 5), cannot write its own files outside a low-labeled folder, and
    /// cannot make the shell start a medium process for it either - attempts through
    /// Process.Start(UseShellExecute), explorer.exe and Shell.Application all die silently.
    /// So the only useful thing it can do is tell the user which copy to run.
    /// </summary>
    internal static class Relocate
    {
        public static bool IsLowIntegrity()
        {
            return Native.IntegrityLevel() == 0x1000;
        }

        /// <summary>A normally-permissioned copy of the program, if we can find one.</summary>
        public static string FindDeployedCopy()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Loom", "Loom.exe"),
                @"E:\loom\Loom.exe",
                @"E:\penguin-wall2\penguin-wall.exe"
            };
            string self = Path.GetFullPath(System.Reflection.Assembly.GetEntryAssembly().Location);
            foreach (string candidate in candidates)
            {
                if (!File.Exists(candidate)) continue;
                if (string.Equals(Path.GetFullPath(candidate), self, StringComparison.OrdinalIgnoreCase))
                    continue;
                return candidate;
            }
            return null;
        }
    }
}
