using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CloudAtlasOS
{
    /// <summary>What the page can call as "window.CaosShell". The same names as in the Android app.</summary>
    [ClassInterface(ClassInterfaceType.AutoDual)]
    [ComVisible(true)]
    public class Shell
    {
        internal Func<bool> Hidden;
        internal Action Alert;
        internal Action<string> Identified;
        /// <summary>The path of a link that was tapped outside and waits for the page.</summary>
        internal string PendingLink;
        /// <summary>A LIVE ride is running: no update is taken then.</summary>
        internal bool Live;

        public void alert()
        {
            Alert();
        }

        public bool hidden()
        {
            return Hidden();
        }

        /// <summary>The link that waits for the page, once; empty if there is none.</summary>
        public string takeLink()
        {
            string path = PendingLink;
            PendingLink = null;
            return path ?? "";
        }

        /// <summary>The page's public key, which goes into the user agent.</summary>
        public void identify(string pubkey)
        {
            if (Regex.IsMatch(pubkey, "^[0-9a-f]{64}$")) Identified(pubkey);
        }

        /// <summary>The page says that a LIVE ride starts or ends.</summary>
        public void live(bool busy)
        {
            Live = busy;
        }
    }

    /// <summary>Brings the newest web app onto the computer and shows it.</summary>
    sealed class MainForm : Form
    {
        /// <summary>The page is served from the computer under this name. It never resolves, so no request ever leaves for it.</summary>
        const string Host = "app.cloudatlasos.invalid";

        readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill };
        readonly Panel notice = new Panel { Dock = DockStyle.Fill, BackColor = Color.Black, Visible = false };
        readonly Label noticeText = new Label
        {
            Dock = DockStyle.Fill,
            ForeColor = Color.White,
            TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Segoe UI", 12f),
        };
        readonly ProgressBar noticeBar = new ProgressBar { Dock = DockStyle.Bottom, Height = 8, Maximum = 100 };
        readonly NotifyIcon tray = new NotifyIcon { Visible = true };
        readonly Shell shell = new Shell();
        readonly string pubkeyFile = Path.Combine(Updater.Data, "pubkey");

        string defaultAgent;
        string shownFolder;
        bool checking;
        bool ready;

        public MainForm(string link)
        {
            Text = "Cloud Atlas OS";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            tray.Icon = Icon;
            ClientSize = new Size(1100, 760);
            StartPosition = FormStartPosition.CenterScreen;
            notice.Controls.Add(noticeText);
            notice.Controls.Add(noticeBar);
            Controls.Add(notice);
            Controls.Add(web);
            notice.BringToFront();

            shell.PendingLink = link == "" ? null : link;
            shell.Hidden = () => WindowState == FormWindowState.Minimized;
            shell.Alert = () => tray.ShowBalloonTip(5000, "Cloud Atlas OS", "LIVE update", ToolTipIcon.None);
            shell.Identified = pubkey =>
            {
                Directory.CreateDirectory(Updater.Data);
                File.WriteAllText(pubkeyFile, pubkey);
                web.CoreWebView2.Settings.UserAgent = defaultAgent + " " + pubkey;
            };

            // Back in front: the page builds its connections anew, and takes a link that waits for it.
            Activated += async (s, e) =>
            {
                if (!ready) return;
                Wake();
                await UpdateAsync();
            };
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                // No throttling: the page must keep its timers while the window is minimized.
                var options = new CoreWebView2EnvironmentOptions(
                    additionalBrowserArguments: "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows");
                CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Updater.Data, "webview"), options);
                await web.EnsureCoreWebView2Async(environment);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                MessageBox.Show("Cloud Atlas OS needs the Microsoft WebView2 Runtime. Install it from microsoft.com/edge/webview2 and open the app again.",
                    "Cloud Atlas OS");
                Close();
                return;
            }
            await Setup(web.CoreWebView2);
            ListenForLinks();
            ready = true;
            await UpdateAsync();
        }

        async Task Setup(CoreWebView2 core)
        {
            defaultAgent = core.Settings.UserAgent;
            if (File.Exists(pubkeyFile)) core.Settings.UserAgent = defaultAgent + " " + File.ReadAllText(pubkeyFile).Trim();

            core.AddHostObjectToScript("shell", shell);
            await core.AddScriptToExecuteOnDocumentCreatedAsync("window.CaosShell = window.chrome.webview.hostObjects.sync.shell;");

            // Location and notifications only for the page of the app itself.
            core.PermissionRequested += (s, e) =>
            {
                bool wanted = e.PermissionKind == CoreWebView2PermissionKind.Geolocation
                    || e.PermissionKind == CoreWebView2PermissionKind.Notifications;
                e.State = wanted && IsOurs(e.Uri) ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
            };
            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                OpenOutside(e.Uri);
            };
            core.NavigationStarting += (s, e) =>
            {
                if (IsOurs(e.Uri)) return;
                e.Cancel = true;
                OpenOutside(e.Uri);
            };
        }

        static bool IsOurs(string address)
        {
            Uri uri;
            return Uri.TryCreate(address, UriKind.Absolute, out uri) && uri.Scheme == "https" && uri.Host == Host;
        }

        static void OpenOutside(string address)
        {
            Uri uri;
            if (Uri.TryCreate(address, UriKind.Absolute, out uri) && (uri.Scheme == "https" || uri.Scheme == "http"))
            {
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
            }
        }

        /// <summary>At every start and every return to the window, except while a LIVE ride runs.</summary>
        async Task UpdateAsync()
        {
            if (checking) return;
            checking = true;
            if (!shell.Live)
            {
                await Task.Run(() => Updater.RefreshAsync(percent =>
                    BeginInvoke(new Action(() => ShowNotice("Updating Cloud Atlas OS… " + percent + " %", percent)))));
            }
            checking = false;
            string folder = Updater.Current();
            if (folder == null)
            {
                ShowNotice("Cloud Atlas OS needs an internet connection the first time you open it.", -1);
                return;
            }
            notice.Visible = false;
            await ShowPage(folder);
        }

        void ShowNotice(string text, int percent)
        {
            noticeText.Text = text;
            noticeBar.Visible = percent >= 0;
            noticeBar.Value = Math.Max(percent, 0);
            notice.Visible = true;
            notice.BringToFront();
        }

        /// <summary>A new version has a folder of its own: the name then points there and the page starts again.</summary>
        async Task ShowPage(string folder)
        {
            if (folder == shownFolder) return;
            shownFolder = folder;
            CoreWebView2 core = web.CoreWebView2;
            core.ClearVirtualHostNameToFolderMapping(Host);
            core.SetVirtualHostNameToFolderMapping(Host, folder, CoreWebView2HostResourceAccessKind.Allow);
            await core.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache);
            core.Navigate("https://" + Host + "/");
        }

        void Wake()
        {
            web.CoreWebView2?.ExecuteScriptAsync("document.dispatchEvent(new Event('visibilitychange'))");
        }

        /// <summary>A second start hands its link to this window through a named pipe.</summary>
        void ListenForLinks()
        {
            new Thread(() =>
            {
                while (true)
                {
                    using (var server = new NamedPipeServerStream(Program.PipeName, PipeDirection.In))
                    {
                        server.WaitForConnection();
                        string text = new StreamReader(server, Encoding.UTF8).ReadToEnd();
                        if (IsDisposed) return;
                        BeginInvoke(new Action(() => Receive(Program.LinkPath(text))));
                    }
                }
            }) { IsBackground = true }.Start();
        }

        void Receive(string path)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            if (path != "") shell.PendingLink = path;
            Activate();
            Wake();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            tray.Dispose();
            base.OnFormClosed(e);
        }
    }
}
