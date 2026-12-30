@echo off
rem Builds the fake CtApi.dll of the tests into test\fake-ctapi\bin (64-bit) and bin-x86 (32-bit), with Visual C++
setlocal
cd /d "%~dp0"
rem vcvarsall.bat looks for vswhere.exe in the PATH
set "PATH=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer;%PATH%"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSPATH=%%i"
if not defined VSPATH (
  echo Visual C++ build tools were not found 1>&2
  exit /b 1
)
call :build x64 bin || exit /b 1
call :build x86 bin-x86 || exit /b 1
exit /b 0

:build
setlocal
call "%VSPATH%\VC\Auxiliary\Build\vcvarsall.bat" %1 >nul || exit /b 1
if not exist %2 mkdir %2
cl /nologo /LD /O2 /MT /Fo%2\ /Fe%2\FakeCtApiDependency.dll dependency.c || exit /b 1
cl /nologo /LD /O2 /MT /Fo%2\ /Fe%2\CtApi.dll ctapi.c %2\FakeCtApiDependency.lib || exit /b 1
exit /b 0
