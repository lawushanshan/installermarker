import test from "node:test";
import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLocalProject, packageProject } from "../src/local-build.js";

const hostTarget = process.platform === "darwin" ? "macos-universal" : process.platform === "win32" ? "windows-x64" : "linux-x64";
const hostPackage = hostTarget === "macos-universal" ? "widget.dmg" : hostTarget === "windows-x64" ? "widget.exe" : "widget.AppImage";

test("detects a local Electron package command and artifact directories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({
      devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" },
      scripts: { build: "vite build", compile: "npm run build && electron-builder build" }
    }));
    const result = await inspectLocalProject(directory);
    assert.equal(result.project.kind, "electron");
    assert.equal(result.suggestedBuildCommand, "npm install && npm run compile");
    assert.deepEqual(result.artifactDirectories, ["dist", "out"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses the declared package manager for local Tauri builds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  try {
    await mkdir(join(directory, "src-tauri"));
    await writeFile(join(directory, "src-tauri", "tauri.conf.json"), "{}");
    await writeFile(join(directory, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await writeFile(join(directory, "package.json"), JSON.stringify({
      packageManager: "pnpm@9.15.0",
      devDependencies: { "@tauri-apps/cli": "^2.0.0" },
      scripts: { build: "vite build", tauri: "tauri" }
    }));
    const result = await inspectLocalProject(directory);
    assert.equal(result.project.kind, "tauri");
    // pnpm 会把脚本名后的 -- 原样传给脚本，所以 tauri 的子命令不能再用 -- 隔开
    assert.equal(result.suggestedBuildCommand, "pnpm install --frozen-lockfile && pnpm run tauri build");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local Tauri commands follow the package manager, including how it passes the -- separator", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  const tauri = { devDependencies: { "@tauri-apps/cli": "^2.0.0" }, scripts: { tauri: "tauri" } };
  // npm 与 Yarn 1 会吞掉脚本名后的第一个 --，pnpm、Yarn 2+、bun 则把它原样传给脚本
  const cases = [
    { files: { "package-lock.json": "{}", "package.json": tauri }, command: "npm ci && npm run tauri -- build" },
    { files: { "yarn.lock": "", "package.json": tauri }, command: "yarn install --frozen-lockfile && yarn tauri -- build" },
    { files: { "yarn.lock": "", "package.json": { ...tauri, packageManager: "yarn@4.17.0" } }, command: "yarn install --frozen-lockfile && yarn tauri build" },
    // 没声明版本时，.yarnrc.yml 的存在说明用的是 Yarn 2+
    { files: { "yarn.lock": "", ".yarnrc.yml": "nodeLinker: node-modules\n", "package.json": tauri }, command: "yarn install --frozen-lockfile && yarn tauri build" },
    { files: { "bun.lockb": "", "package.json": tauri }, command: "bun install --frozen-lockfile && bun run tauri build" }
  ];
  try {
    for (const { files, command } of cases) {
      await rm(directory, { recursive: true, force: true });
      await mkdir(join(directory, "src-tauri"), { recursive: true });
      await writeFile(join(directory, "src-tauri", "tauri.conf.json"), "{}");
      await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(directory, name), typeof content === "string" ? content : JSON.stringify(content))));
      const result = await inspectLocalProject(directory);
      assert.equal(result.project.kind, "tauri");
      assert.equal(result.suggestedBuildCommand, command);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local inspection looks inside a project whose root only describes a backend or a container", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  try {
    await writeFile(join(directory, "Dockerfile"), "FROM node:22\n");
    await writeFile(join(directory, "go.mod"), "module example.com/sample\n");
    await mkdir(join(directory, "apps", "desktop", "src-tauri"), { recursive: true });
    await writeFile(join(directory, "apps", "desktop", "package.json"), JSON.stringify({ packageManager: "yarn@4.17.0", devDependencies: { "@tauri-apps/cli": "^2.0.0" }, scripts: { tauri: "tauri" } }));
    await writeFile(join(directory, "apps", "desktop", "yarn.lock"), "");
    await writeFile(join(directory, "apps", "desktop", "src-tauri", "tauri.conf.json"), "{}");
    const result = await inspectLocalProject(directory);
    assert.equal(result.project.kind, "tauri");
    // 仓库根目录没有 package.json：依赖（和决定包管理器的锁文件）都在子包里。
    // 子包声明的 yarn@4 不会被误当成 Yarn 1，所以不加分隔符
    assert.equal(result.suggestedBuildCommand, "cd apps/desktop && yarn install --frozen-lockfile && yarn tauri build");
    assert.deepEqual(result.artifactDirectories, ["apps/desktop/src-tauri/target/release/bundle"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("packages local build output and writes hashes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  const output = join(directory, "deliverables");
  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({
      devDependencies: { electron: "^30.0.0" },
      scripts: { dist: "pack" }
    }));
    const manifest = await packageProject(directory, {
      targetPlatform: hostTarget,
      outputDir: output,
      run: async (_command, _args, options) => {
        await mkdir(join(options.cwd, "dist"), { recursive: true });
        await writeFile(join(options.cwd, "dist", hostPackage), "package bytes");
      }
    });
    assert.equal(manifest.artifacts[0].name, hostPackage);
    assert.equal(manifest.artifacts[0].sha256.length, 64);
    assert.equal(await readFile(join(output, hostPackage), "utf8"), "package bytes");
    assert.equal(JSON.parse(await readFile(join(output, "package-manifest.json"), "utf8")).artifacts.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local package manifests satisfy the schema contract", async () => {
  const schema = JSON.parse(await readFile(new URL("../schema/package-manifest.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  const output = join(directory, "deliverables");
  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { dist: "pack" } }));
    const manifest = await packageProject(directory, {
      targetPlatform: hostTarget,
      command: "pack",
      artifactDirectories: ["dist"],
      outputDir: output,
      run: async (_command, _args, options) => {
        await mkdir(join(options.cwd, "dist"), { recursive: true });
        await writeFile(join(options.cwd, "dist", hostPackage), "package bytes");
      }
    });
    assert.equal(validate(manifest), true, JSON.stringify(validate.errors));
    assert.equal(validate(JSON.parse(await readFile(join(output, "package-manifest.json"), "utf8"))), true, JSON.stringify(validate.errors));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("detects a monorepo desktop package and scopes the build command to it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  try {
    await mkdir(join(directory, "apps", "client"), { recursive: true });
    await mkdir(join(directory, "node_modules", "dep"), { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "root", workspaces: ["apps/*"] }));
    await writeFile(join(directory, "yarn.lock"), "lockfile\n");
    await writeFile(join(directory, "node_modules", "dep", "package.json"), JSON.stringify({ devDependencies: { electron: "^30.0.0" } }));
    await writeFile(join(directory, "apps", "client", "package.json"), JSON.stringify({
      devDependencies: { electron: "^30.0.0" },
      scripts: { dist: "electron-builder build" }
    }));
    const result = await inspectLocalProject(directory);
    assert.equal(result.project.kind, "electron");
    assert.equal(result.project.directory, "apps/client");
    assert.equal(result.suggestedBuildCommand, "yarn install --frozen-lockfile && cd apps/client && yarn dist");
    assert.deepEqual(result.artifactDirectories, ["apps/client/dist", "apps/client/out"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("supports explicit artifact directories and dry-run without executing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-local-test-"));
  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { build: "pack" } }));
    const plan = await packageProject(directory, {
      targetPlatform: hostTarget,
      command: "custom-pack",
      artifactDirectories: ["release"],
      dryRun: true,
      run: async () => { throw new Error("must not execute"); }
    });
    assert.equal(plan.command, "custom-pack");
    assert.deepEqual(plan.artifactDirectories, ["release"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
