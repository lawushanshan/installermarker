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
const RUNNERS = {
  "windows-x64": "windows-latest",
  "macos-universal": "macos-latest",
  "linux-x64": "ubuntu-latest"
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
  if (build.tauri) {
    steps.push({
      name: "Install Linux desktop build prerequisites",
      if: "matrix.target == 'linux-x64'",
      run: "sudo apt-get update\nsudo apt-get install --yes libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev"
    });
  }
  steps.push({ name: "Build", ...(build.directory ? { "working-directory": build.directory } : {}), run: build.command });
  steps.push({
    name: "Collect installers",
    shell: "bash",
    run: COLLECT_STEP,
    env: {
      INSTALLERMARKER_SOURCE_REPOSITORY: source.repository,
      INSTALLERMARKER_SOURCE_COMMIT: source.commit,
      ...(source.license ? { INSTALLERMARKER_SOURCE_LICENSE: source.license } : {}),
      INSTALLERMARKER_STRATEGY: build.strategy,
      INSTALLERMARKER_COMMAND: build.command,
      INSTALLERMARKER_ARTIFACT_DIRECTORIES: build.artifactDirectories.join(","),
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
          matrix: { include: targets.map((target) => ({ target, os: RUNNERS[target] })) }
        },
        steps
      }
    }
  };
}

export function formatPackWorkflow(workflow) {
  return `${stringify(workflow)}\n`;
}
