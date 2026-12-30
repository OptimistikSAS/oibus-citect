using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace OIBusCitectWindows
{
    /// <summary>
    /// A connection to a Citect server, opened again by the next command once lost. Used by one command at a time.
    /// </summary>
    internal sealed class Session
    {
        private readonly CtApi api;
        private readonly string server;
        private readonly string user;
        private readonly string password;
        private IntPtr handle = IntPtr.Zero;
        private volatile bool abandoned;

        public Session(CtApi api, string server, string user, string password)
        {
            this.api = api;
            this.server = server;
            this.user = user;
            this.password = password;
        }

        /// <summary>The handle of the connection, opened when it is not</summary>
        public IntPtr EnsureOpen()
        {
            if (abandoned)
            {
                throw new CommandFailedException("A call to Citect that timed out is still running: open a new connection");
            }
            if (handle == IntPtr.Zero)
            {
                handle = api.Open(server, user, password);
            }
            return handle;
        }

        /// <summary>
        /// Gives up the connection while a call still runs on it. Nothing else may use it, not even ctClose, until this call
        /// ends (see CloseAbandoned): if it never does, the connection ends with the process.
        /// </summary>
        public void Abandon()
        {
            abandoned = true;
        }

        public void Close()
        {
            if (!abandoned)
            {
                CloseHandle();
            }
        }

        /// <summary>
        /// Closes the connection once the call it was given up for has ended, which may have opened it: it would otherwise hold a
        /// licence of the server until the end of the process
        /// </summary>
        public void CloseAbandoned()
        {
            CloseHandle();
        }

        private void CloseHandle()
        {
            if (handle == IntPtr.Zero)
            {
                return;
            }
            var closing = handle;
            handle = IntPtr.Zero;
            api.Close(closing);
        }
    }

    /// <summary>A trend or an alarm that cannot be requested: it fails alone</summary>
    internal sealed class InvalidTagException : Exception
    {
        public InvalidTagException(string message) : base(message)
        {
        }
    }

    /// <summary>The queries on the trend and alarm archives, and on the tables listing the trends and the alarms</summary>
    internal static class Citect
    {
        // Display mode of the trend queries: raw samples (4194304), neither condensed (12) nor stretched (256), from the oldest
        // to the newest. "Last valid value" (2097152) is left out: it would hide the bad samples behind the previous value.
        private const int RawDisplayMode = 4_194_304 + 256 + 12;
        // Exact timestamps, without interpolation: needed by the raw display mode
        private const int ExactDataMode = 1;
        // Gives the start of the interval along with the period: raw samples are all returned, however many they are
        private const int RequestedSamples = 10;
        private const string TagProperty = "TAG";

        private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        /// <summary>The raw samples of a trend between two instants (both included), each as [timestamp, value, quality]</summary>
        public static Dictionary<string, object> ReadTrend(CtApi api, IntPtr connection, string cluster, string tag, DateTime start, DateTime end, Operation operation)
        {
            // Citect computes the start of the interval from the period, whose precision is limited: a bit more is requested, and
            // what is outside the interval is left out. Citect also returns the samples just before and just after it.
            var seconds = (end - start).TotalSeconds;
            var period = (seconds * 1.000001 + 1) / (RequestedSamples - 1);
            var query = string.Join(
                ",",
                "TRNQUERY",
                ToSeconds(end),
                end.Millisecond.ToString(CultureInfo.InvariantCulture),
                period.ToString("F6", CultureInfo.InvariantCulture),
                RequestedSamples.ToString(CultureInfo.InvariantCulture),
                FullName(cluster, tag),
                RawDisplayMode.ToString(CultureInfo.InvariantCulture),
                ExactDataMode.ToString(CultureInfo.InvariantCulture)
            );
            var samples = new List<KeyValuePair<DateTime, object[]>>();
            api.Find(connection, query, "", cluster, record =>
            {
                operation.Step();
                var timestamp = GetTimestamp(api, record);
                if (timestamp < start || timestamp > end)
                {
                    return;
                }
                var value = ToNumber(api.GetProperty(record, "VALUE"));
                var quality = long.Parse(api.GetProperty(record, "QUALITY"), CultureInfo.InvariantCulture);
                samples.Add(new KeyValuePair<DateTime, object[]>(timestamp, new[] { Program.FormatInstant(timestamp), value, quality }));
                operation.AddLength(45);
            });
            return new Dictionary<string, object> { ["samples"] = Sorted(samples) };
        }

        /// <summary>
        /// The states of an alarm between two instants (both included), each as [timestamp, value, comment], and the last one
        /// known before them, if any. The comment is left out when there is none.
        /// </summary>
        public static Dictionary<string, object> ReadAlarm(
            CtApi api,
            IntPtr connection,
            string database,
            string cluster,
            string tag,
            DateTime start,
            DateTime end,
            double period,
            Operation operation
        )
        {
            if (string.IsNullOrEmpty(database) || !database.All(char.IsLetterOrDigit))
            {
                throw new InvalidTagException($"Invalid alarm database \"{database}\"");
            }
            var query = string.Join(
                ",",
                "ALMQUERY",
                database,
                FullName(cluster, tag),
                ToSeconds(start),
                start.Millisecond.ToString(CultureInfo.InvariantCulture),
                ToSeconds(end),
                end.Millisecond.ToString(CultureInfo.InvariantCulture),
                period.ToString("0.0##", CultureInfo.InvariantCulture)
            );
            var states = new List<KeyValuePair<DateTime, object[]>>();
            KeyValuePair<DateTime, object[]>? previous = null;
            api.Find(connection, query, "", null, record =>
            {
                operation.Step();
                var timestamp = GetTimestamp(api, record);
                if (timestamp > end)
                {
                    return;
                }
                var value = long.Parse(api.GetProperty(record, "VALUE"), CultureInfo.InvariantCulture);
                var comment = api.GetOptionalProperty(record, "COMMENT");
                var state = new List<object> { Program.FormatInstant(timestamp), value };
                if (!string.IsNullOrEmpty(comment))
                {
                    state.Add(comment);
                }
                var entry = new KeyValuePair<DateTime, object[]>(timestamp, state.ToArray());
                if (timestamp >= start)
                {
                    states.Add(entry);
                    operation.AddLength(40 + (comment?.Length ?? 0));
                }
                else if (previous == null || timestamp >= previous.Value.Key)
                {
                    previous = entry;
                }
            });
            var result = new Dictionary<string, object> { ["states"] = Sorted(states) };
            if (previous != null)
            {
                result["previous"] = previous.Value.Value;
            }
            return result;
        }

        /// <summary>
        /// The records of a table, each as the list of the properties requested: null for the ones Citect does not know, except the
        /// tag. Without it, a record could only be left out: the search fails instead.
        /// </summary>
        public static List<object> ReadTable(CtApi api, IntPtr connection, string table, string filter, string cluster, List<string> properties, Operation operation)
        {
            var rows = new List<object>();
            api.Find(connection, table, filter, cluster, record =>
            {
                operation.Step();
                var row = properties
                    .Select(property => property == TagProperty ? api.GetProperty(record, property) : api.GetOptionalProperty(record, property))
                    .ToArray();
                rows.Add(row);
                operation.AddLength(row.Sum(value => 3 + (value?.Length ?? 4)));
            });
            return rows;
        }

        /// <summary>The tag as Citect expects it in a query, prefixed by its cluster when it has one</summary>
        private static string FullName(string cluster, string tag)
        {
            if (string.IsNullOrWhiteSpace(tag))
            {
                throw new InvalidTagException("The tag is missing");
            }
            var name = string.IsNullOrEmpty(cluster) ? tag : $"{cluster}.{tag}";
            // The arguments of a query are separated by commas: such a name would change the query
            if (name.Any(character => character == ',' || char.IsControl(character)))
            {
                throw new InvalidTagException($"Invalid tag \"{name}\"");
            }
            return name;
        }

        private static DateTime GetTimestamp(CtApi api, IntPtr record)
        {
            var seconds = long.Parse(api.GetProperty(record, "DATETIME"), CultureInfo.InvariantCulture);
            var milliseconds = long.Parse(api.GetProperty(record, "MSECONDS"), CultureInfo.InvariantCulture);
            return Epoch.AddSeconds(seconds).AddMilliseconds(milliseconds);
        }

        /// <summary>The whole seconds since 1970, rounded down before it too: the milliseconds are given apart</summary>
        private static string ToSeconds(DateTime instant)
        {
            return (instant.Ticks / TimeSpan.TicksPerSecond - Epoch.Ticks / TimeSpan.TicksPerSecond).ToString(CultureInfo.InvariantCulture);
        }

        /// <summary>A number, null when it is not a finite one</summary>
        private static object ToNumber(string text)
        {
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && !double.IsNaN(number) && !double.IsInfinity(number)
                ? (object)number
                : null;
        }

        /// <summary>From the oldest to the newest, the ones of the same instant in the order Citect gave them</summary>
        private static IEnumerable Sorted(List<KeyValuePair<DateTime, object[]>> entries)
        {
            return entries.OrderBy(entry => entry.Key).Select(entry => entry.Value).ToList();
        }
    }
}
