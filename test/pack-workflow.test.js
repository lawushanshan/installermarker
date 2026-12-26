import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";
import { verifyArtifactDirectory } from "../src/verify.js";
import { createPackWorkflow, formatPackWorkflow, PACK_BRANCH_PREFIX } from "../src/pack-workflow.js";

const run = promisify(execFile);
const source = { repository: "https://github.com/acme/widget", commit: "a".repeat(40), license: "MIT" };
const startedAt = "2026-01-01T00:00:00.000Z";

function build(overrides = {}) {
  return {
    strategy: "electron",
    command: "npm ci && npm run dist",
    artifactDirectories: ["dist", "out"],
    directory: "apps/client",
    needsNode: true,
    nodeCache: "npm",
    tauri: false,
    ...overrides
  };
}

function stepsFor(targets, spec) {
  return parse(formatPackWorkflow(createPackWorkflow({ targets, build: spec, source, startedAt }))).jobs.build.steps;
}

// 取出 heredoc 里嵌入的收集脚本，就像 runner 上 bash 写出的那样
function embeddedCollector(steps) {
  const lines = steps.find((step) => step.name === "Collect installers").run.split("\n");
  return lines.slice(1, lines.indexOf("INSTALLERMARKER_COLLECT")).join("\n");
}

// 模拟 runner 对 matrix 表达式的替换，得到收集步骤实际拿到的环境变量
function runnerEnv(targets, spec) {
  const workflow = parse(formatPackWorkflow(createPackWorkflow({ targets, build: spec, source, startedAt })));
  const entry = workflow.jobs.build.strategy.matrix.include[0];
  const env = workflow.jobs.build.steps.find((step) => step.name === "Collect installers").env;
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.replace("${{ matrix.command }}", entry.command).replace("${{ matrix.directories }}", entry.directories)]));
}

test("pack workflow runs a read-only matrix on native runners with pinned actions", () => {
  const workflow = createPackWorkflow({ targets: ["windows-x64", "linux-x64"], build: build(), source, startedAt });
  const text = formatPackWorkflow(workflow);
  const parsed = parse(text);
  assert.deepEqual(parsed.on.push.branches, [`${PACK_BRANCH_PREFIX}**`]);
  assert.deepEqual(parsed.permissions, { contents: "read" });
  assert.deepEqual(parsed.jobs.build.strategy.matrix.include, [
    { target: "windows-x64", os: "windows-latest", command: "npm ci && npm run dist", directories: "dist,out" },
    // Linux 固定在 24.04：更新的镜像带 rpm 4.20+，Electron Builder 自带的 fpm 无法在那里打 rpm
    { target: "linux-x64", os: "ubuntu-24.04", command: "npm ci && npm run dist", directories: "dist,out" }
  ]);
  const uses = parsed.jobs.build.steps.filter((step) => step.uses).map((step) => step.uses);
  assert.deepEqual(uses.map((reference) => reference.split("@")[0]), ["actions/checkout", "actions/setup-node", "actions/upload-artifact"]);
  for (const reference of uses) assert.match(reference.split("@")[1], /^[0-9a-f]{40}$/);
  for (const line of text.split("\n")) {
    if (line.includes("uses:")) assert.doesNotMatch(line, /["']/, "action references stay on one unquoted line");
  }
  const buildStep = parsed.jobs.build.steps.find((step) => step.name === "Build");
  assert.equal(buildStep.run, "${{ matrix.command }}");
  assert.equal(buildStep["working-directory"], "apps/client");
  const collect = parsed.jobs.build.steps.find((step) => step.name === "Collect installers");
  assert.match(collect.run, /node "\$RUNNER_TEMP\/installermarker-collect\.cjs" "\$\{\{ matrix\.target \}\}" "\$RUNNER_TEMP\/installermarker-artifacts"$/);
  assert.equal(collect.env.INSTALLERMARKER_SOURCE_COMMIT, source.commit);
  // 清单里记录的是每个平台实际执行的命令和查找的目录
  assert.equal(collect.env.INSTALLERMARKER_COMMAND, "${{ matrix.command }}");
  assert.equal(collect.env.INSTALLERMARKER_ARTIFACT_DIRECTORIES, "${{ matrix.directories }}");
  assert.equal(collect.env.INSTALLERMARKER_STARTED_AT, startedAt);
  assert.equal(parsed.jobs.build.steps.find((step) => String(step.uses).startsWith("actions/setup-node")).with.cache, "npm");
  assert.doesNotMatch(text, /secrets\./);
});

test("the macOS matrix entry carries its own universal command, directories, and preparation step", () => {
  const spec = build({
    strategy: "tauri",
    command: "npm ci && npm run tauri -- build",
    macCommand: "npm ci && npm run tauri -- build --target universal-apple-darwin",
    artifactDirectories: ["src-tauri/target/release/bundle"],
    macArtifactDirectories: ["src-tauri/target/universal-apple-darwin/release/bundle", "src-tauri/target/release/bundle"],
    directory: "",
    nodeCache: null,
    tauri: true
  });
  const parsed = parse(formatPackWorkflow(createPackWorkflow({ targets: ["windows-x64", "macos-universal"], build: spec, source, startedAt })));
  assert.deepEqual(parsed.jobs.build.strategy.matrix.include, [
    { target: "windows-x64", os: "windows-latest", command: "npm ci && npm run tauri -- build", directories: "src-tauri/target/release/bundle" },
    {
      target: "macos-universal",
      os: "macos-latest",
      command: "npm ci && npm run tauri -- build --target universal-apple-darwin",
      directories: "src-tauri/target/universal-apple-darwin/release/bundle,src-tauri/target/release/bundle"
    }
  ]);
  const rust = parsed.jobs.build.steps.find((step) => step.name === "Install Rust targets for universal macOS builds");
  assert.equal(rust.if, "matrix.target == 'macos-universal'");
  assert.match(rust.run, /rustup target add x86_64-apple-darwin aarch64-apple-darwin/);
  assert.ok(parsed.jobs.build.steps.indexOf(rust) < parsed.jobs.build.steps.findIndex((step) => step.name === "Build"), "Rust targets are installed before the build");
});

test("electron-builder builds make sure rpmbuild exists; other builders get no such step", () => {
  const prerequisites = (overrides) => stepsFor(["linux-x64"], build({ directory: "", ...overrides })).find((step) => step.name === "Install Linux packaging prerequisites");
  const step = prerequisites({ packager: "electron-builder" });
  assert.equal(step.if, "matrix.target == 'linux-x64'");
  assert.match(step.run, /if ! command -v rpmbuild > \/dev\/null; then\n\s+sudo apt-get update\n\s+sudo apt-get install --yes rpm\nfi/);
  assert.equal(prerequisites({ packager: "electron-forge" }), undefined);
  assert.equal(prerequisites({}), undefined);
});

test("tauri builds install Linux prerequisites and custom commands skip the Node setup", () => {
  const tauri = stepsFor(["linux-x64"], build({ strategy: "tauri", command: "npm ci && npm run tauri -- build", artifactDirectories: ["src-tauri/target/release/bundle"], directory: "", nodeCache: null, tauri: true }));
  assert.ok(tauri.some((step) => step.name === "Install Linux desktop build prerequisites"));
  assert.equal(tauri.find((step) => String(step.uses).startsWith("actions/setup-node")).with.cache, undefined);
  assert.equal(tauri.find((step) => step.name === "Build")["working-directory"], undefined);

  const python = stepsFor(["linux-x64"], build({ strategy: "python-native", command: "python -m briefcase package", artifactDirectories: ["dist"], directory: "", needsNode: false, nodeCache: null }));
  assert.equal(python.some((step) => String(step.uses).startsWith("actions/setup-node")), false);
  assert.equal(python.some((step) => step.name === "Install Linux desktop build prerequisites"), false);
});

test("the embedded collector publishes verified build artifacts", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "installermarker-pack-workspace-"));
  const output = join(workspace, "output");
  try {
    await mkdir(join(workspace, "dist", "nested"), { recursive: true });
    await mkdir(join(workspace, "dist", "missing"), { recursive: true });
    await mkdir(join(workspace, "dist", "win-unpacked", "resources"), { recursive: true });
    await writeFile(join(workspace, "dist", "widget-setup.exe"), "installer");
    await writeFile(join(workspace, "dist", "nested", "widget.msi"), "installer");
    await writeFile(join(workspace, "dist", "widget.cdx.json"), "{\"bomFormat\":\"CycloneDX\"}");
    await writeFile(join(workspace, "dist", "notes.txt"), "not an installer");
    // electron-builder 解包目录里的 .exe 是程序本体，不是安装包
    await writeFile(join(workspace, "dist", "win-unpacked", "widget.exe"), "application binary");
    await writeFile(join(workspace, "dist", "win-unpacked", "resources", "helper.exe"), "helper binary");
    const spec = build({ command: "npm run dist", artifactDirectories: ["dist", "missing"], directory: "", nodeCache: null });
    const steps = stepsFor(["windows-x64"], spec);
    await writeFile(join(workspace, "collect.cjs"), embeddedCollector(steps));
    const env = { PATH: process.env.PATH, ...runnerEnv(["windows-x64"], spec) };
    await run(process.execPath, [join(workspace, "collect.cjs"), "windows-x64", output], { cwd: workspace, env });

    const result = await verifyArtifactDirectory(output);
    assert.equal(result.manifest, "build-artifacts.json");
    assert.deepEqual(result.artifacts.map((artifact) => artifact.name), ["widget.msi", "widget-setup.exe"]);
    assert.deepEqual(result.manifestData.artifacts.map((artifact) => artifact.sourcePath), ["dist/nested/widget.msi", "dist/widget-setup.exe"]);
    assert.equal(result.sbomDocuments[0].format, "cyclonedx");
    assert.equal(result.manifestData.build.command, "npm run dist");
    assert.equal(result.manifestData.build.strategy, "electron");
    assert.equal(result.manifestData.provenance.startedAt, startedAt);
    assert.equal(result.manifestData.provenance.runner.nodeVersion, process.version);
    assert.equal(result.manifestData.source.repository, source.repository);

    const missing = join(workspace, "empty-output");
    await assert.rejects(
      () => run(process.execPath, [join(workspace, "collect.cjs"), "linux-x64", missing], { cwd: workspace, env }),
      /No linux-x64 installer was found in: dist, missing/
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("the embedded collector keeps the target's architecture label honest", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "installermarker-pack-architecture-"));
  try {
    await mkdir(join(workspace, "dist"));
    const spec = build({ command: "npm run dist", artifactDirectories: ["dist"], directory: "", nodeCache: null });
    await writeFile(join(workspace, "collect.cjs"), embeddedCollector(stepsFor(["macos-universal"], spec)));
    let runCount = 0;
    const collect = async (platform) => {
      const output = join(workspace, `output-${runCount++}`);
      const result = await run(process.execPath, [join(workspace, "collect.cjs"), platform, output], { cwd: workspace, env: { PATH: process.env.PATH, ...runnerEnv([platform], spec) } });
      return { output, ...result };
    };
    const installer = (name) => writeFile(join(workspace, "dist", name), "installer");

    // 同时有 universal 与 arm64 产物时只收 universal，并说明跳过了什么
    await installer("widget-universal.dmg");
    await installer("widget-arm64.dmg");
    let result = await collect("macos-universal");
    assert.deepEqual((await verifyArtifactDirectory(result.output)).artifacts.map((artifact) => artifact.name), ["widget-universal.dmg"]);
    assert.match(result.stderr, /skipping widget-arm64\.dmg \(arm64-only\); the target is macos-universal\./);
    await rm(join(workspace, "dist", "widget-universal.dmg"));

    // 只有 arm64 产物：目标叫 universal，构建必须失败，而不是产出贴错标签的安装包
    await assert.rejects(() => collect("macos-universal"), /The macOS build is not universal: widget-arm64\.dmg \(arm64-only\)\. Build a universal binary/);

    // x64 目标：跳过声明了其他架构的产物，一个不剩才失败
    await installer("widget-setup.exe");
    await installer("widget-ia32.exe");
    result = await collect("windows-x64");
    assert.deepEqual((await verifyArtifactDirectory(result.output)).artifacts.map((artifact) => artifact.name), ["widget-setup.exe"]);
    await rm(join(workspace, "dist", "widget-setup.exe"));
    await assert.rejects(() => collect("windows-x64"), /No windows-x64 installer was built: widget-ia32\.exe \(other\) declare another architecture\./);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
