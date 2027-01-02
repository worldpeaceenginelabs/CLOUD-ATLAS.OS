using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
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
        internal Action<string> Identified;
        internal Action<string> Started;
        /// <summary>The number of the update that runs.</summary>
        internal Func<long> Running;

        /// <summary>The web app runs: its version stays, and its relay list is kept for the update search.</summary>
        public void started(string relays)
        {
            Started(relays);
        }

        /// <summary>The page's public key, which goes into the user agent.</summary>
        public void identify(string pubkey)
        {
            if (Regex.IsMatch(pubkey, "^[0-9a-f]{64}$")) Identified(pubkey);
        }

        static readonly string KeyFile = Path.Combine(Updater.Data, "key");

        /// <summary>The page's key record, decrypted for this Windows user; empty if there is none or it cannot be read.</summary>
        public string loadKey()
        {
            try
            {
                if (!File.Exists(KeyFile)) return "";
                byte[] record = ProtectedData.Unprotect(File.ReadAllBytes(KeyFile), null, DataProtectionScope.CurrentUser);
                return Encoding.UTF8.GetString(record);
            }
            catch (Exception e) when (e is CryptographicException || e is IOException || e is UnauthorizedAccessException)
            {
                Updater.Note("key not readable: " + e.GetType().Name);
                return "";
            }
        }

        /// <summary>The page's key record, stored encrypted for this Windows user; false if that did not work.</summary>
        public bool saveKey(string record)
        {
            try
            {
                Directory.CreateDirectory(Updater.Data);
                // The old file stays until the new one is complete: a crash in between loses nothing.
                string next = KeyFile + ".new";
                File.WriteAllBytes(next, ProtectedData.Protect(Encoding.UTF8.GetBytes(record), null, DataProtectionScope.CurrentUser));
                if (File.Exists(KeyFile)) File.Replace(next, KeyFile, null);
                else File.Move(next, KeyFile);
                return true;
            }
            catch (Exception e) when (e is CryptographicException || e is IOException || e is UnauthorizedAccessException)
            {
                Updater.Note("key not stored: " + e.GetType().Name);
                return false;
            }
        }

        [DataContract]
        sealed class AppInfo
        {
            [DataMember(Name = "platform")] public string Platform;
            [DataMember(Name = "version")] public string Version;
            [DataMember(Name = "update")] public long Update;
            [DataMember(Name = "device")] public string Device;
        }

        /// <summary>The app, its version, the update that runs and the computer, for the page's diagnosis.</summary>
        public string info()
        {
            var info = new AppInfo
            {
                Platform = "Windows",
                Version = Assembly.GetExecutingAssembly().GetName().Version.ToString(3),
                Update = Running(),
                Device = RuntimeInformation.OSDescription + (Environment.Is64BitOperatingSystem ? " (64 bit)" : " (32 bit)")
                    + ", WebView2 " + CoreWebView2Environment.GetAvailableBrowserVersionString(),
            };
            using (var json = new MemoryStream())
            {
                new DataContractJsonSerializer(typeof(AppInfo)).WriteObject(json, info);
                return Encoding.UTF8.GetString(json.ToArray());
            }
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, PreserveSig = false)]
        static extern string SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid folder, uint flags, IntPtr token);

        static readonly Guid Downloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");

        /// <summary>Writes a text file of the page into the downloads folder; empty if saved, else why not.</summary>
        public string save(string name, string text)
        {
            try
            {
                File.WriteAllText(Path.Combine(SHGetKnownFolderPath(Downloads, 0, IntPtr.Zero), Path.GetFileName(name)), text);
                return "";
            }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is COMException)
            {
                return e.Message;
            }
        }
    }

    /// <summary>Brings the newest web app onto the computer and shows it.</summary>
    sealed class MainForm : Form
    {
        /// <summary>The page is served from the computer under this name. It never resolves, so no request ever leaves for it.</summary>
        const string Host = "app.cloudatlasos.invalid";
        /// <summary>The relay search is served to its own hidden WebView under this name.</summary>
        const string SearchHost = "update.cloudatlasos.invalid";
        /// <summary>The relay search gives its relays 5 seconds; this also covers loading its page.</summary>
        static readonly TimeSpan SearchWait = TimeSpan.FromSeconds(10);

        const string Checking = "Checking for a newer version…";
        const string Starting = "Starting Cloud Atlas OS…";
        const string Kept = "The new version could not be downloaded. Starting the version you already have…";
        const string WentBack = "The new version did not start. Going back to the previous version, which is still on this device…";
        const string NotStarted = "The downloaded version did not start, and there is no earlier one on this device. "
            + "Just open the app again later. It then updates itself if there is a newer version, and tries again. "
            + "Below is the diagnosis log of the app.";
        const string Busy = "The app is just checking for a newer version. Click again in a moment.";

        readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill };
        readonly Panel notice = new Panel { Dock = DockStyle.Fill, BackColor = Color.Black, Visible = false };
        readonly Label noticeText = new Label
        {
            Dock = DockStyle.Fill,
            ForeColor = Color.White,
            TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Segoe UI", 12f),
            Padding = new Padding(32),
        };
        readonly ProgressBar noticeBar = new ProgressBar { Dock = DockStyle.Bottom, Height = 8, Maximum = 100 };
        /// <summary>The diagnosis list over everything, see ShowDiagnosis.</summary>
        readonly Panel diagnosis = new Panel { Dock = DockStyle.Fill, BackColor = Color.Black, Visible = false };
        readonly Label diagnosisTitle = new Label
        {
            Dock = DockStyle.Top,
            Height = 36,
            ForeColor = Color.White,
            TextAlign = ContentAlignment.MiddleLeft,
            Font = new Font("Segoe UI", 12f),
        };
        readonly TextBox diagnosisText = new TextBox
        {
            Dock = DockStyle.Fill,
            Multiline = true,
            ReadOnly = true,
            WordWrap = false,
            ScrollBars = ScrollBars.Both,
            BorderStyle = BorderStyle.None,
            BackColor = Color.Black,
            ForeColor = Color.LightGray,
            Font = new Font("Consolas", 9f),
        };
        readonly Panel diagnosisButtons = new Panel { Dock = DockStyle.Bottom, Height = 96, ForeColor = Color.White };
        readonly Label diagnosisLinkLabel = new Label { Text = "Link to the ZIP file", Location = new Point(8, 6), Size = new Size(380, 18) };
        readonly TextBox diagnosisLink = new TextBox
        {
            Location = new Point(8, 27),
            Size = new Size(380, 23),
            BackColor = Color.White,
            ForeColor = Color.Black,
        };
        readonly Button diagnosisLoad = new Button { Text = "Load", Location = new Point(396, 24), Size = new Size(90, 28) };
        readonly Button diagnosisCopy = new Button { Text = "Copy", Location = new Point(8, 60), Size = new Size(90, 28) };
        readonly Button diagnosisLatest = new Button { Text = "Latest", Location = new Point(106, 60), Size = new Size(90, 28) };
        readonly Button diagnosisClose = new Button { Text = "Close", Location = new Point(204, 60), Size = new Size(90, 28) };
        readonly Shell shell = new Shell();
        readonly string pubkeyFile = Path.Combine(Updater.Data, "pubkey");

        /// <summary>How long a freshly shown version has to say that it runs.</summary>
        readonly System.Windows.Forms.Timer deadline = new System.Windows.Forms.Timer { Interval = 30_000 };

        CoreWebView2Environment environment;
        string defaultAgent;
        string shownFolder;
        /// <summary>The version that was loaded last.</summary>
        long loaded;
        /// <summary>The version whose deadline runs, 0 if none.</summary>
        long awaited;
        /// <summary>The page that was loaded last has reported that it runs.</summary>
        bool running;
        /// <summary>It did not in time and there was nothing to go back to: the next visit loads it again.</summary>
        bool failed;
        bool checking;
        bool ready;
        bool diagnosisClosable;

        public MainForm()
        {
            Text = "Cloud Atlas OS";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            ClientSize = new Size(1100, 760);
            StartPosition = FormStartPosition.CenterScreen;
            notice.Controls.Add(noticeText);
            notice.Controls.Add(noticeBar);
            diagnosisButtons.Controls.Add(diagnosisCopy);
            diagnosisButtons.Controls.Add(diagnosisLinkLabel);
            diagnosisButtons.Controls.Add(diagnosisLink);
            diagnosisButtons.Controls.Add(diagnosisLoad);
            diagnosisButtons.Controls.Add(diagnosisLatest);
            diagnosisButtons.Controls.Add(diagnosisClose);
            diagnosis.Controls.Add(diagnosisText);
            diagnosis.Controls.Add(diagnosisTitle);
            diagnosis.Controls.Add(diagnosisButtons);
            Controls.Add(notice);
            Controls.Add(web);
            Controls.Add(diagnosis);
            notice.BringToFront();
            diagnosisCopy.Click += (s, e) => Clipboard.SetText(diagnosisText.Text);
            diagnosisClose.Click += (s, e) => diagnosis.Visible = false;
            diagnosisLoad.Click += async (s, e) => await UpdateAsync(diagnosisLink.Text.Trim());
            diagnosisLatest.Click += async (s, e) => await UpdateAsync(Updater.Latest);

            // Ctrl+Shift+D opens the diagnosis list. Here when the window has the keys; from the page, see Setup.
            KeyPreview = true;
            KeyDown += (s, e) =>
            {
                if (e.Control && e.Shift && e.KeyCode == Keys.D)
                {
                    e.Handled = true;
                    ShowDiagnosis("Diagnosis", true);
                }
            };

            shell.Identified = pubkey =>
            {
                Directory.CreateDirectory(Updater.Data);
                File.WriteAllText(pubkeyFile, pubkey);
                web.CoreWebView2.Settings.UserAgent = defaultAgent + " " + pubkey;
            };

            shell.Running = () => loaded;
            shell.Started = relays =>
            {
                Updater.Confirm(loaded);
                Updater.SaveRelays(relays);
                running = true;
                failed = false;
                notice.Visible = false;
                if (!diagnosisClosable) diagnosis.Visible = false;
            };
            // Closing the app ends the timer: the version is tried again at the next start, with a new deadline.
            deadline.Tick += async (s, e) =>
            {
                deadline.Stop();
                long version = awaited;
                awaited = 0;
                if (running) return;
                if (Updater.RollBack(version))
                {
                    await ShowPage(Updater.Current(), WentBack, false);
                }
                else
                {
                    failed = true;
                    notice.Visible = false;
                    ShowDiagnosis(NotStarted, false);
                }
            };
            diagnosis.Resize += (s, e) => FitTitle();

            // Back in front: the page builds its connections anew, and takes a link that waits for it.
            Activated += async (s, e) =>
            {
                if (!ready) return;
                Wake();
                await UpdateAsync(null);
            };
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            ShowNotice(Checking, -1);
            try
            {
                environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Updater.Data, "webview"));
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
            ListenForSecondStart();
            ready = true;
            await UpdateAsync(null);
        }

        async Task Setup(CoreWebView2 core)
        {
            defaultAgent = core.Settings.UserAgent;
            if (File.Exists(pubkeyFile)) core.Settings.UserAgent = defaultAgent + " " + File.ReadAllText(pubkeyFile).Trim();

            core.AddHostObjectToScript("shell", shell);
            await core.AddScriptToExecuteOnDocumentCreatedAsync("window.CaosShell = window.chrome.webview.hostObjects.sync.shell;");

            // Location only for the page of the app itself.
            core.PermissionRequested += (s, e) =>
            {
                bool wanted = e.PermissionKind == CoreWebView2PermissionKind.Geolocation;
                e.State = wanted && IsOurs(e.Uri) ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
            };
            core.ProcessFailed += (s, e) => Updater.Note("page process failed: " + e.ProcessFailedKind + ", " + e.Reason
                + ", exit code " + e.ExitCode + ", " + e.ProcessDescription + ", " + e.FailureSourceModulePath);
            core.NavigationCompleted += (s, e) =>
            {
                if (!e.IsSuccess) Updater.Note("page not shown: " + e.WebErrorStatus + ", HTTP " + e.HttpStatusCode + ", https://" + Host + "/");
            };
            core.WebResourceResponseReceived += (s, e) =>
            {
                if (e.Response.StatusCode >= 400 && IsOurs(e.Request.Uri)) Updater.Note(e.Response.StatusCode + " " + e.Request.Uri);
            };
            // The page has the keyboard focus, so it reports Ctrl+Shift+D to the shell itself.
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                "document.addEventListener('keydown', e => { if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') { e.preventDefault(); window.chrome.webview.postMessage('diagnosis'); } }, true);");
            core.WebMessageReceived += (s, e) =>
            {
                if (IsOurs(e.Source) && e.TryGetWebMessageAsString() == "diagnosis") ShowDiagnosis("Diagnosis", true);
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

        /// <summary>
        /// At every start and every return to the window. `chosen` comes from the diagnosis list (Updater.Latest
        /// or the link to a ZIP file), else it is null.
        /// </summary>
        async Task UpdateAsync(string chosen)
        {
            // The buttons are there before the window is set up.
            if (chosen != null && (checking || !ready))
            {
                diagnosisTitle.Text = Busy;
                FitTitle();
                return;
            }
            if (checking) return;
            checking = true;
            string name = chosen == Updater.Latest ? "latest release" : "version from the link";
            if (chosen != null)
            {
                diagnosis.Visible = false;
                ShowNotice("Loading the " + name + "…", -1);
            }
            // A running app is not covered while the search goes on.
            else if (!running) ShowNotice(Checking, -1);
            // The relays are asked while GitHub is. What was chosen has one source only.
            Task<string> relaySearch = chosen == null ? AskRelaysAsync() : null;
            var result = await Task.Run(() => Updater.RefreshAsync(chosen, relaySearch, percent =>
                BeginInvoke(new Action(() => ShowNotice("Updating Cloud Atlas OS… " + percent + " %", percent)))));
            checking = false;
            if (chosen != null && result != Updater.Result.Installed)
            {
                notice.Visible = false;
                ShowDiagnosis(result == Updater.Result.Failed
                    ? "The " + name + " could not be loaded. Nothing has changed. The log below says why."
                    : chosen == Updater.Latest ? "The latest release is already the version on this device."
                    : "The version from the link is not newer than the one on this device. Nothing has changed.",
                    diagnosisClosable);
                return;
            }
            string folder = Updater.Current();
            if (folder == null)
            {
                notice.Visible = false;
                ShowDiagnosis("Cloud Atlas OS needs an internet connection the first time you open it.", false);
                return;
            }
            string message = result == Updater.Result.Failed ? Kept : Starting;
            if (running) notice.Visible = false;
            else ShowNotice(message, -1);
            await ShowPage(folder, message, failed);
        }

        /// <summary>Asks relays for latest.json with update.html (see update/update.js) in a WebView that is never shown.</summary>
        async Task<string> AskRelaysAsync()
        {
            CoreWebView2Controller search = await environment.CreateCoreWebView2ControllerAsync(Handle);
            try
            {
                search.IsVisible = false;
                CoreWebView2 core = search.CoreWebView2;
                core.SetVirtualHostNameToFolderMapping(SearchHost,
                    Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "update"), CoreWebView2HostResourceAccessKind.Allow);
                await core.AddScriptToExecuteOnDocumentCreatedAsync("window.CaosUpdate = { input: () => JSON.stringify("
                    + Updater.SearchInput() + "), done: found => window.chrome.webview.postMessage(found) };");
                var answer = new TaskCompletionSource<string>();
                core.WebMessageReceived += (s, e) => answer.TrySetResult(e.TryGetWebMessageAsString());
                core.Navigate("https://" + SearchHost + "/update.html");
                if (await Task.WhenAny(answer.Task, Task.Delay(SearchWait)) != answer.Task)
                {
                    Updater.Note("relay search: no answer");
                    return "[]";
                }
                if (answer.Task.Result == "[]") Updater.Note("relay search: nothing found");
                return answer.Task.Result;
            }
            finally
            {
                search.Close();
            }
        }

        void ShowNotice(string text, int percent)
        {
            noticeText.Text = text;
            // Without a percentage the bar just moves.
            noticeBar.Style = percent < 0 ? ProgressBarStyle.Marquee : ProgressBarStyle.Continuous;
            if (percent >= 0) noticeBar.Value = percent;
            if (!diagnosisClosable) diagnosis.Visible = false;
            notice.Visible = true;
            notice.BringToFront();
            // A diagnosis list that was asked for stays on top.
            if (diagnosis.Visible) diagnosis.BringToFront();
        }

        /// <summary>
        /// The diagnosis list with a button that copies it. `closable`: it was asked for and can be closed again;
        /// if not, it takes the place of the page that cannot be shown yet.
        /// </summary>
        void ShowDiagnosis(string title, bool closable)
        {
            diagnosisTitle.Text = title;
            diagnosisText.Text = Updater.Report();
            diagnosisText.Select(0, 0);
            diagnosisClose.Visible = closable;
            diagnosisClosable = closable;
            diagnosis.Visible = true;
            diagnosis.BringToFront();
            FitTitle();
        }

        /// <summary>A long title takes as many lines as it needs.</summary>
        void FitTitle()
        {
            diagnosisTitle.Height = Math.Max(36, TextRenderer.MeasureText(diagnosisTitle.Text, diagnosisTitle.Font,
                new Size(diagnosis.ClientSize.Width, 0), TextFormatFlags.WordBreak).Height + 12);
        }

        /// <summary>
        /// A new version has a folder of its own: the name then points there and the page starts again, also if
        /// `again`. The message stays until the web app runs.
        /// </summary>
        async Task ShowPage(string folder, string message, bool again)
        {
            if (folder == shownFolder && !again) return;
            shownFolder = folder;
            running = false;
            failed = false;
            ShowNotice(message, -1);
            CoreWebView2 core = web.CoreWebView2;
            loaded = Updater.CurrentVersion();
            // A new deadline only for another version.
            if (awaited != loaded)
            {
                deadline.Stop();
                awaited = loaded;
                deadline.Start();
            }
            core.ClearVirtualHostNameToFolderMapping(Host);
            core.SetVirtualHostNameToFolderMapping(Host, folder, CoreWebView2HostResourceAccessKind.Allow);
            await core.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache);
            core.Navigate("https://" + Host + "/index.html");
        }

        void Wake()
        {
            web.CoreWebView2?.ExecuteScriptAsync("document.dispatchEvent(new Event('visibilitychange'))");
        }

        /// <summary>A second start calls this window through a named pipe.</summary>
        void ListenForSecondStart()
        {
            new Thread(() =>
            {
                while (true)
                {
                    using (var server = new NamedPipeServerStream(Program.PipeName, PipeDirection.In))
                    {
                        server.WaitForConnection();
                        if (IsDisposed) return;
                        BeginInvoke(new Action(BringForward));
                    }
                }
            }) { IsBackground = true }.Start();
        }

        void BringForward()
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            Wake();
        }
    }
}
