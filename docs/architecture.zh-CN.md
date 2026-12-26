# 架构说明

[English](architecture.md)

InstallerMarker 将发现阶段和执行阶段严格分离。

```text
GitHub URL -> 只读分析 -> 评估结果与配方 -> 经审核的构建请求
                                           -> 隔离的目标平台 Worker -> 签名 -> 发布
```

本地打包主流程更短：

```text
本地项目目录 -> 识别项目与打包命令 -> 当前宿主机构建 -> 收集分发文件 -> package-manifest.json
```

多平台打包与分发主流程是：

```text
GitHub URL -> pack（上游 Release 安装包 + GitHub Actions 构建）-> 已校验的安装包集合 -> publish -> GitHub Release
```

`installermarker package` 是本机项目的日常使用入口。它不要求先生成 GitHub recipe，也不执行签名、扫描或发布门禁；只在当前机器上运行项目已有的打包命令，并收集常见安装包或压缩包。

`installermarker pack` 是打包他人项目的入口。它复用只读分析，然后为每个平台二选一：通过 GitHub CLI 下载带 digest 的上游安装包，或在 GitHub Actions 中构建——把一个只含生成 workflow 的临时 commit 推送到用户 fork 的分支上；产物在本地校验后组装成一个目录，其中包含 `bundle-manifest.json`、每个平台一个子目录，以及 `SHA256SUMS`。

`installermarker publish` 是第一个具有外部副作用的命令。它通过用户自己的 GitHub CLI 登录（InstallerMarker 不读取也不保存该凭据），把校验过的安装包集合或产物目录上传为 GitHub Release。它必须带 `--yes` 才执行，默认只创建草稿，通过 API 逐个核对上传资产的大小和 digest，只有加 `--public` 才对外公开。详见[打包与分发说明](pack.zh-CN.md)。

当前 CLI 已实现只读发现、固定 commit 的配方、已有安装包的受限 Worker，以及 Electron/Tauri 和经审核人配置的 Go/Rust/Python 原生打包源码构建 Worker。发现阶段先将默认分支解析成不可变 commit，再通过 GitHub REST API 获取该 commit 对应的文件树、允许读取的标准清单文件、受支持清单中的声明式依赖清单、从文件树检测到的锁文件存在性、小型依赖风险扫描，以及最新 Release。落盘阶段只能下载该仓库公开 GitHub Releases 中、已经固定摘要的安装包；安装包和目标仓库中的任何指令都不会被作为命令执行。

## 配方约定

配方以 JSON 或 YAML 生成，应该与打包配置一同提交到版本控制。它记录源仓库和 commit SHA、所选 Release 资产的来源信息、建议的构建策略、各目标平台状态和待审核项。配方只是草案，不是构建授权。机器可读的 JSON 约定位于 `schema/installermarker.schema.json`。

未来的 Worker 必须要求已经审核的配方，并验证其中固定的 commit 和输入资产摘要。每个目标平台都应该在临时环境中构建，记录构建溯源信息和 SBOM，执行安装/卸载冒烟测试，并且只能将最终产物提交给受独立保护的签名服务。

源码构建 Worker 是对“默认不执行”的显式例外：它要求经过审核的命令和确认参数，验证原生宿主系统目标，在固定 commit 克隆公开源码，使用隔离 home 且不继承凭据变量运行，并且只从经过审核的目录收集平台对应安装包。如果经过审核的构建在这些目录中输出了常见 SPDX 或 CycloneDX SBOM 文档，Worker 会复制并哈希记录为构建 SBOM 证据；它不会自行生成或补全这些文档。Electron/Tauri 清单在识别到 Electron Builder、Electron Forge 或 Tauri CLI 时，可以给出结构化的打包器和命令提示；Python 清单在识别到 Briefcase、PyInstaller、Nuitka 或 cx_Freeze 时也会这样做，但最终命令仍需审核人确认。Go/Rust 的原生打包命令必须由审核人选择。托管 GitHub Actions 运行必须置于受保护的 `source-build` environment 后。

当前落盘 Worker 的范围刻意保持很小。它会验证资产所属仓库、平台对应的安装包扩展名、声明大小、单文件 1 GiB 上限、HTTPS 重定向目标和 SHA-256。所有下载都保留在随机 staging 目录中，直到选中的资产全部通过验证；它拒绝覆盖已有文件，并生成由 `schema/artifact-manifest.schema.json` 描述的 `artifacts.json`。

当前 CLI 还提供了面向已验证产物目录的只读投影和结果校验。`sbom` 会从清单派生机器可读的组件清单，`smoke-plan` 会为每个安装包派生安装、启动和卸载检查计划，`smoke-verify` 会把外部隔离 smoke runner 结果与已验证产物哈希和生成的 smoke 计划进行校验，`sign-plan` 会为独立受保护的签名服务派生签名请求，`sign-verify` 会把外部受保护签名服务结果与已验证产物哈希和生成的签名计划进行校验，`scan-plan` 会派生恶意软件、信誉和 SBOM 关联扫描请求，`scan-verify` 会把外部批准扫描器结果与已验证产物哈希进行校验，`release-plan` 会把这些门禁组合成一份可审核的发布载荷，`release-verify` 会重新验证本地产物，并把外部 smoke、扫描和签名原始结果聚合成最终发布证据报告，而不是信任预先生成的校验报告；`publish-plan` 会把有效的最终发布证据转成草稿 Release 资产检查清单，但不访问发布服务；`publish-verify` 会把受保护发布服务的原始结果与本地重建的发布计划进行校验，但不访问 GitHub Releases；`gate-verify` 会校验 CI 生成的发布门禁 JSON 包是否完整且内部一致。这些命令都不会执行产物、上传样本、访问扫描服务、发布 Release，也不会访问签名凭据。

托管的 GitHub Actions 工作流也遵循这些边界：物化、发布门禁计划、发布证据校验、发布计划生成和发布结果校验都只使用只读仓库权限，不使用仓库密钥。它们交换的是短期 GitHub Actions artifact，而不是签名凭据或发布服务权限。

## 目标平台策略

Release 中的目标平台安装资产是直接证据。没有该证据时，Go、Rust、Python、Electron 和 Tauri 会被标记为 `likely`，因为这些项目通常具备跨平台编译路径；这不是支持该平台的证明。其他检测到的项目类型在明确选择打包器和运行时策略前均为 `needs_review`。
