# @oibus/citect

A Windows-only npm package that reads the trends and the alarm history of Citect SCADA (now AVEVA Plant SCADA), and
lists the trends and alarms of its projects: a small .NET Framework console app driving CtAPI, plus the TypeScript driver
(`src/index.ts`) that spawns and talks to it.

The calling process spawns this package's helper itself as a local child process on demand, talks to
it over a small stdio JSON protocol, and stops it once its last connection is closed.

> **Not verified against a real Citect server yet.** It was written from AVEVA's public documentation, and is tested with
> a fake `CtApi.dll`. See [Development](#development).

> **Not affiliated with AVEVA.** This package is not affiliated with, sponsored by or endorsed by
> AVEVA Group Limited. AVEVA, Citect, CitectSCADA and Plant SCADA are trademarks of AVEVA Group Limited or its
> subsidiaries, used here only to say what the package connects to.

## Licence, and what is not included

This repository is licensed under the **Apache License 2.0**: see [LICENSE](LICENSE) and
[NOTICE](NOTICE). The published binary embeds no third-party code (see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)).

**No AVEVA file is included**, anywhere: not in this repository, its CI, the npm package or the
helper. The helper loads the `CtApi.dll` of the machine at runtime, and binds its functions by name. This DLL is licensed
by AVEVA to the machine's owner; this package neither includes it nor grants any right to it. If you redistribute this
package, do not add any AVEVA file to it.

## Requirements

On the machine running the package:

- Windows x64 (`os: ["win32"]` in `package.json`: npm refuses to install it elsewhere), with .NET
  Framework 4.8, which is part of Windows 10 (1903 and later), Windows 11 and Windows Server 2022
  and later (installable on Windows Server 2016 and 2019).
- **`CtApi.dll`**, 64-bit or 32-bit, and all the files that come with it, in one folder. The 64-bit ones are in
  `Extras\CtAPI\CtAPI.x64.Redist.zip` on the installation media of the recent versions, or in the `Bin (x64)` folder of
  an installed Plant SCADA; the 32-bit ones in the `Bin` folder of an installed Citect. Prefer the ones of the version of
  the server, and the 64-bit ones when there is a choice.
- The Microsoft Visual C++ redistributable of the same architecture as `CtApi.dll` (2015-2022 for the recent versions).

On the Citect side, to connect from another machine:

- `Remote=1` in the `[CtAPI]` section of the `Citect.ini` file of the computer to connect to.
- A user of the project, with a password: a remote connection without them is refused.
- An available licence for each connection: check it with your AVEVA distributor.
- The recent versions encrypt the communications by default. Give then the name of the server rather than its address, and
  see AVEVA's documentation for what the client machine needs.

## Install

```bash
npm install @oibus/citect
```

```ts
import { CitectConnection } from '@oibus/citect';

const connection = await CitectConnection.connect({
  server: '10.0.0.12', // not set: the Citect running on this machine
  user: 'oibus',
  password: '...',
  ctApiDirectory: String.raw`C:\CtAPI`, // not set: CtApi.dll is looked for in the PATH
  connectionTimeout: 15_000
});
// connection.info: { ctApiPath: 'C:\\CtAPI\\CtApi.dll', ctApiVersion: '...', architecture: 'x64' }

const [flow] = await connection.readTrends(
  '2026-01-01T00:00:00.000Z',
  '2026-01-01T01:00:00.000Z',
  [{ cluster: 'Cluster1', tag: 'FT101' }],
  { timeout: 60_000 }
);
// flow: { samples: [{ timestamp: '2026-01-01T00:00:00.000Z', value: 12.5, quality: 'good' }, ...] }

const [level] = await connection.readAlarms('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', [
  { cluster: 'Cluster1', tag: 'LSH101', database: 'DigAlm' }
]);
// level: { previous: { on: false, ... }, states: [{ timestamp: '...', on: true, acknowledged: false, ... }, ...] }

await connection.disconnect();
```

The connection is **read only** (`CT_OPEN_READ_ONLY`): it can neither write a tag nor run Cicode.

### 64-bit and 32-bit `CtApi.dll`

A 64-bit application can use both: `CtApi.dll` is loaded by the helper, which is a process of its own. The package holds a
64-bit and a 32-bit helper, and starts the one of the architecture of the `CtApi.dll` found, which `connection.info` gives.
There is nothing to set. A 32-bit helper has less memory, hence a lower limit on the size of a result (see
[Errors](#errors)).

## Reading trends

`readTrends(startTime, endTime, trends, options)` returns the **raw samples** between two ISO 8601 instants, **both
included**: neither interpolated, averaged nor condensed (`TRNQUERY` with the raw data display mode). There is one result
per trend, in the order requested. Citect takes one trend per query: they are read one after the other.

| `quality`       | Meaning                                      | `value`  |
| --------------- | -------------------------------------------- | -------- |
| `good`          |                                              | a number |
| `bad`           | The sample is bad                            | `null`   |
| `not-available` | Nothing was recorded, such as a server down  | `null`   |
| `gated`         | The trend was disabled by its trigger        | `null`   |

A sample has `partial: true` when Citect says it may still change, as the latest ones may: read them again later.

## Reading alarms

`readAlarms(startTime, endTime, alarms, options)` returns the states of alarms (`ALMQUERY`) between two instants, both
included. Each alarm is given with its `database`: `DigAlm`, `AnaAlm`, `AdvAlm`, `HResAlm`, `ArgDigAlm`, `TsDigAlm` or
`TsAnaAlm`. Each result has:

- `states`: one per change, with `on`, `acknowledged`, `disabled`, `state` (which alarm of an analog or multi-digital one
  is on) and `comment`. Two in a row can have the same `on`: an acknowledgement is a state too.
- `previous`: the last state Citect gives before the interval, or `null`. It tells whether the first state of the
  interval turned the alarm on.

Citect merges the changes of an alarm less than `period` ms apart (100 by default) into one state, with `multiple: true`
and an average timestamp.

## Finding trends and alarms

```ts
await connection.findTrends({ cluster: 'Cluster1', filter: 'TAG=FT*' });
// [{ tag: 'FT101', cluster: 'Cluster1', description: 'Pump 3 flow', unit: 'm3/h', samplePeriod: '...' }, ...]
await connection.findAlarms({ databases: ['DigAlm', 'AnaAlm'] });
// [{ tag: 'LSH101', cluster: 'Cluster1', name: 'LSH 101', description: '...', database: 'DigAlm', ... }, ...]
```

Without argument, they return everything. `filter` is one of Citect: `PROPERTY=value` conditions separated by `;`, with `*`
as wildcard. The properties that this version of Citect does not have, or that are empty, are left out.

## Errors

- A trend or an alarm that cannot be read has an `error` in its result; the others are still read. One without anything
  in the interval has no `error`, and an empty list.
- The promise rejects when the whole request fails: timeout, lost connection, or a result larger than 256 MB. With a
  32-bit `CtApi.dll`, the limit is 64 MB for all the results read at the same time through it: the request going past it
  is refused, unless its own result is smaller than 1 MB. CtAPI gives a Windows error code for a lost connection, and a
  Citect one when only the request is refused. After a lost connection, the next request connects again.
- A search interrupted by an error is never taken for a complete one. A property that cannot be read fails it too, unless
  Citect says that it does not exist.
- An interval whose end is not at least 1 ms after its start is refused: such a query was seen to crash `CtApi.dll`.

## Timeouts

- `connectionTimeout` (ms) of `connect()`, and `timeout` (ms) of the other methods (for each database with `findAlarms()`):
  the time of the whole request, enforced by the helper. A CtAPI call cannot be cancelled: on expiry the request stops
  before its next call, and the promise rejects within a second, even when the current call goes on.
- `stallTimeout` (ms): how long Citect may go without giving anything, however long the whole request takes. Each record
  read starts it again.

Not set (or 0): no timeout. The driver itself waits 5 s more, for a helper that would not answer.
`disconnect()` stops what the connection is still running before its next call, and gives it up after 10 s.

A call that does not return cannot be interrupted: only the end of the process running it ends it. So
when one is still running after a timeout, the driver **retires** the helper process: the other
connections it holds keep working, new connections get a new process, and the old one is stopped with its
last connection. Should the call end after all, its connection to Citect is closed. After a timeout, disconnect the
connection and open a new one.

## Architecture

A .NET Framework helper process, spawned lazily on the first `connect()` call and stopped
once the last open connection disconnects, multiplexes any number of concurrent logical connections
over one stdio JSON protocol: each connection is tracked by a UUID `id`, and every request/response
carries a `requestId` so responses (which can arrive out of order across connections) get matched
back to the right caller. Commands on the same connection id run in strict arrival order, while
commands on different connection ids run concurrently. When stdin closes, the process drains all
in-flight work before exiting, for 30 s at most.

A process can only load one `CtApi.dll`: there is **one helper process per `ctApiDirectory`**, so that servers of different
versions or architectures can be read with their own DLL. Each logical connection has its own CtAPI connection.

If the helper exits unexpectedly, every pending request is rejected with its exit code and the end of
what it wrote to stderr.

## Works inside a `pkg`-bundled application too

Inside a [`@yao-pkg/pkg`](https://github.com/yao-pkg/pkg) bundle, paths resolved relative to
`__dirname` point into pkg's virtual snapshot filesystem: `fs` reads them, but
`child_process.spawn()` needs a real file. So when `process.pkg` is set, the driver
extracts the embedded helper to `<extract dir>/oibus-citect/<content hash>/OIBusCitectWindows.exe` and spawns
it from there. The extract dir is the folder named by the `OIBUS_CITECT_EXTRACT_DIR` environment variable,
or else the local application data folder of the Windows account running the process (`%LOCALAPPDATA%`),
which other users cannot write to. An extracted copy is only spawned once its SHA-256 matches the embedded helper. When
`OIBUS_CITECT_EXTRACT_DIR` is set, point it to a folder only the service account can write to.

The same care applies to `ctApiDirectory`: the DLLs of this folder run with the rights of the application.

The consuming application still needs to tell `pkg` to embed the helper. Add the `runtimes`
folder to its `pkg.assets`:

```json
"pkg": {
  "assets": ["node_modules/@oibus/citect/runtimes/**/*"]
}
```

## Protocol

Newline-delimited JSON on stdin/stdout, requests/responses correlated by `requestId`. `ok` only ever
appears on `connect`/`disconnect`; the other responses carry no `ok` at all — `error`'s presence is
the only failure signal, and `"abandoned": true` next to it tells that a call to CtAPI is still
running (see [Timeouts](#timeouts)). While a command goes on, `"progress": true` is sent at most once per
second: it is not the response yet. Samples are sent as `[timestamp, value, quality]` and alarm states as
`[timestamp, value, comment]`, with the quality and the value of CtAPI as they are: the TypeScript side decodes them.

```jsonc
{"requestId":"1","command":"connect","id":"<connection-uuid>","server":"10.0.0.12","user":"oibus","password":"...","ctApiDirectory":"C:\\CtAPI","connectionTimeout":15000}
{"requestId":"2","command":"readTrends","id":"<connection-uuid>","startTime":"2026-01-01T00:00:00.000Z","endTime":"2026-01-01T01:00:00.000Z","trends":[{"cluster":"Cluster1","tag":"FT101"}],"timeout":60000}
{"requestId":"3","command":"readAlarms","id":"<connection-uuid>","startTime":"2026-01-01T00:00:00.000Z","endTime":"2026-01-01T01:00:00.000Z","alarms":[{"cluster":"Cluster1","tag":"LSH101","database":"DigAlm"}],"period":100}
{"requestId":"4","command":"find","id":"<connection-uuid>","table":"Trend","filter":"TAG=FT*","properties":["TAG","CLUSTER"]}
{"requestId":"5","command":"disconnect","id":"<connection-uuid>"}
```

Responses:

```jsonc
{"requestId":"1","ok":true,"info":{"ctApiPath":"C:\\CtAPI\\CtApi.dll","ctApiVersion":"...","architecture":"x64"}}
{"requestId":"2","results":[{"samples":[["2026-01-01T00:00:00.000Z",12.5,274]]}]}
{"requestId":"3","results":[{"previous":["2025-12-31T22:10:00.000Z",17],"states":[["2026-01-01T00:12:00.000Z",9,"Pump 3"]]}]}
{"requestId":"4","rows":[["FT101","Cluster1"]]}
{"requestId":"5","ok":true}
{"requestId":"6","results":[{"error":"The search failed: Citect error 424 (tag not found)"}]}
{"requestId":"7","error":"Read timed out after 60000 ms","abandoned":true}
```

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) before working on the helper.

The helper builds with the .NET 11 SDK (it targets .NET Framework 4.8 through Microsoft's reference assemblies package).
Node/npm versions are pinned in `package.json`'s `devEngines` field.

```bash
npm install                 # dev dependencies (typescript, tsx, @types/node)
npm run build               # tsc -> dist
npm run build:runtimes      # the helpers, into runtimes/win-x64/ and runtimes/win-x86/ (what gets published)
npm run build:fake-ctapi    # the fake CtApi.dll of the tests (needs the Visual C++ build tools)
npm run typecheck           # everything, specs included
npm test                    # unit tests, and the helper with the fake CtApi.dll once both are built
```

The fake `CtApi.dll` (`test/fake-ctapi`) checks the queries sent, that every search is closed, and how each error is handled. It
cannot tell how a real Citect behaves. The helper is tested with a 64-bit and a 32-bit one. Before each release, check on a
real server:

- the samples of a trend and the states of an alarm against what the Citect client shows, bad samples included;
- that reading an interval without data, and an unknown tag, end as described in [Errors](#errors);
- that the read goes on after a restart of the server;
- the properties given by `findTrends()` and `findAlarms()`, and accented characters in them. The ones this version of Citect
  does not have must be left out, not fail the search.

## Release

Releases are made from GitHub, without running or tagging anything on a computer. As in OIBus,
[release-please](https://github.com/googleapis/release-please) prepares the version and the changelog in a
**release pull request** (`.github/workflows/release-please.yml`). Merging it starts the **Publish** workflow
(`.github/workflows/publish.yml`), which publishes this version on npm, after an approval on GitHub and one on npm,
and creates a GitHub release holding the same package.

### Publish a version

1. **Merge the release pull request**, named `chore(main): release <version>`. It is opened, then updated, each
   time a `fix` or a `feat` is merged into `main`, and changes `package.json`, `package-lock.json` and
   `CHANGELOG.md`. Click **Approve workflows to run** in it to start the CI, then approve and merge it, once the helper has
   been checked on a real Citect server (see [Development](#development)).
2. **Approve on GitHub**: a reviewer of the `npm` environment approves the `publish` job, which stages the
   version on npm.
3. **Approve on npm**: a maintainer approves the version with two-factor authentication, in the Staged Packages
   tab of npmjs.com. npm then scans it for malware: it can be installed after about 5 minutes, sometimes more.
4. **Nothing more to do**: once npm serves the package, the workflow creates the `v*` tag and the GitHub
   release, with the package and the changelog of the version.

The workflow can also be started by hand, to try again after a failure: in **Actions > Publish**, click **Run
workflow** on `main`. It publishes all that is on `main`, including what the changelog does not list yet.

Do not change the version, the changelog or the tags by hand: a change of `CHANGELOG.md` starts the workflow, which
refuses a version that already has a tag.

### Choose the version

The version is computed from the [Conventional Commits](https://www.conventionalcommits.org) merged since the last
release: a `fix` bumps the patch, a `feat` the minor, and a breaking change (`feat!`, `fix!`...) the major. Other
types (`ci`, `docs`, `chore`...) do not open a release pull request by themselves.

To choose it instead, run the workflow in **Actions > Release pull request** with the version, e.g. `1.1.0-beta.0`,
then merge the pull request before anything else: the next change merged into `main` brings back the computed
version. A pre-release version goes to the `next` dist-tag of npm instead of `latest`. After one, type the final
version in the same way. When nothing but the version changes, merge a commit with the footer
`Release-As: <version>` instead, since release-please needs a commit to release.

### When something goes wrong

| What happens                                    | What to do                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| The version is already on npm                   | Merge the release pull request first: npm never accepts a version twice    |
| The tag already exists                          | Have an administrator delete it if it was created by mistake               |
| No release pull request is opened               | Check that a `fix` or a `feat` was merged, and that the last one is published |
| `publish` cannot authenticate on npm            | Compare the trusted publisher with the settings below                      |
| `github-release` stops after waiting one hour   | Approve the version on npm, then re-run this job within 7 days             |
| npm blocks the version after its scan           | Appeal from the notification of npm: no tag or release is created          |
| The staged version must not be released         | Reject it on npm, cancel the workflow, merge the fix and start it by hand  |
| A faulty version has been released              | Deprecate it with `npm deprecate`, and publish a fixed one                 |

### Settings it relies on

On GitHub, in the settings of the repository:

- **Environments > `npm`**: required reviewers, deployments from the `main` branch only, no bypass for the
  administrators.
- **Rules**: `main` only changes through a reviewed pull request that passes the CI, and a `v*` tag cannot be
  moved or deleted. The workflow has to be allowed to create these tags.
- **Actions > General**: read-only workflow token by default, and GitHub Actions allowed to create pull requests,
  for the release pull request.

On npmjs.com, in the settings of the package:

- **Trusted publisher**: GitHub Actions, repository `OptimistikSAS/oibus-citect`, workflow `publish.yml`,
  environment `npm`, allowed to stage a version but not to publish it directly. The environment and the
  allowed actions can be edited. Another repository or workflow file needs a new publisher, which expires when
  it has not published within 2 days: create it right before a release.
- **Publishing access**: two-factor authentication required, and tokens that bypass it disallowed.

In the settings of the `oibus` organization, two-factor authentication is enforced for its members.

### How the workflow is built

It has three jobs, so that nothing installed from npm ever runs with the right to publish:

- `build`, on a Windows runner, with read access only:
  1. `npm run build:runtimes` — the helper.
  2. `npm run build` (the TypeScript side), then the tests, with the fake `CtApi.dll`.
  3. `npm pack`: the tarball is handed over to the next jobs.
- `publish`, which holds the OIDC token of npm Trusted Publishing: it installs nothing, and only runs
  `npm stage publish` on this tarball (scoped public package — `publishConfig.access` in `package.json`
  is already set to `"public"`).
- `github-release`, with the right to write to the repository: it checks that npm serves this very tarball,
  then creates the tag and the release.

The actions are pinned to a commit: a tag can be moved.

`dist/` and `runtimes/` are gitignored (built fresh by CI at publish time, never committed).
