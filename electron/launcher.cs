using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("Unknown AI")]
[assembly: AssemblyDescription("Unknown AI Desktop Companion Launcher")]
[assembly: AssemblyProduct("Unknown AI")]
[assembly: AssemblyCompany("Unknown AI")]
[assembly: AssemblyCopyright("Copyright © 2026 Unknown AI")]
[assembly: AssemblyVersion("2.1.0.0")]
[assembly: AssemblyFileVersion("2.1.0.0")]

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        string baseDirectory = AppDomain.CurrentDomain.BaseDirectory;
        string runtimePath = Path.Combine(baseDirectory, "Unknown AI-runtime.exe");

        if (!File.Exists(runtimePath))
        {
            MessageBox.Show(
                "Unknown AI-runtime.exe is missing. Reinstall Unknown AI and try again.",
                "Unknown AI failed to start",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return 1;
        }

        try
        {
            // Electron rejects several globally configured Node flags before the
            // JavaScript main process starts. Keep those flags out of Unknown AI while
            // leaving the user's system-wide configuration untouched.
            Environment.SetEnvironmentVariable("NODE_OPTIONS", null, EnvironmentVariableTarget.Process);
            Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null, EnvironmentVariableTarget.Process);

            var startInfo = new ProcessStartInfo
            {
                FileName = runtimePath,
                Arguments = JoinArguments(args),
                WorkingDirectory = baseDirectory,
                UseShellExecute = false,
            };
            Process runtime = Process.Start(startInfo);
            if (runtime == null) return 1;

            // The electron-builder portable wrapper owns a temporary extracted
            // directory and removes it as soon as Unknown AI.exe exits. Keep this
            // lightweight launcher alive until Electron closes so the portable
            // runtime and its bundled desktop agent remain available.
            runtime.WaitForExit();
            return runtime.ExitCode;
        }
        catch (Exception error)
        {
            MessageBox.Show(
                "Unknown AI could not be launched.\r\n\r\n" + error.Message,
                "Unknown AI failed to start",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string JoinArguments(string[] args)
    {
        if (args == null || args.Length == 0) return string.Empty;
        var quoted = new string[args.Length];
        for (int index = 0; index < args.Length; index++)
        {
            string value = args[index] ?? string.Empty;
            quoted[index] = "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }
        return string.Join(" ", quoted);
    }
}
