using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Toast action handler for DeepSeek Harness desktop notifications.
//
// Compiled as a Windows GUI executable so clicking a toast button never opens a
// console window. Reads its arguments from the protocol registration:
//
//   dsh-notify-ack.exe <spool-directory> <desktop-process-name> <activation-uri>
//
// Writes one JSON ack file for the Host. Only the "view" action brings the
// desktop window forward (without changing its size or maximized state); answer
// buttons resolve in place so the user keeps working where they are.
internal static class Program
{
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int command);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    private const int SwRestore = 9;

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length < 3)
            {
                return 2;
            }
            string spoolDir = args[0];
            string processName = args[1];
            string uri = args[2];
            Dictionary<string, string> query = ParseQuery(uri);
            string requestId;
            string actionId;
            query.TryGetValue("r", out requestId);
            query.TryGetValue("a", out actionId);
            if (string.IsNullOrEmpty(requestId) || string.IsNullOrEmpty(actionId))
            {
                return 3;
            }
            Directory.CreateDirectory(spoolDir);
            long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            string fileName = "ack-" + now.ToString() + "-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".json";
            StringBuilder json = new StringBuilder();
            json.Append('{');
            json.Append("\"requestId\":");
            AppendJsonString(json, requestId);
            json.Append(",\"actionId\":");
            AppendJsonString(json, actionId);
            json.Append(",\"at\":");
            json.Append(now.ToString());
            json.Append(",\"uri\":");
            AppendJsonString(json, uri);
            json.Append('}');
            File.WriteAllText(Path.Combine(spoolDir, fileName), json.ToString(), new UTF8Encoding(false));
            if (actionId == "view")
            {
                FocusDesktopWindow(processName);
            }
            return 0;
        }
        catch
        {
            return 1;
        }
    }

    private static void FocusDesktopWindow(string processName)
    {
        IntPtr window = FindWindowForProcess(processName);
        if (window == IntPtr.Zero)
        {
            return;
        }
        // Only undo minimization; a maximized or normal window keeps its geometry.
        if (IsIconic(window))
        {
            ShowWindow(window, SwRestore);
        }
        SetForegroundWindow(window);
    }

    private static IntPtr FindWindowForProcess(string processName)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint processId;
            GetWindowThreadProcessId(hWnd, out processId);
            if (processId == 0 || !IsWindowVisible(hWnd))
            {
                return true;
            }
            string name;
            try
            {
                name = Process.GetProcessById((int)processId).ProcessName;
            }
            catch
            {
                return true;
            }
            if (!string.Equals(name, processName, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (GetWindowTextLength(hWnd) <= 0)
            {
                return true;
            }
            found = hWnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    private static Dictionary<string, string> ParseQuery(string uri)
    {
        Dictionary<string, string> values = new Dictionary<string, string>(StringComparer.Ordinal);
        int queryStart = uri.IndexOf('?');
        if (queryStart < 0)
        {
            return values;
        }
        string query = uri.Substring(queryStart + 1);
        foreach (string pair in query.Split('&'))
        {
            if (pair.Length == 0)
            {
                continue;
            }
            int separator = pair.IndexOf('=');
            if (separator < 0)
            {
                continue;
            }
            string key = Uri.UnescapeDataString(pair.Substring(0, separator));
            string value = Uri.UnescapeDataString(pair.Substring(separator + 1));
            values[key] = value;
        }
        return values;
    }

    private static void AppendJsonString(StringBuilder builder, string value)
    {
        builder.Append('"');
        foreach (char character in value)
        {
            switch (character)
            {
                case '"':
                    builder.Append("\\\"");
                    break;
                case '\\':
                    builder.Append("\\\\");
                    break;
                case '\n':
                    builder.Append("\\n");
                    break;
                case '\r':
                    builder.Append("\\r");
                    break;
                case '\t':
                    builder.Append("\\t");
                    break;
                default:
                    if (character < ' ')
                    {
                        builder.Append("\\u");
                        builder.Append(((int)character).ToString("x4"));
                    }
                    else
                    {
                        builder.Append(character);
                    }
                    break;
            }
        }
        builder.Append('"');
    }
}
