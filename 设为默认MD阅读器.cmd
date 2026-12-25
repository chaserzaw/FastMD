@echo off
chcp 65001 >nul
set "EXE=%~dp0dist\FastMD\FastMD.exe"
set "ICO=%~dp0dist\FastMD\FastMD.ico"

if not exist "%EXE%" (
  echo [错误] 找不到 %EXE%
  pause
  exit /b 1
)

reg add "HKCU\Software\Classes\FastMD.MarkdownFile" /ve /d "Markdown 文档" /f >nul
reg add "HKCU\Software\Classes\FastMD.MarkdownFile\DefaultIcon" /ve /d "\"%ICO%\",0" /f >nul
reg add "HKCU\Software\Classes\FastMD.MarkdownFile\shell\open\command" /ve /d "\"%EXE%\" \"%%1\"" /f >nul

for %%E in (.md .markdown .mdown .mkd) do (
  reg add "HKCU\Software\Classes\%%E" /ve /d "FastMD.MarkdownFile" /f >nul
  reg add "HKCU\Software\Classes\%%E\OpenWithProgids" /v "FastMD.MarkdownFile" /d "" /f >nul
)

echo.
echo ✅ 已将 FastMD 注册为当前用户的 .md / .markdown / .mdown / .mkd 关联程序！
echo    如果双击时 Windows 询问“你想如何打开这个文件”，选择 FastMD 并点“始终”即可。
echo.
pause
