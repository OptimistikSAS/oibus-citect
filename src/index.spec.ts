import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { FakeChildProcess } from '../test/fake-child-process';
import { __resetSharedBridgesForTesting, CitectBridge } from './bridge';
import { CitectConnection, toAlarmState, toTrendSamples } from './index';

const START = '2026-01-01T00:00:00.000Z';
const END = '2026-01-01T01:00:00.000Z';

const originalPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: platform });

describe('toTrendSamples', () => {
  it('decodes the quality, and only keeps the values of the good samples', () => {
    assert.deepStrictEqual(
      toTrendSamples([
        [START, 12.5, 0x112],
        [START, 1, 0x111],
        [START, 3, 0x002],
        [START, 3, 0x202],
        [START, 3, 0x302],
        [START, null, 0x112]
      ]),
      [
        { timestamp: START, value: 12.5, quality: 'good' },
        { timestamp: START, value: 1, quality: 'good' },
        { timestamp: START, value: null, quality: 'bad' },
        { timestamp: START, value: null, quality: 'not-available' },
        { timestamp: START, value: null, quality: 'gated' },
        { timestamp: START, value: null, quality: 'bad' }
      ]
    );
  });

  it('leaves out what is not a sample, and tells the ones that may change', () => {
    assert.deepStrictEqual(
      toTrendSamples([
        [START, 0, 0x100],
        [END, 2, 0x1112]
      ]),
      [{ timestamp: END, value: 2, quality: 'good', partial: true }]
    );
  });
});

describe('toAlarmState', () => {
  it('decodes each flag', () => {
    const off = { timestamp: START, on: false, acknowledged: false, disabled: false, multiple: false, state: 0 };
    assert.deepStrictEqual(toAlarmState([START, 0x01]), off);
    assert.deepStrictEqual(toAlarmState([START, 0x03]), { ...off, disabled: true });
    assert.deepStrictEqual(toAlarmState([START, 0x05]), { ...off, multiple: true });
    assert.deepStrictEqual(toAlarmState([START, 0x09, 'Pump']), { ...off, on: true, comment: 'Pump' });
    assert.deepStrictEqual(toAlarmState([START, 0x11, '']), { ...off, acknowledged: true });
    assert.deepStrictEqual(toAlarmState([START, 0xe9]), { ...off, on: true, state: 7 });
  });
});

describe('CitectConnection', () => {
  let lastChild: FakeChildProcess;
  let spawnMock: ReturnType<typeof mock.fn>;
  const info = { ctApiPath: 'C:\\CtApi\\CtApi.dll', ctApiVersion: '8.20.0.0', architecture: 'x64' };

  const connect = async (options?: Parameters<typeof CitectConnection.connect>[0]) => {
    const connectPromise = CitectConnection.connect(options);
    lastChild.respond({ ...lastChild.lastRequest(), ok: true, info });
    return connectPromise;
  };
  const disconnect = async (connection: CitectConnection) => {
    const disconnectPromise = connection.disconnect();
    lastChild.respond({ ...lastChild.lastRequest(), ok: true });
    await disconnectPromise;
  };

  beforeEach(() => {
    spawnMock = mock.fn((_binary: string, _args: Array<string>, _options: unknown) => {
      lastChild = new FakeChildProcess();
      return lastChild;
    });
    setPlatform('win32');
    __resetSharedBridgesForTesting(
      () => new CitectBridge(() => 'binary.exe', spawnMock as unknown as ConstructorParameters<typeof CitectBridge>[1])
    );
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    delete process.env.OIBUS_CITECT_WINDOWS_BINARY;
    __resetSharedBridgesForTesting();
  });

  it('rejects immediately on a non-Windows platform without starting the helper', async () => {
    setPlatform('linux');
    await assert.rejects(CitectConnection.connect(), { message: 'Citect requires Windows' });
    assert.strictEqual(spawnMock.mock.calls.length, 0);
  });

  it('accepts a non-Windows platform when a helper binary is given (development)', async () => {
    setPlatform('linux');
    process.env.OIBUS_CITECT_WINDOWS_BINARY = '/path/to/helper';
    assert.deepStrictEqual((await connect()).info, info);
  });

  it('sends the options of the connection, and exposes the CtApi.dll used', async () => {
    const options = { server: 'SCADA1', user: 'reader', password: 'secret', ctApiDirectory: 'C:\\CtApi', connectionTimeout: 5000 };
    const connection = await connect(options);
    const { id, requestId, ...request } = lastChild.lastRequest();
    assert.deepStrictEqual(request, { command: 'connect', ...options });
    assert.match(id as string, /^[0-9a-f-]{36}$/);
    assert.ok(requestId);
    assert.deepStrictEqual(connection.info, info);
  });

  it('leaves out the empty options', async () => {
    await connect({ server: '', user: '', password: '', ctApiDirectory: '' });
    const { id: _id, requestId: _requestId, ...request } = lastChild.lastRequest();
    assert.deepStrictEqual(request, { command: 'connect' });
  });

  it('releases the shared process when connect() fails', async () => {
    const failing = CitectConnection.connect();
    lastChild.respond({ ...lastChild.lastRequest(), error: 'The connection to Citect failed' });
    await assert.rejects(failing, { message: 'The connection to Citect failed' });
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);

    const unknown = CitectConnection.connect();
    lastChild.respond({ requestId: lastChild.lastRequest().requestId });
    await assert.rejects(unknown, { message: 'Unknown error while connecting' });
    assert.strictEqual(spawnMock.mock.calls.length, 2, 'a fresh process is spawned for the next attempt');
  });

  it('readTrends() returns one result per trend, in order', async () => {
    const connection = await connect();
    const trends = [{ tag: 'FT101', cluster: 'C1' }, { tag: 'GONE', cluster: '' }, { tag: 'EMPTY' }];
    const reading = connection.readTrends(START, END, trends, { timeout: 15_000 });
    const { requestId, ...request } = lastChild.lastRequest();
    assert.deepStrictEqual(request, {
      command: 'readTrends',
      id: lastChild.request(0).id,
      startTime: START,
      endTime: END,
      trends: [{ tag: 'FT101', cluster: 'C1' }, { tag: 'GONE' }, { tag: 'EMPTY' }],
      timeout: 15_000
    });
    lastChild.respond({ requestId, results: [{ samples: [[START, 12, 0x112]] }, { error: 'tag not found' }, { samples: [] }] });
    assert.deepStrictEqual(await reading, [
      { samples: [{ timestamp: START, value: 12, quality: 'good' }] },
      { samples: [], error: 'tag not found' },
      { samples: [] }
    ]);
  });

  it('readAlarms() returns the states of each alarm, and the one before', async () => {
    const connection = await connect();
    const alarms = [
      { tag: 'LSH101', cluster: 'C1', database: 'DigAlm' },
      { tag: 'GONE', database: 'AnaAlm' }
    ] as const;
    const reading = connection.readAlarms(START, END, [...alarms], { period: 1000 });
    const { requestId, ...request } = lastChild.lastRequest();
    assert.deepStrictEqual(request, {
      command: 'readAlarms',
      id: lastChild.request(0).id,
      startTime: START,
      endTime: END,
      alarms,
      period: 1000
    });
    lastChild.respond({ requestId, results: [{ previous: [START, 0x11], states: [[END, 0x09, 'Pump']] }, { error: 'tag not found' }] });
    const state = { on: false, acknowledged: false, disabled: false, multiple: false, state: 0 };
    assert.deepStrictEqual(await reading, [
      {
        previous: { timestamp: START, ...state, acknowledged: true },
        states: [{ timestamp: END, ...state, on: true, comment: 'Pump' }]
      },
      { previous: null, states: [], error: 'tag not found' }
    ]);
  });

  it('findTrends() returns the trends without the properties Citect does not give', async () => {
    const connection = await connect();
    const finding = connection.findTrends({ cluster: 'C1', filter: 'TAG=FT*' }, { timeout: 5000 });
    const { requestId, ...request } = lastChild.lastRequest();
    assert.deepStrictEqual(request, {
      command: 'find',
      id: lastChild.request(0).id,
      table: 'Trend',
      properties: ['TAG', 'CLUSTER', 'COMMENT', 'ENG_UNITS', 'TYPE', 'SAMPLEPER'],
      cluster: 'C1',
      filter: 'TAG=FT*',
      timeout: 5000
    });
    lastChild.respond({
      requestId,
      rows: [
        ['FT101', 'C1', 'Flow', 'm3/h', null, ''],
        ['', 'C1', null, null, null, null]
      ]
    });
    assert.deepStrictEqual(await finding, [{ tag: 'FT101', cluster: 'C1', description: 'Flow', unit: 'm3/h' }]);
  });

  it('findAlarms() looks for the alarms of the given databases', async () => {
    const connection = await connect();
    const finding = connection.findAlarms({ databases: ['DigAlm', 'AnaAlm'] });
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, rows: [['LSH101', 'C1', 'LSH 101', 'Level', '3', null]] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual([lastChild.request(1).table, lastChild.request(2).table], ['DigAlm', 'AnaAlm']);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId });
    assert.deepStrictEqual(await finding, [
      { tag: 'LSH101', cluster: 'C1', name: 'LSH 101', description: 'Level', category: '3', database: 'DigAlm' }
    ]);
  });

  it('rejects when the helper reports a failure, and once closed', async () => {
    const connection = await connect();
    const failing = connection.readTrends(START, END, [{ tag: 'A' }]);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, error: 'Windows error 109' });
    await assert.rejects(failing, { message: 'Windows error 109' });
    await disconnect(connection);
    await assert.rejects(connection.readTrends(START, END, []), { message: 'Connection is closed' });
  });

  it('shares one process per CtApi.dll, stopped with its last connection', async () => {
    const first = await connect({ ctApiDirectory: 'C:\\CtApi' });
    const firstChild = lastChild;
    const second = await connect({ ctApiDirectory: 'c:/ctapi/' });
    assert.strictEqual(spawnMock.mock.calls.length, 1, 'the same directory');
    const other = await connect({ ctApiDirectory: 'C:\\CtApi75' });
    assert.strictEqual(spawnMock.mock.calls.length, 2, 'a process can only load one CtApi.dll');
    const otherChild = lastChild;

    lastChild = firstChild;
    await disconnect(first);
    assert.strictEqual(firstChild.kill.mock.calls.length, 0);
    await disconnect(second);
    assert.strictEqual(firstChild.kill.mock.calls.length, 1);
    assert.strictEqual(otherChild.kill.mock.calls.length, 0);
    lastChild = otherChild;
    await disconnect(other);
    assert.strictEqual(otherChild.kill.mock.calls.length, 1);
  });

  it('disconnect() is idempotent, and releases the process even when it is gone', async () => {
    const connection = await connect();
    const disconnecting = connection.disconnect();
    lastChild.emit('exit', 1, null);
    await disconnecting;
    await connection.disconnect();
    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2);
  });

  it('uses another process for the new connections when the helper gave up on a call still running in it', async () => {
    const connection = await connect();
    const firstChild = lastChild;
    const failing = connection.findTrends();
    firstChild.respond({ requestId: firstChild.lastRequest().requestId, error: 'timed out', abandoned: true });
    await assert.rejects(failing, { message: 'timed out' });
    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    const disconnected = connection.disconnect();
    firstChild.respond({ requestId: firstChild.lastRequest().requestId, ok: true });
    await disconnected;
    assert.strictEqual(firstChild.kill.mock.calls.length, 1);
    assert.strictEqual(lastChild.kill.mock.calls.length, 0, 'the replacement goes on');
  });

  describe('when a call does not return', () => {
    beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
    afterEach(() => mock.timers.reset());

    it('gives up its connection, and uses another process for the new ones', async () => {
      const connection = await connect();
      const other = await connect();
      const firstChild = lastChild;
      const stuck = assert.rejects(connection.readTrends(START, END, [{ tag: 'A' }], { timeout: 30_000 }), {
        message: 'Read timed out after 30000 ms: CtAPI does not respond'
      });
      mock.timers.tick(35_000);
      await stuck;

      const answered = other.readTrends(START, END, [{ tag: 'A' }]);
      firstChild.respond({ requestId: firstChild.lastRequest().requestId, results: [] });
      await answered;

      await connect();
      assert.strictEqual(spawnMock.mock.calls.length, 2);
      await connection.disconnect();
      assert.strictEqual(firstChild.kill.mock.calls.length, 0, 'still used by the other connection');
    });

    it('starts the stall timeout again each time the helper tells it goes on', async () => {
      const connection = await connect();
      const reading = connection.readTrends(START, END, [{ tag: 'A' }], { stallTimeout: 30_000 });
      const { requestId } = lastChild.lastRequest();
      for (let sample = 0; sample < 3; sample++) {
        mock.timers.tick(35_000 - 1);
        lastChild.respond({ requestId, progress: true });
        await new Promise(resolve => setImmediate(resolve));
      }
      lastChild.respond({ requestId, results: [] });
      await reading;

      const stalled = assert.rejects(connection.findTrends({}, { stallTimeout: 1000 }), {
        message: 'Search timed out: Citect did not give anything for 1000 ms'
      });
      mock.timers.tick(6000);
      await stalled;
    });

    it('applies the timeout of connect()', async () => {
      const connecting = assert.rejects(CitectConnection.connect({ connectionTimeout: 1000 }), {
        message: 'Connection timed out after 1000 ms: CtAPI does not respond'
      });
      mock.timers.tick(6000);
      await connecting;
      assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    });

    it('does not wait for it more than 10 s to disconnect', async () => {
      const connection = await connect();
      const running = assert.rejects(connection.readTrends(START, END, [{ tag: 'A' }]), { message: /^Connection closed before / });
      const disconnected = connection.disconnect();
      mock.timers.tick(10_000);
      await disconnected;
      await running;
      assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    });
  });
});
