using System;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Reflection;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace CloudAtlasOS
{
    /// <summary>
    /// Brings the newest web app onto the device: reads latest.json, checks the signature, downloads the archive,
    /// checks its hash and unpacks it. The page is served from there. Runs without the page, so a broken page
    /// cannot hold an update back.
    /// </summary>
    static class Updater
    {
        /// <summary>Where the signed archives are published, tried in this order. Each ends with a slash.</summary>
        static readonly string[] Sources =
        {
            "https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/latest/download/",
        };

        static readonly TimeSpan Wait = TimeSpan.FromSeconds(5);

        /// <summary>Everything the app keeps on this computer.</summary>
        public static readonly string Data = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CloudAtlasOS");

        static readonly string AppRoot = Path.Combine(Data, "app");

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
                    if (manifest.Version <= stored) return false;
                    if (!Regex.IsMatch(manifest.FileName, "^app-[0-9a-f]{12}\\.zip$") || !Regex.IsMatch(manifest.Sha256, "^[0-9a-f]{64}$"))
                    {
                        throw new InvalidDataException("Unexpected manifest");
                    }
                    Verify(manifest.Version + "\n" + manifest.FileName + "\n" + manifest.Sha256, manifest.Signature);
                    Directory.CreateDirectory(AppRoot);
                    await DownloadAsync(source + manifest.FileName, manifest.Sha256, download, progress).ConfigureAwait(false);
                    Install(download, manifest.Version);
                    return true;
                }
                catch (Exception)
                {
                    // This source gave nothing usable; the next one may.
                }
                finally
                {
                    if (File.Exists(download)) File.Delete(download);
                }
            }
            return false;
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
