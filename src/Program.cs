using System.IO.Pipes;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace FastMD;

internal static class Program
{
    private static readonly string UserSid = WindowsIdentity.GetCurrent().User?.Value ?? Environment.UserName;
    public static readonly string MutexName = $"FastMD_SingleInstance_{UserSid}";
    public static readonly string PipeName = $"FastMD_IPC_{UserSid}";

    [STAThread]
    static void Main(string[] args)
    {
        // Support UTF-8 / GB18030 / GBK decoding for legacy Chinese markdown/text files
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);

        bool createdNew;
        using var mutex = new Mutex(true, MutexName, out createdNew);

        if (!createdNew)
        {
            if (TryForwardToPrimary(args))
            {
                return;
            }
        }

        ApplicationConfiguration.Initialize();

        var form = new MainForm(args);
        using var cts = new CancellationTokenSource();
        var pipeThread = new Thread(() => ListenForSecondaryInstances(form, cts.Token))
        {
            IsBackground = true,
            Name = "FastMD-IPC"
        };
        pipeThread.Start();

        try
        {
            Application.Run(form);
        }
        finally
        {
            cts.Cancel();
            try
            {
                using var wake = new NamedPipeClientStream(".", PipeName, PipeDirection.Out);
                wake.Connect(50);
            }
            catch { }
        }
    }

    private static bool TryForwardToPrimary(string[] args)
    {
        try
        {
            using var client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out);
            client.Connect(800);
            var payload = args.Length > 0
                ? args.Select(a =>
                {
                    try { return Path.GetFullPath(a); }
                    catch { return a; }
                }).ToArray()
                : Array.Empty<string>();
            var json = JsonSerializer.Serialize(payload);
            var bytes = Encoding.UTF8.GetBytes(json);
            client.Write(bytes, 0, bytes.Length);
            client.Flush();
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void ListenForSecondaryInstances(MainForm form, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var server = new NamedPipeServerStream(
                    PipeName,
                    PipeDirection.In,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous);

                server.WaitForConnection();
                if (ct.IsCancellationRequested) break;

                using var ms = new MemoryStream();
                server.CopyTo(ms);
                var json = Encoding.UTF8.GetString(ms.ToArray()).Trim();
                if (string.IsNullOrEmpty(json)) continue;

                var paths = JsonSerializer.Deserialize<string[]>(json) ?? Array.Empty<string>();
                if (!form.IsDisposed && form.IsHandleCreated)
                {
                    form.BeginInvoke(new Action(() => form.HandleExternalArgs(paths)));
                }
            }
            catch
            {
                if (ct.IsCancellationRequested) break;
                Thread.Sleep(100);
            }
        }
    }
}
