# 故障排除指南

本指南帮助您解决使用 installermarker 时遇到的常见问题。

## 目录

- [认证与限流](#认证与限流)
- [网络问题](#网络问题)
- [配方问题](#配方问题)
- [物化问题](#物化问题)
- [打包与发布问题](#打包与发布问题)
- [验证问题](#验证问题)
- [调试技巧](#调试技巧)

---

## 认证与限流

### 错误：GitHub API 401 Unauthorized

**原因**：提供了 GitHub Token，但令牌无效或已过期。

**解决方案**：

```bash
# 1. 访问 https://github.com/settings/tokens 生成新令牌。
#    分析公开仓库只需要只读访问权限（经典令牌勾选 public_repo 即可）。
# 2. 通过环境变量提供令牌，避免写进命令历史
export GITHUB_TOKEN=github_pat_xxxxx

# 3. 重新运行；令牌只在本次执行的 API 请求中使用，不会写入磁盘
installermarker https://github.com/owner/repo --recipe --format json
```

### 错误：GitHub API 403 Forbidden (rate limit)

**原因**：未提供令牌时，GitHub API 每小时只允许 60 次请求；一次 `inspect` 通常会用掉 5 次以上的请求。

**解决方案**：

```bash
# 1. 查看当前限额与重置时间
curl -I https://api.github.com/rate_limit

# 2. 提供令牌后限额提升到每小时 5000 次
export GITHUB_TOKEN=github_pat_xxxxx

# 3. 或者等待限额重置（通常 1 小时内）
#    已生成的配方可以离线复用，不需要重新分析
installermarker validate cached-recipe.json
```

---

## 网络问题

### 错误：GitHub API request timed out

**原因**：GitHub API 响应缓慢或网络不稳定。

**解决方案**：

```bash
# 增加超时时间（默认 15000ms）
export INSTALLERMARKER_TIMEOUT_MS=60000
installermarker https://github.com/owner/repo
```

### 错误：GitHub API request failed ... after 3 attempts

**原因**：连接在传输途中被断开、被限流或 GitHub 返回了服务端错误。installermarker 会自动重试最多 2 次（间隔 250ms 和 500ms），仍然失败才报错。冒号后面是底层原因，例如 `other side closed` 或 `GitHub API 503 for ...`。

**解决方案**：

```bash
# 1. 稍等片刻后重新运行；限流错误请配合 GITHUB_TOKEN 使用
# 2. 检查网络连接
curl -I https://api.github.com

# 3. 网络需要代理时请注意：Node 20 和 22 的内置 fetch 不读取 HTTPS_PROXY，
#    设置它没有效果。Node 24 及以上可以尝试开启实验性的环境变量代理：
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://proxy.example.com:8080 installermarker https://github.com/owner/repo
```

### 错误：Download of X timed out

**原因**：下载安装包时超时（默认 600000ms = 10 分钟）。

**解决方案**：

```bash
# 1. 增加下载超时时间
export INSTALLERMARKER_DOWNLOAD_TIMEOUT_MS=1800000  # 30 分钟
installermarker materialize recipe.json --output-dir ./artifacts

# 2. 分平台物化，避免单个大文件拖累整批
installermarker materialize recipe.json \
  --target macos-universal \
  --output-dir ./artifacts
```

超时失败时不会保留残缺文件，输出目录可以直接复用。

---

## 配方问题

### 理解 validate 的结果：errors 与 warnings

`validate` 把问题分成两类，处理方式不同：

| 类别 | 含义 | 对退出码的影响 |
|---|---|---|
| `errors` | 结构或语义错误：不符合 JSON Schema、安装包 URL 不属于源仓库的 GitHub Releases、digest 格式错误、平台重复等 | `valid: false`，退出码 1 |
| `warnings` | 待人工确认项：`TODO` 字段、缺少 digest、许可证未识别、目标尚无打包策略 | 默认不影响；`--strict` 下退出码 1 |

```bash
# 分别查看两类问题
installermarker validate recipe.json --format json | jq '.errors'
installermarker validate recipe.json --format json | jq '.warnings[] | {code, path, message}'
```

### 填写待确认的 TODO 字段（warnings）

`inspect` 生成的配方会故意保留 `TODO`，提醒这些值必须由人确认。确认后填入真实值即可（下面的 `#` 注释仅作说明）：

```json
{
  "application": {
    "name": "myapp",
    "entrypoint": "MyApp.app"  // 而不是 "TODO: confirm executable entrypoint"
  },
  "build": {
    "strategy": "electron",
    "command": "npm ci && npm run dist",  // 而不是 "TODO: confirm reproducible build command"
    "artifactDirectories": ["dist"]
  }
}
```

### 修复 errors 中的常见结构问题

`errors` 里的每一项都带 `path` 和 `code`，指向出错的具体字段。典型情况：

```bash
installermarker validate recipe.json --format json | jq '.errors[] | {code, path, message}'
```

`reuse-installer` 目标必须同时满足：`status` 为 `available`、`input` 四个字段齐全、URL 位于源仓库的 GitHub Releases 下、文件名与 URL 末尾一致：

```json
{
  "targets": [{
    "platform": "macos-universal",
    "status": "available",
    "packaging": "reuse-installer",
    "input": {
      "name": "app.dmg",
      "url": "https://github.com/owner/repo/releases/download/v1.0.0/app.dmg",
      "size": 12345678,
      "digest": "sha256:<64 位十六进制>"
    }
  }]
}
```

### readyForMaterialize 为 false

**原因**：`errors` 为空，但有警告阻止了物化。最常见的是 `digest-missing`：上游没有为该资产发布 SHA-256。

**解决方案**：

`input.digest` 必须来自可信来源，例如上游公布的校验和，或 GitHub API 返回的资产 digest。先从可信来源确认哈希，再填入配方：

```json
{
  "input": {
    "digest": "sha256:a22f75a04d23e76c0404a5108f4ac9facec975460d764aae80295a63d771e05b"
  }
}
```

`license-unresolved` 表示 GitHub 没能识别许可证。它不会阻止物化，但再分发前必须自行确认授权；可以把结论记入 `review`，它是**字符串数组**：

```json
{
  "review": ["License NOASSERTION: confirm redistribution rights before packaging."]
}
```

`materialization-unavailable` 表示该目标只能走源码构建（`build`），或者暂时无法处理，不影响其他目标的物化。

---

## 物化问题

### 错误：No reusable installer target exists

**原因**：配方中没有可物化的目标。

**解决方案**：

```bash
# 1. 查看各目标的打包策略
jq '.targets[] | {platform, status, packaging}' recipe.json

# 2. 可复用安装包（packaging 为 reuse-installer）的扩展名要求：
#    windows-x64      .msi .exe
#    macos-universal  .dmg .pkg
#    linux-x64        .AppImage .deb .rpm

# 3. 目标是 wrap-release-asset（如 .zip、.tar.gz）或 build-* 时，
#    需要使用 build 命令从源码构建，而不是 materialize
```

### 错误：SHA-256 mismatch

**原因**：下载到的文件与配方中记录的 digest 不一致。这可能是传输中断，也可能是上游重新上传了资产。

**解决方案**：

```bash
# 1. 清空输出目录后重试一次，排除传输中断
rm -rf artifacts/
installermarker materialize recipe.json --output-dir artifacts

# 2. 仍然失败时，重新运行 inspect 生成新配方，核对 digest 是否变化
installermarker https://github.com/owner/repo --recipe --format json -o recipe.json

# 3. 对照上游公布的校验和，确认哪一个才是正确的文件
```

**不要**把下载到的文件的哈希直接写回 `input.digest`。那等于让文件自己证明自己，校验就失去意义了。

### 错误：Refusing to overwrite existing output

**原因**：输出目录里已经存在同名文件。`materialize` 从不覆盖已有文件。

**解决方案**：

```bash
# 换一个新的输出目录，或确认旧文件不再需要后清空
installermarker materialize recipe.json --output-dir artifacts-v2
```

---

## 打包与发布问题

`pack` 把构建交给 GitHub Actions，自己只负责准备、等待、下载和校验，所以这一类报错多数指向 fork 上的某一次运行。等待期间它会在 stderr 上打印 fork 名称和运行页面的链接。

### 错误：No workflow run started for branch installermarker-pack-… 

**原因**：fork 上的 GitHub Actions 没有开启。`pack` 会尝试开启，但账号或组织策略可能不允许。

**解决方案**：打开报错里给出的 `https://github.com/<fork>/actions` 页面手动开启，然后重新运行。

### 错误：Could not reach GitHub while waiting for the build in …

**原因**：连续多轮都联系不上 GitHub（默认容忍 5 轮）。**远端的构建不受影响**，报错里给出了运行页面的链接。

**解决方案**：网络恢复后重新运行 `pack`。上一次运行的产物会保留 7 天，可以在运行页面的 Artifacts 区域手动下载。

### 错误：Building <platform> failed in <fork>: <链接>

**原因**：项目自己的构建在 runner 上失败了。报错末尾附有失败日志的最后几行。

**解决方案**：

```bash
# 1. 打开报错里的链接查看完整日志；--keep-branch 可以保留临时分支用于排查
installermarker pack <url> --keep-branch

# 2. 项目的构建脚本需要特殊参数时，用自己的命令覆盖
installermarker pack <url> --command "npm ci && npm run build:linux" --artifact-dir dist
```

macOS runner 有时会排队十几分钟才开始，这是 GitHub 的容量问题，不是构建失败；需要更长等待时用 `--timeout-minutes` 调整。

### 提示：Downloading … with the GitHub CLI instead: …

**原因**：`pack` 默认用 `curl` 分块并行下载构建产物，并与 GitHub 公布的 digest 比对；冒号后面写的是这次为什么走不了这条路，于是退回了 `gh` 的单连接下载。常见原因：没有安装 `curl`；这台机器上没有 `unzip`、`tar` 或 `python3` 中的任何一个；产物没有 digest。

**解决方案**：下载仍然会完成，只是慢。想恢复并行下载，按提示补上缺少的工具后重新运行。

### 错误：Downloading … did not finish within … on this network

**原因**：构建产物（每个平台常有 60–200 MB）在当前网络上下载过慢。Actions 产物存放在 Azure 存储上，部分网络对它的限速比 GitHub 的其他主机严重得多。`pack` 用多个连接并行下载来绕开单连接限速，退回 `gh` 的单连接下载（见上一条提示）或者连接数不够时会明显变慢。

**解决方案**：

```bash
# 1. 调大下载超时（默认 600000ms），让它慢慢下完
INSTALLERMARKER_DOWNLOAD_TIMEOUT_MS=7200000 installermarker pack <url>

# 2. 网络需要代理时设置 HTTPS_PROXY，curl 和 gh 都会读取它
HTTPS_PROXY=http://127.0.0.1:7890 installermarker pack <url>

# 3. 带宽充足时增加连接数（默认 8，最多 32）
INSTALLERMARKER_DOWNLOAD_CONNECTIONS=16 installermarker pack <url>
```

### 错误：Tag … already exists in … and points to …, not to the packaged commit …

**原因**：`--release-tag` 指定的标签在目标仓库里已经存在，并且指向另一个 commit。GitHub 会忽略 `--target`，Release 会挂到那个 commit 上，与安装包的来源对不上。在 fork 上沿用上游的标签名（如 `v1.2.3`）时最常见。

**解决方案**：换一个标签名，例如 `v1.2.3-repack`。

### 错误：A published release … already exists

**原因**：同名标签的 Release 已经公开。`publish` 永远不修改已公开的 Release。

**解决方案**：换一个 `--release-tag`，或者先在 GitHub 上删除那个 Release。

---

## 验证问题

### 错误：Verification failed: ...

**原因**：`verify` 发现目录内容与清单不一致。失败时它不输出 JSON，而是在 stderr 打印 `Verification failed: <原因>`，退出码为 1。

常见原因与处理：

| stderr 中的原因 | 处理 |
|---|---|
| `No artifacts.json or build-artifacts.json found in: <dir>` | 目录里没有清单文件，确认路径指向 `materialize` 或 `build` 的输出目录 |
| `Artifact directory contains both supported manifest types` | 两种清单混在了一个目录里，把它们分开放 |
| `Artifact is missing: <name>` | 清单列出的文件不在目录里，重新物化或重新构建 |
| `Artifact size mismatch for <name>` | 文件不完整，重新物化或重新构建 |
| `Artifact SHA-256 mismatch for <name>` | 文件内容被改动，重新物化或重新构建 |

不要手工编辑清单里的哈希去迁就现有文件；清单的意义就是记录文件应有的样子。

### 错误：Manifest not found

**原因**：artifacts 目录缺少 `artifacts.json` 清单文件。

**解决方案**：

```bash
# 1. 检查目录结构，应当包含清单和安装包
ls -la artifacts/

# 2. 缺少清单时重新物化
installermarker materialize recipe.json --output-dir artifacts

# 3. 查看清单内容
jq . artifacts/artifacts.json
```

---

## 调试技巧

### 使用结构化输出

```bash
# 每一步都加 --format json，方便用 jq 查看字段
installermarker https://github.com/owner/repo --format json > inspect.json
installermarker validate recipe.json --format json > validate.json
installermarker verify artifacts --format json > verify.json
```

注意：只有成功的命令才会输出 JSON。失败的命令把原因打印在 stderr，并以非零退出码结束。

### 检查配方内容

```bash
# 配方摘要
jq '{
  source: .source.repository + "@" + .source.commit[0:8],
  application: .application.name,
  targets: [.targets[] | {platform, status, packaging}]
}' recipe.json

# 查看某个目标
jq '.targets[] | select(.platform == "macos-universal")' recipe.json
```

### 手工核对文件完整性

```bash
ls -lh artifacts/

# 计算文件哈希
shasum -a 256 artifacts/*.dmg

# 与配方对比
jq -r '.targets[] | select(.platform == "macos-universal") | .input.digest' recipe.json
```

---

## 获取帮助

如果以上方法都无法解决问题：

1. **查看文档**：[README.md](../README.md) 和 [docs/](../docs/)
2. **检查示例**：[examples/](./) 目录
3. **查看错误输出**：记录失败命令的 stderr
4. **提交 Issue**：在 GitHub 上提交问题，附上：
   - 完整的错误信息
   - 配方文件（脱敏后）
   - Node.js 版本：`node --version`
   - installermarker 版本：`installermarker --version`

   请勿在 Issue 中粘贴访问令牌。

---

## 相关链接

- [基础使用示例](./basic-usage.md)
- [CI 集成示例](./ci-integration.md)
- [主 README](../README.md)
