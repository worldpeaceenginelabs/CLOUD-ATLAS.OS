using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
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
    /// Brings the newest web app onto the device: asks GitHub and relays for latest.json, checks the signature,
    /// downloads the archive, checks its hash and unpacks it. The page is served from there. The version before
    /// stays until the new one reports that it runs. Runs without the page, so a broken page cannot hold an update
    /// back. It also keeps the diagnosis list, because every other part already knows it.
    /// </summary>
    static class Updater
    {
        const string Releases = "https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/";
        /// <summary>Where latest.json is published besides the relays.</summary>
        public const string Latest = Releases + "latest/download/latest.json";
        /// <summary>The latest.json of the pre-release. Only "Pre-release" in the diagnosis list takes it.</summary>
        public const string PreRelease = Releases + "download/preview/latest.json";

        static readonly TimeSpan CheckWait = TimeSpan.FromSeconds(5);
        static readonly TimeSpan DownloadWait = TimeSpan.FromSeconds(30);

        const int DiagnosisLines = 1000;
        const string TimeFormat = "yyyy-MM-dd HH:mm:ss";
        /// <summary>Every line of the diagnosis list starts with the time and two spaces.</summary>
        const int TimePrefix = 21;
        static readonly object DiagnosisLock = new object();
        static readonly object VersionLock = new object();

        /// <summary>Everything the app keeps on this computer.</summary>
        public static readonly string Data = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CloudAtlasOS");

        static readonly string AppRoot = Path.Combine(Data, "app");
        static readonly string DiagnosisFile = Path.Combine(Data, "diagnosis.txt");
        /// <summary>The relay list of the web app, as it reported it.</summary>
        static readonly string RelaysFile = Path.Combine(Data, "relays.json");

        /// <summary>
        /// What a search for updates ended with. None: nothing to install. Missing: the chosen release is not on
        /// GitHub. Failed: there is a version to take, but it could not be installed.
        /// </summary>
        public enum Result { None, Installed, Missing, Failed }

        [DataContract]
        sealed class Manifest
        {
            [DataMember(Name = "version")] public long Version;
            [DataMember(Name = "sha256")] public string Sha256;
            [DataMember(Name = "zip")] public string[] Zip;
            [DataMember(Name = "signature")] public string Signature;
        }

        [DataContract]
        sealed class Key
        {
            [DataMember(Name = "n")] public string N;
            [DataMember(Name = "e")] public string E;
            [DataMember(Name = "nostr")] public string Nostr;
        }

        /// <summary>
        /// The version numbers that are kept, each in a file of its own: "current" is shown, "confirmed" has
        /// reported that it runs, "broken" never did and is not installed again. 0 if there is none.
        /// </summary>
        static long Number(string name)
        {
            long version;
            string file = Path.Combine(AppRoot, name);
            return File.Exists(file) && long.TryParse(File.ReadAllText(file).Trim(), out version) ? version : 0;
        }

        /// <summary>Switches with one move, so a stop in between leaves the old number.</summary>
        static void SetNumber(string name, long value)
        {
            string file = Path.Combine(AppRoot, name);
            string next = file + ".tmp";
            File.WriteAllText(next, value.ToString());
            if (File.Exists(file)) File.Replace(next, file, null);
            else File.Move(next, file);
        }

        public static long CurrentVersion()
        {
            return Number("current");
        }

        /// <summary>The folder of the web app that is shown, or null as long as none has been downloaded.</summary>
        public static string Current()
        {
            long version = CurrentVersion();
            return version > 0 ? Path.Combine(AppRoot, version.ToString()) : null;
        }

        /// <summary>
        /// Installs a newer version if there is one. With `chosen`, Latest or PreRelease, it installs what that
        /// release holds, also an older version; there is no relay search then. Whatever goes wrong, the version
        /// that is here stays.
        /// </summary>
        public static async Task<Result> RefreshAsync(string chosen, Task<string> relaySearch, Action<int> progress)
        {
            string github = chosen ?? Latest;
            var texts = new List<string>();
            try
            {
                using (var client = new HttpClient { Timeout = CheckWait })
                {
                    using (var answer = await client.GetAsync(github + "?t=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                        .ConfigureAwait(false))
                    {
                        if (chosen != null && answer.StatusCode == HttpStatusCode.NotFound)
                        {
                            Note("no latest.json from " + github + ": HTTP 404");
                            return Result.Missing;
                        }
                        answer.EnsureSuccessStatusCode();
                        texts.Add(await answer.Content.ReadAsStringAsync().ConfigureAwait(false));
                    }
                }
            }
            catch (Exception e)
            {
                Note("no latest.json from " + github + ": " + Why(e));
                if (chosen != null) return Result.Failed;
            }
            if (relaySearch != null)
            {
                try
                {
                    texts.AddRange(Json<string[]>(await relaySearch.ConfigureAwait(false)));
                }
                catch (Exception e)
                {
                    Note("relay search failed: " + Why(e));
                }
            }

            long broken = Number("broken");
            var offers = new List<Manifest>();
            foreach (string text in texts)
            {
                try
                {
                    Manifest offer = Read(text);
                    // A version that did not start is only tried again when it is chosen.
                    if (chosen != null || offer.Version != broken) offers.Add(offer);
                }
                catch (Exception e)
                {
                    Note("latest.json not usable: " + e.GetType().Name + ": " + e.Message);
                }
            }
            // The highest version wins; every address that any of its files names is tried.
            Manifest best = offers.OrderByDescending(offer => offer.Version).FirstOrDefault();
            if (best == null) return chosen == null ? Result.None : Result.Failed;
            long stored = CurrentVersion();
            if (chosen == null ? best.Version <= stored : best.Version == stored)
            {
                Note("nothing to install (found " + best.Version + ", here " + stored + ")");
                return Result.None;
            }
            var addresses = offers.Where(offer => offer.Version == best.Version && offer.Sha256 == best.Sha256)
                .SelectMany(offer => offer.Zip).Distinct();
            string download = Path.Combine(AppRoot, "download.tmp");
            foreach (string address in addresses)
            {
                try
                {
                    Directory.CreateDirectory(AppRoot);
                    await DownloadAsync(address, best.Sha256, download, progress).ConfigureAwait(false);
                    Install(download, best.Version);
                    Note("installed version " + best.Version + " from " + address);
                    return Result.Installed;
                }
                catch (Exception e)
                {
                    // This address gave nothing usable; the next one may.
                    Note("update failed from " + address + ": " + Why(e));
                }
                finally
                {
                    if (File.Exists(download)) File.Delete(download);
                }
            }
            return Result.Failed;
        }

        /// <summary>An error with its causes: a failed request names the real one only further inside.</summary>
        static string Why(Exception e) =>
            e.GetType().Name + ": " + e.Message + (e.InnerException == null ? "" : " <- " + Why(e.InnerException));

        /// <summary>The page of this version says that it runs: the versions before it are not needed any more.</summary>
        public static void Confirm(long version)
        {
            lock (VersionLock)
            {
                if (version != CurrentVersion() || version == Number("confirmed")) return;
                try
                {
                    SetNumber("confirmed", version);
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                {
                    Note("version " + version + " not confirmed: " + e.Message);
                    return;
                }
                DeleteVersionsExcept(version, version);
                Note("version " + version + " runs");
            }
        }

        /// <summary>
        /// The page of this version has not said in time that it runs: the last one that did is shown again, and
        /// this one is not installed again. False if nothing changed.
        /// </summary>
        public static bool RollBack(long version)
        {
            lock (VersionLock)
            {
                long confirmed = Number("confirmed");
                if (confirmed == 0 || confirmed == version || version != CurrentVersion()) return false;
                try
                {
                    SetNumber("broken", version);
                    SetNumber("current", confirmed);
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                {
                    Note("cannot go back to version " + confirmed + ": " + e.Message);
                    return false;
                }
                DeleteVersionsExcept(confirmed, confirmed);
                Note("version " + version + " did not start, back to " + confirmed);
                return true;
            }
        }

        /// <summary>Keeps the addresses of the list that are plain wss:// addresses; they go into the relay search as they are.</summary>
        public static void SaveRelays(string relays)
        {
            try
            {
                var kept = Json<string[]>(relays).Where(address => Regex.IsMatch(address, "^wss://[^\\s\"\\\\<>]+\\z"));
                Directory.CreateDirectory(Data);
                File.WriteAllText(RelaysFile, "[" + string.Join(",", kept.Select(address => "\"" + address + "\"")) + "]");
            }
            catch (Exception e) when (e is SerializationException || e is IOException || e is UnauthorizedAccessException)
            {
                Note("relay list not stored: " + e.Message);
            }
        }

        /// <summary>What update.js gets: the key whose events count and the relay list of the web app.</summary>
        public static string SearchInput()
        {
            string saved = File.Exists(RelaysFile) ? File.ReadAllText(RelaysFile) : "[]";
            return "{\"key\":\"" + PublicKeys().Nostr + "\",\"saved\":" + saved + "}";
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
        public static string Report()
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
            long version = CurrentVersion();
            // The number of a version is the time it was packed, in seconds.
            text.AppendLine("Web app version here: " + version + (version > 0
                ? " (" + DateTimeOffset.FromUnixTimeSeconds(version).ToLocalTime().ToString(TimeFormat, CultureInfo.InvariantCulture) + ")"
                : ""));
            text.AppendLine("Program: " + Assembly.GetExecutingAssembly().Location);
            text.AppendLine("Web app folder: " + (Current() ?? "(none)") + " - " + CanRead(Current()));
            text.AppendLine("WebView2 data folder: " + Path.Combine(Data, "webview") + " - " + CanWrite(Path.Combine(Data, "webview")));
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

        static T Json<T>(string text)
        {
            return (T)new DataContractJsonSerializer(typeof(T)).ReadObject(new MemoryStream(Encoding.UTF8.GetBytes(text)));
        }

        /// <summary>The public keys are the embedded update-key.pub: {"n": ..., "e": ..., "nostr": ...}; n and e are base64url.</summary>
        static Key PublicKeys()
        {
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("update-key.pub"))
            {
                return (Key)new DataContractJsonSerializer(typeof(Key)).ReadObject(stream);
            }
        }

        /// <summary>latest.json as an offer, if it is complete and signed with the own key.</summary>
        static Manifest Read(string text)
        {
            Manifest manifest = Json<Manifest>(text);
            if (manifest.Sha256 == null || !Regex.IsMatch(manifest.Sha256, "^[0-9a-f]{64}\\z")) throw new InvalidDataException("Unexpected checksum");
            if (manifest.Zip == null || !manifest.Zip.All(address => address != null && Regex.IsMatch(address, "^https://\\S+\\z")))
            {
                throw new InvalidDataException("Unexpected ZIP address");
            }
            string message = manifest.Version + "\n" + manifest.Sha256 + "\n" + string.Join("\n", manifest.Zip);
            Key key = PublicKeys();
            using (RSA rsa = RSA.Create())
            {
                rsa.ImportParameters(new RSAParameters { Modulus = FromBase64Url(key.N), Exponent = FromBase64Url(key.E) });
                if (!rsa.VerifyData(Encoding.UTF8.GetBytes(message), Convert.FromBase64String(manifest.Signature),
                        HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
                {
                    throw new CryptographicException("Bad signature");
                }
            }
            return manifest;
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
                using (var stop = new CancellationTokenSource(DownloadWait))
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
            using (var stop = new CancellationTokenSource(DownloadWait))
            {
                return await input.ReadAsync(buffer, 0, buffer.Length, stop.Token).ConfigureAwait(false);
            }
        }

        /// <summary>
        /// Unpacks next to the old version and switches to it. The version that last reported that it runs stays
        /// until the new one does.
        /// </summary>
        static void Install(string archive, long version)
        {
            string folder = Path.Combine(AppRoot, version + ".tmp");
            DeleteTree(folder);
            try
            {
                Unpack(archive, folder);
                lock (VersionLock)
                {
                    string target = Path.Combine(AppRoot, version.ToString());
                    DeleteTree(target);
                    Directory.Move(folder, target);
                    SetNumber("current", version);
                    DeleteVersionsExcept(version, Number("confirmed"));
                }
            }
            finally
            {
                DeleteTree(folder);
            }
        }

        static void DeleteVersionsExcept(long first, long second)
        {
            foreach (string other in Directory.GetDirectories(AppRoot))
            {
                string name = Path.GetFileName(other);
                if (!Regex.IsMatch(name, "^\\d+$") || name == first.ToString() || name == second.ToString()) continue;
                try
                {
                    DeleteTree(other);
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                {
                    // A file is still in use; the next change of version removes the folder.
                    Note("old version " + name + " not removed: " + e.Message);
                }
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
