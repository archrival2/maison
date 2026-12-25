# Avalonia sample

A small desktop program for screenshots compared across machines (`maison screenshot-app`): one fixed-size,
borderless window (each OS would draw its own title bar) with shapes and a few controls, and no text (each OS has its
own fonts). It needs the .NET 10 runtime (or later) on the machines that start it.

Nothing here is built by the tests or at release. A dev build is a job of its own per platform, producing the binary
(macOS's on a Mac, where the SDK signs it):

```bash
maison run test/fixtures/avalonia-sample --worker <a Linux machine> --type shell --artifacts "test/fixtures/avalonia-sample/out/**" --command "dotnet publish -c Release -r linux-x64 -o out/linux-x64 && dotnet publish -c Release -r win-x64 -o out/win-x64"
maison run test/fixtures/avalonia-sample --worker <a Mac> --type shell --artifacts "test/fixtures/avalonia-sample/out/**" --command "dotnet publish -c Release -r osx-arm64 -o out/osx-arm64"
```

Put the downloaded `out/` folders side by side (`win-x64/`, `osx-arm64/`, `linux-x64/`) and send that folder: each
machine starts its own platform's build (about 25 MB each).

```bash
maison screenshot-app SampleApp --inputs out --settle 2000
```

The pictures are taken by each machine's per-user helper (`maison-helper`, with `features.screenshots` turned on in
its `helper.json`), as the user signed in there; on macOS the helper needs the Screen Recording permission.
