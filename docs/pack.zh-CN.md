# 打包与分发

[English](pack.md)

`pack` 用一条命令把公开的 GitHub 仓库变成经过校验的 Windows、macOS、Linux 安装包集合；`publish` 把这个集合上传成 GitHub Release。

```bash
installermarker pack https://github.com/owner/repository --dry-run   # 先看计划
installermarker pack https://github.com/owner/repository
installermarker publish dist/repository --repo your-name/repository --release-tag v1.2.3            # 先看上传计划
installermarker publish dist/repository --repo your-name/repository --release-tag v1.2.3 --yes       # 创建草稿 Release
```

## `pack` 做了什么

1. 像 `inspect` 一样只读地分析仓库，并固定源码 commit。
2. 为每个目标平台决定安装包的来源：
   - **release**：最新 GitHub Release 已经提供该平台的安装包（`.msi` 或 `.exe`、`.dmg` 或 `.pkg`、`.AppImage`、`.deb` 或 `.rpm`），并且 GitHub 为它发布了 SHA-256 digest。工具下载该文件并校验大小和摘要。
   - **build**：其余平台在 GitHub Actions 里从源码构建。
3. 校验每个平台目录，并在旁边写出 bundle 清单和校验和文件。

除非指定 `--output-dir`，输出目录是 `dist/<仓库名>`：

```text
dist/repository/
  bundle-manifest.json        # 源码 commit、Release 信息，以及每个平台已校验的产物
  SHA256SUMS                  # 兼容 sha256sum，每个安装包和 SBOM 文档一行
  windows-x64/                # 安装包，以及 artifacts.json（release 来源）或 build-artifacts.json（build 来源）
  macos-universal/
  linux-x64/
```

`installermarker verify dist/repository` 会离线重新校验整个 bundle；`sbom`、`smoke-plan`、`sign-plan`、`scan-plan`、`release-plan` 同样接受 bundle 目录。

### 选项

| 选项 | 含义 |
|---|---|
| `--target <platform>` | `windows-x64`、`macos-universal` 或 `linux-x64`，可重复。默认三个平台。 |
| `--source auto\|release\|build` | `auto`（默认）复用已校验的上游安装包，其余平台构建；`release` 拒绝构建；`build` 重新构建所有请求的平台。 |
| `--command <command>` | 无法从项目推导出打包命令时，要执行的打包命令。 |
| `--artifact-dir <directory>` | 接收构建产物的目录，可重复。默认使用检测到的输出目录。 |
| `--fork <owner/repo>` | 执行构建的仓库。默认是你账号下源仓库的 fork。 |
| `--output-dir <directory>` | bundle 的位置。已有 bundle 永远不会被覆盖。 |
| `--keep-branch` | 在 fork 里保留临时 workflow 分支，便于排查。 |
| `--timeout-minutes <n>` | 等待 GitHub Actions 构建的时长。默认 60。 |
| `--dry-run` | 只打印计划（需要构建时连同生成的 workflow），不构建、不下载、不写文件。 |

## 从源码构建

构建需要安装 [GitHub CLI](https://cli.github.com) 并用 `gh auth login` 登录。

InstallerMarker 不会把目标项目克隆到你的机器上。它通过 Git Data API，在你的 fork 里、固定的上游 commit 之上追加一个 commit，其中只包含 `.github/workflows/installermarker-pack.yml`。这个 commit 以名为 `installermarker-pack-*` 的临时分支推送，触发 Windows、macOS、Ubuntu 原生 runner 上的构建矩阵。矩阵结束后，InstallerMarker 下载产物、校验，并删除该分支。

workflow 执行的是目标项目自己的打包命令。这条命令会执行不可信的源码，所以 workflow 和 `build` 的 workflow 采用同样的约束：

- `permissions: contents: read`、不使用任何 secret、检出时 `persist-credentials: false`，构建过程无法发布或修改任何东西。
- 只收集平台安装包和构建产出的 SBOM 文档，计算哈希后上传。
- 第三方 action 与 InstallerMarker 自己的 workflow 固定到相同的 commit。

### 会执行哪条构建命令

| 项目 | 命令 |
|---|---|
| 使用 Electron Builder 或 Electron Forge 的 Electron 项目 | 项目自己的、最后一条命令是打包器构建步骤的脚本（`electron-builder [build]` 或 `electron-forge make`）；没有这种脚本时，通过项目的包管理器调用 `electron-builder --publish never` 或 `electron-forge make` |
| Tauri | 项目的 `tauri` 脚本加 `build`（npm 项目是 `npm run tauri -- build`），并在 Ubuntu runner 上安装 Linux WebKit 依赖 |
| 其他项目 | 你通过 `--command` 传入的命令，在仓库根目录执行；输出目录未被检测到时再加 `--artifact-dir` |

辅助脚本不会被选作构建命令：例如 `postinstall` 里的 `electron-builder install-app-deps`，因为它不产出安装包。要求发布到别处的脚本（`--publish always`、`--publish=onTagOrDraft`）同样会被跳过。对于直接调用 Electron Builder 的脚本，会追加 `--publish never`：在 CI 环境里 electron-builder 默认会尝试把产物发布到已有的草稿 Release，没有令牌时整个构建以失败告终。

### 用哪个包管理器

安装依赖和运行脚本都用项目自己的包管理器，不再默认 npm——`npm ci` 在 pnpm、Yarn、Bun 项目上会直接失败。先看 `package.json` 里的 `packageManager`（corepack 约定）；没有声明时由锁文件决定：`pnpm-lock.yaml`、`yarn.lock`、`bun.lock` 或 `bun.lockb`，最后才是 `package-lock.json` 或 `npm-shrinkwrap.json`，因为项目换过包管理器后常会留下旧的 npm 锁文件。有锁文件时冻结依赖安装（`npm ci`、`pnpm install --frozen-lockfile`、`yarn install --frozen-lockfile`、`bun install --frozen-lockfile`），没有锁文件时就是普通的 `install`。

runner 上只预装了 npm 和 Yarn 1，所以 workflow 会在构建前准备好其他的：pnpm 和 Yarn 2+ 执行 `corepack enable`（之后按 `packageManager` 里声明的版本运行），Bun 执行 `npm install --global bun`。项目用的是 pnpm 或 Yarn 2+ 却没有声明版本时，workflow 替你选一个：pnpm 选 9——它和 pnpm 10 及以后读同样的锁文件格式，但不会拦截依赖的构建脚本（Electron 是在 `postinstall` 里下载二进制的）；Yarn 选 4，因为 npm 上 `yarn` 的 `latest` 标签指向的是 Yarn 1。

给脚本追加参数的写法取决于包管理器。npm 和 Yarn 1 会吞掉脚本名后的第一个 `--`；pnpm 和 Yarn 2+ 会把它原样传给脚本，而 Electron Builder 和 Tauri CLI 把它当作选项的结束，后面的参数全部失效。所以 npm 和 Yarn 1 写成 `npm run build -- --publish never`，pnpm、Yarn 2+ 和 Bun 写成 `pnpm run build --publish never`。Yarn 2+ 项目没有打包脚本时改用 `yarn exec electron-builder`，因为 Plug'n'Play 模式下没有 `node_modules/.bin`，`npx` 找不到它。

monorepo 里，依赖安装在 workspace 根所在的位置：仓库根目录有 `package.json` 时在根目录安装，再 `cd` 进桌面应用的子包运行脚本。根目录完全没有 `package.json` 时（后端仓库里带一个独立的前端应用），安装和脚本都在那个子目录里执行，由它自己的锁文件决定包管理器。所有命令都从仓库根目录开始、自带 `cd`，workflow 不再设置工作目录，所以自定义的 `--command` 需要在子包里执行时要自己写上 `cd <子包> &&`。`--dry-run` 会打印每个平台最终执行的命令和所用的包管理器，构建前请先核对。

Linux 构建使用 `ubuntu-24.04` runner，而不是 `ubuntu-latest`。rpm 4.20 起，`rpmbuild` 会按包名动态生成 build root，不再采用 Electron Builder 自带 fpm 在命令行上传入的那个，因此在新镜像上打 `.rpm` 包会失败。较旧的镜像还会让原生模块链接到更老的 glibc，AppImage 能在更多发行版上运行。镜像里缺少 `rpmbuild` 时，Electron Builder 项目会先安装它。

构建进行期间，`pack` 会在 stderr 上报告进展：使用的 fork、workflow 运行页面的链接、每一次下载。创建 fork、等待运行、下载产物的过程中遇到瞬时网络错误会自动重试，中断的下载会从空目录重新开始。macOS runner 可能排队很久，默认等待时间是 60 分钟（`--timeout-minutes`）。

`pack` 在构建前对仓库的分析，在没有传入 `--token` 时使用 GitHub CLI 的登录，共享每小时 5000 次的认证额度，而不是匿名访问每小时每 IP 60 次的额度。令牌只留在进程内存里，不会写到任何地方。

**构建产物是并行下载的。** GitHub 的产物存储对每个连接限速在每秒几十 KB，单个连接下载一个常见的 60–200 MB 产物要花很长时间。所以 `pack` 用最多 8 个连接（`INSTALLERMARKER_DOWNLOAD_CONNECTIONS`）按字节区间分块下载每个产物，拼接后把结果的 SHA-256 与 GitHub 为该产物公布的 digest 比对，通过后才用 `unzip`、`tar` 或 Python 的 `zipfile` 解压。这需要 `curl`，它会读取 `HTTPS_PROXY`。GitHub 的登录只发给 `api.github.com`，用来换取带签名的存储地址；登录和这个地址都不会出现在输出或进程参数里。GitHub 签发的存储地址大约十分钟后就会过期；下载途中存储开始拒绝这个地址时，`pack` 会换一个新地址继续。这台机器完全走不了这条路时（没有 `curl`、GitHub 没有为该产物公布 digest、存储不支持区间请求、没有解压工具），`pack` 会在 stderr 上说明原因，改用 GitHub CLI 下载。并行下载的结果与 digest 不一致时，会改用 GitHub CLI 重新下载并记为警告。

安装包先从项目在 `package.json` 里配置的输出目录（`build.directories.output`）收集，再找 `dist` 和 `out`。解包后的应用目录（`*-unpacked`）会被跳过，里面的 `.exe` 是程序本体而不是安装包。

**macOS 构建是 universal 的。** GitHub 的 macOS runner 是 arm64 机器，照默认配置构建只会得到 arm64-only 的安装包，却被归在 `macos-universal` 名下。所以只要能确定打包器，InstallerMarker 就显式要求 universal 构建：Electron Builder 加 `--universal`，Electron Forge 加 `--arch universal`，Tauri 加 `--target universal-apple-darwin` 并安装两个 Rust target。使用自定义 `--command` 时无法判断构建内容，收集脚本改为核对文件名：macOS 产物声明了单一架构（如 `app-1.0.0-arm64.dmg`）时构建失败，x64 目标会跳过声明了其他架构的产物（如 `win-ia32.exe`）。这只是文件名检查，不会检视二进制本身。

因此 Go、Rust、Python 项目目前仍需显式的 `--command`，一键适配器在计划中。根目录只描述后端或容器的仓库（只有 `go.mod`、`Dockerfile` 等）不算在内：只要子目录里恰好有一个桌面应用，`inspect` 和 `pack` 都会找到它。

## 发布

`publish` 是 InstallerMarker 里唯一会改动工作目录之外的命令，所以刻意设了门槛：

- 目录必须先通过 `verify`。
- 没有 `--yes` 时只打印上传计划；`--dry-run` 同样只打印，且不联系 GitHub。
- Release 以**草稿**创建。`--public` 在上传校验通过后对外公开；`--prerelease` 标记为预发布。
- 上传后，InstallerMarker 通过 API 读回 Release，把每个资产的大小和 SHA-256 digest 与本地文件比对，不一致即失败。
- 标签指向实际构建的 commit，所以 `--repo` 必须是包含该 commit 的仓库：源仓库或它的 fork。如果同名标签已经存在且指向别的 commit，`publish` 会拒绝并要求换一个 `--release-tag`。fork 里带着上游的全部标签，所以在 fork 上沿用上游的标签名（如 `v1.2.3`）通常需要换个名字，例如 `v1.2.3-repack`。

Release 包含安装包、构建产出的 SBOM 文档、清单文件（`bundle-manifest.json` 和每个平台各自的清单）以及 `SHA256SUMS`。Release 里的 `SHA256SUMS` 列出的是 Release 中的平铺资产，所以它和产物目录里的同名文件内容不同——后者使用的是产物目录里的相对路径。默认的 Release Notes 列出每个安装包及其 SHA-256；`--notes-file` 可以替换它，`--title` 可以修改标题。

对已有草稿重复运行 `publish` 只上传缺失的资产，内容不同的同名资产会被拒绝。草稿不会创建 git 标签，标签在用 `--public` 公开时才创建并指向所构建的 commit。已经公开的 Release 永远不会被修改。

## 代理与私有仓库

GitHub CLI 会读取 `HTTPS_PROXY`，所以只要安装了它，`pack` 就通过 `gh release download` 下载上游安装包；这也让私有仓库可以直接使用你已有的 `gh` 登录。

Node.js 22 及更早版本的内置 `fetch` 不支持代理。没有安装 `gh` 时 `pack` 退回内置下载；`inspect` 和 `materialize` 始终使用内置下载，因此它们需要能直连 `api.github.com` 和 `github.com`。Node.js 24 及以上可以设置 `NODE_USE_ENV_PROXY=1`，让内置下载使用 `HTTPS_PROXY`。

## 尚未覆盖

`pack` 不负责签名和公证，`publish` 目前只面向 GitHub Release。上面的架构核对只作用于 `pack`：本地的 `package` 和 `build` 命令会原样记录宿主机构建出的产物，不做这项检查。Winget、Homebrew 和 Linux 软件源，以及隔离的冒烟测试，仍在路线图上。
