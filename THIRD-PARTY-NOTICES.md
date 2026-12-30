# Third-Party Notices

This package is licensed under the Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Bundled third-party components: none

The published Windows binaries (`OIBusCitectWindows.exe`, in `runtimes/win-x64` and `runtimes/win-x86`) are built from this
repository's own source only (the `.cs` files at its root). They target .NET Framework 4.8, which is part of Windows:
no .NET runtime and no third-party library is embedded in them.

The `Microsoft.NETFramework.ReferenceAssemblies` NuGet package (MIT License, Copyright (c) .NET
Foundation and Contributors) is used at build time only, to compile against .NET Framework 4.8. None
of its files is shipped.

## AVEVA CtAPI: not included

No AVEVA file is included in this package, in its binary, in its git repository or in its build.
The helper loads `CtApi.dll` at runtime from the machine, where its owner put it under their own agreement
with AVEVA, and binds its functions by name. The `CtApi.dll` of the tests (`test/fake-ctapi`) is a
fake written for this repository from AVEVA's public documentation; it is not shipped either. What this requires of you:
[README.md](README.md#requirements).
