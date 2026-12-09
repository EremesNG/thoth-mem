// Windows launcher: copied to claude.exe / pi.exe / opencode.exe, runs `node fake-host.cjs <host> <args...>`.
// Needed because thoth-mem resolves `claude` with shell:false, which only finds real executables.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

static class Launcher
{
    static string Quote(string value)
    {
        if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return value;
        var builder = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; }
            else if (c == '"') { builder.Append('\\', slashes * 2 + 1); builder.Append('"'); slashes = 0; }
            else { builder.Append('\\', slashes); slashes = 0; builder.Append(c); }
        }
        builder.Append('\\', slashes * 2);
        builder.Append('"');
        return builder.ToString();
    }

    static int Main(string[] args)
    {
        string host = Path.GetFileNameWithoutExtension(Process.GetCurrentProcess().MainModule.FileName);
        var arguments = new StringBuilder(Quote(Environment.GetEnvironmentVariable("FAKE_SCRIPT")) + " " + host);
        foreach (string arg in args) arguments.Append(' ').Append(Quote(arg));
        var info = new ProcessStartInfo(Environment.GetEnvironmentVariable("FAKE_NODE"), arguments.ToString()) { UseShellExecute = false };
        using (var process = Process.Start(info))
        {
            process.WaitForExit();
            return process.ExitCode;
        }
    }
}
