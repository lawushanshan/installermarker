# Pack and distribute

`pack` turns a public GitHub repository into a verified bundle of Windows, macOS, and Linux installers with one command. `publish` uploads that bundle to a GitHub Release.

```bash
installermarker pack https://github.com/owner/repository --dry-run   # show the plan first
installermarker pack https://github.com/owner/repository
installermarker publish dist/repository --repo your-name/repository --release-tag v1.2.3            # show the upload plan
installermarker publish dist/repository --repo your-name/repository --release-tag v1.2.3 --yes       # create the draft release
```

## What `pack` does

1. It inspects the repository read-only and pins the source commit, exactly like `inspect`.
2. For each requested platform it chooses where the installer comes from:
   - **release**: the latest GitHub Release already ships a platform installer (`.msi` or `.exe`, `.dmg` or `.pkg`, `.AppImage`, `.deb`, or `.rpm`) with a GitHub-published SHA-256 digest. The file is downloaded and its size and digest are verified.
   - **build**: every other platform is built from source in GitHub Actions.
3. It verifies each platform directory and writes a bundle manifest and checksums next to it.

The output directory is `dist/<repository name>` unless `--output-dir` says otherwise:

```text
dist/repository/
  bundle-manifest.json        # source commit, release, and the verified artifacts of every platform
  SHA256SUMS                  # sha256sum-compatible, one line per installer and SBOM document
  windows-x64/                # installers plus artifacts.json (release) or build-artifacts.json (build)
  macos-universal/
  linux-x64/
```

`installermarker verify dist/repository` re-checks the whole bundle offline, and `sbom`, `smoke-plan`, `sign-plan`, `scan-plan`, and `release-plan` accept a bundle directory as well.

### Options

| Option | Meaning |
|---|---|
| `--target <platform>` | `windows-x64`, `macos-universal`, or `linux-x64`; repeat for several platforms. Default: all three. |
| `--source auto\|release\|build` | `auto` (default) reuses verified upstream installers and builds the rest. `release` refuses to build. `build` rebuilds every requested platform. |
| `--command <command>` | Packaging command to run when none can be derived from the project. |
| `--artifact-dir <directory>` | Directory that receives built installers; repeatable. Defaults to the detected output directories. |
| `--fork <owner/repo>` | Repository to build in. Default: your fork of the source repository. |
| `--output-dir <directory>` | Bundle location. Existing bundles are never overwritten. |
| `--keep-branch` | Keep the temporary workflow branch in the fork for debugging. |
| `--timeout-minutes <n>` | How long to wait for the GitHub Actions build. Default: 60. |
| `--dry-run` | Print the plan, and the generated workflow when a build is needed, without building, downloading, or writing. |

## Building from source

Building needs the [GitHub CLI](https://cli.github.com), installed and logged in with `gh auth login`.

InstallerMarker never clones the target project to your machine. It uses the Git Data API to add one commit on top of the pinned upstream commit in your fork. That commit contains only `.github/workflows/installermarker-pack.yml`. The commit is pushed as a temporary branch named `installermarker-pack-*`, which starts a matrix of native Windows, macOS, and Ubuntu runners. When the matrix finishes, InstallerMarker downloads the artifacts, verifies them, and deletes the branch again.

The workflow runs the target project's own packaging command. That command executes untrusted source code, so the workflow is locked down the same way as the `build` workflow:

- `permissions: contents: read`, no secrets, and `persist-credentials: false` on checkout, so a build cannot publish or modify anything.
- Only platform installers and build-produced SBOM documents are collected, hashed, and uploaded.
- Third-party actions are pinned to the same commits as InstallerMarker's own workflows.

### Which build command runs

| Project | Command |
|---|---|
| Electron with Electron Builder or Electron Forge | the project's own script whose last command is the packager's build step (`electron-builder [build]` or `electron-forge make`); without such a script, `electron-builder --publish never` or `electron-forge make`, called through the project's package manager |
| Tauri | the project's `tauri` script with `build` (`npm run tauri -- build` for an npm project), with the Linux WebKit prerequisites installed on the Ubuntu runner |
| Anything else | whatever you pass with `--command`, run from the repository root, plus `--artifact-dir` if the output directory is not detected |

Helper scripts are never chosen as the build command: `electron-builder install-app-deps` in a `postinstall` script does not count, because it does not build installers. Scripts that publish somewhere else (`--publish always`, `--publish=onTagOrDraft`) are skipped as well. For a script that calls Electron Builder directly, `--publish never` is appended, because inside CI Electron Builder otherwise tries to publish to an existing draft release and fails without a token.

### Which package manager runs it

Dependencies are installed and scripts are run with the project's own package manager; InstallerMarker does not assume npm, whose `npm ci` fails outright on a pnpm, Yarn, or Bun project. The manager is taken from `packageManager` in `package.json` (the corepack convention) first. Without it, the lockfile decides: `pnpm-lock.yaml`, `yarn.lock`, `bun.lock` or `bun.lockb`, and finally `package-lock.json` or `npm-shrinkwrap.json`, which projects often leave behind after switching. With a lockfile the install is frozen (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`); without one it is a plain `install`.

The runners ship only npm and Yarn 1, so the workflow prepares the others before the build: `corepack enable` for pnpm and Yarn 2+, which then uses the version from `packageManager`, and `npm install --global bun` for Bun. When a project uses pnpm or Yarn 2+ without declaring a version, the workflow picks one: pnpm 9, which reads the same lockfile format as pnpm 10 and later but, unlike them, does not block dependency build scripts (Electron downloads its binary in a `postinstall` script), and Yarn 4, because the `latest` tag of `yarn` on npm is Yarn 1.

How arguments are appended to a script depends on the manager. npm and Yarn 1 swallow the first `--` after the script name; pnpm and Yarn 2+ pass it on to the script, where Electron Builder and the Tauri CLI read it as the end of options and ignore everything after it. InstallerMarker therefore writes `npm run build -- --publish never` for npm and Yarn 1, and `pnpm run build --publish never` for pnpm, Yarn 2+, and Bun. Under Yarn 2+ without a packaging script it calls `yarn exec electron-builder`, because Plug'n'Play installs no `node_modules/.bin` for `npx` to find.

In a monorepo, dependencies are installed where the workspace root is: at the repository root when the root has a `package.json`, followed by `cd` into the desktop package for the script. When the root has no `package.json` at all, as in a backend repository that carries a self-contained desktop app in a sub-directory, both the install and the script run inside that directory and its own lockfile decides the package manager. Every command starts from the repository root and carries its own `cd`; the workflow sets no working directory, so a custom `--command` needs `cd <package> &&` when it must run inside a package. `--dry-run` prints the resulting command for every platform and names the package manager, so review it before building.

Linux builds run on the `ubuntu-24.04` runner instead of `ubuntu-latest`. From rpm 4.20 on, `rpmbuild` derives the build root from the package name and ignores the one that Electron Builder's bundled fpm passes on the command line, so `.rpm` builds fail on newer images. The older image also links native modules against an older glibc, which keeps AppImages runnable on more distributions. When the image lacks `rpmbuild`, Electron Builder builds install it first.

While a build runs, `pack` reports progress on stderr: the fork it uses, the workflow run's URL, and each download. Transient network failures while forking, waiting for the run, or downloading artifacts are retried; a download that breaks off is restarted from an empty directory. macOS runners can stay queued for many minutes, so the default wait is 60 minutes (`--timeout-minutes`).

The repository analysis that `pack` performs before building uses the GitHub CLI's login when you do not pass `--token`, so it shares the authenticated quota of 5,000 requests per hour instead of the anonymous quota of 60 requests per hour and IP. The token stays in the process memory and is never written anywhere.

**Build artifacts are downloaded in parallel.** GitHub's artifact storage throttles each connection to a few dozen kilobytes per second, so a single connection needs a long time for a typical 60–200 MB artifact. `pack` downloads each artifact with up to 8 connections in byte ranges (`INSTALLERMARKER_DOWNLOAD_CONNECTIONS`), joins the parts, compares the SHA-256 of the result with the digest GitHub publishes for the artifact, and only then extracts it with `unzip`, `tar`, or Python's `zipfile`. This needs `curl`, which honors `HTTPS_PROXY`. The GitHub login is sent to `api.github.com` alone, to resolve the signed storage location; neither the login nor that location appears in the output or in process arguments. The signed storage location GitHub hands out expires after about ten minutes; when the storage starts rejecting it mid-download, `pack` fetches a fresh location and continues. When the machine cannot take this path at all (no `curl`, no digest published for the artifact, ranges ignored by the storage, no tool to unzip), `pack` says so on stderr and downloads through the GitHub CLI instead. A parallel download that disagrees with the digest is repeated through the GitHub CLI and reported as a warning.

Installers are collected from the output directory the project configures in `package.json` (`build.directories.output`), then from `dist` and `out`. Unpacked application directories (`*-unpacked`) are skipped, because the `.exe` files inside them are the application itself.

**macOS builds are universal.** GitHub's macOS runners are arm64 machines, so a plain build would put arm64-only installers under the `macos-universal` name. InstallerMarker therefore asks for a universal build whenever it knows the packager: `--universal` for Electron Builder, `--arch universal` for Electron Forge, and `--target universal-apple-darwin` plus both Rust targets for Tauri. With a custom `--command` it cannot tell what gets built, so the collector checks file names instead: a macOS build fails when its installers declare a single architecture (`app-1.0.0-arm64.dmg`), and the x64 targets skip installers that declare another architecture (`win-ia32.exe`). This is a file-name check; the binaries are not inspected.

Go, Rust, and Python projects therefore still need an explicit `--command`. One-command adapters for them are planned. This does not affect repositories whose root only describes a backend or a container (`go.mod`, `Dockerfile`): as long as exactly one desktop app lives in a sub-directory, `inspect` and `pack` find it.

## Publishing

`publish` is the only InstallerMarker command that changes anything outside your working directory, so it is deliberately gated:

- The directory must pass `verify` first.
- Without `--yes` the command only prints the upload plan. `--dry-run` does the same without contacting GitHub.
- The release is created as a **draft**. `--public` publishes it after the upload has been verified; `--prerelease` marks it as a prerelease.
- After uploading, InstallerMarker reads the release back through the API and compares every asset's size and SHA-256 digest with the local file. A mismatch fails the command.
- The tag points at the commit that was actually built, so `--repo` must be a repository that contains that commit: the source repository or a fork of it. If a tag with that name already exists and points at a different commit, `publish` refuses and asks for another `--release-tag`. A fork carries the upstream tags, so reusing an upstream tag name such as `v1.2.3` on a fork usually needs a distinct name such as `v1.2.3-repack`.

The release contains the installers, any build-produced SBOM documents, the manifests (`bundle-manifest.json` plus one manifest per platform), and a `SHA256SUMS` file. The release's `SHA256SUMS` lists the flat release assets, so it differs from the file of that name in the bundle directory, which uses the bundle's paths. The default release notes list every installer with its SHA-256; pass `--notes-file` to replace them and `--title` to change the title.

Re-running `publish` against an existing draft only uploads assets that are missing, and refuses to touch an asset whose content differs. A draft does not create the git tag; the tag is created when the release is published with `--public`. A release that is already public is never modified.

## Proxies and private repositories

The GitHub CLI honors `HTTPS_PROXY`, so `pack` downloads upstream installers through `gh release download` whenever the CLI is installed. That also makes private repositories work with your existing `gh` login.

Node.js 22 and earlier ship a built-in `fetch` that ignores proxy settings. When `gh` is not installed, `pack` falls back to the built-in downloader, and `inspect` and `materialize` always use it, so those paths need direct access to `api.github.com` and `github.com`. On Node.js 24 or later, set `NODE_USE_ENV_PROXY=1` to let the built-in downloader use `HTTPS_PROXY`.

## Not covered yet

`pack` does not sign or notarize installers, and `publish` only targets GitHub Releases. The architecture checks above apply to `pack` only: the local `package` and `build` commands record whatever the host built without checking it. Winget, Homebrew, and Linux package repositories, plus isolated smoke tests, remain on the roadmap.
