using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;

namespace ClashRouteInspectorLauncher
{
    internal static class Program
    {
        private const int Port = 17897;
        private const string Url = "http://127.0.0.1:17897";

        [STAThread]
        private static void Main()
        {
            string appDir = AppDomain.CurrentDomain.BaseDirectory;
            string serverJs = Path.Combine(appDir, "server.js");

            if (!File.Exists(serverJs))
            {
                MessageBox.Show(
                    "未找到 server.js，请确保 Clash分流助手.exe 与项目文件位于同一目录。\n当前目录：" + appDir,
                    "Clash 分流助手",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            if (!IsPortListening("127.0.0.1", Port))
            {
                if (!StartNodeServer(appDir))
                {
                    return;
                }

                bool ready = WaitForServerReady(6000);
                if (!ready)
                {
                    MessageBox.Show(
                        "本地服务启动超时，请检查 Node.js 是否可用或端口 17897 是否被占用。",
                        "Clash 分流助手",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning
                    );
                    return;
                }
            }

            OpenAppWindow();
        }

        private static bool IsPortListening(string host, int port)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    var result = client.BeginConnect(host, port, null, null);
                    bool success = result.AsyncWaitHandle.WaitOne(TimeSpan.FromMilliseconds(250));
                    if (!success) return false;
                    client.EndConnect(result);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private static bool StartNodeServer(string appDir)
        {
            string nodeExe = FindNodeExe();
            if (string.IsNullOrEmpty(nodeExe))
            {
                var r = MessageBox.Show(
                    "未在当前电脑检测到 Node.js（运行本工具需要 Node.js 18+）。\n\n是否现在打开 Node.js 官网下载安装？",
                    "Clash 分流助手 - 缺少运行环境",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (r == DialogResult.Yes)
                {
                    try { Process.Start(new ProcessStartInfo { FileName = "https://nodejs.org/", UseShellExecute = true }); } catch { }
                }
                return false;
            }
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "server.js",
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(psi);
                return true;
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "启动 Node.js 服务失败：" + ex.Message,
                    "Clash 分流助手",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return false;
            }
        }

        private static string FindNodeExe()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "scoop", "shims", "node.exe")
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            // Search PATH
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string p = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(p)) return p;
                }
                catch { }
            }
            return null;
        }

        private static bool WaitForServerReady(int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create(Url + "/api/status");
                    req.Timeout = 800;
                    req.Method = "GET";
                    using (var resp = (HttpWebResponse)req.GetResponse())
                    {
                        if ((int)resp.StatusCode == 200) return true;
                    }
                }
                catch
                {
                    // retry
                }
                Thread.Sleep(180);
            }
            return false;
        }

        private static void OpenAppWindow()
        {
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string[] browsers =
            {
                Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe")
            };

            foreach (string b in browsers)
            {
                if (File.Exists(b))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = b,
                        Arguments = "--app=" + Url + " --window-size=1260,820",
                        UseShellExecute = true
                    });
                    return;
                }
            }

            Process.Start(new ProcessStartInfo
            {
                FileName = Url,
                UseShellExecute = true
            });
        }
    }
}
