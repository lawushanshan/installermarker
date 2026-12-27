# Changelog

All notable changes to InstallerMarker are documented here. Versions follow Semantic Versioning.

## 0.3.1 - 2026-12-27

- `pack` and the local `package` command now use the project's own package manager instead of assuming npm, whose `npm ci` fails on pnpm, Yarn, and Bun projects. The manager comes from `packageManager` in `package.json` first and then from the lockfile; installs are frozen when a lockfile exists. The temporary workflow prepares the managers the runners lack: `corepack enable` for pnpm and Yarn 2+, `npm install --global bun` for Bun, choosing pnpm 9 or Yarn 4 when a project declares no version. `--dry-run` names the package manager it will use.
- Arguments are appended to scripts the way each package manager passes them. npm and Yarn 1 swallow the first `--` after the script name; pnpm and Yarn 2+ pass it on, where Electron Builder and the Tauri CLI treat it as the end of options, so `--publish never` and `--target universal-apple-darwin` would have been ignored. Yarn 2+ projects call `yarn exec` instead of `npx`, which cannot find binaries under Plug'n'Play.
- Fixed builds of nested monorepo packages. The workflow no longer sets a working directory for the build step in addition to the `cd` in the command, which made every such build fail. Every command now starts from the repository root and carries its own `cd`, so a custom `--command` that must run inside a package needs `cd <package> &&`. Dependencies are installed at the workspace root, or inside the package when the repository root has no `package.json`, using that package's lockfile.
- Project detection now also finds the desktop app when the repository root only describes a backend or a container (`go.mod`, `Dockerfile`). `inspect` on a local directory does the same and previously stopped one directory level too early to see a nested `src-tauri/tauri.conf.json`.
- `pack` downloads each build artifact with up to 8 connections in byte ranges instead of one, because GitHub's artifact storage throttles every connection to a few dozen kilobytes per second. It joins the parts, compares the SHA-256 with the digest GitHub publishes for the artifact, and only then extracts it. The download needs `curl`, which honors `HTTPS_PROXY`; the GitHub login is sent to `api.github.com` alone and never appears in output or process arguments. The signed storage location expires after about ten minutes, so a download that outlasts it fetches a fresh location instead of failing. When the machine cannot take this path, `pack` reports why and falls back to the GitHub CLI download, and an artifact whose parallel download disagrees with the digest is downloaded again that way. `INSTALLERMARKER_DOWNLOAD_CONNECTIONS` adjusts the connection count.
- The temporary workflow no longer asks `setup-node` to cache dependencies. It ran on a fresh branch every time, and GitHub scopes caches per branch, so the cache was written on each run and never read.

## 0.3.0 - 2026-12-26

- Added a `pack` command that turns a GitHub repository into a verified Windows, macOS, and Linux installer bundle. It reuses digest-pinned upstream release installers and builds the remaining platforms on GitHub Actions through a temporary, read-only workflow pushed to the user's fork. macOS builds are universal (`--universal` for Electron Builder, `--arch universal` for Electron Forge, `--target universal-apple-darwin` for Tauri), and the collector refuses or skips installers whose file name declares another architecture. It uses only packager build scripts as the project's build command, searches the output directory configured in `package.json` first, and never collects unpacked application directories.
- Added a `publish` command that uploads a verified bundle or artifact directory to a GitHub Release as a draft, compares every uploaded asset's size and SHA-256 digest with the local file, and publishes the release only with `--public`. It refuses a tag that already points at another commit, and it is the first command with external side effects, requiring `--yes`.
- Added `schema/bundle-manifest.schema.json`; `verify`, `sbom`, and the plan commands now accept multi-platform bundle directories.
- Windows `.exe` installers now count as reusable upstream installers, with setup packages ranked above portable builds, and unlabelled macOS installers are preferred over arm64-only builds for the `macos-universal` target.
- Project detection now reads nested manifests from monorepo packages such as `apps/desktop` or `packages/app-desktop` when the root does not reveal a desktop app, and scopes the suggested build command and artifact directories to that package.
- `--recipe` now writes JSON unless `--format yaml` is given or the `--output` file ends in `.yaml` or `.yml`, so `.json` output files no longer receive YAML.
- GitHub API requests retry transient failures such as terminated connections, rate limits, and server errors up to twice and report the underlying cause.
- `pack` downloads upstream installers through the GitHub CLI, which honors `HTTPS_PROXY` and the user's existing login; the built-in downloader remains the fallback when the CLI is not installed.
- `pack` reports progress on stderr and retries transient network failures while forking, waiting for the workflow run, and downloading artifacts. The temporary build never publishes: scripts that publish elsewhere are skipped and Electron Builder scripts get `--publish never`. Linux builds run on `ubuntu-24.04`, because rpm 4.20 and later ignore the build root that Electron Builder's bundled fpm passes, which breaks `.rpm` packages on newer images. Its repository analysis uses the GitHub CLI login unless `--token` is given, so it is not limited to the anonymous quota of 60 requests per hour.
- Rewrote the usage examples so their output matches the CLI, pinned the example workflow actions to commits, and corrected troubleshooting advice that would have weakened integrity checks.
- Added the [pack and distribute guide](docs/pack.md) in English and Chinese.
- Added a plan-only `release-plan` command that composes verification, SBOM, smoke-test, artifact-scan, and signing gates for verified artifact directories.
- Added a no-secret `release-gate` workflow that downloads a verified workflow artifact directory and uploads review JSON for verification, SBOM, smoke, scan, signing, and release gates.
- Added a no-secret `release-verify` workflow that downloads verified artifacts and raw external result JSON files, then uploads final release evidence verification.
- Captured build-produced SPDX/CycloneDX SBOM documents from reviewed source-build artifact directories as hashed build evidence.
- Added a read-only `gate-verify` command that validates release-gate JSON bundles for completeness and internal consistency.
- Added a read-only `scan-verify` command and scanner-result contract for validating externally produced approved-scanner results against verified artifact hashes.
- Added a read-only `smoke-verify` command and smoke-result contract for validating external isolated smoke-runner results against verified artifacts and generated smoke plans.
- Added a read-only `sign-verify` command and signing-result contract for validating external protected signing-service results against verified artifacts and generated signing plans.
- Added a read-only `release-verify` command that re-runs smoke, scan, and signing result verification from raw external results and aggregates final release evidence.
- Added a plan-only `publish-plan` command for turning valid final release evidence into a draft release asset checklist without contacting release services.
- Added a no-secret GitHub Actions workflow that generates `publish-plan.json` from verified installer artifacts and final release evidence.
- Publish plans now include SHA-256 hashes for required supplemental evidence files, including the artifact manifest and final release verification report.
- Added `publish-verify` for validating raw protected-release-service publication results against the generated publish plan without contacting release services.
- Added a no-secret GitHub Actions workflow that runs `publish-verify` and uploads `publish-verification.json`.
- Added structured source-build packager hints for Electron Builder, Electron Forge, Tauri CLI, Briefcase, PyInstaller, Nuitka, and cx_Freeze, with recipe propagation and documentation updates.
- Added a local `package` command that selects packaging scripts and lockfile package managers, runs the build, collects common distributable files, and writes SHA-256 package manifests.
- Added `schema/package-manifest.schema.json` describing the local `package` command's `package-manifest.json` output, with a schema-contract test.
- Wrapped GitHub API response-body timeouts into an actionable message; slow networks can now raise the request timeout with `INSTALLERMARKER_TIMEOUT_MS`.
- Wrapped materialization download timeouts into an actionable message; slow networks can now raise the per-file download timeout with `INSTALLERMARKER_DOWNLOAD_TIMEOUT_MS`.
- Expanded the CI test matrix to Node 24 and added a CI status badge to both READMEs.
- Centralized CLI command option policies to keep command growth explicit and reject ignored options consistently.
- Shared artifact-manifest projection helpers across read-only plan commands.

## 0.2.8 - 2026-08-01

- Added a reviewed `python-native` source-build strategy for Python projects detected from standard manifests.
- Added default Python artifact directories (`dist` and `build`) while keeping the entrypoint and packaging command explicit review items.
- Extended source-build artifact manifest validation to Go, Rust, and Python native strategies.

## 0.2.7 - 2026-08-01

- Added a pinned CodeQL workflow for JavaScript and TypeScript SAST analysis.
- Reduced Release token permissions to the release job instead of the workflow level.
- Added a direct private vulnerability reporting link to the security policy.

## 0.2.6 - 2026-08-01

- Added a scheduled OpenSSF Scorecard workflow with SARIF upload and immutable action pins.
- Added a short-retention SARIF artifact for offline review of supply-chain findings.

## 0.2.5 - 2026-08-01

- Added GitHub Artifact Attestations for release tarballs.
- Documented attestation verification alongside SHA-256 verification.

## 0.2.4 - 2026-08-01

- Publish a SHA-256 checksum alongside each GitHub Release tarball.
- Document verified local installation in English and Chinese.

## 0.2.3 - 2026-08-01

- Updated pinned GitHub Actions to the current Node 24-based major versions.
- Enabled Dependabot vulnerability alerts for the public repository.

## 0.2.2 - 2026-08-01

- Replaced the deprecated Node 20-based release action with the GitHub CLI available on hosted runners.
- Verified that release creation publishes exactly one packed CLI asset.

## 0.2.1 - 2026-08-01

- Fixed release tag version validation and documented GitHub Release installation.
- Updated pinned GitHub Actions to current Node 24-based major versions.

## 0.2.0 - 2026-08-01

- Added JSON Schema-backed `validate` command with CI strict mode.
- Added verified materialization of existing GitHub Release installers and provenance manifests.
- Added reviewed Electron and Tauri source-build recipes for Windows, macOS, and Linux native runners.
- Added protected GitHub Actions workflows for release materialization and source builds.
- Added source-build artifact manifests, pinned source revisions, architecture-aware asset selection, and Chinese documentation.
- Added reviewed `build-native` source-build targets for Go and Rust projects.
- Added SPDX license evidence to recipes and artifact provenance manifests.
- Added offline verification for materialized and source-build artifact manifests.
- Added optional target-platform selection for installer materialization.

## 0.1.0 - Unreleased

- Initial read-only GitHub repository inspection and installer recipe generation.
