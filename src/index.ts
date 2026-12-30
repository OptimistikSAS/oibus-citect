import crypto from 'node:crypto';
import {
  acquireBridge,
  AnswerLimit,
  BINARY_ENV_OVERRIDE,
  CitectBridge,
  CitectClientInfo,
  CitectResponse,
  RawAlarmState,
  RawSample,
  releaseBridge
} from './bridge';

export type { CitectArchitecture, CitectClientInfo } from './bridge';

/** How long the helper may take to close a connection, in ms: past it, what the connection was running is not waited for */
const DISCONNECT_TIMEOUT = 10_000;
/** How long the helper may take to answer once the time given to a command has expired, in ms */
const ANSWER_MARGIN = 5_000;

export interface CitectConnectOptions {
  /**
   * Computer to connect to: a Citect display client with `[CtAPI]Remote` set to 1. Its name is needed for an encrypted
   * connection; otherwise prefer an IPv4 address (Citect 8.20 and earlier do not support IPv6). Not set or empty: the
   * Citect running on this machine.
   */
  server?: string;
  /** User of the Citect project, and its password: both needed for a remote computer */
  user?: string;
  password?: string;
  /**
   * Full path of the folder holding CtApi.dll, 64-bit or 32-bit, and the files it needs. Not set or empty: CtApi.dll is
   * looked for in the PATH.
   */
  ctApiDirectory?: string;
  /** Time to connect, in ms. Not set or 0: no timeout. */
  connectionTimeout?: number;
}

/**
 * A CtAPI call cannot be cancelled: a command that times out stops before its next call. After a timeout, disconnect
 * the connection and open a new one, which does not depend on a call that may still be running.
 */
export interface CitectRequestOptions {
  /** Time of the whole request, in ms. Not set or 0: no timeout. */
  timeout?: number;
  /**
   * Time Citect may go without giving anything, in ms, however long the whole request takes: each record read starts it
   * again. Not set or 0: no timeout.
   */
  stallTimeout?: number;
}

export interface CitectAlarmReadOptions extends CitectRequestOptions {
  /**
   * The states of an alarm less than this apart, in ms, may be merged by Citect (`multiple` is then set). Default: 100. A
   * shorter period makes Citect handle more of them.
   */
  period?: number;
}

export interface CitectTrendTag {
  tag: string;
  /** Needed when the project has several clusters */
  cluster?: string;
}

/** The alarm databases that can be queried */
export const CITECT_ALARM_DATABASES = ['DigAlm', 'AnaAlm', 'AdvAlm', 'HResAlm', 'ArgDigAlm', 'TsDigAlm', 'TsAnaAlm'] as const;
export type CitectAlarmDatabase = (typeof CITECT_ALARM_DATABASES)[number];

export interface CitectAlarmTag {
  tag: string;
  /** Needed since Citect 7.5 */
  cluster?: string;
  /** The kind of alarm */
  database: CitectAlarmDatabase;
}

export type CitectQuality = 'good' | 'bad' | 'not-available' | 'gated';

export interface CitectTrendSample {
  /** ISO 8601 UTC instant, with milliseconds */
  timestamp: string;
  /** `null` unless the quality is `good`: Citect then has no value */
  value: number | null;
  quality: CitectQuality;
  /** Set when Citect may still change this sample, as the ones of the current instant: read it again later */
  partial?: boolean;
}

export interface CitectTrendResult {
  /** Empty when the trend has no sample in the interval, or could not be read */
  samples: Array<CitectTrendSample>;
  /** Why the trend could not be read */
  error?: string;
}

/** The state of an alarm from an instant on */
export interface CitectAlarmState {
  /** ISO 8601 UTC instant, with milliseconds. An average when `multiple` is set. */
  timestamp: string;
  on: boolean;
  acknowledged: boolean;
  disabled: boolean;
  /** Whether several changes less than `period` apart were merged into this one, which is the last of them */
  multiple: boolean;
  /**
   * What an alarm which is on tells: for an analog alarm, 1 to 7 for deviation high, deviation low, rate of change, low,
   * high, low low, high high; for a multi-digital one, its tags (A, B and C) as bits. To be ignored for the other databases.
   */
  state: number;
  comment?: string;
}

export interface CitectAlarmResult {
  /**
   * The last state known before the interval, to tell what changed in the first one of the interval; `null` when Citect gives
   * none
   */
  previous: CitectAlarmState | null;
  /** Empty when the alarm did not change in the interval, or could not be read */
  states: Array<CitectAlarmState>;
  /** Why the alarm could not be read */
  error?: string;
}

/** What to look for in the tables of Citect */
export interface CitectFindRequest {
  cluster?: string;
  /** Filter of Citect, such as `TAG=PUMP*` or `TAG=PUMP*;COMMENT=*flow*` */
  filter?: string;
}

export interface CitectFindAlarmsRequest extends CitectFindRequest {
  /** Default: all of them */
  databases?: ReadonlyArray<CitectAlarmDatabase>;
}

/** A trend of the project. A property Citect does not give is left out. */
export interface CitectTrend {
  tag: string;
  cluster?: string;
  description?: string;
  unit?: string;
  /** Kind of trend, as Citect gives it */
  type?: string;
  /** Sampling period, as Citect gives it */
  samplePeriod?: string;
}

/** An alarm of the project. A property Citect does not give is left out. */
export interface CitectAlarm {
  tag: string;
  database: CitectAlarmDatabase;
  cluster?: string;
  name?: string;
  description?: string;
  category?: string;
  area?: string;
}

const TREND_PROPERTIES: Record<keyof CitectTrend, string> = {
  tag: 'TAG',
  cluster: 'CLUSTER',
  description: 'COMMENT',
  unit: 'ENG_UNITS',
  type: 'TYPE',
  samplePeriod: 'SAMPLEPER'
};
const ALARM_PROPERTIES: Record<Exclude<keyof CitectAlarm, 'database'>, string> = {
  tag: 'TAG',
  cluster: 'CLUSTER',
  name: 'NAME',
  description: 'DESC',
  category: 'CATEGORY',
  area: 'AREA'
};

/**
 * Decodes the samples of a trend. Their quality is made of the kind of value (bits 0-3, 0 when there is none), whether it is
 * good (bits 4-7), the quality of the last raw sample (bits 8-11), and whether it is partial (bit 12).
 * Exported for this package's own tests — not part of the public API.
 */
export function toTrendSamples(raw: Array<RawSample>): Array<CitectTrendSample> {
  return raw
    .filter(([, , bits]) => (bits & 0xf) !== 0)
    .map(([timestamp, value, bits]) => {
      const last = (bits >> 8) & 0xf;
      let quality: CitectQuality = 'bad';
      if (((bits >> 4) & 0xf) === 1 && value !== null) {
        quality = 'good';
      } else if (last === 2) {
        quality = 'not-available';
      } else if (last === 3) {
        quality = 'gated';
      }
      return { timestamp, value: quality === 'good' ? value : null, quality, ...(bits & 0x1000 ? { partial: true } : {}) };
    });
}

/** Decodes the state of an alarm. Exported for this package's own tests — not part of the public API. */
export function toAlarmState([timestamp, bits, comment]: RawAlarmState): CitectAlarmState {
  return {
    timestamp,
    on: (bits & 0x08) !== 0,
    acknowledged: (bits & 0x10) !== 0,
    disabled: (bits & 0x02) !== 0,
    multiple: (bits & 0x04) !== 0,
    state: (bits >> 5) & 0x7,
    ...(comment ? { comment } : {})
  };
}

/** The records of a table as objects, without the properties Citect does not give. A record without tag is left out. */
function toRecords<T extends { tag: string }>(rows: Array<Array<string | null>>, properties: Record<string, string>): Array<T> {
  const keys = Object.keys(properties);
  return rows
    .map(row => Object.fromEntries(keys.map((key, index) => [key, row[index]]).filter(([, value]) => value)) as T)
    .filter(record => record.tag);
}

/** How long the helper may take to answer. No limit without timeout. */
function answerLimit(options: CitectRequestOptions, what: string): AnswerLimit | undefined {
  const { timeout, stallTimeout } = options;
  if (stallTimeout && stallTimeout > 0) {
    return {
      delay: stallTimeout + ANSWER_MARGIN,
      message: `${what} timed out: Citect did not give anything for ${stallTimeout} ms`,
      restarts: true
    };
  }
  return timeout && timeout > 0
    ? { delay: timeout + ANSWER_MARGIN, message: `${what} timed out after ${timeout} ms: CtAPI does not respond` }
    : undefined;
}

/**
 * One logical connection to Citect SCADA (AVEVA Plant SCADA), through the CtApi.dll of the machine's owner (this package
 * contains no AVEVA file). The `CitectConnection`s using the same CtApi.dll share a single OIBusCitectWindows child process,
 * spawned lazily on the first `connect()` and stopped once the last of them is closed. Requests on the same connection run
 * one at a time, in call order; requests on different connections run concurrently.
 *
 * The connection is read only: it can neither write a tag nor run Cicode.
 */
export class CitectConnection {
  private closed = false;

  private constructor(
    private readonly id: string,
    private readonly bridge: CitectBridge,
    readonly info: CitectClientInfo
  ) {}

  static async connect(options: CitectConnectOptions = {}): Promise<CitectConnection> {
    if (process.platform !== 'win32' && !process.env[BINARY_ENV_OVERRIDE]) {
      throw new Error('Citect requires Windows');
    }
    const bridge = acquireBridge(options.ctApiDirectory);
    const id = crypto.randomUUID();
    try {
      const response = await bridge.send(
        {
          command: 'connect',
          id,
          server: options.server || undefined,
          user: options.user || undefined,
          password: options.password || undefined,
          ctApiDirectory: options.ctApiDirectory || undefined,
          connectionTimeout: options.connectionTimeout
        },
        answerLimit({ timeout: options.connectionTimeout }, 'Connection')
      );
      if (!response.ok) {
        throw new Error(response.error ?? 'Unknown error while connecting');
      }
      return new CitectConnection(id, bridge, response.info!);
    } catch (error) {
      releaseBridge(bridge);
      throw error;
    }
  }

  /**
   * Reads the raw samples of trends between two ISO 8601 instants, both included: one result per trend, in the order
   * requested. Citect takes one trend per query, so they are read one after the other.
   *
   * A trend that cannot be read has an `error` in its result while the others are still read. The promise only rejects when
   * the whole read failed (timeout, lost connection...); after a lost connection, the next request connects again. A result
   * larger than 256 MB is refused; with a 32-bit CtApi.dll, the ones read at the same time through it share a limit of 64 MB.
   */
  async readTrends(
    startTime: string,
    endTime: string,
    trends: Array<CitectTrendTag>,
    options: CitectRequestOptions = {}
  ): Promise<Array<CitectTrendResult>> {
    const response = await this.request(
      {
        command: 'readTrends',
        startTime,
        endTime,
        trends: trends.map(({ tag, cluster }) => ({ tag, cluster: cluster || undefined })),
        timeout: options.timeout
      },
      answerLimit(options, 'Read')
    );
    return (response.results ?? []).map(({ samples, error }) => ({
      samples: toTrendSamples(samples ?? []),
      ...(error !== undefined ? { error } : {})
    }));
  }

  /**
   * Reads the states of alarms between two ISO 8601 instants, both included, each with the last one known before: one result
   * per alarm, in the order requested. It fails as `readTrends()` does.
   *
   * Citect gives a state each time anything changes in it: two in a row can be the same but for `disabled` or `comment`.
   */
  async readAlarms(
    startTime: string,
    endTime: string,
    alarms: Array<CitectAlarmTag>,
    options: CitectAlarmReadOptions = {}
  ): Promise<Array<CitectAlarmResult>> {
    const response = await this.request(
      {
        command: 'readAlarms',
        startTime,
        endTime,
        alarms: alarms.map(({ tag, cluster, database }) => ({ tag, cluster: cluster || undefined, database })),
        period: options.period,
        timeout: options.timeout
      },
      answerLimit(options, 'Read')
    );
    return (response.results ?? []).map(({ previous, states, error }) => ({
      previous: previous ? toAlarmState(previous) : null,
      states: (states ?? []).map(toAlarmState),
      ...(error !== undefined ? { error } : {})
    }));
  }

  /** The trends of the project, all of them by default */
  async findTrends(request: CitectFindRequest = {}, options: CitectRequestOptions = {}): Promise<Array<CitectTrend>> {
    return toRecords<CitectTrend>(await this.find('Trend', TREND_PROPERTIES, request, options), TREND_PROPERTIES);
  }

  /** The alarms of the project, all of them by default. The timeouts apply to each database. */
  async findAlarms(request: CitectFindAlarmsRequest = {}, options: CitectRequestOptions = {}): Promise<Array<CitectAlarm>> {
    const alarms: Array<CitectAlarm> = [];
    for (const database of request.databases ?? CITECT_ALARM_DATABASES) {
      const rows = await this.find(database, ALARM_PROPERTIES, request, options);
      for (const record of toRecords<Omit<CitectAlarm, 'database'>>(rows, ALARM_PROPERTIES)) {
        alarms.push({ ...record, database });
      }
    }
    return alarms;
  }

  private async find(
    table: string,
    properties: Record<string, string>,
    request: CitectFindRequest,
    options: CitectRequestOptions
  ): Promise<Array<Array<string | null>>> {
    const response = await this.request(
      {
        command: 'find',
        table,
        properties: Object.values(properties),
        cluster: request.cluster || undefined,
        filter: request.filter || undefined,
        timeout: options.timeout
      },
      answerLimit(options, 'Search')
    );
    return response.rows ?? [];
  }

  private async request(command: Record<string, unknown>, limit?: AnswerLimit): Promise<CitectResponse> {
    if (this.closed) {
      throw new Error('Connection is closed');
    }
    const response = await this.bridge.send({ ...command, id: this.id }, limit);
    if (response.error) {
      throw new Error(response.error);
    }
    return response;
  }

  async disconnect(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.bridge.send(
        { command: 'disconnect', id: this.id },
        { delay: DISCONNECT_TIMEOUT, message: 'Connection closed before Citect answered', immediate: true }
      );
    } catch {
      // Best-effort: the helper may already be gone (crash, prior stop). Either way this connection's slot on the
      // shared bridge is released below.
    } finally {
      releaseBridge(this.bridge);
    }
  }
}
