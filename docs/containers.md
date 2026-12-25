# Container workers and cross-build targets

This page is for pool owners who run a worker in a container, publish programs for several targets, or build
multi-arch container images. After reading it you can add a Linux container as a worker, add cross toolchains, and
build `release` and `container-image` jobs across the pool.

## A worker in a container

A container can be a worker of its own, with its own facts. On an Apple-silicon Mac, an arm64 Linux container is a
native linux-arm64 machine. It registers like any worker, with its own key from a join code. It reports
`container=podman` or `container=docker` among its facts, and it takes the jobs that its OS, CPU and tools fit.

The image, `deploy/container/Containerfile`, holds the toolchains: the .NET SDK, Node, and what Native AOT links
with on Linux (clang, zlib, objcopy). Maison itself is not in the image. The container runs a Maison checkout
mounted from the host, so an update needs no new image. The entry point builds that checkout for the container's
OS and CPU when it changed, then runs the worker.

Jobs' repositories and workspaces go to `/work`. Make it a volume on the container's own disk: a shared host folder
is slower for builds.

### Before you start

The container reaches the coordinator on the host as `host.containers.internal`. Add that name to `allowedHosts` in
the coordinator's `coordinator.json`, so the coordinator answers to it and puts it in its certificate. Then make a
join code on a machine with an owner key: `maison worker join-code`.

### Set it up with Podman on a Mac

Podman on a Mac runs containers in a VM, which shares only the folder the container uses:

```bash
DIR=/path/to/maison-container          # the host folder the container mounts
podman machine init maison-arm --cpus 4 --memory 4096 -v $DIR:$DIR
podman machine start maison-arm
podman build -t maison-worker -f deploy/container/Containerfile deploy/container
git clone URL $DIR/maison && git -C $DIR/maison checkout --detach TAG
mkdir -p $DIR/home
# Enrol with the join code.
podman run --rm --init --userns=keep-id:uid=1000,gid=1000 -v $DIR:$DIR \
  -e MAISON_CHECKOUT=$DIR/maison -e MAISON_HOME=$DIR/home maison-worker \
  init --url https://host.containers.internal:7878 --join CODE --id mac-mini-arm --labels container
# Run it.
podman run -d --init --name maison-arm-worker --restart=always \
  --userns=keep-id:uid=1000,gid=1000 -v $DIR:$DIR -v maison-arm-work:/work \
  -e MAISON_CHECKOUT=$DIR/maison -e MAISON_HOME=$DIR/home maison-worker
```

A coordinator with `"tls": "off"` takes `http://` in the `--url` instead.

`--userns=keep-id:uid=1000,gid=1000` maps the host user who owns the folder onto the container's `maison` user.
Only Podman needs it. Docker and OrbStack map ownership themselves and take the same commands without it, with
`docker` in place of `podman`.

The image runs the worker under tini, which reaps the processes that jobs leave behind. `--init` does the same with
Podman's own init when the image is older. An image built without tini collects those processes as zombies until no
process can start: rebuild the image, then run it again with `--replace`.

### Update it

The image's .NET SDK is set with `--build-arg DOTNET_SDK=11.0`, the default. A new SDK needs a new image: build it,
then run the same `podman run` with `--replace`.

Updating Maison is one command from the host. It checks out the version, restarts the container and waits until the
worker reports that version:

```bash
scripts/container-update.sh TAG /path/to/maison-container maison-arm-worker
```

After the Mac restarts, something must start the VM and the container: a launchd agent, a systemd unit, or the
container engine's own start at login. Without one, the worker stays offline until they are started.

## Cross-build targets: what the probes prove

The `dotnet-aot` tool has one capability per .NET Native AOT target: `win-x64`, `win-arm64`, `linux-x64`,
`linux-arm64`, `osx-x64` and `osx-arm64`. Each one is a tiny real publish for that target
(`plugins/tools/dotnet-aot/probe`), run as the account jobs run under. A target counts only when its publish worked.

Native AOT builds only for the OS the machine runs, so the worker tries only that OS's targets. The results are real
builds, so the worker keeps them for a week per install. Run `maison worker rescan WORKER` to probe again, for
example after adding a toolchain.

`maison release PATH`, or the MCP tool `release`, publishes a program for several targets in one call. Each target
goes to a machine that proved it can build it, with no machine named. The outputs come back one folder per target,
in the folder `-o DIR` names.

With `--tests`, a target built on a machine of its own kind, the same OS and CPU, also runs the test project there.
The log of each piece says whether its tests ran. If they didn't, the log says what the machine was.

## Add a cross toolchain

Each OS adds the other targets in its own way:

- Windows builds ARM64 from x64 with the Visual Studio component "MSVC ARM64/ARM64EC build tools"
  (`Microsoft.VisualStudio.Component.VC.Tools.ARM64`). Add it to the Visual Studio or Build Tools install that has
  the x64 C++ tools. Unattended, run the command below as an administrator, or through a job on a worker running
  as SYSTEM. Then run `maison worker rescan WORKER`.
- macOS builds both x64 and arm64 with the Xcode command-line tools (`xcode-select --install`). The .NET SDK must
  be Microsoft's. A source-built .NET, such as Homebrew's, links its own CPU's programs against OpenSSL and fails
  without it, and its programs don't run on another Mac. Microsoft's SDK can sit in any folder
  (`dotnet-install.sh --channel 10.0 --install-dir DIR`). Point the worker's `tools` at it in worker.json:
  `"tools": { "dotnet-aot": [{ "path": "DIR/dotnet", "preferred": true }] }`.
- Linux builds for its other CPU in a container, or on a machine of that CPU, as above.
  Cross-compiling needs clang, a sysroot of the target and its zlib. .NET documents it under "Cross-compilation"
  for Native AOT.

The Windows command:

```bat
"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\setup.exe" modify --installPath "<install>" ^
  --add Microsoft.VisualStudio.Component.VC.Tools.ARM64 --quiet --norestart
```

A program for another CPU may not run where it was built. An osx-x64 program runs on an Apple-silicon Mac only with
Rosetta 2, which an administrator installs with `softwareupdate --install-rosetta`. Without Rosetta, an osx-x64
target is built and checked, but its tests run nowhere unless the pool has an Intel Mac.

## Multi-arch images

`maison container-image .` builds the project's Containerfile, or Dockerfile, once per architecture. The default
is `--platforms amd64,arm64`. Each build runs on a machine whose podman builds for that architecture natively. The
images are then joined into one multi-arch image: `image/`, an OCI image layout whose index names each platform.

Nothing is emulated. A piece goes only where podman's own architecture is the one asked for, so `RUN` steps run at
full speed. No machine is named, and an architecture that no machine builds natively is refused up front, with the
reason for each machine.

Maison's `oci` program ships with the worker, as the `containers` tool, and drives the machine's podman. It finds
podman in `$MAISON_PODMAN`, else on PATH, else in the usual install folders. The tool's capabilities are these:

- `containers:build` counts once a tiny image built from scratch was saved and checked.
- `containers:arch-amd64` and `containers:arch-arm64` count where `podman info` says that is the host's
  architecture.

On a Mac, podman builds in its VM. The worker sees podman when its user's default podman machine is running, or
when `CONTAINER_CONNECTION` names one.

Every image is checked. Its blobs must all be there and match their digests, and its config must name the
architecture asked for. A podman that builds for another architecture is refused.

The command takes these options as well:

- `--context DIR`: the build context, the folder given by default;
- `--file F`: the Containerfile, relative to the context;
- `--tag NAME`: the image's name in the index.

Nothing in Maison holds registry credentials. To push the result to any registry, use skopeo:

```bash
skopeo copy --all oci:image:TAG docker://registry.example/NAME:TAG   # TAG: --tag, default latest
```
