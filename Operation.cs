using System;
using System.Diagnostics;
using System.Threading;

namespace OIBusCitectWindows
{
    /// <summary>
    /// A command in progress, made of one or several calls to CtAPI. A call cannot be interrupted, but a command stops
    /// between two of them, and tells its caller that it goes on.
    /// </summary>
    internal sealed class Operation
    {
        private const long ProgressIntervalMs = 1_000;

        private readonly Action reportProgress;
        private readonly Stopwatch sinceLastReport = Stopwatch.StartNew();
        private volatile bool stopped;
        private long length;

        /// <param name="reportProgress">Tells the caller that the command still gets answers: called at most once per second</param>
        public Operation(Action reportProgress)
        {
            this.reportProgress = reportProgress;
        }

        /// <summary>Makes the command fail at its next step</summary>
        public void Stop()
        {
            stopped = true;
        }

        /// <summary>To be called each time Citect answered: fails when the command was told to stop</summary>
        public void Step()
        {
            if (stopped)
            {
                throw new CommandFailedException("The command was stopped");
            }
            if (sinceLastReport.ElapsedMilliseconds >= ProgressIntervalMs)
            {
                sinceLastReport.Restart();
                reportProgress();
            }
        }

        /// <summary>Tells the caller every second that the command goes on, while Citect is no longer asked anything</summary>
        public T KeepReporting<T>(Func<T> work)
        {
            using (var reported = new ManualResetEvent(false))
            {
                var timer = new Timer(_ => reportProgress(), null, ProgressIntervalMs, ProgressIntervalMs);
                try
                {
                    return work();
                }
                finally
                {
                    // Nothing is reported once this returns
                    timer.Dispose(reported);
                    reported.WaitOne();
                }
            }
        }

        /// <summary>Counts what the response will hold, in characters: a result too large to be sent fails as soon as it is known</summary>
        public void AddLength(long characters)
        {
            length += characters;
            if (length > Program.MaxResponseLength)
            {
                throw ResultTooLarge();
            }
        }

        public static CommandFailedException ResultTooLarge()
        {
            return new CommandFailedException($"The result is larger than {Program.MaxResponseLength / 1_000_000} MB: read less data at once");
        }
    }

    /// <summary>Fails a whole command, even where the failure of one of its parts would only be reported in its result</summary>
    internal sealed class CommandFailedException : Exception
    {
        public CommandFailedException(string message) : base(message)
        {
        }
    }

    /// <summary>A command that did not end in time</summary>
    internal sealed class CommandTimeoutException : TimeoutException
    {
        public CommandTimeoutException(string message, bool abandoned) : base(message)
        {
            Abandoned = abandoned;
        }

        /// <summary>Whether a call to CtAPI is still running: only the end of this process ends it for sure</summary>
        public bool Abandoned { get; }
    }
}
