using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace FastMD;

public sealed class MainForm : Form
{
    private readonly WebView2 _webView;
    private readonly string[] _startupArgs;
    private readonly string _appDataDir;
    private readonly string _statePath;
    private readonly string _webViewDataDir;
    private readonly string _wwwRootDir;

    private readonly object _watcherLock = new();
    private readonly Dictionary<string, FileSystemWatcher> _watchers = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, DateTime> _selfSaveSuppress = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, DateTime> _changeDebounce = new(StringComparer.OrdinalIgnoreCase);
    private System.Windows.Forms.Timer? _debounceTimer;

    private bool _webReady;
    private bool _isFullscreen;
    private FormWindowState _prevWindowState;
    private FormBorderStyle _prevBorderStyle;
    private Rectangle _prevBounds;

    private static readonly HashSet<string> SupportedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".md", ".markdown", ".mdown", ".mkd", ".mdx", ".txt", ".log", ".json", ".yaml", ".yml", ".toml"
    };

    private static readonly HashSet<string> MdExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".md", ".markdown", ".mdown", ".mkd", ".mdx", ".txt"
    };

    private static readonly HashSet<string> SkipDirs = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git", ".svn", ".hg", "node_modules", ".venv", "venv", "__pycache__",
        "bin", "obj", ".vs", ".idea", "$RECYCLE.BIN", "System Volume Information", "dist", "build"
    };

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("shell32.dll")]
    private static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

    private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;

    public MainForm(string[] startupArgs)
    {
        _startupArgs = startupArgs;
        _appDataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "FastMD");
        _statePath = Path.Combine(_appDataDir, "state.json");
        _webViewDataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FastMD", "WebView2");
        _wwwRootDir = Path.Combine(AppContext.BaseDirectory, "wwwroot");

        Directory.CreateDirectory(_appDataDir);
        Directory.CreateDirectory(_webViewDataDir);

        Text = "FastMD";
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1280, 820);
        MinimumSize = new Size(640, 420);
        BackColor = Color.FromArgb(248, 247, 244);

        try
        {
            var iconPath = Path.Combine(AppContext.BaseDirectory, "FastMD.ico");
            if (File.Exists(iconPath))
            {
                Icon = new Icon(iconPath);
            }
        }
        catch { }

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(248, 247, 244)
        };
        Controls.Add(_webView);

        // Pre-apply saved dark theme to avoid white flash on startup
        try
        {
            if (File.Exists(_statePath))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(_statePath));
                if (doc.RootElement.TryGetProperty("theme", out var th))
                {
                    var t = th.GetString() ?? "";
                    if (t is "dark" or "obsidian")
                    {
                        var bg = t == "obsidian" ? Color.FromArgb(10, 10, 12) : Color.FromArgb(22, 24, 29);
                        BackColor = bg;
                        _webView.DefaultBackgroundColor = bg;
                        ApplyDwmDarkMode(true);
                    }
                }
            }
        }
        catch { }

        _debounceTimer = new System.Windows.Forms.Timer { Interval = 250 };
        _debounceTimer.Tick += (_, _) => FlushDebouncedFileChanges();
        _debounceTimer.Start();

        Load += async (_, _) => await InitializeWebViewAsync();
        FormClosing += (_, _) => CleanupWatchers();
    }

    private void ApplyDwmDarkMode(bool isDark)
    {
        try
        {
            if (!IsHandleCreated) return;
            int val = isDark ? 1 : 0;
            DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref val, sizeof(int));
        }
        catch { }
    }

    private void DiagLog(string msg) { /* disabled in release build */ }

    private async Task InitializeWebViewAsync()
    {
        try
        {
            DiagLog($"Init start; args=[{string.Join(", ", _startupArgs)}]; wwwRoot={_wwwRootDir}");
            var env = await CoreWebView2Environment.CreateAsync(null, _webViewDataDir);
            await _webView.EnsureCoreWebView2Async(env);
            DiagLog("WebView2 ensured");

            var core = _webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.AreBrowserAcceleratorKeysEnabled = true;
            core.Settings.IsSwipeNavigationEnabled = false;

            core.SetVirtualHostNameToFolderMapping(
                "fastmd.local",
                _wwwRootDir,
                CoreWebView2HostResourceAccessKind.Allow);

            // Stream local image/media files cleanly with proper MIME types and zero CORS issues
            core.AddWebResourceRequestedFilter("https://localfile.fastmd/*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += OnLocalFileResourceRequested;

            core.WebMessageReceived += OnWebMessageReceived;
            core.NewWindowRequested += OnNewWindowRequested;
            core.NavigationStarting += OnNavigationStarting;
            core.NavigationCompleted += (_, ne) => DiagLog($"NavigationCompleted ok={ne.IsSuccess} status={ne.WebErrorStatus}");

            await core.AddScriptToExecuteOnDocumentCreatedAsync(@"
                window.addEventListener('error', e => window.chrome?.webview?.postMessage({ action: 'jsError', msg: String(e.message) + ' @ ' + e.filename + ':' + e.lineno }));
                window.addEventListener('unhandledrejection', e => window.chrome?.webview?.postMessage({ action: 'jsError', msg: 'PROMISE: ' + String(e.reason) }));
            ");

            core.Navigate("https://fastmd.local/index.html");
        }
        catch (Exception ex)
        {
            DiagLog($"Init ERROR: {ex}");
            MessageBox.Show(
                $"无法初始化 WebView2 运行时：{ex.Message}\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime。",
                "FastMD 启动失败",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }

    private void OnLocalFileResourceRequested(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        try
        {
            var uri = new Uri(e.Request.Uri);
            var query = uri.Query;
            var p = ExtractQueryParam(query, "p");
            if (string.IsNullOrEmpty(p))
            {
                e.Response = _webView.CoreWebView2.Environment.CreateWebResourceResponse(null, 400, "Bad Request", "");
                return;
            }

            var filePath = DecodeBase64Url(p);
            if (!File.Exists(filePath))
            {
                e.Response = _webView.CoreWebView2.Environment.CreateWebResourceResponse(null, 404, "Not Found", "");
                return;
            }

            var ext = Path.GetExtension(filePath).ToLowerInvariant();
            var contentType = ext switch
            {
                ".png" => "image/png",
                ".jpg" or ".jpeg" => "image/jpeg",
                ".gif" => "image/gif",
                ".webp" => "image/webp",
                ".svg" => "image/svg+xml",
                ".bmp" => "image/bmp",
                ".ico" => "image/x-icon",
                ".avif" => "image/avif",
                ".mp4" => "video/mp4",
                ".webm" => "video/webm",
                ".mp3" => "audio/mpeg",
                ".wav" => "audio/wav",
                ".pdf" => "application/pdf",
                _ => "application/octet-stream"
            };

            var bytes = File.ReadAllBytes(filePath);
            var stream = new MemoryStream(bytes);
            e.Response = _webView.CoreWebView2.Environment.CreateWebResourceResponse(
                stream,
                200,
                "OK",
                $"Content-Type: {contentType}\r\nCache-Control: no-cache");
        }
        catch
        {
            try
            {
                e.Response = _webView.CoreWebView2.Environment.CreateWebResourceResponse(null, 500, "Error", "");
            }
            catch { }
        }
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        OpenExternalUrl(e.Uri);
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (e.Uri.StartsWith("https://fastmd.local/", StringComparison.OrdinalIgnoreCase) ||
            e.Uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
        {
            return;
        }
        e.Cancel = true;
        OpenExternalUrl(e.Uri);
    }

    private static void OpenExternalUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) return;
        if (url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            url.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }
    }

    public void HandleExternalArgs(string[] args)
    {
        if (WindowState == FormWindowState.Minimized)
            WindowState = FormWindowState.Normal;
        Activate();
        TopMost = true;
        TopMost = false;

        if (!_webReady || args.Length == 0) return;
        var resolved = ResolveArgPaths(args);
        if (resolved.Count > 0)
        {
            Send(new { type = "openPaths", paths = resolved });
        }
    }

    private static List<string> ResolveArgPaths(string[] args)
    {
        var list = new List<string>();
        foreach (var raw in args)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;
            try
            {
                var full = Path.GetFullPath(raw.Trim('"'));
                if (File.Exists(full) || Directory.Exists(full))
                    list.Add(full);
            }
            catch { }
        }
        return list;
    }

    private void Send(object payload)
    {
        if (IsDisposed || !IsHandleCreated) return;
        var json = JsonSerializer.Serialize(payload, new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase
        });
        if (InvokeRequired)
        {
            try
            {
                BeginInvoke(new Action(() =>
                {
                    try
                    {
                        if (!_webView.IsDisposed && _webView.CoreWebView2 != null)
                            _webView.CoreWebView2.PostWebMessageAsJson(json);
                    }
                    catch { }
                }));
            }
            catch { }
        }
        else
        {
            try
            {
                if (!_webView.IsDisposed && _webView.CoreWebView2 != null)
                    _webView.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch { }
        }
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            var action = root.TryGetProperty("action", out var a) ? a.GetString() : null;
            var reqId = root.TryGetProperty("reqId", out var r) ? r.GetString() : null;
            DiagLog($"MSG action={action} reqId={reqId}");

            switch (action)
            {
                case "jsError":
                    DiagLog("JS_ERROR: " + (root.TryGetProperty("msg", out var jm) ? jm.GetString() : ""));
                    break;

                case "ready":
                    DiagLog("IPC ready received");
                    _webReady = true;
                    HandleReady();
                    break;

                case "dropFiles":
                    HandleDropFiles(e);
                    break;

                case "openFileDialog":
                    HandleOpenFileDialog();
                    break;

                case "openFolderDialog":
                    HandleOpenFolderDialog();
                    break;

                case "readFile":
                    HandleReadFile(root, reqId);
                    break;

                case "saveFile":
                    HandleSaveFile(root, reqId);
                    break;

                case "saveAsDialog":
                    HandleSaveAsDialog(root, reqId);
                    break;

                case "createFile":
                    HandleCreateFile(root, reqId);
                    break;

                case "listFolder":
                    HandleListFolder(root, reqId);
                    break;

                case "searchFolder":
                    HandleSearchFolder(root, reqId);
                    break;

                case "resolveLink":
                    HandleResolveLink(root, reqId);
                    break;

                case "watchFiles":
                    HandleWatchFiles(root);
                    break;

                case "saveState":
                    HandleSaveState(root);
                    break;

                case "setWindowTheme":
                    HandleSetWindowTheme(root);
                    break;

                case "setTitle":
                    if (root.TryGetProperty("title", out var t))
                        Text = t.GetString() ?? "FastMD";
                    break;

                case "toggleFullscreen":
                    ToggleFullscreen();
                    break;

                case "exportHtml":
                    HandleExportHtml(root, reqId);
                    break;

                case "exportPdf":
                    _ = HandleExportPdfAsync(root, reqId);
                    break;

                case "print":
                    _webView.CoreWebView2?.ShowPrintUI();
                    break;

                case "revealInExplorer":
                    if (root.TryGetProperty("path", out var rp))
                    {
                        var path = rp.GetString();
                        if (!string.IsNullOrEmpty(path) && (File.Exists(path) || Directory.Exists(path)))
                        {
                            Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{path}\"") { UseShellExecute = true });
                        }
                    }
                    break;

                case "openExternal":
                    if (root.TryGetProperty("url", out var up))
                        OpenExternalUrl(up.GetString() ?? "");
                    break;

                case "registerAssoc":
                    HandleRegisterAssoc(reqId);
                    break;
            }
        }
        catch (Exception ex)
        {
            DiagLog($"MSG ERROR: {ex}");
            Send(new { type = "toast", message = $"操作失败：{ex.Message}", kind = "error" });
        }
    }

    private void HandleReady()
    {
        JsonElement? state = null;
        try
        {
            if (File.Exists(_statePath))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(_statePath));
                state = doc.RootElement.Clone();
            }
        }
        catch { }

        var initialPaths = ResolveArgPaths(_startupArgs);
        DiagLog($"HandleReady sending init with {initialPaths.Count} paths");
        Send(new
        {
            type = "init",
            state,
            paths = initialPaths,
            exePath = Environment.ProcessPath ?? Application.ExecutablePath
        });
    }

    private void HandleDropFiles(CoreWebView2WebMessageReceivedEventArgs e)
    {
        var paths = new List<string>();
        try
        {
            foreach (var obj in e.AdditionalObjects)
            {
                if (obj is CoreWebView2File file && !string.IsNullOrEmpty(file.Path))
                {
                    paths.Add(file.Path);
                }
            }
        }
        catch { }

        if (paths.Count > 0)
        {
            Send(new { type = "openPaths", paths });
        }
    }

    private void HandleOpenFileDialog()
    {
        using var dlg = new OpenFileDialog
        {
            Title = "打开 Markdown 文件",
            Filter = "Markdown / 文本 (*.md;*.markdown;*.mdown;*.mkd;*.mdx;*.txt)|*.md;*.markdown;*.mdown;*.mkd;*.mdx;*.txt|所有文件 (*.*)|*.*",
            Multiselect = true
        };
        if (dlg.ShowDialog(this) == DialogResult.OK && dlg.FileNames.Length > 0)
        {
            Send(new { type = "openPaths", paths = dlg.FileNames });
        }
    }

    private void HandleOpenFolderDialog()
    {
        using var dlg = new FolderBrowserDialog
        {
            Description = "选择要浏览的 Markdown 文件夹",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = false
        };
        if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
        {
            Send(new { type = "openPaths", paths = new[] { dlg.SelectedPath } });
        }
    }

    private void HandleReadFile(JsonElement root, string? reqId)
    {
        var path = root.GetProperty("path").GetString() ?? "";
        if (!File.Exists(path))
        {
            Send(new { type = "response", reqId, ok = false, error = "文件不存在" });
            return;
        }

        Task.Run(() =>
        {
            try
            {
                var info = new FileInfo(path);
                var bytes = File.ReadAllBytes(path);
                var (content, encodingName, hasBom) = DecodeTextSmart(bytes);
                var eol = content.Contains("\r\n") ? "\r\n" : "\n";
                Send(new
                {
                    type = "response",
                    reqId,
                    ok = true,
                    path = info.FullName,
                    name = info.Name,
                    dir = info.DirectoryName ?? "",
                    content,
                    encoding = encodingName,
                    hasBom,
                    eol,
                    size = info.Length,
                    mtime = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds()
                });
            }
            catch (Exception ex)
            {
                Send(new { type = "response", reqId, ok = false, error = ex.Message });
            }
        });
    }

    private static (string text, string encoding, bool hasBom) DecodeTextSmart(byte[] bytes)
    {
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            return (Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3), "UTF-8 BOM", true);
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
            return (Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2), "UTF-16 LE", true);
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
            return (Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2), "UTF-16 BE", true);

        try
        {
            var strictUtf8 = new UTF8Encoding(false, true);
            return (strictUtf8.GetString(bytes), "UTF-8", false);
        }
        catch
        {
            // Fallback to GB18030 for legacy Chinese documents
            var gb = Encoding.GetEncoding("GB18030");
            return (gb.GetString(bytes), "GB18030", false);
        }
    }

    private void HandleSaveFile(JsonElement root, string? reqId)
    {
        var path = root.GetProperty("path").GetString() ?? "";
        var content = root.GetProperty("content").GetString() ?? "";
        var eol = root.TryGetProperty("eol", out var eolProp) ? eolProp.GetString() : null;
        var hasBom = root.TryGetProperty("hasBom", out var bomProp) && bomProp.GetBoolean();

        try
        {
            if (eol == "\r\n")
            {
                content = content.Replace("\r\n", "\n").Replace("\n", "\r\n");
            }

            _selfSaveSuppress[path] = DateTime.UtcNow.AddSeconds(2);
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            var enc = new UTF8Encoding(hasBom);
            File.WriteAllText(path, content, enc);

            var info = new FileInfo(path);
            Send(new
            {
                type = "response",
                reqId,
                ok = true,
                path = info.FullName,
                size = info.Length,
                mtime = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds()
            });
        }
        catch (Exception ex)
        {
            DiagLog($"HandleReadFile error: {ex}");
            Send(new { type = "response", reqId, ok = false, error = ex.Message });
        }
    }

    private void HandleSaveAsDialog(JsonElement root, string? reqId)
    {
        var suggested = root.TryGetProperty("suggestedName", out var s) ? s.GetString() : "untitled.md";
        var content = root.TryGetProperty("content", out var c) ? c.GetString() ?? "" : "";
        var defaultDir = root.TryGetProperty("defaultDir", out var d) ? d.GetString() : null;

        using var dlg = new SaveFileDialog
        {
            Title = "另存为",
            FileName = suggested,
            Filter = "Markdown 文件 (*.md)|*.md|文本文件 (*.txt)|*.txt|所有文件 (*.*)|*.*",
            DefaultExt = "md"
        };
        if (!string.IsNullOrEmpty(defaultDir) && Directory.Exists(defaultDir))
            dlg.InitialDirectory = defaultDir;

        if (dlg.ShowDialog(this) != DialogResult.OK)
        {
            Send(new { type = "response", reqId, ok = false, canceled = true });
            return;
        }

        try
        {
            _selfSaveSuppress[dlg.FileName] = DateTime.UtcNow.AddSeconds(2);
            File.WriteAllText(dlg.FileName, content, new UTF8Encoding(false));
            var info = new FileInfo(dlg.FileName);
            Send(new
            {
                type = "response",
                reqId,
                ok = true,
                path = info.FullName,
                name = info.Name,
                dir = info.DirectoryName ?? "",
                size = info.Length
            });
        }
        catch (Exception ex)
        {
            DiagLog($"HandleReadFile error: {ex}");
            Send(new { type = "response", reqId, ok = false, error = ex.Message });
        }
    }

    private void HandleCreateFile(JsonElement root, string? reqId)
    {
        var dir = root.GetProperty("dir").GetString() ?? "";
        var name = root.GetProperty("name").GetString() ?? "";
        name = name.Trim();
        if (string.IsNullOrEmpty(dir) || string.IsNullOrEmpty(name))
        {
            Send(new { type = "response", reqId, ok = false, error = "目录或文件名为空" });
            return;
        }
        if (!Path.HasExtension(name)) name += ".md";
        var full = Path.Combine(dir, name);
        if (File.Exists(full))
        {
            Send(new { type = "response", reqId, ok = false, error = "文件已存在" });
            return;
        }
        try
        {
            var title = Path.GetFileNameWithoutExtension(name);
            File.WriteAllText(full, $"# {title}\n\n", new UTF8Encoding(false));
            Send(new { type = "response", reqId, ok = true, path = full });
        }
        catch (Exception ex)
        {
            DiagLog($"HandleReadFile error: {ex}");
            Send(new { type = "response", reqId, ok = false, error = ex.Message });
        }
    }

    private void HandleListFolder(JsonElement root, string? reqId)
    {
        var path = root.GetProperty("path").GetString() ?? "";
        Task.Run(() =>
        {
            try
            {
                if (!Directory.Exists(path))
                {
                    Send(new { type = "response", reqId, ok = false, error = "目录不存在" });
                    return;
                }
                int count = 0;
                var nodes = BuildTree(path, 0, 5, ref count, 2000);
                Send(new
                {
                    type = "response",
                    reqId,
                    ok = true,
                    rootPath = Path.GetFullPath(path),
                    name = Path.GetFileName(path.TrimEnd(Path.DirectorySeparatorChar)) is { Length: > 0 } n ? n : path,
                    items = nodes,
                    truncated = count >= 2000
                });
            }
            catch (Exception ex)
            {
                Send(new { type = "response", reqId, ok = false, error = ex.Message });
            }
        });
    }

    private static List<object> BuildTree(string dir, int depth, int maxDepth, ref int count, int maxItems)
    {
        var result = new List<object>();
        if (depth > maxDepth || count >= maxItems) return result;

        try
        {
            var dirs = Directory.GetDirectories(dir)
                .Where(d => !SkipDirs.Contains(Path.GetFileName(d)))
                .OrderBy(d => Path.GetFileName(d), StringComparer.OrdinalIgnoreCase);

            foreach (var d in dirs)
            {
                if (count >= maxItems) break;
                var name = Path.GetFileName(d);
                if (name.StartsWith(".")) continue;
                count++;
                var children = BuildTree(d, depth + 1, maxDepth, ref count, maxItems);
                if (children.Count > 0 || depth == 0)
                {
                    result.Add(new { type = "dir", name, path = d, children });
                }
            }

            var files = Directory.GetFiles(dir)
                .Where(f => SupportedExtensions.Contains(Path.GetExtension(f)))
                .OrderBy(f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase);

            foreach (var f in files)
            {
                if (count >= maxItems) break;
                count++;
                var fi = new FileInfo(f);
                result.Add(new
                {
                    type = "file",
                    name = fi.Name,
                    path = fi.FullName,
                    ext = fi.Extension.ToLowerInvariant(),
                    size = fi.Length
                });
            }
        }
        catch { }

        return result;
    }

    private void HandleSearchFolder(JsonElement root, string? reqId)
    {
        var rootPath = root.GetProperty("rootPath").GetString() ?? "";
        var query = root.GetProperty("query").GetString() ?? "";
        var caseSensitive = root.TryGetProperty("caseSensitive", out var cs) && cs.GetBoolean();

        Task.Run(() =>
        {
            try
            {
                if (string.IsNullOrWhiteSpace(rootPath) || !Directory.Exists(rootPath) || string.IsNullOrWhiteSpace(query))
                {
                    Send(new { type = "response", reqId, ok = true, results = Array.Empty<object>() });
                    return;
                }

                var comparison = caseSensitive ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
                var results = new ConcurrentBag<(string path, string rel, string name, int total, List<object> matches)>();
                var files = EnumerateDocFiles(rootPath, 1500).ToList();

                Parallel.ForEach(files, new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount }, file =>
                {
                    try
                    {
                        var fi = new FileInfo(file);
                        if (fi.Length > 5 * 1024 * 1024) return;
                        var (text, _, _) = DecodeTextSmart(File.ReadAllBytes(file));
                        var lines = text.Split('\n');
                        var matches = new List<object>();
                        int total = 0;

                        for (int i = 0; i < lines.Length; i++)
                        {
                            var line = lines[i].TrimEnd('\r');
                            int idx = line.IndexOf(query, comparison);
                            if (idx >= 0)
                            {
                                total++;
                                if (matches.Count < 6)
                                {
                                    int start = Math.Max(0, idx - 28);
                                    int len = Math.Min(line.Length - start, query.Length + 70);
                                    var snippet = (start > 0 ? "…" : "") + line.Substring(start, len) + (start + len < line.Length ? "…" : "");
                                    matches.Add(new { line = i + 1, snippet });
                                }
                            }
                        }

                        bool nameHit = fi.Name.Contains(query, comparison);
                        if (total > 0 || nameHit)
                        {
                            var rel = Path.GetRelativePath(rootPath, fi.FullName);
                            results.Add((fi.FullName, rel, fi.Name, total + (nameHit ? 10 : 0), matches));
                        }
                    }
                    catch { }
                });

                var sorted = results
                    .OrderByDescending(x => x.total)
                    .ThenBy(x => x.rel, StringComparer.OrdinalIgnoreCase)
                    .Take(80)
                    .Select(x => new { path = x.path, rel = x.rel, name = x.name, count = x.matches.Count, matches = x.matches })
                    .ToList();

                Send(new { type = "response", reqId, ok = true, results = sorted });
            }
            catch (Exception ex)
            {
                Send(new { type = "response", reqId, ok = false, error = ex.Message });
            }
        });
    }

    private static IEnumerable<string> EnumerateDocFiles(string rootPath, int maxCount)
    {
        var stack = new Stack<string>();
        stack.Push(rootPath);
        int yielded = 0;
        while (stack.Count > 0 && yielded < maxCount)
        {
            var cur = stack.Pop();
            IEnumerable<string> subDirs;
            try { subDirs = Directory.GetDirectories(cur); } catch { continue; }
            foreach (var d in subDirs)
            {
                var name = Path.GetFileName(d);
                if (!SkipDirs.Contains(name) && !name.StartsWith("."))
                    stack.Push(d);
            }
            IEnumerable<string> files;
            try { files = Directory.GetFiles(cur); } catch { continue; }
            foreach (var f in files)
            {
                if (MdExtensions.Contains(Path.GetExtension(f)))
                {
                    yield return f;
                    yielded++;
                    if (yielded >= maxCount) yield break;
                }
            }
        }
    }

    private void HandleResolveLink(JsonElement root, string? reqId)
    {
        var basePath = root.TryGetProperty("basePath", out var bp) ? bp.GetString() ?? "" : "";
        var rootPath = root.TryGetProperty("rootPath", out var rp) ? rp.GetString() ?? "" : "";
        var target = root.GetProperty("target").GetString() ?? "";

        Task.Run(() =>
        {
            try
            {
                target = Uri.UnescapeDataString(target).Trim();
                // strip fragment
                string fragment = "";
                var hashIdx = target.IndexOf('#');
                if (hashIdx >= 0)
                {
                    fragment = target.Substring(hashIdx + 1);
                    target = target.Substring(0, hashIdx);
                }

                if (string.IsNullOrEmpty(target))
                {
                    Send(new { type = "response", reqId, ok = true, path = basePath, fragment });
                    return;
                }

                var baseDir = !string.IsNullOrEmpty(basePath) ? Path.GetDirectoryName(basePath) ?? "" : rootPath;
                var candidates = new List<string>();
                if (Path.IsPathRooted(target))
                {
                    candidates.Add(target);
                }
                else
                {
                    if (!string.IsNullOrEmpty(baseDir))
                    {
                        candidates.Add(Path.Combine(baseDir, target));
                        if (!Path.HasExtension(target)) candidates.Add(Path.Combine(baseDir, target + ".md"));
                    }
                    if (!string.IsNullOrEmpty(rootPath) && !string.Equals(rootPath, baseDir, StringComparison.OrdinalIgnoreCase))
                    {
                        candidates.Add(Path.Combine(rootPath, target));
                        if (!Path.HasExtension(target)) candidates.Add(Path.Combine(rootPath, target + ".md"));
                    }
                }

                foreach (var c in candidates)
                {
                    try
                    {
                        var full = Path.GetFullPath(c);
                        if (File.Exists(full))
                        {
                            Send(new { type = "response", reqId, ok = true, path = full, fragment });
                            return;
                        }
                    }
                    catch { }
                }

                // Fallback: search by filename inside rootPath or baseDir
                var searchRoot = !string.IsNullOrEmpty(rootPath) && Directory.Exists(rootPath) ? rootPath : baseDir;
                if (!string.IsNullOrEmpty(searchRoot) && Directory.Exists(searchRoot))
                {
                    var wantBase = Path.GetFileNameWithoutExtension(target);
                    foreach (var f in EnumerateDocFiles(searchRoot, 1500))
                    {
                        if (string.Equals(Path.GetFileNameWithoutExtension(f), wantBase, StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(Path.GetFileName(f), target, StringComparison.OrdinalIgnoreCase))
                        {
                            Send(new { type = "response", reqId, ok = true, path = f, fragment });
                            return;
                        }
                    }
                }

                Send(new { type = "response", reqId, ok = false, error = $"找不到目标文件：{target}" });
            }
            catch (Exception ex)
            {
                Send(new { type = "response", reqId, ok = false, error = ex.Message });
            }
        });
    }

    private void HandleWatchFiles(JsonElement root)
    {
        var dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (root.TryGetProperty("paths", out var arr) && arr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in arr.EnumerateArray())
            {
                var p = item.GetString();
                if (!string.IsNullOrEmpty(p) && File.Exists(p))
                {
                    var dir = Path.GetDirectoryName(p);
                    if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir)) dirs.Add(dir);
                }
            }
        }

        lock (_watcherLock)
        {
            var toRemove = _watchers.Keys.Where(k => !dirs.Contains(k)).ToList();
            foreach (var k in toRemove)
            {
                try { _watchers[k].Dispose(); } catch { }
                _watchers.Remove(k);
            }

            foreach (var dir in dirs)
            {
                if (_watchers.ContainsKey(dir)) continue;
                try
                {
                    var w = new FileSystemWatcher(dir)
                    {
                        NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName,
                        EnableRaisingEvents = true
                    };
                    w.Changed += OnWatchedFileChanged;
                    w.Renamed += OnWatchedFileChanged;
                    _watchers[dir] = w;
                }
                catch { }
            }
        }
    }

    private void OnWatchedFileChanged(object sender, FileSystemEventArgs e)
    {
        if (string.IsNullOrEmpty(e.FullPath)) return;
        var fp = e.FullPath;
        if (_selfSaveSuppress.TryGetValue(fp, out var until) && DateTime.UtcNow < until)
            return;
        _changeDebounce[fp] = DateTime.UtcNow.AddMilliseconds(300);
    }

    private void FlushDebouncedFileChanges()
    {
        var now = DateTime.UtcNow;
        foreach (var kv in _changeDebounce.ToArray())
        {
            if (now >= kv.Value && _changeDebounce.TryRemove(kv.Key, out _))
            {
                Send(new { type = "fileChanged", path = kv.Key });
            }
        }
    }

    private void CleanupWatchers()
    {
        _debounceTimer?.Stop();
        _debounceTimer?.Dispose();
        lock (_watcherLock)
        {
            foreach (var w in _watchers.Values)
            {
                try { w.Dispose(); } catch { }
            }
            _watchers.Clear();
        }
    }

    private void HandleSaveState(JsonElement root)
    {
        try
        {
            if (root.TryGetProperty("state", out var st))
            {
                Directory.CreateDirectory(_appDataDir);
                File.WriteAllText(_statePath, st.GetRawText(), new UTF8Encoding(false));
            }
        }
        catch { }
    }

    private void HandleSetWindowTheme(JsonElement root)
    {
        var isDark = root.TryGetProperty("isDark", out var d) && d.GetBoolean();
        var bgHex = root.TryGetProperty("bg", out var b) ? b.GetString() : null;
        ApplyDwmDarkMode(isDark);
        if (!string.IsNullOrEmpty(bgHex))
        {
            try
            {
                var c = ColorTranslator.FromHtml(bgHex);
                BackColor = c;
                _webView.DefaultBackgroundColor = c;
            }
            catch { }
        }
    }

    private void ToggleFullscreen()
    {
        if (!_isFullscreen)
        {
            _prevWindowState = WindowState;
            _prevBorderStyle = FormBorderStyle;
            _prevBounds = Bounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
            _isFullscreen = true;
        }
        else
        {
            FormBorderStyle = _prevBorderStyle;
            WindowState = _prevWindowState;
            if (_prevWindowState == FormWindowState.Normal) Bounds = _prevBounds;
            _isFullscreen = false;
        }
        Send(new { type = "fullscreenChanged", isFullscreen = _isFullscreen });
    }

    private void HandleExportHtml(JsonElement root, string? reqId)
    {
        var suggested = root.TryGetProperty("suggestedName", out var s) ? s.GetString() : "document.html";
        var html = root.TryGetProperty("html", out var h) ? h.GetString() ?? "" : "";
        using var dlg = new SaveFileDialog
        {
            Title = "导出为独立 HTML",
            FileName = suggested,
            Filter = "HTML 文件 (*.html)|*.html",
            DefaultExt = "html"
        };
        if (dlg.ShowDialog(this) != DialogResult.OK)
        {
            Send(new { type = "response", reqId, ok = false, canceled = true });
            return;
        }
        try
        {
            File.WriteAllText(dlg.FileName, html, new UTF8Encoding(false));
            Send(new { type = "response", reqId, ok = true, path = dlg.FileName });
        }
        catch (Exception ex)
        {
            DiagLog($"HandleReadFile error: {ex}");
            Send(new { type = "response", reqId, ok = false, error = ex.Message });
        }
    }

    private async Task HandleExportPdfAsync(JsonElement root, string? reqId)
    {
        var suggested = root.TryGetProperty("suggestedName", out var s) ? s.GetString() : "document.pdf";
        using var dlg = new SaveFileDialog
        {
            Title = "导出为 PDF",
            FileName = suggested,
            Filter = "PDF 文件 (*.pdf)|*.pdf",
            DefaultExt = "pdf"
        };
        if (dlg.ShowDialog(this) != DialogResult.OK)
        {
            Send(new { type = "response", reqId, ok = false, canceled = true });
            return;
        }
        try
        {
            var settings = _webView.CoreWebView2.Environment.CreatePrintSettings();
            settings.ShouldPrintBackgrounds = true;
            settings.ShouldPrintHeaderAndFooter = false;
            var ok = await _webView.CoreWebView2.PrintToPdfAsync(dlg.FileName, settings);
            Send(new { type = "response", reqId, ok, path = dlg.FileName });
        }
        catch (Exception ex)
        {
            DiagLog($"HandleReadFile error: {ex}");
            Send(new { type = "response", reqId, ok = false, error = ex.Message });
        }
    }

    private void HandleRegisterAssoc(string? reqId)
    {
        try
        {
            var exePath = Environment.ProcessPath ?? Application.ExecutablePath;
            const string progId = "FastMD.MarkdownFile";

            using (var key = Registry.CurrentUser.CreateSubKey($@"Software\Classes\{progId}"))
            {
                key.SetValue("", "Markdown 文档");
                using var iconKey = key.CreateSubKey("DefaultIcon");
                var ico = Path.Combine(AppContext.BaseDirectory, "FastMD.ico");
                iconKey.SetValue("", File.Exists(ico) ? $"\"{ico}\",0" : $"\"{exePath}\",0");
                using var cmdKey = key.CreateSubKey(@"shell\open\command");
                cmdKey.SetValue("", $"\"{exePath}\" \"%1\"");
            }

            foreach (var ext in new[] { ".md", ".markdown", ".mdown", ".mkd" })
            {
                using var extKey = Registry.CurrentUser.CreateSubKey($@"Software\Classes\{ext}");
                extKey.SetValue("", progId);
                using var openWith = extKey.CreateSubKey("OpenWithProgids");
                openWith.SetValue(progId, "");
            }

            SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
            Send(new { type = "response", reqId, ok = true });
        }
        catch (Exception ex)
        {
            DiagLog($"HandleReadFile error: {ex}");
            Send(new { type = "response", reqId, ok = false, error = ex.Message });
        }
    }

    private static string ExtractQueryParam(string query, string key)
    {
        if (string.IsNullOrEmpty(query)) return "";
        var q = query.TrimStart('?');
        foreach (var pair in q.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var idx = pair.IndexOf('=');
            if (idx > 0 && string.Equals(pair.Substring(0, idx), key, StringComparison.OrdinalIgnoreCase))
            {
                return Uri.UnescapeDataString(pair.Substring(idx + 1));
            }
        }
        return "";
    }

    private static string DecodeBase64Url(string input)
    {
        var s = input.Replace('-', '+').Replace('_', '/');
        switch (s.Length % 4)
        {
            case 2: s += "=="; break;
            case 3: s += "="; break;
        }
        return Encoding.UTF8.GetString(Convert.FromBase64String(s));
    }
}
