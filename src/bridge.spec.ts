import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeChildProcess } from '../test/fake-child-process';
import { CitectBridge, extractFromPkgSnapshotIfNeeded, resolveArchitecture, resolveCitectBinaryPath } from './bridge';

const setPkg = (enabled: boolean) => {
  if (enabled) {
    (process as unknown as { pkg?: unknown }).pkg = {};
  } else {
    delete (process as unknown as { pkg?: unknown }).pkg;
  }
};

describe('resolveCitectBinaryPath', () => {
  afterEach(() => {
    delete process.env.OIBUS_CITECT_WINDOWS_BINARY;
    delete process.env.OIBUS_CITECT_EXTRACT_DIR;
    setPkg(false);
    mock.restoreAll();
  });

  it('extracts the helper into OIBUS_CITECT_EXTRACT_DIR when running under pkg', () => {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'citect-extract-dir-test-'));
    const originalArch = process.arch;
    const readFileSync = fs.readFileSync;
    const bundledPath = path.join(__dirname, '..', 'runtimes', 'win-x64', 'OIBusCitectWindows.exe');
    mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, options?: unknown) =>
      file === bundledPath ? Buffer.from('bundled helper') : readFileSync(file, options as BufferEncoding)) as typeof fs.readFileSync);
    Object.defineProperty(process, 'arch', { value: 'x64' });
    process.env.OIBUS_CITECT_EXTRACT_DIR = extractDir;
    setPkg(true);
    try {
      const resolved = resolveCitectBinaryPath();
      assert.strictEqual(path.dirname(path.dirname(resolved)), path.join(extractDir, 'oibus-citect'));
      assert.strictEqual(readFileSync(resolved, 'utf8'), 'bundled helper');
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
  });

  it('returns the OIBUS_CITECT_WINDOWS_BINARY override when set', () => {
    process.env.OIBUS_CITECT_WINDOWS_BINARY = 'C:\\custom\\OIBusCitectWindows.exe';
    assert.strictEqual(resolveCitectBinaryPath(), 'C:\\custom\\OIBusCitectWindows.exe');
  });

  it('resolves the bundled x64 helper', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'x64' });
    try {
      assert.strictEqual(resolveCitectBinaryPath(), path.join(__dirname, '..', 'runtimes', 'win-x64', 'OIBusCitectWindows.exe'));
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });

  it('throws for an unsupported architecture', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    try {
      assert.throws(() => resolveCitectBinaryPath(), /Unsupported architecture/);
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });
});

// Exercised against throwaway scratch folders (not the package's own `runtimes/` folder or the real temp folder).
describe('resolveArchitecture', () => {
  let directory: string;
  const originalPath = process.env.PATH;
  const originalSystemRoot = process.env.SystemRoot;

  /** The start of a DLL: its DOS header, giving where its PE header is, whose first field is its machine type */
  const writeDll = (folder: string, machine: number) => {
    const content = Buffer.alloc(256);
    content.write('MZ', 0, 'latin1');
    content.writeUInt32LE(128, 0x3c);
    content.write('PE\0\0', 128, 'latin1');
    content.writeUInt16LE(machine, 132);
    fs.mkdirSync(path.join(directory, folder), { recursive: true });
    fs.writeFileSync(path.join(directory, folder, 'CtApi.dll'), content);
    return path.join(directory, folder);
  };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'citect-architecture-test-'));
    process.env.SystemRoot = path.join(directory, 'Windows');
    process.env.PATH = '';
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    process.env.SystemRoot = originalSystemRoot;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('is the one of the CtApi.dll of the directory', () => {
    assert.strictEqual(resolveArchitecture(writeDll('a', 0x8664)), 'x64');
    assert.strictEqual(resolveArchitecture(writeDll('b', 0x14c)), 'x86');
  });

  it('is x64 when it cannot be known, for the helper to tell why', () => {
    assert.strictEqual(resolveArchitecture(path.join(directory, 'missing')), 'x64');
    assert.strictEqual(resolveArchitecture(writeDll('arm64', 0xaa64)), 'x64');
    fs.writeFileSync(path.join(directory, 'CtApi.dll'), 'MZ');
    assert.strictEqual(resolveArchitecture(directory), 'x64');
    fs.writeFileSync(path.join(directory, 'CtApi.dll'), Buffer.alloc(256));
    assert.strictEqual(resolveArchitecture(directory), 'x64');
    assert.strictEqual(resolveArchitecture(), 'x64');
  });

  it('is the one of the first CtApi.dll of the PATH without directory', () => {
    const x86 = writeDll('with space', 0x14c);
    const x64 = writeDll('x64', 0x8664);
    process.env.PATH = `;${path.join(directory, 'missing')};"${x86}";${x64}`;
    assert.strictEqual(resolveArchitecture(), 'x86');
    process.env.PATH = `${x64};${x86}`;
    assert.strictEqual(resolveArchitecture(), 'x64');
    writeDll('Windows/SysWOW64', 0x14c);
    assert.strictEqual(resolveArchitecture(), 'x86', 'the system folders come first');
  });

  it('chooses the helper', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'x64' });
    try {
      const helper = resolveCitectBinaryPath(writeDll('b', 0x14c));
      assert.strictEqual(helper, path.join(__dirname, '..', 'runtimes', 'win-x86', 'OIBusCitectWindows.exe'));
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });
});

describe('extractFromPkgSnapshotIfNeeded', () => {
  let scratchDir: string;
  let tmpDir: string;
  let bundledPath: string;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'citect-pkg-test-'));
    tmpDir = path.join(scratchDir, 'tmp');
    bundledPath = path.join(scratchDir, 'OIBusCitectWindows.exe');
    fs.writeFileSync(bundledPath, 'fake binary contents');
  });

  afterEach(() => {
    setPkg(false);
    mock.restoreAll();
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it('returns the bundled path unchanged outside of a pkg bundle', () => {
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), bundledPath);
    assert.strictEqual(fs.existsSync(tmpDir), false);
  });

  it('copies the binary to a folder named after its content when running under pkg', () => {
    setPkg(true);
    const resolved = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.strictEqual(path.dirname(path.dirname(resolved)), path.join(tmpDir, 'oibus-citect'));
    assert.match(path.basename(path.dirname(resolved)), /^[0-9a-f]{16}$/);
    assert.strictEqual(path.basename(resolved), 'OIBusCitectWindows.exe');
    assert.strictEqual(fs.readFileSync(resolved, 'utf8'), 'fake binary contents');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(resolved)), ['OIBusCitectWindows.exe'], 'no temporary file left');
  });

  it('reuses an already extracted copy, which may be running', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    const renameSync = mock.method(fs, 'renameSync');
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), first);
    assert.strictEqual(renameSync.mock.calls.length, 0);
  });

  it('extracts another version of the binary to another folder', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(bundledPath, 'new fake binary contents');
    const second = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.notStrictEqual(second, first);
    assert.strictEqual(fs.readFileSync(second, 'utf8'), 'new fake binary contents');
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'fake binary contents');
  });

  it('uses the copy of another process that won the extraction race', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
      fs.writeFileSync(to, 'fake binary contents');
      throw new Error('EPERM: operation not permitted, rename');
    });
    const resolved = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.strictEqual(fs.readFileSync(resolved, 'utf8'), 'fake binary contents');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(resolved)), ['OIBusCitectWindows.exe'], 'temporary file removed');
  });

  it('replaces an extracted copy that was altered, even with the same size', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(first, 'FAKE BINARY CONTENTS');
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), first);
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'fake binary contents');
  });

  it('refuses an altered copy that cannot be replaced (run by another process)', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(first, 'FAKE BINARY CONTENTS');
    mock.method(fs, 'renameSync', () => {
      throw new Error('EBUSY: resource busy or locked, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /SHA-256 mismatch/);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(first)), ['OIBusCitectWindows.exe'], 'temporary file removed');
  });

  it('refuses the copy of another process that does not match the bundled binary', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
      fs.writeFileSync(to, 'tampered contents');
      throw new Error('EPERM: operation not permitted, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /SHA-256 mismatch/);
  });

  it('throws when the copy cannot be renamed into place', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', () => {
      throw new Error('EACCES: permission denied, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /EACCES/);
  });

  it('removes the other files next to the helper, but not the copy another process is writing', () => {
    setPkg(true);
    const extracted = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    const folder = path.dirname(extracted);
    const addFiles = () => {
      fs.writeFileSync(path.join(folder, 'version.dll'), 'other');
      fs.writeFileSync(`${extracted}.config`, 'other');
      fs.mkdirSync(`${extracted}.local`);
      fs.writeFileSync(path.join(`${extracted}.local`, 'version.dll'), 'other');
      fs.writeFileSync(`${extracted}.123.tmp`, 'being written');
    };
    addFiles();
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), extracted);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['OIBusCitectWindows.exe', 'OIBusCitectWindows.exe.123.tmp']);

    addFiles();
    fs.rmSync(extracted);
    extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['OIBusCitectWindows.exe', 'OIBusCitectWindows.exe.123.tmp']);
  });

  it('extracts to a folder of the Windows account by default, not to the temporary one', () => {
    const originalLocalAppData = process.env.LOCALAPPDATA;
    setPkg(true);
    try {
      process.env.LOCALAPPDATA = path.join(scratchDir, 'local');
      assert.ok(extractFromPkgSnapshotIfNeeded(bundledPath).startsWith(path.join(scratchDir, 'local', 'oibus-citect')));
      delete process.env.LOCALAPPDATA;
      mock.method(os, 'homedir', () => path.join(scratchDir, 'home'));
      assert.ok(extractFromPkgSnapshotIfNeeded(bundledPath).startsWith(path.join(scratchDir, 'home', 'AppData', 'Local', 'oibus-citect')));
    } finally {
      if (originalLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });
});

describe('CitectBridge', () => {
  let lastChild: FakeChildProcess;
  let spawnMock: ReturnType<typeof createSpawnMock>;
  const createSpawnMock = () =>
    mock.fn((_binary: string, _args: Array<string>, _options: unknown) => {
      lastChild = new FakeChildProcess();
      return lastChild as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const createBridge = () => new CitectBridge(() => 'binary.exe', spawnMock as any);

  beforeEach(() => {
    spawnMock = createSpawnMock();
  });

  it('spawns the helper lazily, once, with a hidden window', async () => {
    const bridge = createBridge();
    assert.strictEqual(bridge.isRunning, false);
    const first = bridge.send({ command: 'read', id: 'a' });
    const second = bridge.send({ command: 'read', id: 'b' });
    assert.strictEqual(bridge.isRunning, true);
    assert.strictEqual(spawnMock.mock.calls.length, 1);
    assert.strictEqual(spawnMock.mock.calls[0].arguments[0], 'binary.exe');
    assert.deepStrictEqual(spawnMock.mock.calls[0].arguments[2], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    bridge.stop();
    await assert.rejects(first);
    await assert.rejects(second);
  });

  it('tags every outgoing command with a distinct requestId and resolves by matching it back', async () => {
    const bridge = createBridge();
    const first = bridge.send({ command: 'read', id: 'a' });
    const second = bridge.send({ command: 'read', id: 'b' });

    const req1 = lastChild.request(0);
    const req2 = lastChild.request(1);
    assert.notStrictEqual(req1.requestId, req2.requestId);

    // Answer out of order — the second request's response arrives first.
    lastChild.respond({ requestId: req2.requestId, points: [] });
    lastChild.respond({ requestId: req1.requestId, points: [] });

    assert.deepStrictEqual(await second, { requestId: req2.requestId, points: [] });
    assert.deepStrictEqual(await first, { requestId: req1.requestId, points: [] });
  });

  it('ignores lines that are not JSON, have no requestId or answer no pending request', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    const { requestId } = lastChild.lastRequest();
    lastChild.stdout.write('not json\n');
    lastChild.respond({ error: 'no request id' });
    lastChild.respond({ requestId: 'unknown', ok: true });
    lastChild.respond({ requestId, ok: true });
    assert.deepStrictEqual(await pending, { requestId, ok: true });
  });

  it('fails every pending request when the process exits unexpectedly, with what it wrote to stderr', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    lastChild.stderr.write('Unhandled exception. System.OutOfMemoryException\n');
    await new Promise(resolve => setImmediate(resolve));
    lastChild.emit('exit', 1, null);
    await assert.rejects(pending, {
      message: 'Citect helper exited unexpectedly (code 1, signal null): Unhandled exception. System.OutOfMemoryException'
    });
    assert.strictEqual(bridge.isRunning, false);
  });

  it('spawns a new process for the next command after an unexpected exit', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    lastChild.emit('exit', null, 'SIGTERM');
    await assert.rejects(pending, { message: 'Citect helper exited unexpectedly (code null, signal SIGTERM)' });

    const next = bridge.send({ command: 'read', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
    await next;
  });

  it('fails the commands sent while spawning failed, and spawns again for the next one', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'connect', id: 'a' });
    lastChild.emit('error', new Error('spawn ENOENT'));
    await assert.rejects(pending, { message: 'spawn ENOENT' });
    assert.strictEqual(bridge.isRunning, false);

    const next = bridge.send({ command: 'connect', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, ok: true });
    await next;
  });

  it('replaces a helper that cannot be killed, and closes its stdin', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    const stuckChild = lastChild;
    stuckChild.kill.mock.mockImplementation(() => stuckChild.emit('error', new Error('kill EPERM')));
    stuckChild.stdin.emit('error', new Error('write EPIPE'));
    await assert.rejects(pending, { message: 'kill EPERM' });
    assert.strictEqual(stuckChild.stdin.end.mock.calls.length, 1);

    const next = bridge.send({ command: 'read', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    stuckChild.emit('exit', 0, null);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
    await next;
  });

  it('resolves the bundled helper again before each spawn', async () => {
    try {
      process.env.OIBUS_CITECT_WINDOWS_BINARY = 'first.exe';
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bridge = new CitectBridge(undefined, spawnMock as any);
      const pending = bridge.send({ command: 'read', id: 'a' });
      lastChild.emit('exit', 1, null);
      await assert.rejects(pending);

      process.env.OIBUS_CITECT_WINDOWS_BINARY = 'second.exe';
      const next = bridge.send({ command: 'read', id: 'a' });
      lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
      await next;
      assert.deepStrictEqual(
        spawnMock.mock.calls.map(call => call.arguments[0]),
        ['first.exe', 'second.exe']
      );
    } finally {
      delete process.env.OIBUS_CITECT_WINDOWS_BINARY;
    }
  });

  it('stop() kills the process and rejects anything still pending', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    bridge.stop();
    await assert.rejects(pending, { message: 'Citect helper process was stopped' });
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    assert.strictEqual(bridge.isRunning, false);
  });

  it('ignores the late exit and error events of a stopped process', async () => {
    const bridge = createBridge();
    bridge.send({ command: 'read', id: 'a' }).catch(() => undefined);
    const stoppedChild = lastChild;
    bridge.stop();

    const pending = bridge.send({ command: 'read', id: 'a' });
    stoppedChild.emit('exit', null, 'SIGTERM');
    stoppedChild.emit('error', new Error('kill EPERM'));
    assert.strictEqual(bridge.isRunning, true);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
    await pending;
  });

  it('reads answers split over several chunks, and several answers in one chunk', async () => {
    const bridge = createBridge();
    const first = bridge.send({ command: 'x', id: 'a' });
    const second = bridge.send({ command: 'x', id: 'b' });
    const [answer1, answer2] = [0, 1].map(index =>
      Buffer.from(`${JSON.stringify({ requestId: lastChild.request(index).requestId, error: 'é€' })}\r\n`)
    );
    const all = Buffer.concat([answer1, answer2]);
    // Cut in the middle of the "é"
    const cut = all.indexOf(0xc3) + 1;
    lastChild.stdout.write(all.subarray(0, cut));
    lastChild.stdout.write(all.subarray(cut));
    assert.strictEqual((await first).error, 'é€');
    assert.strictEqual((await second).error, 'é€');
  });

  it('fails the pending requests, instead of the application, when the helper can no longer be written to', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'x', id: 'a' });
    lastChild.stdin.emit('error', new Error('write EPIPE'));
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    lastChild.emit('exit', 3, null);
    await assert.rejects(pending, { message: 'Citect helper exited unexpectedly (code 3, signal null)' });
  });

  it('fails the pending requests, and replaces the helper, when an answer is too long to be read', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'x', id: 'a' });
    const failure = assert.rejects(pending, {
      message: 'Citect helper sent an answer that cannot be read: line longer than 500000000 bytes'
    });
    const chunk = Buffer.alloc(100_000_000, 'a');
    for (let i = 0; i < 6; i++) {
      lastChild.stdout.write(chunk);
    }
    await failure;
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    assert.strictEqual(bridge.isRunning, false);
  });
});
