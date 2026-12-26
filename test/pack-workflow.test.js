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

test("pack workflow runs a read-only matrix on native runners with pinned actions", () => {
  const workflow = createPackWorkflow({ targets: ["windows-x64", "linux-x64"], build: build(), source, startedAt });
  const text = formatPackWorkflow(workflow);
  const parsed = parse(text);
  assert.deepEqual(parsed.on.push.branches, [`${PACK_BRANCH_PREFIX}**`]);
  assert.deepEqual(parsed.permissions, { contents: "read" });
  assert.deepEqual(parsed.jobs.build.strategy.matrix.include, [
    { target: "windows-x64", os: "windows-latest" },
    { target: "linux-x64", os: "ubuntu-latest" }
  ]);
  const uses = parsed.jobs.build.steps.filter((step) => step.uses).map((step) => step.uses);
  assert.deepEqual(uses.map((reference) => reference.split("@")[0]), ["actions/checkout", "actions/setup-node", "actions/upload-artifact"]);
  for (const reference of uses) assert.match(reference.split("@")[1], /^[0-9a-f]{40}$/);
  for (const line of text.split("\n")) {
    if (line.includes("uses:")) assert.doesNotMatch(line, /["']/, "action references stay on one unquoted line");
  }
  const buildStep = parsed.jobs.build.steps.find((step) => step.name === "Build");
  assert.equal(buildStep.run, "npm ci && npm run dist");
  assert.equal(buildStep["working-directory"], "apps/client");
  const collect = parsed.jobs.build.steps.find((step) => step.name === "Collect installers");
  assert.match(collect.run, /node "\$RUNNER_TEMP\/installermarker-collect\.cjs" "\$\{\{ matrix\.target \}\}" "\$RUNNER_TEMP\/installermarker-artifacts"$/);
  assert.equal(collect.env.INSTALLERMARKER_SOURCE_COMMIT, source.commit);
  assert.equal(collect.env.INSTALLERMARKER_ARTIFACT_DIRECTORIES, "dist,out");
  assert.equal(collect.env.INSTALLERMARKER_STARTED_AT, startedAt);
  assert.equal(parsed.jobs.build.steps.find((step) => String(step.uses).startsWith("actions/setup-node")).with.cache, "npm");
  assert.doesNotMatch(text, /secrets\./);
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
    await writeFile(join(workspace, "dist", "widget-setup.exe"), "installer");
    await writeFile(join(workspace, "dist", "nested", "widget.msi"), "installer");
    await writeFile(join(workspace, "dist", "widget.cdx.json"), "{\"bomFormat\":\"CycloneDX\"}");
    await writeFile(join(workspace, "dist", "notes.txt"), "not an installer");
    const steps = stepsFor(["windows-x64"], build({ command: "npm run dist", artifactDirectories: ["dist", "missing"], directory: "", nodeCache: null }));
    await writeFile(join(workspace, "collect.cjs"), embeddedCollector(steps));
    await run(process.execPath, [join(workspace, "collect.cjs"), "windows-x64", output], { cwd: workspace, env: { PATH: process.env.PATH, ...steps.find((step) => step.name === "Collect installers").env } });

    const result = await verifyArtifactDirectory(output);
    assert.equal(result.manifest, "build-artifacts.json");
    assert.deepEqual(result.artifacts.map((artifact) => artifact.name), ["widget.msi", "widget-setup.exe"]);
    assert.deepEqual(result.manifestData.artifacts.map((artifact) => artifact.sourcePath), ["dist/nested/widget.msi", "dist/widget-setup.exe"]);
    assert.equal(result.sbomDocuments[0].format, "cyclonedx");
    assert.equal(result.manifestData.build.strategy, "electron");
    assert.equal(result.manifestData.provenance.startedAt, startedAt);
    assert.equal(result.manifestData.provenance.runner.nodeVersion, process.version);
    assert.equal(result.manifestData.source.repository, source.repository);

    const missing = join(workspace, "empty-output");
    await assert.rejects(
      () => run(process.execPath, [join(workspace, "collect.cjs"), "linux-x64", missing], { cwd: workspace, env: { PATH: process.env.PATH, ...steps.find((step) => step.name === "Collect installers").env } }),
      /No linux-x64 installer was found in: dist, missing/
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
