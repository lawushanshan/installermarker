import { readFileSync } from "node:fs";
import { stringify } from "yaml";

const COLLECT_SCRIPT = readFileSync(new URL("./pack-collect.cjs", import.meta.url), "utf8");

// 与仓库自身 workflow 使用同一组按 commit 固定的 action（checkout v7.0.1、setup-node v7.0.0、upload-artifact v7.0.1）；
// 值里不带版本注释，避免序列化时被折行
const ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  setupNode: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
  uploadArtifact: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a"
};
// Linux 固定在 24.04：rpm 4.20 起 buildroot 改为按包名动态生成，命令行上的 --define buildroot 被忽略，
// Electron Builder 自带的 fpm 因此找不到待打包的文件；26.04 的 rpm 6 必然触发。更老的 glibc 对产物可移植性也有利
const RUNNERS = {
  "windows-x64": "windows-latest",
  "macos-universal": "macos-latest",
  "linux-x64": "ubuntu-24.04"
};
export const PACK_WORKFLOW_FILE = ".github/workflows/installermarker-pack.yml";
export const PACK_BRANCH_PREFIX = "installermarker-pack-";
export const PACK_ARTIFACT_PREFIX = "installermarker-pack-";

const COLLECT_STEP = `cat > "$RUNNER_TEMP/installermarker-collect.cjs" <<'INSTALLERMARKER_COLLECT'
${COLLECT_SCRIPT.trimEnd()}
INSTALLERMARKER_COLLECT
node "$RUNNER_TEMP/installermarker-collect.cjs" "\${{ matrix.target }}" "$RUNNER_TEMP/installermarker-artifacts"`;

export function packArtifactName(platform) {
  return `${PACK_ARTIFACT_PREFIX}${platform}`;
}

export function packJobName(platform) {
  return `Build ${platform}`;
}

// 生成推送到 fork 临时分支的 workflow：只读权限、不保留检出凭据、不使用任何 secret
export function createPackWorkflow({ targets, build, source, startedAt }) {
  const steps = [{ uses: ACTIONS.checkout, with: { "persist-credentials": false } }];
  if (build.needsNode) {
    steps.push({ uses: ACTIONS.setupNode, with: { "node-version": "22", ...(build.nodeCache ? { cache: build.nodeCache } : {}) } });
  }
  if (build.packager === "electron-builder") {
    // 打 .rpm 包需要 rpmbuild；runner 镜像通常自带，缺失时才安装
    steps.push({
      name: "Install Linux packaging prerequisites",
      if: "matrix.target == 'linux-x64'",
      run: "if ! command -v rpmbuild > /dev/null; then\n  sudo apt-get update\n  sudo apt-get install --yes rpm\nfi"
    });
  }
  if (build.tauri) {
    steps.push({
      name: "Install Linux desktop build prerequisites",
      if: "matrix.target == 'linux-x64'",
      run: "sudo apt-get update\nsudo apt-get install --yes libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev"
    });
    // macOS 目标是 universal，需要同时具备两个 Rust target
    steps.push({
      name: "Install Rust targets for universal macOS builds",
      if: "matrix.target == 'macos-universal'",
      run: "rustup target add x86_64-apple-darwin aarch64-apple-darwin"
    });
  }
  // 每个平台用自己的命令和产物目录：macOS 要求 universal 构建，Tauri 的 --target 会改变产物位置
  steps.push({ name: "Build", ...(build.directory ? { "working-directory": build.directory } : {}), run: "${{ matrix.command }}" });
  steps.push({
    name: "Collect installers",
    shell: "bash",
    run: COLLECT_STEP,
    env: {
      INSTALLERMARKER_SOURCE_REPOSITORY: source.repository,
      INSTALLERMARKER_SOURCE_COMMIT: source.commit,
      ...(source.license ? { INSTALLERMARKER_SOURCE_LICENSE: source.license } : {}),
      INSTALLERMARKER_STRATEGY: build.strategy,
      INSTALLERMARKER_COMMAND: "${{ matrix.command }}",
      INSTALLERMARKER_ARTIFACT_DIRECTORIES: "${{ matrix.directories }}",
      INSTALLERMARKER_STARTED_AT: startedAt
    }
  });
  steps.push({
    uses: ACTIONS.uploadArtifact,
    with: {
      name: packArtifactName("${{ matrix.target }}"),
      path: "${{ runner.temp }}/installermarker-artifacts",
      "if-no-files-found": "error",
      "retention-days": 7
    }
  });
  return {
    name: "InstallerMarker pack",
    on: { push: { branches: [`${PACK_BRANCH_PREFIX}**`] } },
    permissions: { contents: "read" },
    env: { CI: "true" },
    jobs: {
      build: {
        name: "Build ${{ matrix.target }}",
        "runs-on": "${{ matrix.os }}",
        "timeout-minutes": 60,
        strategy: {
          "fail-fast": false,
          matrix: { include: targets.map((target) => ({
            target,
            os: RUNNERS[target],
            command: target === "macos-universal" ? build.macCommand ?? build.command : build.command,
            directories: (target === "macos-universal" ? build.macArtifactDirectories ?? build.artifactDirectories : build.artifactDirectories).join(",")
          })) }
        },
        steps
      }
    }
  };
}

export function formatPackWorkflow(workflow) {
  return `${stringify(workflow)}\n`;
}
