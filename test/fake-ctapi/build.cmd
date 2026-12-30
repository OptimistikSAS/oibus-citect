@echo off
rem Builds the fake CtApi.dll of the tests with Visual C++, into test\fake-ctapi\bin (64-bit), bin-x86 (32-bit) and
rem bin-x86-decorated (32-bit, whose functions have names such as _ctOpen@16)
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
set "PLAIN=/EXPORT:ctOpen=_ctOpen@16 /EXPORT:ctClose=_ctClose@4 /EXPORT:ctFindFirstEx=_ctFindFirstEx@24"
set "PLAIN=%PLAIN% /EXPORT:ctFindNext=_ctFindNext@8 /EXPORT:ctFindClose=_ctFindClose@4 /EXPORT:ctGetProperty=_ctGetProperty@24"
set "PLAIN=%PLAIN% /EXPORT:ctSetManagedBinDirectory=_ctSetManagedBinDirectory@4"
call :build x86 bin-x86 "/DPLAIN_NAMES /link %PLAIN%" || exit /b 1
call :build x86 bin-x86-decorated || exit /b 1
exit /b 0

:build
setlocal
call "%VSPATH%\VC\Auxiliary\Build\vcvarsall.bat" %1 >nul || exit /b 1
if not exist %2 mkdir %2
cl /nologo /LD /O2 /MT /Fo%2\ /Fe%2\FakeCtApiDependency.dll dependency.c || exit /b 1
cl /nologo /LD /O2 /MT /Fo%2\ /Fe%2\CtApi.dll ctapi.c %2\FakeCtApiDependency.lib %~3 || exit /b 1
exit /b 0
