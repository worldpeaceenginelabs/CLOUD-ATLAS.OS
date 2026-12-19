using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace CloudAtlasOS
{
    static class Program
    {
        const string Scheme = "cloudatlasos";
        internal const string PipeName = "CloudAtlasOS";

        /// <summary>The path of a post: /&lt;domain&gt;/&lt;author&gt;/&lt;dTag&gt;, the one form the page reads.</summary>
        static readonly Regex Post = new Regex("^[a-z0-9-]{1,32}/[0-9a-f]{64}/[A-Za-z0-9_-]{1,128}$");

        /// <summary>The path of a cloudatlasos:// link or of a path handed over, or "" if it is not of the expected form.</summary>
        internal static string LinkPath(string input)
        {
            string rest = Regex.Replace(input.Trim(), "^" + Scheme + "://", "", RegexOptions.IgnoreCase);
            rest = rest.Split('?', '#')[0].Trim('/');
            return Post.IsMatch(rest) ? "/" + rest : "";
        }

        [STAThread]
        static void Main(string[] args)
        {
            string path = args.Length > 0 ? LinkPath(args[0]) : "";
            bool first;
            using (var mutex = new Mutex(true, @"Local\CloudAtlasOS", out first))
            {
                if (!first)
                {
                    Hand(path);
                    return;
                }
                Register();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm(path));
            }
        }

        /// <summary>One window runs the app: a second start gives its link to that one and ends.</summary>
        static void Hand(string path)
        {
            try
            {
                using (var client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out))
                {
                    client.Connect(3000);
                    byte[] bytes = Encoding.UTF8.GetBytes(path);
                    client.Write(bytes, 0, bytes.Length);
                }
            }
            catch (TimeoutException)
            {
                // The first window is still starting and does not listen yet; the person taps again.
            }
        }

        /// <summary>cloudatlasos:// for this user, without administrator rights. Written at every start, so a moved exe still works.</summary>
        static void Register()
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + Scheme))
            {
                key.SetValue("", "URL:Cloud Atlas OS");
                key.SetValue("URL Protocol", "");
                using (RegistryKey command = key.CreateSubKey(@"shell\open\command"))
                {
                    command.SetValue("", "\"" + Application.ExecutablePath + "\" \"%1\"");
                }
            }
        }
    }
}
