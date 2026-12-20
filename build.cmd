@echo off
setlocal
set ROOT=%~dp0
set FW=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319
set CSC=%FW%\csc.exe
rem Where the runnable copy lives. The source folder is low integrity here, so the binary
rem must be started from a normal folder - build publishes it there.
rem Override with: set LOOM_DEPLOY=D:\my-folder  (before running build.cmd)
if defined LOOM_DEPLOY set PENGUIN_DEPLOY=%LOOM_DEPLOY%
if not defined PENGUIN_DEPLOY set PENGUIN_DEPLOY=E:\loom
set DEPLOY=%PENGUIN_DEPLOY%

if not exist "%ROOT%bin" mkdir "%ROOT%bin"
if not exist "%ROOT%bin\runtimes\win-x64\native" mkdir "%ROOT%bin\runtimes\win-x64\native"
if not exist "%ROOT%lib\PenguinTaskbarTap.dll" call "%ROOT%src\tap\build-tap.cmd" --optional
if not exist "%ROOT%lib\loom-audio.exe" call "%ROOT%src\audio-tool\build-audio-tool.cmd" --optional

"%CSC%" /nologo /target:winexe /platform:x64 /optimize+ /utf8output /codepage:65001 ^
 /win32manifest:"%ROOT%src\app.manifest" ^
 /win32icon:"%ROOT%assets\loom.ico" ^
 /out:"%ROOT%bin\Loom.exe" ^
 /r:"%FW%\System.dll" ^
 /r:"%FW%\System.Core.dll" ^
 /r:"%FW%\System.Drawing.dll" ^
 /r:"%FW%\System.Windows.Forms.dll" ^
 /r:"%FW%\System.Web.Extensions.dll" ^
 /r:"%FW%\System.IO.Compression.dll" ^
 /r:"%FW%\System.IO.Compression.FileSystem.dll" ^
 /r:"%FW%\System.Security.dll" ^
 /r:"%FW%\System.Xaml.dll" ^
 /r:"%FW%\WPF\WindowsBase.dll" ^
 /r:"%FW%\WPF\PresentationCore.dll" ^
 /r:"%FW%\WPF\PresentationFramework.dll" ^
 /r:"%FW%\WPF\UIAutomationClient.dll" ^
 /r:"%FW%\WPF\UIAutomationTypes.dll" ^
 /r:"%FW%\WPF\System.Speech.dll" ^
 /r:"%ROOT%lib\Microsoft.Web.WebView2.Core.dll" ^
 /r:"%ROOT%lib\Microsoft.Web.WebView2.Wpf.dll" ^
 "%ROOT%src\*.cs"

if errorlevel 1 (
  echo BUILD FAILED
  exit /b 1
)

copy /y "%ROOT%lib\Microsoft.Web.WebView2.Core.dll" "%ROOT%bin\" >nul
copy /y "%ROOT%lib\Microsoft.Web.WebView2.Wpf.dll" "%ROOT%bin\" >nul
copy /y "%ROOT%lib\WebView2Loader.dll" "%ROOT%bin\" >nul
copy /y "%ROOT%lib\WebView2Loader.dll" "%ROOT%bin\runtimes\win-x64\native\" >nul
if exist "%ROOT%lib\PenguinTaskbarTap.dll" copy /y "%ROOT%lib\PenguinTaskbarTap.dll" "%ROOT%bin\" >nul
if exist "%ROOT%lib\loom-audio.exe" copy /y "%ROOT%lib\loom-audio.exe" "%ROOT%bin\" >nul

if exist "%ROOT%ui" (
  if not exist "%ROOT%bin\ui" mkdir "%ROOT%bin\ui"
  xcopy /y /q /e "%ROOT%ui\*" "%ROOT%bin\ui\" >nul
)

if exist "%ROOT%README.md" copy /y "%ROOT%README.md" "%ROOT%bin\README.md" >nul
if exist "%ROOT%使用说明.md" copy /y "%ROOT%使用说明.md" "%ROOT%bin\使用说明.md" >nul

rem Tutorials + samples: they ship next to the program so users can open them without the repo.
if exist "%ROOT%docs" xcopy /y /q /e "%ROOT%docs\*" "%ROOT%bin\docs\" >nul
if exist "%ROOT%bin\docs\upgrade-plan-v3-archived.md" del /q "%ROOT%bin\docs\upgrade-plan-v3-archived.md" >nul
if exist "%ROOT%bin\docs\plan-v3-archived.md" del /q "%ROOT%bin\docs\plan-v3-archived.md" >nul
if exist "%ROOT%bin\docs\M25-plan.md" del /q "%ROOT%bin\docs\M25-plan.md" >nul

if exist "%ROOT%wallpapers" (
  if not exist "%ROOT%bin\wallpapers" mkdir "%ROOT%bin\wallpapers"
  xcopy /y /q /e "%ROOT%wallpapers\*" "%ROOT%bin\wallpapers\" >nul
)

if exist "%ROOT%assets" (
  if not exist "%ROOT%bin\assets" mkdir "%ROOT%bin\assets"
  xcopy /y /q /e "%ROOT%assets\*" "%ROOT%bin\assets\" >nul
)

if exist "%ROOT%widgets" (
  if not exist "%ROOT%bin\widgets" mkdir "%ROOT%bin\widgets"
  xcopy /y /q /e "%ROOT%widgets\*" "%ROOT%bin\widgets\" >nul
)

rem The Node sidecar (sources, proxy, lyrics). No npm install: node:sqlite ships with node.
if exist "%ROOT%core" (
  if not exist "%ROOT%bin\core" mkdir "%ROOT%bin\core"
  xcopy /y /q /e "%ROOT%core\*" "%ROOT%bin\core\" >nul
)

echo BUILD OK -^> %ROOT%bin\Loom.exe

if not exist "%DEPLOY%" mkdir "%DEPLOY%"
copy /y "%ROOT%bin\Loom.exe" "%DEPLOY%\" >nul
if errorlevel 1 (
  echo DEPLOY FAILED: %DEPLOY%\Loom.exe is in use.
  echo Right click Loom in the tray, choose Quit, then run build.cmd again.
  echo The copy in bin\ is fine - only this folder could not be updated.
  exit /b 1
)
copy /y "%ROOT%bin\*.dll" "%DEPLOY%\" >nul
if errorlevel 1 echo NOTE: a dll is still open in the running program - quit it and run build.cmd again. The WebView2 dlls only change when lib\ changes.
if exist "%ROOT%bin\loom-audio.exe" copy /y "%ROOT%bin\loom-audio.exe" "%DEPLOY%\" >nul
if exist "%ROOT%bin\README.md" copy /y "%ROOT%bin\README.md" "%DEPLOY%\README.md" >nul
if exist "%ROOT%bin\使用说明.md" copy /y "%ROOT%bin\使用说明.md" "%DEPLOY%\使用说明.md" >nul
if exist "%ROOT%bin\ui" xcopy /y /q /e "%ROOT%bin\ui\*" "%DEPLOY%\ui\" >nul
if exist "%ROOT%bin\runtimes" xcopy /y /q /e "%ROOT%bin\runtimes\*" "%DEPLOY%\runtimes\" >nul
if exist "%ROOT%bin\wallpapers" xcopy /y /q /e "%ROOT%bin\wallpapers\*" "%DEPLOY%\wallpapers\" >nul
if exist "%ROOT%bin\assets" xcopy /y /q /e "%ROOT%bin\assets\*" "%DEPLOY%\assets\" >nul
if exist "%ROOT%bin\widgets" xcopy /y /q /e "%ROOT%bin\widgets\*" "%DEPLOY%\widgets\" >nul
if exist "%ROOT%bin\core" xcopy /y /q /e "%ROOT%bin\core\*" "%DEPLOY%\core\" >nul
if exist "%ROOT%bin\docs" xcopy /y /q /e "%ROOT%bin\docs\*" "%DEPLOY%\docs\" >nul
if exist "%DEPLOY%\docs\upgrade-plan-v3-archived.md" del /q "%DEPLOY%\docs\upgrade-plan-v3-archived.md" >nul
if exist "%DEPLOY%\docs\plan-v3-archived.md" del /q "%DEPLOY%\docs\plan-v3-archived.md" >nul
if exist "%DEPLOY%\docs\M25-plan.md" del /q "%DEPLOY%\docs\M25-plan.md" >nul
echo DEPLOYED -^> %DEPLOY%\Loom.exe   (run this one, not the copy in bin\)
