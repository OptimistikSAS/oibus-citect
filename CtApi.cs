using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

namespace OIBusCitectWindows
{
    /// <summary>
    /// The functions of AVEVA's CtApi.dll used by the helper, bound at runtime: the DLL is the one of the machine's owner,
    /// and nothing of it is referenced at compile time.
    ///
    /// Strings are exchanged as bytes in the ANSI code page of the machine (LPCSTR in CtApi.h).
    /// </summary>
    internal sealed class CtApi
    {
        private const string DllName = "CtApi.dll";

        // ctOpen modes. Read only: no tag can be written and no Cicode called. Batch: no message box on error, which nobody
        // would close in a service. CT_OPEN_RECONNECT is not used: a lost connection is reported, then opened again.
        private const uint OpenReadOnly = 0x4;
        private const uint OpenBatch = 0x8;

        private const uint DbTypeStr = 129;
        private const int InitialPropertyLength = 4_096;
        private const int MaxPropertyLength = 1_048_576;

        private const uint LoadWithAlteredSearchPath = 0x8;
        private const uint SemFailCriticalErrors = 0x1;
        private const uint SemNoOpenFileErrorBox = 0x8000;

        private const int ErrorModuleNotFound = 126;
        private const int ErrorBadExeFormat = 193;
        private const int ErrorInsufficientBuffer = 122;
        private const int ErrorMoreData = 234;
        private const int ErrorNoMoreFiles = 18;
        private const int ErrorNoMoreItems = 259;
        private const int ErrorNotFound = 1168;

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate IntPtr CtOpen(byte[] computer, byte[] user, byte[] password, uint mode);

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate int CtClose(IntPtr connection);

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate IntPtr CtFindFirstEx(IntPtr connection, byte[] table, byte[] filter, byte[] cluster, out IntPtr record, uint flags);

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate int CtFindNext(IntPtr search, out IntPtr record);

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate int CtFindClose(IntPtr search);

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate int CtGetProperty(IntPtr record, byte[] name, byte[] data, uint length, out uint resultLength, uint type);

        [UnmanagedFunctionPointer(CallingConvention.StdCall, SetLastError = true)]
        private delegate int CtSetManagedBinDirectory(byte[] path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern bool SetDllDirectoryW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern uint GetModuleFileNameW(IntPtr module, StringBuilder path, uint length);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true, ExactSpelling = true)]
        private static extern IntPtr GetProcAddress(IntPtr module, string name);

        [DllImport("kernel32.dll")]
        private static extern uint SetErrorMode(uint mode);

        // .NET Framework does not clear the last error before a call: without this, a function failing without setting it would
        // be given the error of a previous one
        [DllImport("kernel32.dll")]
        private static extern void SetLastError(uint code);

        private readonly CtOpen open;
        private readonly CtClose close;
        private readonly CtFindFirstEx findFirst;
        private readonly CtFindNext findNext;
        private readonly CtFindClose findClose;
        private readonly CtGetProperty getProperty;

        /// <summary>The architecture of this process, and so of the CtApi.dll it can load</summary>
        public static string Architecture => IntPtr.Size == 8 ? "x64" : "x86";

        /// <summary>Full path of the DLL loaded</summary>
        public string DllPath { get; }

        private CtApi(IntPtr module, string dllPath)
        {
            DllPath = dllPath;
            open = Bind<CtOpen>(module, "ctOpen");
            close = Bind<CtClose>(module, "ctClose");
            findFirst = Bind<CtFindFirstEx>(module, "ctFindFirstEx");
            findNext = Bind<CtFindNext>(module, "ctFindNext");
            findClose = Bind<CtFindClose>(module, "ctFindClose");
            getProperty = Bind<CtGetProperty>(module, "ctGetProperty");

            // Missing from the versions of Citect whose DLL needs no .NET assembly
            TryBind<CtSetManagedBinDirectory>(module, "ctSetManagedBinDirectory")?.Invoke(ToBytes(Path.GetDirectoryName(dllPath)));
        }

        /// <summary>Loads the DLL from a directory holding it and the ones it needs, or from the PATH when none is given</summary>
        public static CtApi Load(string directory)
        {
            // An error dialog of Windows about a missing DLL would block the helper for ever
            SetErrorMode(SemFailCriticalErrors | SemNoOpenFileErrorBox);

            IntPtr module;
            if (string.IsNullOrEmpty(directory))
            {
                // The current directory is no longer searched
                SetDllDirectoryW("");
                module = LoadLibraryExW(DllName, IntPtr.Zero, 0);
            }
            else
            {
                if (!Path.IsPathRooted(directory))
                {
                    throw new CtApiException($"The CtAPI directory must be a full path: {directory}");
                }
                var path = Path.Combine(directory, DllName);
                if (!File.Exists(path))
                {
                    throw new CtApiException($"{DllName} was not found in {directory}");
                }
                // For the DLLs CtApi.dll loads by itself later on. The ones it is linked with are found next to it.
                SetDllDirectoryW(directory);
                module = LoadLibraryExW(path, IntPtr.Zero, LoadWithAlteredSearchPath);
            }
            if (module == IntPtr.Zero)
            {
                throw LoadFailure(Marshal.GetLastWin32Error(), directory);
            }

            var loadedPath = new StringBuilder(32_768);
            GetModuleFileNameW(module, loadedPath, (uint)loadedPath.Capacity);
            var dllPath = loadedPath.ToString();
            var dllDirectory = Path.GetDirectoryName(dllPath);
            // The .NET assemblies CtApi.dll needs are next to it, where .NET does not look for them
            AppDomain.CurrentDomain.AssemblyResolve += (_, args) =>
            {
                var assemblyPath = Path.Combine(dllDirectory, new AssemblyName(args.Name).Name + ".dll");
                return File.Exists(assemblyPath) ? Assembly.LoadFrom(assemblyPath) : null;
            };
            return new CtApi(module, dllPath);
        }

        private static CtApiException LoadFailure(int code, string directory)
        {
            var from = string.IsNullOrEmpty(directory) ? "the PATH" : directory;
            switch (code)
            {
                case ErrorBadExeFormat:
                    return new CtApiException($"{DllName} of {from}, or a DLL it needs, is not a {Architecture} one: all the CtAPI files must come from the same version and architecture");
                case ErrorModuleNotFound when string.IsNullOrEmpty(directory):
                    return new CtApiException($"{DllName}, or a DLL it needs, was not found in the PATH: set the CtAPI directory");
                case ErrorModuleNotFound:
                    return new CtApiException($"A DLL needed by {DllName} was not found in {from}: copy all the CtAPI files, and install the Microsoft Visual C++ redistributable ({Architecture})");
                default:
                    return new CtApiException($"{DllName} could not be loaded from {from}: {WindowsMessage(code)}");
            }
        }

        private static T Bind<T>(IntPtr module, string name) where T : Delegate
        {
            return TryBind<T>(module, name) ?? throw new CtApiException($"The installed {DllName} has no {name} function");
        }

        private static T TryBind<T>(IntPtr module, string name) where T : Delegate
        {
            var address = GetProcAddress(module, name);
            if (address == IntPtr.Zero && IntPtr.Size == 4)
            {
                // The name a 32-bit DLL may give to a stdcall function: with the size of its parameters, all of 4 bytes there
                address = GetProcAddress(module, $"_{name}@{typeof(T).GetMethod("Invoke").GetParameters().Length * 4}");
            }
            return address == IntPtr.Zero ? null : Marshal.GetDelegateForFunctionPointer<T>(address);
        }

        /// <summary>File version of the DLL, empty when it has none</summary>
        public string Version
        {
            get
            {
                try
                {
                    return FileVersionInfo.GetVersionInfo(DllPath).FileVersion ?? "";
                }
                catch (IOException)
                {
                    return "";
                }
            }
        }

        /// <summary>Opens a connection, to the local Citect when no computer is given</summary>
        public IntPtr Open(string computer, string user, string password)
        {
            SetLastError(0);
            var connection = open(ToBytes(computer), ToBytes(user), ToBytes(password), OpenReadOnly | OpenBatch);
            if (connection == IntPtr.Zero)
            {
                throw Failure("The connection to Citect failed", Marshal.GetLastWin32Error());
            }
            return connection;
        }

        public void Close(IntPtr connection)
        {
            // Best effort: the connection may already be gone
            close(connection);
        }

        /// <summary>
        /// Calls `onRecord` with each record of a table or a query. No record is not an error. The search is always closed:
        /// Citect keeps the ones left open until the connection is closed.
        /// </summary>
        public void Find(IntPtr connection, string table, string filter, string cluster, Action<IntPtr> onRecord)
        {
            SetLastError(0);
            var search = findFirst(connection, ToBytes(table), ToBytes(filter ?? ""), ToBytes(cluster), out var record, 0);
            if (search == IntPtr.Zero)
            {
                var code = Marshal.GetLastWin32Error();
                if (IsNotFound(code))
                {
                    return;
                }
                throw Failure("The search failed", code);
            }
            try
            {
                while (true)
                {
                    onRecord(record);
                    SetLastError(0);
                    if (findNext(search, out record) != 0)
                    {
                        continue;
                    }
                    // The end of the search, or a failure that must not be taken for it: records would be missed silently
                    var code = Marshal.GetLastWin32Error();
                    if (code == 0 || IsNotFound(code))
                    {
                        return;
                    }
                    throw Failure("The search was interrupted", code);
                }
            }
            finally
            {
                findClose(search);
            }
        }

        /// <summary>A property of a record, as text</summary>
        public string GetProperty(IntPtr record, string name)
        {
            return ReadProperty(record, name, out var code) ?? throw Failure($"The {name} property could not be read", code);
        }

        /// <summary>
        /// A property of a record that may not exist in this version of Citect: null then. Any other error is a failure, or what
        /// could not be read would be taken for what does not exist.
        /// </summary>
        public string GetOptionalProperty(IntPtr record, string name)
        {
            var value = ReadProperty(record, name, out var code);
            if (value == null && code != 0 && code != CitectErrorBase + PropertyNotFound)
            {
                throw Failure($"The {name} property could not be read", code);
            }
            return value;
        }

        private string ReadProperty(IntPtr record, string name, out int code)
        {
            var nameBytes = ToBytes(name);
            for (var length = InitialPropertyLength; ; length *= 4)
            {
                var data = new byte[length];
                SetLastError(0);
                if (getProperty(record, nameBytes, data, (uint)length, out var resultLength, DbTypeStr) != 0)
                {
                    code = 0;
                    var end = Array.IndexOf(data, (byte)0);
                    return Encoding.Default.GetString(data, 0, end < 0 ? length : end);
                }
                code = Marshal.GetLastWin32Error();
                var truncated = resultLength > length || code == ErrorInsufficientBuffer || code == ErrorMoreData;
                if (!truncated || length >= MaxPropertyLength)
                {
                    return null;
                }
            }
        }

        private static byte[] ToBytes(string text)
        {
            return text == null ? null : Encoding.Default.GetBytes(text + "\0");
        }

        private const int CitectErrorBase = 0x10000000;
        private const int ObjectNotFound = 347;
        private const int PropertyNotFound = 348;

        private static bool IsCitectError(int code)
        {
            return (code & CitectErrorBase) != 0;
        }

        /// <summary>
        /// Whether a search gave no (other) record. AVEVA documents an "object not found" error without its code: the one of
        /// Citect (347), and the ones Windows has for it, which do not tell a lost connection.
        /// </summary>
        private static bool IsNotFound(int code)
        {
            return code == CitectErrorBase + ObjectNotFound || code == ErrorNotFound || code == ErrorNoMoreFiles || code == ErrorNoMoreItems;
        }

        /// <summary>
        /// The error of a function. AVEVA documents that a Windows error code tells a lost connection, to be closed and opened
        /// again, while a Citect one (added to 0x10000000) only refuses the request.
        /// </summary>
        private static CtApiException Failure(string what, int code)
        {
            if (IsCitectError(code))
            {
                var citectCode = code - CitectErrorBase;
                var meaning = CitectMessage(citectCode);
                return new CtApiException($"{what}: Citect error {citectCode}{(meaning == null ? "" : $" ({meaning})")}");
            }
            if (code == 0)
            {
                return new CtApiException($"{what}, without an error code");
            }
            return new CtApiException($"{what}: {WindowsMessage(code)}", true);
        }

        private static string WindowsMessage(int code)
        {
            // Citect gives this error when the login is refused too
            var hint = code == 233 ? " Check the user, the password, and that [CtAPI]Remote is set to 1 on the server." : "";
            return $"Windows error {code}: {new Win32Exception(code).Message.Trim()}{hint}";
        }

        private static string CitectMessage(int code)
        {
            switch (code)
            {
                case 257: return "value out of range";
                case 281: return "no server found: the trend or alarm server cannot be reached";
                case 289: return "name does not exist";
                case 300: return "trend not found";
                case 346: return "out of licence points";
                case PropertyNotFound: return "property does not exist";
                case 403: return "cluster not found";
                case 416: return "no next cluster: the project has no such trend or alarm server";
                case 424: return "tag not found";
                default: return null;
            }
        }
    }

    /// <summary>A failure of CtAPI, with a message meaningful on its own</summary>
    internal sealed class CtApiException : Exception
    {
        public CtApiException(string message, bool connectionLost = false) : base(message)
        {
            ConnectionLost = connectionLost;
        }

        /// <summary>Whether the connection must be closed and opened again</summary>
        public bool ConnectionLost { get; }
    }
}
