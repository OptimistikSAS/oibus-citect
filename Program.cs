using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace OIBusCitectWindows
{
    /// <summary>
    /// A single process shared by every connection of this package's CitectBridge that uses the same CtApi.dll. Each logical
    /// connection is keyed by a UUID `id`, and has its own CtAPI connection.
    ///
    /// Commands on the same connection id run in the order they arrived, while commands on different ids run
    /// concurrently. Every request/response carries a `requestId` for out-of-order correlation. stdin/stdout are read and
    /// written as UTF-8 explicitly: the console code page would otherwise garble non-ASCII tag names.
    /// </summary>
    internal static class Program
    {
        // Alarm states of a same period are merged by Citect: this one is known to work on a production server
        private const int DefaultAlarmPeriodMs = 100;

        // The longest response sent, in bytes: a JavaScript string cannot hold much more (about 512 million characters), and
        // the caller needs several times that memory to parse it. A 32-bit process has 2 GB of memory at most, and needs
        // about ten times the length of a response to build it.
        internal static readonly int MaxResponseLength = IntPtr.Size == 8 ? 256_000_000 : 64_000_000;

        // The longest responses built at the same time, all connections together: a 32-bit process has no room for several of the
        // longest ones
        internal static readonly long MaxTotalLength = IntPtr.Size == 8 ? long.MaxValue : MaxResponseLength;

        // How long the commands still running may take to end once stdin is closed
        private const int DrainTimeoutMs = 30_000;

        // How long a command that timed out may take to stop, between two calls to CtAPI
        private const int StopTimeoutMs = 1_000;

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 16 };
        private static readonly ConcurrentDictionary<string, Session> Sessions = new ConcurrentDictionary<string, Session>();
        private static readonly object ApiLock = new object();
        private static CtApi api;
        private static string apiDirectory;
        private static readonly ConcurrentDictionary<string, Task> LastOperationByConnection = new ConcurrentDictionary<string, Task>();
        // The commands not ended yet, with their connection id: stopped when it is closed
        private static readonly ConcurrentDictionary<Operation, string> PendingOperations = new ConcurrentDictionary<Operation, string>();
        private static readonly object StdoutLock = new object();
        private static StreamWriter stdout;

        private static int Main()
        {
            // A command blocks its threads for as long as Citect takes to answer. Past its minimum, the thread pool only adds about
            // one thread per second: with one thread per CPU (the default), a few slow servers would hold back all the others.
            ThreadPool.GetMinThreads(out var minWorkerThreads, out var minCompletionPortThreads);
            ThreadPool.SetMinThreads(Math.Max(minWorkerThreads, 64), minCompletionPortThreads);

            var utf8 = new UTF8Encoding(false);
            using (var stdin = new StreamReader(Console.OpenStandardInput(), utf8))
            using (stdout = new StreamWriter(Console.OpenStandardOutput(), utf8))
            {
                string line;
                while ((line = stdin.ReadLine()) != null)
                {
                    if (line.Length > 0)
                    {
                        ScheduleLine(line);
                    }
                }
                // Drain everything chained per connection before exiting: a short-lived piped run could otherwise hit stdin EOF
                // and return before its own dispatched work executed. Citect may never answer, though: past the time limit the
                // process kills itself, or it would outlive the application that started it.
                var drain = Task.WhenAll(LastOperationByConnection.Values.ToArray()).ContinueWith(
                    _ =>
                    {
                        foreach (var id in Sessions.Keys.ToList())
                        {
                            Disconnect(id);
                        }
                    },
                    TaskScheduler.Default
                );
                if (Task.WaitAny(new[] { drain }, DrainTimeoutMs) < 0)
                {
                    Process.GetCurrentProcess().Kill();
                }
            }
            return 0;
        }

        private static void ScheduleLine(string line)
        {
            Dictionary<string, object> request;
            string requestId;
            string id;
            try
            {
                request = Json.Deserialize<Dictionary<string, object>>(line) ?? throw new FormatException("Empty request");
                requestId = GetString(request, "requestId");
                id = GetString(request, "id") ?? "";
            }
            catch (Exception ex)
            {
                WriteResponse(Failure(ex), null);
                return;
            }

            var command = new Operation(() =>
            {
                if (requestId != null)
                {
                    WriteResponse(new Dictionary<string, object> { ["progress"] = true }, requestId);
                }
            });
            if (GetString(request, "command") == "disconnect")
            {
                // Nothing waits for the previous commands of a connection being closed: the one running stops before its next
                // call to CtAPI, and the ones waiting are not run
                foreach (var pending in PendingOperations.Where(entry => entry.Value == id))
                {
                    pending.Key.Stop();
                }
            }
            else
            {
                PendingOperations[command] = id;
            }

            // Only the thread reading stdin adds operations
            var previous = LastOperationByConnection.TryGetValue(id, out var last) ? last : Task.CompletedTask;
            var operation = previous.ContinueWith(_ => ProcessRequest(request, requestId, command), TaskScheduler.Default);
            LastOperationByConnection[id] = operation;
            // Forgotten once done, unless another command follows it: connection ids are never reused
            operation.ContinueWith(
                done => ((ICollection<KeyValuePair<string, Task>>)LastOperationByConnection).Remove(new KeyValuePair<string, Task>(id, done)),
                TaskScheduler.Default
            );
        }

        private static void ProcessRequest(Dictionary<string, object> request, string requestId, Operation operation)
        {
            try
            {
                var response = RunCommand(request, operation);
                WriteLine(operation.KeepReporting(() => ToLine(response, requestId)));
            }
            finally
            {
                operation.ReleaseLength();
            }
        }

        private static Dictionary<string, object> RunCommand(Dictionary<string, object> request, Operation operation)
        {
            try
            {
                operation.Step();
                var command = GetString(request, "command");
                var id = GetString(request, "id") ?? "";
                switch (command)
                {
                    case "connect":
                        return HandleConnect(id, request);
                    case "readTrends":
                        return HandleReadTrends(id, request, operation);
                    case "readAlarms":
                        return HandleReadAlarms(id, request, operation);
                    case "find":
                        return HandleFind(id, request, operation);
                    case "disconnect":
                        Disconnect(id);
                        return new Dictionary<string, object> { ["ok"] = true };
                    default:
                        return new Dictionary<string, object> { ["error"] = $"Unknown command '{command}'" };
                }
            }
            catch (Exception ex)
            {
                return Failure(ex);
            }
            finally
            {
                PendingOperations.TryRemove(operation, out _);
            }
        }

        private static void WriteResponse(Dictionary<string, object> response, string requestId)
        {
            WriteLine(ToLine(response, requestId));
        }

        private static string ToLine(Dictionary<string, object> response, string requestId)
        {
            string json;
            try
            {
                json = Serialize(response, requestId);
                if (Encoding.UTF8.GetByteCount(json) > MaxResponseLength)
                {
                    json = Serialize(Failure(Operation.ResultTooLarge()), requestId);
                }
            }
            catch (Exception ex)
            {
                // Always answered: the caller would otherwise wait for this response forever
                json = Serialize(Failure(ex), requestId);
            }
            return json;
        }

        private static void WriteLine(string json)
        {
            lock (StdoutLock)
            {
                stdout.WriteLine(json);
                stdout.Flush();
            }
        }

        private static string Serialize(Dictionary<string, object> response, string requestId)
        {
            if (requestId != null)
            {
                response["requestId"] = requestId;
            }
            return Json.Serialize(response);
        }

        private static Dictionary<string, object> Failure(Exception ex)
        {
            var response = new Dictionary<string, object> { ["error"] = Message(ex) };
            if (ex is CommandTimeoutException timeout && timeout.Abandoned)
            {
                response["abandoned"] = true;
            }
            return response;
        }

        private static string Message(Exception ex)
        {
            if (ex is AggregateException aggregate && aggregate.InnerExceptions.Count == 1)
            {
                ex = aggregate.InnerExceptions[0];
            }
            var meaningful = ex is CtApiException || ex is CommandFailedException || ex is InvalidTagException || ex is TimeoutException;
            return meaningful ? ex.Message : $"{ex.GetType().Name}: {ex.Message}";
        }

        /// <summary>Opens the connection of a new id, or checks the one of a known id</summary>
        private static Dictionary<string, object> HandleConnect(string id, Dictionary<string, object> request)
        {
            var timeout = GetMilliseconds(request, "connectionTimeout");
            if (!Sessions.TryGetValue(id, out var session))
            {
                Session opening = null;
                Sessions[id] = WithTimeout(
                    () =>
                    {
                        opening = new Session(
                            LoadApi(GetString(request, "ctApiDirectory")),
                            NullIfEmpty(GetString(request, "server")),
                            NullIfEmpty(GetString(request, "user")),
                            NullIfEmpty(GetString(request, "password"))
                        );
                        opening.EnsureOpen();
                        return opening;
                    },
                    timeout,
                    $"Connection timed out after {timeout} ms",
                    null,
                    () => opening?.Close()
                );
            }
            else
            {
                UseSession(session, _ => true, timeout, $"Connection timed out after {timeout} ms", null);
            }
            return new Dictionary<string, object>
            {
                ["ok"] = true,
                ["info"] = new Dictionary<string, object> { ["ctApiPath"] = api.DllPath, ["ctApiVersion"] = api.Version, ["architecture"] = CtApi.Architecture }
            };
        }

        /// <summary>
        /// A process can only load one CtApi.dll: the driver starts one helper per directory, and another directory is refused
        /// here rather than ignored.
        /// </summary>
        private static CtApi LoadApi(string directory)
        {
            lock (ApiLock)
            {
                if (api == null)
                {
                    api = CtApi.Load(directory);
                    apiDirectory = NormalizeDirectory(directory);
                }
                else if (!string.Equals(apiDirectory, NormalizeDirectory(directory), StringComparison.OrdinalIgnoreCase))
                {
                    throw new CtApiException($"CtApi.dll was already loaded from {api.DllPath}");
                }
                return api;
            }
        }

        /// <summary>The same text for every way to write a directory, as acquireBridge() does in src/bridge.ts</summary>
        private static string NormalizeDirectory(string directory)
        {
            return string.IsNullOrEmpty(directory) ? "" : Path.GetFullPath(directory).TrimEnd('\\');
        }

        private static void Disconnect(string id)
        {
            if (Sessions.TryRemove(id, out var session))
            {
                session.Close();
            }
        }

        /// <summary>
        /// Runs a command on an open connection. A lost connection is closed, for the next command to open it again, and one
        /// whose call is still running is given up: it is closed should this call end.
        /// </summary>
        private static T UseSession<T>(Session session, Func<IntPtr, T> command, int timeout, string timeoutMessage, Operation operation)
        {
            try
            {
                return WithTimeout(() => command(session.EnsureOpen()), timeout, timeoutMessage, operation, session.CloseAbandoned);
            }
            catch (CtApiException ex) when (ex.ConnectionLost)
            {
                session.Close();
                throw;
            }
            catch (CommandTimeoutException ex) when (ex.Abandoned)
            {
                session.Abandon();
                throw;
            }
        }

        /// <summary>
        /// Reads a list of trends or alarms, one query each: Citect takes a single tag per query. One that fails is reported in
        /// its own result, and the others are still read. A lost connection fails the whole command.
        /// </summary>
        private static Dictionary<string, object> HandleRead(
            string id,
            Dictionary<string, object> request,
            string key,
            Func<IntPtr, Dictionary<string, object>, DateTime, DateTime, Dictionary<string, object>> read,
            Operation operation
        )
        {
            if (!Sessions.TryGetValue(id, out var session))
            {
                return NotConnected();
            }
            var startTime = GetInstant(request, "startTime");
            var endTime = GetInstant(request, "endTime");
            if (endTime.Ticks / TimeSpan.TicksPerMillisecond <= startTime.Ticks / TimeSpan.TicksPerMillisecond)
            {
                // Such a query was seen to crash the client DLL. Compared as they are sent: in whole milliseconds.
                throw new CommandFailedException("The end of the interval must be at least 1 ms after its start");
            }
            var tags = GetObjects(request, key);
            var timeout = GetMilliseconds(request, "timeout");
            var results = UseSession(
                session,
                connection =>
                {
                    var list = new List<object>();
                    foreach (var tag in tags)
                    {
                        operation.Step();
                        try
                        {
                            list.Add(read(connection, tag, startTime, endTime));
                        }
                        catch (Exception ex) when (ex is InvalidTagException || ex is FormatException || (ex is CtApiException failure && !failure.ConnectionLost))
                        {
                            list.Add(new Dictionary<string, object> { ["error"] = Message(ex) });
                        }
                    }
                    return list;
                },
                timeout,
                $"Read timed out after {timeout} ms",
                operation
            );
            return new Dictionary<string, object> { ["results"] = results };
        }

        private static Dictionary<string, object> HandleReadTrends(string id, Dictionary<string, object> request, Operation operation)
        {
            return HandleRead(
                id,
                request,
                "trends",
                (connection, trend, start, end) =>
                    Citect.ReadTrend(api, connection, NullIfEmpty(GetString(trend, "cluster")), GetString(trend, "tag"), start, end, operation),
                operation
            );
        }

        private static Dictionary<string, object> HandleReadAlarms(string id, Dictionary<string, object> request, Operation operation)
        {
            var milliseconds = GetMilliseconds(request, "period");
            var period = (milliseconds > 0 ? milliseconds : DefaultAlarmPeriodMs) / 1000d;
            return HandleRead(
                id,
                request,
                "alarms",
                (connection, alarm, start, end) => Citect.ReadAlarm(
                    api,
                    connection,
                    GetString(alarm, "database"),
                    NullIfEmpty(GetString(alarm, "cluster")),
                    GetString(alarm, "tag"),
                    start,
                    end,
                    period,
                    operation
                ),
                operation
            );
        }

        private static Dictionary<string, object> HandleFind(string id, Dictionary<string, object> request, Operation operation)
        {
            if (!Sessions.TryGetValue(id, out var session))
            {
                return NotConnected();
            }
            var table = GetString(request, "table") ?? throw new FormatException("Missing table");
            var properties = GetStrings(request, "properties") ?? throw new FormatException("Missing properties");
            var timeout = GetMilliseconds(request, "timeout");
            var rows = UseSession(
                session,
                connection => Citect.ReadTable(
                    api,
                    connection,
                    table,
                    GetString(request, "filter"),
                    NullIfEmpty(GetString(request, "cluster")),
                    properties,
                    operation
                ),
                timeout,
                $"Search timed out after {timeout} ms",
                operation
            );
            return new Dictionary<string, object> { ["rows"] = rows };
        }

        private static Dictionary<string, object> NotConnected()
        {
            return new Dictionary<string, object> { ["error"] = "Not connected" };
        }

        private static string NullIfEmpty(string text)
        {
            return string.IsNullOrEmpty(text) ? null : text;
        }

        /// <summary>
        /// Runs an action for a limited time. A CtAPI call cannot be interrupted: past the timeout, the operation (if any)
        /// is told to stop before its next call. When it does not within a second, it is abandoned: it goes on in the
        /// background, its result dropped, and the caller is told (see CommandTimeoutException). Should it end after all,
        /// `afterAbandoned` closes what it leaves open.
        /// </summary>
        private static T WithTimeout<T>(Func<T> action, int timeoutMs, string timeoutMessage, Operation operation, Action afterAbandoned)
        {
            if (timeoutMs <= 0)
            {
                return action();
            }
            var task = Task.Run(action);
            try
            {
                if (!task.Wait(timeoutMs))
                {
                    operation?.Stop();
                    var ended = Task.WaitAny(new Task[] { task }, operation == null ? 0 : StopTimeoutMs) >= 0;
                    task.ContinueWith(
                        t =>
                        {
                            // Read, or .NET would report it as unobserved
                            _ = t.Exception;
                            if (!ended)
                            {
                                afterAbandoned();
                            }
                        },
                        TaskScheduler.Default
                    );
                    throw new CommandTimeoutException(timeoutMessage, !ended);
                }
                return task.Result;
            }
            catch (AggregateException ex) when (ex.InnerExceptions.Count == 1)
            {
                ExceptionDispatchInfo.Capture(ex.InnerExceptions[0]).Throw();
                throw;
            }
        }

        internal static string FormatInstant(DateTime utc)
        {
            return utc.ToString("yyyy'-'MM'-'dd'T'HH':'mm':'ss'.'fff'Z'", CultureInfo.InvariantCulture);
        }

        private static string GetString(Dictionary<string, object> request, string key)
        {
            return request.TryGetValue(key, out var value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;
        }

        /// <summary>The objects of a list, empty when missing</summary>
        private static List<Dictionary<string, object>> GetObjects(Dictionary<string, object> request, string key)
        {
            return request.TryGetValue(key, out var value) && value != null
                ? ((IEnumerable)value).Cast<Dictionary<string, object>>().ToList()
                : new List<Dictionary<string, object>>();
        }

        /// <summary>The strings of a list, null when missing</summary>
        private static List<string> GetStrings(Dictionary<string, object> request, string key)
        {
            if (!request.TryGetValue(key, out var value) || value == null)
            {
                return null;
            }
            return ((IEnumerable)value).Cast<object>().Select(item => Convert.ToString(item, CultureInfo.InvariantCulture)).ToList();
        }

        private static int GetMilliseconds(Dictionary<string, object> request, string key)
        {
            if (!request.TryGetValue(key, out var value) || value == null)
            {
                return 0;
            }
            var number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            return (int)Math.Max(0, Math.Min(int.MaxValue, number));
        }

        private static DateTime GetInstant(Dictionary<string, object> request, string key)
        {
            var text = GetString(request, key) ?? throw new FormatException($"Missing {key}");
            return DateTime.Parse(text, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);
        }
    }
}
