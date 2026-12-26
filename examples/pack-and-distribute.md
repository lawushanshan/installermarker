# 打包与分发示例

本示例把一个开源项目打包成安装包集合，并发布成 GitHub Release。所有命令输出都来自真实运行（[exelban/stats](https://github.com/exelban/stats)，v3.1.5）；步骤 5 的输出格式来自另一次真实的草稿发布（发布后已删除），资产名和哈希换成了本示例的值。

## 前提

- 已安装 installermarker（安装方式见[主 README](../README.md)）。
- 上游仓库在最新 Release 里提供了带 SHA-256 digest 的安装包时，`pack` 只需下载；需要从源码构建的平台要求安装并登录 [GitHub CLI](https://cli.github.com)：`gh auth login`。
- 网络需要代理时设置 `HTTPS_PROXY`。`pack` 通过 `gh` 下载，`gh` 会读取这个变量。

## 步骤 1：查看计划

```bash
installermarker pack https://github.com/exelban/stats --source release --target macos-universal --dry-run
```

`--dry-run` 只做只读分析，不下载、不构建、不写文件：

```
Pack plan for https://github.com/exelban/stats@623dbb9e71541cd00d06fa603776bc0616016a67
Application: stats 3.1.5 (upstream release v3.1.5)
  macos-universal  release   Stats.dmg
```

每一行说明一个平台的来源：`release` 表示复用上游安装包，`build` 表示从源码构建。需要构建时，输出里还会附上将要推送到 fork 的 workflow，便于先审阅。

## 步骤 2：打包

```bash
HTTPS_PROXY=http://proxy.example.com:8080 installermarker pack https://github.com/exelban/stats --source release --target macos-universal
```

```
Packed stats 3.1.5 into /path/to/project/dist/stats
Verified installers:
  macos-universal  release  Stats.dmg  sha256:b4fb5f7a64ecb3e990d7b3158eb274acd113f0644c81babbb596b3a371cd6990
Checksums: /path/to/project/dist/stats/SHA256SUMS
```

产物目录：

```text
dist/stats/
  bundle-manifest.json
  SHA256SUMS
  macos-universal/
    Stats.dmg
    artifacts.json
```

可以用系统工具独立核对校验和：

```bash
cd dist/stats && shasum -a 256 -c SHA256SUMS
# macos-universal/Stats.dmg: OK
```

## 步骤 3：校验

```bash
installermarker verify dist/stats
```

```
Verified 1 artifact(s) across 1 platform(s) [macos-universal: 1] against bundle-manifest.json from https://github.com/exelban/stats@623dbb9e71541cd00d06fa603776bc0616016a67.
```

## 步骤 4：预览上传计划

`publish` 没有 `--yes` 时只打印计划，不会联系 GitHub：

```bash
installermarker publish dist/stats --repo your-name/your-repo --release-tag v3.1.5-repack
```

```
Publish plan for https://github.com/exelban/stats@623dbb9e71541cd00d06fa603776bc0616016a67
Release: your-name/your-repo v3.1.5-repack (draft)
Title: stats v3.1.5-repack
Assets:
  installer              Stats.dmg  sha256:b4fb5f7a64ecb3e990d7b3158eb274acd113f0644c81babbb596b3a371cd6990
  artifact-manifest      macos-universal.artifacts.json  sha256:a798df321cb8e444982319411a9dd7da329bc006526040234d97ca6ebc2eca82
  bundle-manifest        bundle-manifest.json  sha256:d2395aa31beb787ab793e06d884e5ad6323d4ec9454ea86006b2f63d78fb0db5
  checksums              SHA256SUMS
No files were uploaded. Re-run with --yes to create the release.
```

`--repo` 必须是包含所构建 commit 的仓库：源仓库本身，或它的 fork。新标签会指向这个 commit。如果同名标签已经存在且指向别的 commit，`publish` 会拒绝：fork 里带着上游的 `v3.1.5`，它指向 `f89eceb0…`，而不是打包所用的 `623dbb9e…`，所以这里用了另一个标签名。

## 步骤 5：创建草稿 Release

```bash
installermarker publish dist/stats --repo your-name/your-repo --release-tag v3.1.5-repack --yes
```

```
Created draft release v3.1.5-repack in your-name/your-repo: <草稿 Release 页面链接>
Assets:
  Stats.dmg  sha256:b4fb5f7a64ecb3e990d7b3158eb274acd113f0644c81babbb596b3a371cd6990
  macos-universal.artifacts.json  sha256:a798df321cb8e444982319411a9dd7da329bc006526040234d97ca6ebc2eca82
  bundle-manifest.json  sha256:d2395aa31beb787ab793e06d884e5ad6323d4ec9454ea86006b2f63d78fb0db5
  SHA256SUMS  sha256:<Release 校验和文件的哈希>
The release is a draft. Run again with --public to publish it.
```

草稿只有你能看到。`publish` 会上传文件，再通过 GitHub API 读回每个资产的大小和 digest，与本地 SHA-256 不一致就报错。对同一个草稿重复运行是安全的：已经存在且内容一致的资产会跳过。

Release 里的 `SHA256SUMS` 列出的是 Release 中的平铺资产，所以它和产物目录里同名文件的内容不同。草稿不会创建 git 标签，标签在 `--public` 公开时才指向所构建的 commit。

## 步骤 6：对外公开

确认草稿无误后：

```bash
installermarker publish dist/stats --repo your-name/your-repo --release-tag v3.1.5-repack --public --yes
```

已存在的资产会跳过，校验通过后 Release 变为公开。

## 说明

- 已经公开的 Release 永远不会被 `publish` 修改；需要重新发布时换一个 `--release-tag`。
- 默认的 Release Notes 是一张“资产 / 平台 / SHA-256”表；`--notes-file notes.md` 可以换成自己的说明，`--title` 可以改标题。
- `installermarker pack` 默认处理三个平台：上游有带 digest 的安装包就直接复用，没有的平台的从源码构建。`--source build` 强制全部重新构建，`--source release` 则拒绝构建。

## 下一步

- 查看[打包与分发说明](../docs/pack.zh-CN.md)
- 查看[故障排除指南](./troubleshooting.md)
