@echo off
setlocal
set "ROOT=%~dp0..\..\"
set OPTIONAL=0
if "%~1"=="--optional" set OPTIONAL=1

set "CARGO_EXE="
for /f "delims=" %%I in ('where cargo 2^>nul') do (
  set "CARGO_EXE=%%I"
  goto :have_cargo
)
if exist "E:\Rust\cargo\bin\cargo.exe" (
  set "CARGO_EXE=E:\Rust\cargo\bin\cargo.exe"
  if not defined RUSTUP_HOME set "RUSTUP_HOME=E:\Rust\rustup"
  if not defined CARGO_HOME set "CARGO_HOME=E:\Rust\cargo"
  set "PATH=E:\Rust\cargo\bin;%PATH%"
  goto :have_cargo
)

echo NOTE: cargo not found; skipping loom-audio.exe build.
if "%OPTIONAL%"=="1" exit /b 0
exit /b 1

:have_cargo
if not exist "%ROOT%lib" mkdir "%ROOT%lib"
echo Compiling loom-audio.exe with Rust ...
"%CARGO_EXE%" build --release --manifest-path "%~dp0Cargo.toml"
if errorlevel 1 (
  echo AUDIO TOOL BUILD FAILED
  exit /b 1
)

set "BUILT=%~dp0target\release\loom-audio.exe"
if not exist "%BUILT%" (
  echo AUDIO TOOL BUILD FAILED ^(missing output^)
  exit /b 1
)

copy /y "%BUILT%" "%ROOT%lib\loom-audio.exe" >nul
if errorlevel 1 (
  echo AUDIO TOOL COPY FAILED
  exit /b 1
)

echo AUDIO TOOL OK -^> %ROOT%lib\loom-audio.exe
exit /b 0
