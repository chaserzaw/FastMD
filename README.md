# FastMD

极速、100% 离线、免费开源的 Windows 本地 Markdown 阅读与编辑器（基于 **.NET 6 WinForms + 系统 WebView2**，无 Electron 臃肿体积，整包仅约 **5.7 MB**）。

## 核心特性

- **极速启动 & 低占用**：使用 Windows 内置 Edge WebView2 运行时，单实例命名管道复用窗口（双击新 `.md` 文件自动在当前窗口新标签页打开）。
- **按需懒加载引擎**：核心渲染包仅 ~260 KB（`marked` + `DOMPurify` + `highlight.js` + `turndown`），**KaTeX 数学公式**与 **Mermaid 流程图**仅在文档实际包含对应语法时按需加载，长篇小说/大文档毫秒级渲染。
- **四种模式一键切换（`Ctrl+E`）**：
  - **阅读（`Ctrl+1`）**：专注排版阅读，支持直接点击任务清单勾选并写回文件。
  - **直改（`Ctrl+2`）**：所见即所得块级内联编辑——直接点（或在阅读模式双击）渲染后的正文修改文笔，**未改动的段落/YAML/代码块/公式/Mermaid 100% 按原字节保留**。
  - **分屏（`Ctrl+3`）**：左侧源码编辑 + 右侧实时预览 + 双向滚动同步。
  - **源码（`Ctrl+4`）**：全屏纯源码编辑，带行号与快捷工具栏。
- **完整 Markdown 语法**：
  - GFM 表格、可交互任务清单、脚注、`==高亮==`、GitHub Callouts（`NOTE / TIP / IMPORTANT / WARNING / CAUTION`）、可折叠 YAML Frontmatter 属性卡。
  - `[[Wiki 双链]]` 与相对 `.md` 文件链接跳转。
  - 代码语法高亮 + 一键复制；本地相对/绝对路径图片渲染 + 点击放大灯箱（滚轮缩放）。
  - 自动识别 **UTF-8 / UTF-8 BOM / UTF-16 / GB18030**，老中文文本不乱码。
- **高效导航与排版**：
  - 5 套主题：**纸白 / 护眼暖黄 / 雾灰 / 深夜 / 纯黑 OLED**（自动适配 Windows 深色标题栏）。
  - 黑体/宋体/楷体/等宽字体切换、字号/行距/正文宽度调节、**小说段首缩进**开关。
  - 多标签页、大纲（TOC Scroll-Spy）、文件夹目录树、多线程全局全文搜索（`Ctrl+Shift+F`）、文内查找（`Ctrl+F`）、书签收藏、自动记忆滚动位置、外部修改自动热重载。
  - 支持导出 **独立 HTML**、**导出 PDF**、打印、拖拽打开、`F11` 全屏沉浸阅读。

## 快速开始

### 直接运行（Windows 10 / 11）

1. 下载本仓库，直接运行 [`dist/FastMD/FastMD.exe`](dist/FastMD/FastMD.exe)（需系统已安装 [.NET 6 Desktop Runtime](https://dotnet.microsoft.com/download/dotnet/6.0) 与 Microsoft Edge WebView2 Runtime，Win11 通常自带 WebView2）。
2. 如需设为默认 `.md` 打开方式，可运行根目录的 [`设为默认MD阅读器.cmd`](设为默认MD阅读器.cmd)（仅写入当前用户 `HKCU`，无需管理员权限），或在软件右上角菜单 `···` 中点击「设为默认 .md 阅读器」。

### 从源码构建

```powershell
dotnet publish src/FastMD.csproj -c Release -r win-x64 --no-self-contained -o dist/FastMD
```

## 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+O` / `Ctrl+Shift+O` | 打开文件 / 打开文件夹 |
| `Ctrl+E` | 循环切换 阅读 / 直改 / 分屏 / 源码 |
| `Ctrl+1` ~ `Ctrl+4` | 直接切到对应模式 |
| `Ctrl+S` | 保存修改 |
| `Ctrl+F` / `Ctrl+Shift+F` | 文内查找 / 全局文件夹搜索 |
| `Ctrl+B` | 切换侧栏（编辑/直改时为加粗） |
| `Ctrl+W` | 关闭当前标签页 |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 重置字号 |
| `F11` | 全屏沉浸阅读 |

## License

[MIT](LICENSE)
