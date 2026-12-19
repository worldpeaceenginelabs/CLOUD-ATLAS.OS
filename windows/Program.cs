using System;
using System.IO.Pipes;
using System.Threading;
using System.Windows.Forms;

namespace CloudAtlasOS
{
    static class Program
    {
        internal const string PipeName = "CloudAtlasOS";

        [STAThread]
        static void Main()
        {
            bool first;
            using (var mutex = new Mutex(true, @"Local\CloudAtlasOS", out first))
            {
                if (!first)
                {
                    BringForward();
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }

        /// <summary>One window runs the app: a second start brings that one forward and ends.</summary>
        static void BringForward()
        {
            try
            {
                using (var client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out))
                {
                    client.Connect(3000);
                }
            }
            catch (TimeoutException)
            {
                // The first window is still starting and does not listen yet; the person starts it again.
            }
        }
    }
}
