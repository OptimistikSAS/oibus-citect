import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CitectConnection, CitectConnectOptions } from './index';

/**
 * The real helper with a fake CtApi.dll (test/fake-ctapi), which checks what is sent to CtAPI but not how a real Citect
 * answers. To be built first: `npm run build:runtimes` and `npm run build:fake-ctapi`.
 */
const root = path.join(__dirname, '..');
const fakes = path.join(root, 'test', 'fake-ctapi');
const built = [
  path.join(root, 'runtimes', 'win-x64', 'OIBusCitectWindows.exe'),
  path.join(root, 'runtimes', 'win-x86', 'OIBusCitectWindows.exe'),
  path.join(fakes, 'bin', 'CtApi.dll'),
  path.join(fakes, 'bin-x86', 'CtApi.dll'),
  path.join(fakes, 'bin-x86-decorated', 'CtApi.dll')
].every(file => fs.existsSync(file));

const START = '2026-01-01T00:00:00.000Z';
const END = '2026-01-01T00:01:00.250Z';
const FT101 = { tag: 'FT101', cluster: 'C1' };

// Never skipped in CI, where a missing build must be seen
const skip = !built && !process.env.CI ? 'the helpers or the fake CtApi.dll are not built' : false;

for (const [architecture, ctApiDirectory, otherDirectory] of [
  ['x64', path.join(fakes, 'bin'), path.join(fakes, 'bin-x86')],
  ['x86', path.join(fakes, 'bin-x86'), path.join(fakes, 'bin')]
])
  describe(`OIBusCitectWindows (${architecture})`, { skip }, () => {
    let directory: string;
    let connections: Array<CitectConnection>;

    const connect = async (options: CitectConnectOptions = {}) => {
      const connection = await CitectConnection.connect({ ctApiDirectory, ...options });
      connections.push(connection);
      return connection;
    };
    const calls = () => fs.readFileSync(process.env.FAKE_CTAPI_LOG!, 'utf8').trim().split(/\r?\n/);
    const count = (start: string) => calls().filter(call => call.startsWith(start)).length;
    /** Citect keeps the searches left open: each one that started must have been closed */
    const assertSearchesClosed = () =>
      assert.strictEqual(
        count('ctFindClose'),
        calls().filter(call => call.startsWith('ctFindFirstEx') && !call.endsWith(' failed')).length
      );

    const waitFor = async (condition: () => boolean) => {
      for (const start = Date.now(); !condition(); ) {
        assert.ok(Date.now() - start < 10_000, 'nothing happened for 10 s');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oibus-citect-test-'));
      process.env.FAKE_CTAPI_LOG = path.join(directory, 'calls.log');
      connections = [];
    });

    afterEach(async () => {
      await Promise.all(connections.map(connection => connection.disconnect()));
      delete process.env.FAKE_CTAPI_LOG;
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    it('opens a read-only connection without message boxes, and closes it', async () => {
      const connection = await connect({ server: '10.0.0.1', user: 'reader', password: 'secret' });
      assert.strictEqual(connection.info.ctApiPath.toLowerCase(), path.join(ctApiDirectory, 'CtApi.dll').toLowerCase());
      assert.strictEqual(connection.info.architecture, architecture);
      await connection.disconnect();
      assert.deepStrictEqual(calls(), [`ctSetManagedBinDirectory ${ctApiDirectory}`, 'ctOpen 10.0.0.1 reader *** 12', 'ctClose']);
    });

    it('connects to the Citect of the machine without server', async () => {
      await connect();
      assert.strictEqual(calls()[1], 'ctOpen NULL NULL NULL 12');
    });

    it('explains a refused connection, without the password', async () => {
      await assert.rejects(connect({ server: 'refused', user: 'reader', password: 'secret' }), (error: Error) => {
        assert.match(error.message, /^The connection to Citect failed: Windows error 233: .*Check the user, the password/);
        assert.doesNotMatch(error.message, /secret/);
        return true;
      });
    });

    it('gives up a connection that does not answer', async () => {
      await assert.rejects(connect({ server: 'hang', connectionTimeout: 500 }), { message: /^Connection timed out after 500 ms/ });
    });

    it('closes a connection opened after its timeout, while the others go on', async () => {
      const other = await connect();
      await assert.rejects(connect({ server: 'slow', connectionTimeout: 500 }), { message: /^Connection timed out after 500 ms/ });
      assert.strictEqual(count('ctClose'), 0);
      await waitFor(() => count('ctClose') === 1);
      assert.strictEqual((await other.readTrends(START, END, [FT101]))[0].samples.length, 7);
    });

    it('closes a lost connection opened again after the timeout of a read', async () => {
      await connect();
      const connection = await connect({ server: 'slow' });
      await assert.rejects(connection.readTrends(START, END, [{ tag: 'LOST', cluster: 'C1' }]), { message: /Windows error 109/ });
      assert.deepStrictEqual([count('ctOpen'), count('ctClose')], [2, 1]);
      await assert.rejects(connection.readTrends(START, END, [FT101], { timeout: 100 }), { message: /^Read timed out after 100 ms/ });
      await waitFor(() => count('ctClose') === 2);
      assert.strictEqual(count('ctOpen'), 3);
      await assert.rejects(connection.readTrends(START, END, [FT101]), { message: /open a new connection$/ });
    });

    it('shares its CtApi.dll between the connections, however its directory is written', async () => {
      await connect();
      const { info } = await connect({ ctApiDirectory: `${ctApiDirectory.toUpperCase().replaceAll('\\', '/')}//` });
      assert.strictEqual(info.ctApiPath.toLowerCase(), path.join(ctApiDirectory, 'CtApi.dll').toLowerCase());
      assert.deepStrictEqual([count('ctSetManagedBinDirectory'), count('ctOpen')], [1, 2]);
    });

    it('explains a CtApi.dll that cannot be loaded', async () => {
      await assert.rejects(connect({ ctApiDirectory: directory }), { message: `CtApi.dll was not found in ${directory}` });
      await assert.rejects(connect({ ctApiDirectory: 'bin' }), { message: 'The CtAPI directory must be a full path: bin' });
      fs.copyFileSync(path.join(ctApiDirectory, 'CtApi.dll'), path.join(directory, 'CtApi.dll'));
      await assert.rejects(connect({ ctApiDirectory: directory }), {
        message: new RegExp(`^A DLL needed by CtApi\\.dll was not found .*redistributable \\(${architecture}\\)$`)
      });
      fs.copyFileSync(path.join(otherDirectory, 'FakeCtApiDependency.dll'), path.join(directory, 'FakeCtApiDependency.dll'));
      await assert.rejects(connect({ ctApiDirectory: directory }), {
        message: new RegExp(`or a DLL it needs, is not a ${architecture} one`)
      });
    });

    it('finds CtApi.dll in the PATH without directory', async () => {
      const originalPath = process.env.PATH;
      await assert.rejects(connect({ ctApiDirectory: undefined }), { message: /not found in the PATH: set the CtAPI directory/ });
      process.env.PATH = `${ctApiDirectory};${originalPath}`;
      try {
        const connection = await connect({ ctApiDirectory: undefined });
        assert.strictEqual(connection.info.ctApiPath.toLowerCase(), path.join(ctApiDirectory, 'CtApi.dll').toLowerCase());
      } finally {
        process.env.PATH = originalPath;
      }
    });

    it('reads the raw samples of the interval only, both ends included', async () => {
      const connection = await connect();
      const [{ samples, error }] = await connection.readTrends('2026-01-01T00:00:00.250Z', END, [FT101]);
      assert.strictEqual(error, undefined);
      assert.deepStrictEqual(
        samples.map(({ timestamp }) => timestamp),
        [0, 10, 20, 30, 40, 50, 60].map(second => new Date(Date.UTC(2026, 0, 1, 0, 0, second, 250)).toISOString())
      );
      assert.deepStrictEqual(samples[1], { timestamp: '2026-01-01T00:00:10.250Z', value: 10.5, quality: 'good' });
      // The start is not sent, but computed by Citect from the period: (60 s + 1 s of margin) / 9
      assert.match(
        calls().find(call => call.includes('TRNQUERY'))!,
        /^ctFindFirstEx TRNQUERY,1767225660,250,6\.77778\d,10,C1\.FT101,4194572,1\|\|C1$/
      );
      assertSearchesClosed();
    });

    it('reads the quality of the samples', async () => {
      const connection = await connect();
      const [{ samples }] = await connection.readTrends(START, END, [{ tag: 'QUALITY', cluster: 'C1' }]);
      assert.deepStrictEqual(
        samples.map(({ value, quality, partial }) => [value, quality, partial]),
        [
          [12, 'good', undefined],
          [null, 'bad', undefined],
          [null, 'not-available', undefined],
          [null, 'gated', undefined],
          [-1500, 'good', true]
        ]
      );
    });

    it('reports a trend that fails alone, and reads the others', async () => {
      const connection = await connect();
      const results = await connection.readTrends(START, END, [
        { tag: 'GONE', cluster: 'C1' },
        { tag: 'EMPTY', cluster: 'C1' },
        { tag: 'BROKEN', cluster: 'C1' },
        { tag: 'FT101,0', cluster: 'C1' },
        { tag: '' },
        FT101
      ]);
      assert.deepStrictEqual(results.slice(0, 5), [
        { samples: [], error: 'The search failed: Citect error 424 (tag not found)' },
        { samples: [] },
        { samples: [], error: 'The search was interrupted: Citect error 256' },
        { samples: [], error: 'Invalid tag "C1.FT101,0"' },
        { samples: [], error: 'The tag is missing' }
      ]);
      assert.strictEqual(results[5].samples.length, 7);
      assert.strictEqual(count('ctOpen'), 1);
      assertSearchesClosed();
    });

    it('fails the read when the connection is lost, and connects again for the next one', async () => {
      const connection = await connect();
      await assert.rejects(connection.readTrends(START, END, [FT101, { tag: 'LOST', cluster: 'C1' }, FT101]), {
        message: /Windows error 109/
      });
      const [{ samples }] = await connection.readTrends(START, END, [FT101]);
      assert.strictEqual(samples.length, 7);
      assert.deepStrictEqual([count('ctOpen'), count('ctClose')], [2, 1]);
    });

    it('refuses an interval that does not end after its start', async () => {
      const connection = await connect();
      const alarm = { tag: 'LSH101', cluster: 'C1', database: 'DigAlm' } as const;
      const refused = { message: 'The end of the interval must be at least 1 ms after its start' };
      await assert.rejects(connection.readTrends(END, END, [FT101]), refused);
      await assert.rejects(connection.readAlarms(END, START, [alarm]), refused);
      // The same instant once sent, in whole milliseconds
      await assert.rejects(connection.readAlarms('2026-01-01T00:00:00.0001Z', '2026-01-01T00:00:00.0009Z', [alarm]), refused);
      assert.strictEqual(count('ctFindFirstEx'), 0);
    });

    it('sends different instants for the start and the end around 1970', async () => {
      const connection = await connect();
      await connection.readAlarms('1969-12-31T23:59:59.500Z', '1970-01-01T00:00:00.500Z', [
        { tag: 'QUIET', cluster: 'C1', database: 'DigAlm' }
      ]);
      assert.ok(calls().includes('ctFindFirstEx ALMQUERY,DigAlm,C1.QUIET,-1,500,0,500,0.1||NULL failed'));
    });

    it('stops a read that times out between two calls, and keeps the connection', async () => {
      const connection = await connect();
      await assert.rejects(connection.readTrends(START, END, [{ tag: 'SLOW', cluster: 'C1' }], { timeout: 500 }), {
        message: /^Read timed out after 500 ms/
      });
      assertSearchesClosed();
      assert.strictEqual((await connection.readTrends(START, END, [FT101]))[0].samples.length, 7);
      assert.strictEqual(count('ctOpen'), 1);
    });

    it('gives up a connection whose call never ends, without blocking the others', async () => {
      const connection = await connect();
      const other = await connect();
      const stuck = connection.readTrends(START, END, [{ tag: 'STUCK', cluster: 'C1' }], { timeout: 500 });
      const answered = other.readTrends(START, END, [FT101]);
      assert.strictEqual((await answered)[0].samples.length, 7);
      await assert.rejects(stuck, { message: /^Read timed out after 500 ms/ });
      assert.strictEqual((await other.readTrends(START, END, [FT101]))[0].samples.length, 7);
      const replacement = await connect();
      assert.strictEqual((await replacement.readTrends(START, END, [FT101]))[0].samples.length, 7);
    });

    it('reads the states of the alarms in order, with the last one before', async () => {
      const connection = await connect();
      const results = await connection.readAlarms(START, END, [
        { tag: 'LSH101', cluster: 'C1', database: 'DigAlm' },
        { tag: 'QUIET', cluster: 'C1', database: 'DigAlm' },
        { tag: 'LSH101', cluster: 'C1', database: 'AnaAlm' },
        { tag: 'LSH101', cluster: 'C1', database: 'DigAlm,X' as 'DigAlm' }
      ]);
      const state = { on: false, acknowledged: false, disabled: false, multiple: false, state: 0 };
      assert.deepStrictEqual(results, [
        {
          previous: { timestamp: '2025-12-31T23:59:59.999Z', ...state },
          states: [
            { timestamp: '2026-01-01T00:00:01.000Z', ...state, on: true, comment: 'Défaut pompe' },
            { timestamp: '2026-01-01T00:00:02.000Z', ...state, on: true, acknowledged: true },
            { timestamp: '2026-01-01T00:00:03.000Z', ...state, acknowledged: true, multiple: true }
          ]
        },
        { previous: null, states: [] },
        { previous: null, states: [], error: 'The search failed: Citect error 424 (tag not found)' },
        { previous: null, states: [], error: 'Invalid alarm database "DigAlm,X"' }
      ]);
      assert.ok(calls().includes('ctFindFirstEx ALMQUERY,DigAlm,C1.LSH101,1767225600,0,1767225660,250,0.1||NULL'));
      assertSearchesClosed();
    });

    it('finds the trends and the alarms', async () => {
      const connection = await connect();
      const trends = await connection.findTrends();
      assert.deepStrictEqual(trends[0], {
        tag: 'FT101',
        cluster: 'C1',
        description: 'Débit pompe',
        unit: 'm³/h',
        samplePeriod: '00:00:10'
      });
      assert.strictEqual(trends[1].description?.length, 6000, 'a property longer than the first buffer');
      assert.deepStrictEqual(trends[2], { tag: 'FT201', cluster: 'C2', unit: 'm³/h', samplePeriod: '00:00:10' });
      assert.deepStrictEqual(
        (await connection.findTrends({ cluster: 'C1', filter: 'TAG=FT*' })).map(({ tag }) => tag),
        ['FT101']
      );
      assert.ok(calls().includes('ctFindFirstEx Trend|TAG=FT*|C1'));
      assert.deepStrictEqual(await connection.findAlarms(), [
        { tag: 'LSH101', cluster: 'C1', name: 'LSH 101', description: 'Tank level high', category: '3', database: 'DigAlm' }
      ]);
      assertSearchesClosed();
    });

    it('fails a search whose properties cannot be read, instead of leaving them out', async () => {
      const connection = await connect();
      await assert.rejects(connection.findTrends({ filter: 'TAG=BADTAG' }), {
        message: /^The TAG property could not be read: Citect error 281 /
      });
      await assert.rejects(connection.findTrends({ filter: 'TAG=BADCOMMENT' }), {
        message: /^The COMMENT property could not be read: Citect error 281 /
      });
      await assert.rejects(connection.findTrends({ filter: 'TAG=NOTAG' }), {
        message: 'The TAG property could not be read: Citect error 348 (property does not exist)'
      });
      assertSearchesClosed();
    });

    it('limits the size of the results read at the same time by a 32-bit helper', async () => {
      const readers = [await connect(), await connect()];
      const results = await Promise.allSettled(readers.map(reader => reader.findTrends({ filter: 'TAG=BIG' })));
      const errors = results.flatMap(result => (result.status === 'rejected' ? [(result.reason as Error).message] : []));
      assert.deepStrictEqual(
        errors,
        architecture === 'x86' ? ['The results read at the same time are larger than 64 MB: read less data at once, or later'] : []
      );
      // What was read before no longer counts
      for (const reader of readers) {
        assert.strictEqual((await reader.findTrends({ filter: 'TAG=BIG' })).length, 40);
      }
      assertSearchesClosed();
    });
  });

describe('OIBusCitectWindows (both)', { skip }, () => {
  it('calls the functions of a 32-bit CtApi.dll by their decorated names', async () => {
    const connection = await CitectConnection.connect({ ctApiDirectory: path.join(fakes, 'bin-x86-decorated') });
    try {
      assert.strictEqual(connection.info.architecture, 'x86');
      assert.strictEqual((await connection.readTrends(START, END, [FT101]))[0].samples.length, 7);
    } finally {
      await connection.disconnect();
    }
  });

  it('uses a 64-bit and a 32-bit CtApi.dll at the same time', async () => {
    const connections = await Promise.all(
      ['bin', 'bin-x86'].map(name => CitectConnection.connect({ ctApiDirectory: path.join(fakes, name) }))
    );
    try {
      const results = await Promise.all(connections.map(connection => connection.readTrends(START, END, [FT101])));
      assert.deepStrictEqual(results[0], results[1]);
      assert.deepStrictEqual(
        connections.map(({ info }) => info.architecture),
        ['x64', 'x86']
      );
    } finally {
      await Promise.all(connections.map(connection => connection.disconnect()));
    }
  });
});
