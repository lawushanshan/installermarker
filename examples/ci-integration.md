# CI 集成示例

本示例展示如何在 GitHub Actions 中使用 installermarker 自动化验证开源项目的安装包。

和 installermarker 仓库自身的 workflow 保持一致：示例中所有第三方 action 都固定到具体 commit（升级时把 SHA 和后面的版本注释一起替换），`workflow_dispatch` 的输入一律通过 `env` 传给脚本，不直接拼进命令。

## 场景：自动验证 Release 安装包

当项目发布新版本时，自动验证所有平台的安装包是否可用、完整、可追溯。

## GitHub Actions 工作流

创建 `.github/workflows/verify-release.yml`：

```yaml
name: Verify Release Installers

on:
  release:
    types: [published]
  workflow_dispatch:
    inputs:
      repository:
        description: 'Repository to verify (owner/repo)'
        required: true
        type: string

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0
        with:
          node-version: '22'

      - name: Install installermarker
        run: |
          # 从 GitHub Release 安装（npm 发布后可改为 npm install -g installermarker）
          npm install -g https://github.com/lawushanshan/installermarker/releases/download/v0.3.0/installermarker-0.3.0.tgz

      - name: Determine repository
        id: repo
        env:
          EVENT_NAME: ${{ github.event_name }}
          REQUESTED_REPOSITORY: ${{ inputs.repository }}
          CURRENT_REPOSITORY: ${{ github.repository }}
        run: |
          if [ "$EVENT_NAME" = "release" ]; then
            echo "repo=$CURRENT_REPOSITORY" >> "$GITHUB_OUTPUT"
          else
            echo "repo=$REQUESTED_REPOSITORY" >> "$GITHUB_OUTPUT"
          fi

      - name: Inspect project
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          REPOSITORY: ${{ steps.repo.outputs.repo }}
        run: |
          installermarker "https://github.com/$REPOSITORY" --recipe --format json -o recipe.json

      - name: Validate recipe
        run: |
          installermarker validate recipe.json --format json > validation.json
          cat validation.json

          # Check if ready for materialization
          if [ "$(jq -r '.readyForMaterialize' validation.json)" != "true" ]; then
            echo "::error::Recipe is not ready for materialization"
            jq '.errors, .warnings' validation.json
            exit 1
          fi

      - name: Materialize installers
        run: |
          mkdir -p artifacts
          installermarker materialize recipe.json --output-dir artifacts

      - name: Verify artifacts
        run: |
          # verify 失败时以非零退出码结束，步骤随之失败
          installermarker verify artifacts --format json > verification.json
          cat verification.json

      - name: Generate SBOM
        run: |
          installermarker sbom artifacts --format json > sbom.json
          echo "SBOM generated with $(jq '.components | length' sbom.json) components"

      - name: Upload artifacts
        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7.0.1
        with:
          name: verified-installers
          path: |
            artifacts/
            recipe.json
            validation.json
            verification.json
            sbom.json
          retention-days: 30

      - name: Summary
        env:
          REPOSITORY: ${{ steps.repo.outputs.repo }}
        run: |
          {
            echo "## Verification Summary"
            echo ""
            echo "- **Repository**: $REPOSITORY"
            echo "- **Commit**: $(jq -r '.source.commit' verification.json | cut -c1-8)"
            echo "- **Artifacts**: $(jq '.artifacts | length' verification.json)"
            echo "- **SBOM Components**: $(jq '.components | length' sbom.json)"
          } >> "$GITHUB_STEP_SUMMARY"
```

## 工作流说明

### 触发条件

- **Release 发布时**：自动验证新发布的安装包
- **手动触发**：可以指定任意公开 GitHub 仓库进行验证

### 步骤详解

1. **Inspect**：分析项目并生成配方
2. **Validate**：验证配方的完整性和可执行性
3. **Materialize**：下载并校验安装包
4. **Verify**：确保物化结果与配方一致
5. **SBOM**：生成软件物料清单
6. **Upload**：上传所有证据文件

### 输出

工作流会生成以下文件：
- `recipe.json`：项目配方
- `validation.json`：配方验证结果
- `verification.json`：安装包验证结果
- `sbom.json`：软件物料清单
- `artifacts/`：物化的安装包目录

## 高级用法

### 多平台并行验证

`materialize` 只下载和校验，不会执行安装包，所以三个平台都可以在同一个 ubuntu runner 上完成。用 matrix 按目标拆分即可；某个平台没有可复用安装包时跳过而不是失败：

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        platform: [windows-x64, macos-universal, linux-x64]
    steps:
      # ... 与上面相同的安装、inspect、validate 步骤 ...
      - name: Materialize for platform
        env:
          PLATFORM: ${{ matrix.platform }}
        run: |
          if ! jq -e --arg platform "$PLATFORM" \
            '.targets[] | select(.platform == $platform and .packaging == "reuse-installer")' recipe.json > /dev/null; then
            echo "No reusable installer for $PLATFORM; skipping."
            exit 0
          fi
          installermarker materialize recipe.json --target "$PLATFORM" --output-dir "artifacts/$PLATFORM"

      - name: Upload platform artifacts
        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7.0.1
        with:
          name: verified-installers-${{ matrix.platform }}
          path: artifacts/${{ matrix.platform }}
```

### 发布前验证

在 PR 上运行同样的验证步骤，并用 runner 自带的 `gh` 把结论评论到 PR（不需要额外的 action）：

```yaml
on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  pre-release-verify:
    runs-on: ubuntu-latest
    steps:
      # ... 与上面相同的验证步骤 ...
      - name: Comment on PR
        if: success()
        env:
          GH_TOKEN: ${{ github.token }}
          PR_NUMBER: ${{ github.event.pull_request.number }}
        run: |
          gh api "repos/${{ github.repository }}/issues/$PR_NUMBER/comments" \
            --field body='✅ Release verification passed! All installers are valid and traceable.'
```

## 最佳实践

1. **使用 GITHUB_TOKEN**：自动提供，无需手动配置；通过 `env` 传给命令
2. **固定 action 版本**：第三方 action 按 commit 固定，避免被上游改动影响
3. **不要把输入拼进命令**：`workflow_dispatch` 的输入先放进 `env`，再在脚本里引用
4. **保留证据文件**：上传所有 JSON 文件作为审计证据
5. **设置保留期**：使用 `retention-days` 控制存储空间
6. **失败时快速反馈**：使用 `::error::` 标记失败步骤
7. **生成摘要**：使用 `$GITHUB_STEP_SUMMARY` 提供可读的验证报告

## 下一步

- 查看 [故障排除指南](./troubleshooting.md)
- 查看 [基础使用示例](./basic-usage.md)
