import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BINARY_NAME = 'OIBusCitectWindows.exe';
export const BINARY_ENV_OVERRIDE = 'OIBUS_CITECT_WINDOWS_BINARY';
const EXTRACT_DIR_ENV = 'OIBUS_CITECT_EXTRACT_DIR';
// Kept in the error raised when the helper exits unexpectedly (the .NET runtime reports crashes there)
const MAX_STDERR_LENGTH = 4096;
/** Longest line read from the helper, in bytes. It answers with an error rather than sending one that long. */
const MAX_LINE_LENGTH = 500_000_000;
/** Longest delay of a timer, in ms: a longer one would fire at once */
const MAX_TIMER_DELAY = 2_147_483_647;

/** The CtApi.dll used by a connection. `ctApiVersion` is empty when the file has no version. */
export interface CitectClientInfo {
  ctApiPath: string;
  ctApiVersion: string;
  architecture: CitectArchitecture;
}

/** Architecture of a CtApi.dll, and of the helper that can load it */
export type CitectArchitecture = 'x64' | 'x86';

export type RawSample = [timestamp: string, value: number | null, quality: number];
export type RawAlarmState = [timestamp: string, value: number, comment?: string];

export interface RawResult {
  samples?: Array<RawSample>;
  previous?: RawAlarmState;
  states?: Array<RawAlarmState>;
  error?: string;
}

/**
 * `ok` only ever appears on `connect`/`disconnect` responses. The other responses carry no `ok` at all — `error`'s
 * presence is the only failure signal.
 */
export interface CitectResponse {
  requestId?: string;
  ok?: boolean;
  error?: string;
  /** Next to `error`: the call that timed out is still running in the helper */
  abandoned?: boolean;
  /** Not an answer yet: the command goes on, and Citect answers it */
  progress?: boolean;
  info?: CitectClientInfo;
  /** One per trend or alarm, in the order requested */
  results?: Array<RawResult>;
  rows?: Array<Array<string | null>>;
}

const CT_API_DLL = 'CtApi.dll';
/** Machine types of the PE header of a DLL */
const PE_MACHINES: Record<number, CitectArchitecture> = { 0x8664: 'x64', 0x14c: 'x86' };

/** The architecture of a DLL, from its PE header; `null` when it cannot be read or is another one */
function readDllArchitecture(filePath: string): CitectArchitecture | null {
  let file: number | undefined;
  try {
    file = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(64);
    if (fs.readSync(file, header, 0, header.length, 0) < header.length || header.toString('latin1', 0, 2) !== 'MZ') {
      return null;
    }
    const peHeader = Buffer.alloc(6);
    fs.readSync(file, peHeader, 0, peHeader.length, header.readUInt32LE(0x3c));
    return peHeader.toString('latin1', 0, 4) === 'PE\0\0' ? (PE_MACHINES[peHeader.readUInt16LE(4)] ?? null) : null;
  } catch {
    return null;
  } finally {
    if (file !== undefined) {
      fs.closeSync(file);
    }
  }
}

/**
 * The architecture of the CtApi.dll to load, which the helper must have too. Without directory, it is the one of the first
 * CtApi.dll found where Windows looks for it. x64 when there is none: the helper then tells what is wrong.
 *
 * Exported for this package's own tests — not part of the public API.
 */
export function resolveArchitecture(ctApiDirectory?: string): CitectArchitecture {
  if (ctApiDirectory) {
    return readDllArchitecture(path.join(ctApiDirectory, CT_API_DLL)) ?? 'x64';
  }
  const windows = process.env.SystemRoot || 'C:\\Windows';
  // A 32-bit process gets SysWOW64 when it looks for a DLL in System32
  const directories = [path.join(windows, 'System32'), path.join(windows, 'SysWOW64'), windows];
  for (const entry of (process.env.PATH ?? '').split(';')) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (directory) {
      directories.push(directory);
    }
  }
  const found = directories.map(directory => path.join(directory, CT_API_DLL)).find(filePath => fs.existsSync(filePath));
  return (found && readDllArchitecture(found)) || 'x64';
}

/**
 * Resolves the bundled OIBusCitectWindows helper binary able to load the CtApi.dll of this directory (or of the PATH): a
 * 64-bit application can run the 32-bit helper, which is a process of its own. Overridable via
 * OIBUS_CITECT_WINDOWS_BINARY (used to run a custom build during development).
 *
 * When the calling application is itself bundled with `pkg` (or `@yao-pkg/pkg`), `__dirname`-relative paths resolve
 * inside pkg's virtual snapshot filesystem: `fs` reads work there, but `child_process.spawn()` needs a real file. The
 * binary is then extracted first (see `extractFromPkgSnapshotIfNeeded`), into the folder named by OIBUS_CITECT_EXTRACT_DIR,
 * or else the local application data folder of the Windows account running the process.
 */
export function resolveCitectBinaryPath(ctApiDirectory?: string): string {
  const override = process.env[BINARY_ENV_OVERRIDE];
  if (override) {
    return override;
  }
  // Node.js has no 32-bit Windows release since v23, and Windows on ARM (arm64) is not supported
  if (process.arch !== 'x64') {
    throw new Error(`Unsupported architecture for the Citect Windows helper: ${process.arch}`);
  }
  const bundledPath = path.join(__dirname, '..', 'runtimes', `win-${resolveArchitecture(ctApiDirectory)}`, BINARY_NAME);
  return extractFromPkgSnapshotIfNeeded(bundledPath, process.env[EXTRACT_DIR_ENV] || defaultExtractDir());
}

/**
 * Where the helper is extracted by default: a folder of the Windows account running the process, that other users cannot
 * write to.
 */
function defaultExtractDir(): string {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function sha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Whether the file exists with exactly this SHA-256 */
function hasHash(filePath: string, hash: string): boolean {
  try {
    return sha256(fs.readFileSync(filePath)) === hash;
  } catch {
    return false;
  }
}

/**
 * Removes whatever is next to the extracted helper, except the copy another process may be writing: the helper
 * runs from a folder holding nothing else. Throws when something cannot be removed.
 */
function removeForeignFiles(extractedPath: string): void {
  const folder = path.dirname(extractedPath);
  const name = path.basename(extractedPath).toLowerCase();
  for (const entry of fs.readdirSync(folder)) {
    const entryName = entry.toLowerCase();
    if (entryName !== name && !(entryName.startsWith(`${name}.`) && /^\d+\.tmp$/.test(entryName.slice(name.length + 1)))) {
      fs.rmSync(path.join(folder, entry), { recursive: true, force: true });
    }
  }
}

/**
 * Outside of a pkg bundle, returns the bundled path unchanged. Inside one (`process.pkg` is set), copies the binary
 * out of the snapshot to `<extractDir>/oibus-citect/<content hash>/` and returns that path.
 *
 * The folder is named after the binary's content, so that several applications on the same machine (two OIBus
 * services, for instance) share one extracted copy per helper version: Windows forbids replacing an executable while
 * it runs, so an already extracted copy is reused, and a new version goes to its own folder. A copy is written to a
 * per-process temporary name first and then renamed into place (atomic on the same volume), so that no process ever
 * spawns a partially written file; when another process won the race, its copy is used.
 *
 * An extracted copy is only ever spawned after its SHA-256 was checked against the bundled binary: a copy that was
 * altered in the extraction folder (which may be writable by other users, as a temporary folder can be) is replaced, and
 * when it cannot be replaced (another process runs it), an error is thrown instead of running it. Any other file found
 * next to it is removed.
 *
 * Exported for this package's own tests — not part of the public API.
 */
export function extractFromPkgSnapshotIfNeeded(bundledPath: string, extractDir: string = defaultExtractDir()): string {
  if (!('pkg' in process)) {
    return bundledPath;
  }
  const content = fs.readFileSync(bundledPath);
  const hash = sha256(content);
  const extractedPath = path.join(extractDir, 'oibus-citect', hash.slice(0, 16), path.basename(bundledPath));
  if (hasHash(extractedPath, hash)) {
    removeForeignFiles(extractedPath);
    return extractedPath;
  }
  fs.mkdirSync(path.dirname(extractedPath), { recursive: true });
  const tempPath = `${extractedPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content);
  try {
    fs.renameSync(tempPath, extractedPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    // Another process extracted (and may already run) the same binary in the meantime: its copy is used, once checked
    if (!fs.existsSync(extractedPath)) {
      throw error;
    }
  }
  if (!hasHash(extractedPath, hash)) {
    throw new Error(`The extracted Citect helper ${extractedPath} does not match the bundled one (SHA-256 mismatch): it was not run`);
  }
  removeForeignFiles(extractedPath);
  return extractedPath;
}

/** Splits the output of the helper into lines. `node:readline` throws, where nothing can catch it, on a line too long for a string. */
class LineSplitter {
  private chunks: Array<Buffer> = [];
  private length = 0;

  /** The lines this chunk completes. Throws when a line is longer than `MAX_LINE_LENGTH`. */
  push(chunk: Buffer): Array<string> {
    const lines: Array<string> = [];
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      this.append(chunk.subarray(start, end));
      lines.push(Buffer.concat(this.chunks, this.length).toString('utf8'));
      this.chunks = [];
      this.length = 0;
      start = end + 1;
    }
    this.append(chunk.subarray(start));
    return lines;
  }

  private append(chunk: Buffer): void {
    this.length += chunk.length;
    if (this.length > MAX_LINE_LENGTH) {
      throw new Error(`line longer than ${MAX_LINE_LENGTH} bytes`);
    }
    this.chunks.push(chunk);
  }
}

/** How long the helper may take to answer a command before its connection is given up, and the error it then fails with */
export interface AnswerLimit {
  delay: number;
  message: string;
  /** Also counts the time the command waits for the previous ones of its connection, instead of starting once they are done */
  immediate?: boolean;
  /** Starts again each time the helper tells that the command goes on */
  restarts?: boolean;
}

interface PendingRequest {
  id: string;
  limit?: AnswerLimit;
  timer?: NodeJS.Timeout;
  resolve: (response: CitectResponse) => void;
  reject: (error: Error) => void;
}

/**
 * Manages exactly one OIBusCitectWindows child process and multiplexes any number of concurrent logical connections over
 * it via a per-connection `id` and a per-request `requestId` for response correlation — responses can arrive out of
 * order across connections. `spawnFn` is injectable so tests can supply a fake child process.
 *
 * A call that does not return cannot be interrupted: it ends with the process running it. Its connection is then given
 * up, and the bridge retired: new connections use another process, and this one is stopped once its other connections,
 * which still work, are closed (see `acquireBridge()` and `releaseBridge()`).
 */
export class CitectBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly abandonedIds = new Set<string>();
  private nextRequestId = 1;
  private stderr = '';

  /** `resolveBinaryPath`: called before each spawn, so that the bundled helper is extracted and checked again under pkg */
  constructor(
    private readonly resolveBinaryPath: () => string = resolveCitectBinaryPath,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  /** Number of connections using this bridge */
  references = 0;
  /** Whether a call that nothing can end is still running in the process: no new connection may use it */
  retired = false;

  get isRunning(): boolean {
    return this.child !== null;
  }

  /** Sends a command of the connection `command.id`. Past its limit, if any, the connection is given up (see `abandon()`). */
  send(command: Record<string, unknown>, limit?: AnswerLimit): Promise<CitectResponse> {
    const id = String(command.id);
    if (this.abandonedIds.has(id)) {
      return Promise.reject(new Error('Not connected'));
    }
    this.ensureStarted();
    const child = this.child!;
    const requestId = String(this.nextRequestId++);
    return new Promise<CitectResponse>((resolve, reject) => {
      const line = JSON.stringify({ ...command, requestId });
      const request: PendingRequest = { id, limit, resolve, reject };
      this.pending.set(requestId, request);
      if (limit?.immediate) {
        this.startTimer(request);
      } else {
        this.startNextTimer(id);
      }
      child.stdin.write(`${line}\n`);
    });
  }

  stop(): void {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.failAll(new Error('Citect helper process was stopped'));
  }

  /** The helper runs the commands of a connection one after the other: the time of a command starts once it is the first one left */
  private startNextTimer(id: string): void {
    for (const request of this.pending.values()) {
      if (request.id === id) {
        this.startTimer(request);
        return;
      }
    }
  }

  private startTimer(request: PendingRequest): void {
    const { id, limit } = request;
    if (limit && !request.timer) {
      request.timer = setTimeout(() => this.abandon(id, new Error(limit.message)), Math.min(limit.delay, MAX_TIMER_DELAY));
    }
  }

  /** Gives up a connection whose command does not return: fails its pending requests, and retires the bridge */
  private abandon(id: string, error: Error): void {
    this.retired = true;
    this.abandonedIds.add(id);
    // Closes the connection should the command end after all. Sent without `requestId`: nothing waits for the answer.
    this.child?.stdin.write(`${JSON.stringify({ command: 'disconnect', id })}\n`);
    for (const [requestId, request] of this.pending) {
      if (request.id === id) {
        this.pending.delete(requestId);
        clearTimeout(request.timer);
        request.reject(error);
      }
    }
  }

  private ensureStarted(): void {
    if (this.child) {
      return;
    }
    this.stderr = '';
    const child = this.spawnFn(this.resolveBinaryPath(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;

    const splitter = new LineSplitter();
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) {
        return;
      }
      let lines: Array<string>;
      try {
        lines = splitter.push(chunk);
      } catch (error) {
        // Nothing tells the end of this answer from the next one: the process is replaced
        this.child = null;
        child.kill();
        this.failAll(new Error(`Citect helper sent an answer that cannot be read: ${(error as Error).message}`));
        return;
      }
      for (const line of lines) {
        this.handleLine(line);
      }
    });
    // Without a listener, an error of these streams (writing to a helper that just exited, for instance) would crash the
    // whole application. The helper can't be used any more: its exit, handled below, fails the pending requests.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => child.kill());
    }
    // Always consumed, so that the helper never blocks on a full stderr pipe
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR_LENGTH);
    });
    // Events of a process already stopped (and maybe replaced by a new one) are ignored: stop() already failed its
    // pending requests, and the ones pending now belong to the new process.
    child.on('error', error => {
      if (this.child !== child) {
        return;
      }
      // Never started, or cannot be killed: the next command starts another one, and this one ends once its stdin is closed
      this.child = null;
      child.stdin.end();
      this.failAll(error);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      const details = this.stderr.trim();
      this.failAll(new Error(`Citect helper exited unexpectedly (code ${code}, signal ${signal})${details ? `: ${details}` : ''}`));
    });
  }

  private handleLine(line: string): void {
    let response: CitectResponse;
    try {
      response = JSON.parse(line) as CitectResponse;
    } catch {
      return;
    }
    const requestId = response.requestId;
    if (!requestId) {
      return;
    }
    if (response.abandoned) {
      this.retired = true;
    }
    const pending = this.pending.get(requestId);
    if (!pending) {
      return;
    }
    if (response.progress) {
      // The command goes on: when its limit is the time without a sign of Citect, it starts again
      if (pending.limit?.restarts) {
        clearTimeout(pending.timer);
        pending.timer = undefined;
        this.startTimer(pending);
      }
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    this.startNextTimer(pending.id);
    pending.resolve(response);
  }

  private failAll(error: Error): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }
}

// One per CtApi.dll: a process can only load one, and two servers may need different versions of it
const sharedBridges = new Map<string, CitectBridge>();
const defaultBridgeFactory = (ctApiDirectory?: string) => new CitectBridge(() => resolveCitectBinaryPath(ctApiDirectory));
let bridgeFactory: (ctApiDirectory?: string) => CitectBridge = defaultBridgeFactory;

/** The bridge of the connections using the CtApi.dll of this directory. To be given back with `releaseBridge()`. */
export function acquireBridge(ctApiDirectory?: string): CitectBridge {
  const key = ctApiDirectory ? path.win32.normalize(ctApiDirectory).replace(/\\+$/, '').toLowerCase() : '';
  let bridge = sharedBridges.get(key);
  if (!bridge || bridge.retired) {
    bridge = bridgeFactory(ctApiDirectory);
    sharedBridges.set(key, bridge);
  }
  bridge.references++;
  return bridge;
}

export function releaseBridge(bridge: CitectBridge): void {
  bridge.references--;
  if (bridge.references > 0) {
    return;
  }
  bridge.stop();
  for (const [key, shared] of sharedBridges) {
    if (shared === bridge) {
      sharedBridges.delete(key);
    }
  }
}

/** Test-only seam: swaps the factory used to create the shared bridges and forgets the current ones */
export function __resetSharedBridgesForTesting(factory?: () => CitectBridge): void {
  for (const bridge of sharedBridges.values()) {
    bridge.stop();
  }
  sharedBridges.clear();
  bridgeFactory = factory ?? defaultBridgeFactory;
}
