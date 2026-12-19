using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace CloudAtlasOS
{
    /// <summary>
    /// Brings the newest web app onto the device: reads latest.json, checks the signature, downloads the archive,
    /// checks its hash and unpacks it. The page is served from there. Runs without the page, so a broken page
    /// cannot hold an update back. It also keeps the diagnosis list, because every other part already knows it.
    /// </summary>
    static class Updater
    {
        /// <summary>Where the signed archives are published, tried in this order. Each ends with a slash.</summary>
        static readonly string[] Sources =
        {
            "https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/latest/download/",
        };

        static readonly TimeSpan Wait = TimeSpan.FromSeconds(5);

        const int DiagnosisLines = 200;
        const string TimeFormat = "yyyy-MM-dd HH:mm:ss";
        /// <summary>Every line of the diagnosis list starts with the time and two spaces.</summary>
        const int TimePrefix = 21;
        static readonly object DiagnosisLock = new object();

        /// <summary>Everything the app keeps on this computer.</summary>
        public static readonly string Data = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CloudAtlasOS");

        static readonly string AppRoot = Path.Combine(Data, "app");
        static readonly string DiagnosisFile = Path.Combine(Data, "diagnose.txt");

        [DataContract]
        sealed class Manifest
        {
            [DataMember(Name = "version")] public long Version;
            [DataMember(Name = "file")] public string FileName;
            [DataMember(Name = "sha256")] public string Sha256;
            [DataMember(Name = "signature")] public string Signature;
        }

        [DataContract]
        sealed class Key
        {
            [DataMember(Name = "n")] public string N;
            [DataMember(Name = "e")] public string E;
        }

        static long StoredVersion()
        {
            long version;
            string file = Path.Combine(AppRoot, "current");
            return File.Exists(file) && long.TryParse(File.ReadAllText(file).Trim(), out version) ? version : 0;
        }

        /// <summary>The folder of the web app that is shown, or null as long as none has been downloaded.</summary>
        public static string Current()
        {
            long version = StoredVersion();
            return version > 0 ? Path.Combine(AppRoot, version.ToString()) : null;
        }

        /// <summary>True if a newer version was installed. Whatever goes wrong, the version that is here stays.</summary>
        public static async Task<bool> RefreshAsync(Action<int> progress)
        {
            long stored = StoredVersion();
            string download = Path.Combine(AppRoot, "download.tmp");
            foreach (string source in Sources)
            {
                try
                {
                    string text;
                    using (var client = new HttpClient { Timeout = Wait })
                    {
                        text = await client.GetStringAsync(source + "latest.json?t=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                            .ConfigureAwait(false);
                    }
                    Manifest manifest = (Manifest)new DataContractJsonSerializer(typeof(Manifest))
                        .ReadObject(new MemoryStream(Encoding.UTF8.GetBytes(text)));
                    if (manifest.Version <= stored)
                    {
                        Note("no newer version at " + source + " (there " + manifest.Version + ", here " + stored + ")");
                        return false;
                    }
                    if (!Regex.IsMatch(manifest.FileName, "^app-[0-9a-f]{12}\\.zip$") || !Regex.IsMatch(manifest.Sha256, "^[0-9a-f]{64}$"))
                    {
                        throw new InvalidDataException("Unexpected manifest");
                    }
                    Verify(manifest.Version + "\n" + manifest.FileName + "\n" + manifest.Sha256, manifest.Signature);
                    Directory.CreateDirectory(AppRoot);
                    await DownloadAsync(source + manifest.FileName, manifest.Sha256, download, progress).ConfigureAwait(false);
                    Install(download, manifest.Version);
                    Note("installed version " + manifest.Version + " from " + source);
                    return true;
                }
                catch (Exception e)
                {
                    // This source gave nothing usable; the next one may.
                    Note("update failed from " + source + ": " + e.GetType().Name + ": " + e.Message);
                }
                finally
                {
                    if (File.Exists(download)) File.Delete(download);
                }
            }
            return false;
        }

        /// <summary>
        /// Adds a line to the diagnosis list, which keeps the last DiagnosisLines lines in a file. The same text
        /// twice in a row only moves the time of the last line, so a check at every start does not push out the rest.
        /// </summary>
        public static void Note(string text)
        {
            lock (DiagnosisLock)
            {
                try
                {
                    Directory.CreateDirectory(Data);
                    var lines = File.Exists(DiagnosisFile) ? new List<string>(File.ReadAllLines(DiagnosisFile)) : new List<string>();
                    string line = DateTime.Now.ToString(TimeFormat, CultureInfo.InvariantCulture) + "  "
                        + text.Replace('\r', ' ').Replace('\n', ' ');
                    int last = lines.Count - 1;
                    if (last >= 0 && lines[last].Length >= TimePrefix && lines[last].Substring(TimePrefix) == line.Substring(TimePrefix))
                    {
                        lines[last] = line;
                    }
                    else
                    {
                        lines.Add(line);
                    }
                    while (lines.Count > DiagnosisLines) lines.RemoveAt(0);
                    File.WriteAllLines(DiagnosisFile, lines);
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                {
                    // The list only helps to find faults; losing a line must never cause one.
                }
            }
        }

        /// <summary>What "Diagnose" shows: the computer and the app, then the list, newest line first.</summary>
        public static string Report(bool live)
        {
            string web;
            try
            {
                web = CoreWebView2Environment.GetAvailableBrowserVersionString();
            }
            catch (Exception)
            {
                web = "not found";
            }
            var text = new StringBuilder();
            text.AppendLine("Cloud Atlas OS " + Assembly.GetExecutingAssembly().GetName().Version.ToString(3));
            text.AppendLine(RuntimeInformation.OSDescription + (Environment.Is64BitOperatingSystem ? " (64 bit)" : " (32 bit)"));
            text.AppendLine("WebView2 " + web);
            text.AppendLine("Web app version here: " + StoredVersion());
            text.AppendLine("Program: " + Assembly.GetExecutingAssembly().Location);
            text.AppendLine("Web app folder: " + (Current() ?? "(none)") + " - " + CanRead(Current()));
            text.AppendLine("WebView2 data folder: " + Path.Combine(Data, "webview") + " - " + CanWrite(Path.Combine(Data, "webview")));
            text.AppendLine("LIVE ride running: " + (live ? "yes" : "no"));
            text.AppendLine();
            text.AppendLine("Events, newest first:");
            lock (DiagnosisLock)
            {
                try
                {
                    string[] lines = File.Exists(DiagnosisFile) ? File.ReadAllLines(DiagnosisFile) : new string[0];
                    for (int i = lines.Length - 1; i >= 0; i--) text.AppendLine(lines[i]);
                    if (lines.Length == 0) text.AppendLine("(none yet)");
                }
                catch (IOException e)
                {
                    text.AppendLine("(cannot read the list: " + e.Message + ")");
                }
            }
            return text.ToString();
        }

        /// <summary>For the diagnosis: whether the app can open the index.html of the web app, or why not.</summary>
        static string CanRead(string folder)
        {
            if (folder == null) return "no folder";
            try
            {
                using (File.OpenRead(Path.Combine(folder, "index.html"))) return "index.html can be read";
            }
            catch (Exception e)
            {
                return "index.html cannot be read: " + e.GetType().Name + ": " + e.Message;
            }
        }

        /// <summary>For the diagnosis: whether the app can write into the folder, or why not.</summary>
        static string CanWrite(string folder)
        {
            try
            {
                string probe = Path.Combine(folder, "probe.tmp");
                File.WriteAllText(probe, "probe");
                File.Delete(probe);
                return "can be written";
            }
            catch (Exception e)
            {
                return "cannot be written: " + e.GetType().Name + ": " + e.Message;
            }
        }

        /// <summary>The public key is the embedded update-key.pub: {"n": ..., "e": ...}, both base64url.</summary>
        static void Verify(string message, string signature)
        {
            Key key;
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("update-key.pub"))
            {
                key = (Key)new DataContractJsonSerializer(typeof(Key)).ReadObject(stream);
            }
            using (RSA rsa = RSA.Create())
            {
                rsa.ImportParameters(new RSAParameters { Modulus = FromBase64Url(key.N), Exponent = FromBase64Url(key.E) });
                if (!rsa.VerifyData(Encoding.UTF8.GetBytes(message), Convert.FromBase64String(signature),
                        HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
                {
                    throw new CryptographicException("Bad signature");
                }
            }
        }

        static byte[] FromBase64Url(string text)
        {
            text = text.Replace('-', '+').Replace('_', '/');
            switch (text.Length % 4)
            {
                case 2: text += "=="; break;
                case 3: text += "="; break;
            }
            return Convert.FromBase64String(text);
        }

        static async Task DownloadAsync(string address, string sha256, string target, Action<int> progress)
        {
            using (var client = new HttpClient { Timeout = Timeout.InfiniteTimeSpan })
            {
                HttpResponseMessage response;
                using (var stop = new CancellationTokenSource(Wait))
                {
                    response = await client.GetAsync(address, HttpCompletionOption.ResponseHeadersRead, stop.Token).ConfigureAwait(false);
                }
                using (response)
                {
                    response.EnsureSuccessStatusCode();
                    long total = response.Content.Headers.ContentLength ?? 0;
                    using (Stream input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    using (FileStream output = File.Create(target))
                    using (SHA256 hash = SHA256.Create())
                    {
                        byte[] buffer = new byte[64 * 1024];
                        long done = 0;
                        int shown = -1;
                        int n;
                        while ((n = await ReadAsync(input, buffer).ConfigureAwait(false)) > 0)
                        {
                            output.Write(buffer, 0, n);
                            hash.TransformBlock(buffer, 0, n, null, 0);
                            done += n;
                            int percent = total > 0 ? (int)(done * 100 / total) : 0;
                            if (percent != shown) progress(shown = percent);
                        }
                        hash.TransformFinalBlock(new byte[0], 0, 0);
                        var hex = new StringBuilder();
                        foreach (byte b in hash.Hash) hex.Append(b.ToString("x2"));
                        if (hex.ToString() != sha256) throw new CryptographicException("Bad hash");
                    }
                }
            }
        }

        /// <summary>A download that stalls ends here instead of hanging.</summary>
        static async Task<int> ReadAsync(Stream input, byte[] buffer)
        {
            using (var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10)))
            {
                return await input.ReadAsync(buffer, 0, buffer.Length, stop.Token).ConfigureAwait(false);
            }
        }

        /// <summary>Unpacks next to the old version and switches with one move, so a stop in between loses nothing.</summary>
        static void Install(string archive, long version)
        {
            string folder = Path.Combine(AppRoot, version + ".tmp");
            DeleteTree(folder);
            try
            {
                Unpack(archive, folder);
                Directory.Move(folder, Path.Combine(AppRoot, version.ToString()));
            }
            finally
            {
                DeleteTree(folder);
            }
            string pointer = Path.Combine(AppRoot, "current.tmp");
            string current = Path.Combine(AppRoot, "current");
            File.WriteAllText(pointer, version.ToString());
            if (File.Exists(current)) File.Replace(pointer, current, null);
            else File.Move(pointer, current);
            foreach (string other in Directory.GetDirectories(AppRoot))
            {
                string name = Path.GetFileName(other);
                if (Regex.IsMatch(name, "^\\d+$") && name != version.ToString()) DeleteTree(other);
            }
        }

        static void Unpack(string archive, string folder)
        {
            string root = Path.GetFullPath(folder) + Path.DirectorySeparatorChar;
            using (ZipArchive zip = ZipFile.OpenRead(archive))
            {
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string path = Path.GetFullPath(Path.Combine(folder, entry.FullName));
                    if (!path.StartsWith(root, StringComparison.Ordinal)) throw new InvalidDataException("Unexpected path in archive");
                    if (entry.FullName.EndsWith("/")) continue;
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    entry.ExtractToFile(path, true);
                }
            }
            if (!File.Exists(Path.Combine(folder, "index.html"))) throw new InvalidDataException("No index.html in archive");
        }

        static void DeleteTree(string folder)
        {
            if (Directory.Exists(folder)) Directory.Delete(folder, true);
        }
    }
}
