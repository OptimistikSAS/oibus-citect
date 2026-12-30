# Contributing to @oibus/citect

## AVEVA software

The helper builds, and its tests run, without any AVEVA software. Checking it against a real server requires AVEVA's
`CtApi.dll` and a Plant SCADA licence. They come with [AVEVA's own terms](https://www.aveva.com/en/legal/), which you
need to have accepted yourself: this repository grants no right to them. This is information, not legal advice.

Never commit an AVEVA file (`CtApi.dll`, the DLLs that come with it, `CtApi.h` or any other) to this repository,
and never let one reach the build output or the npm package.

## Contributions

Contributions are accepted under the Apache License 2.0. Sign off each commit
(`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/).
