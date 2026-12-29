import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../src/build.js";
import { hashFile } from "../src/file-hash.js";
import { createPackPlan, formatPackPlan, packRepository } from "../src/pack.js";
import { verifyArtifactDirectory } from "../src/verify.js";
import { fakeCurl } from "../test-support/curl.js";
import { extractorAvailable, makeZip } from "../test-support/zip.js";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const HEAD = "e".repeat(40);
const sha256 = (payload) => createHash("sha256").update(payload).digest("hex");
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

function report(overrides = {}) {
  const asset = (name, digest, size = 10) => ({ name, url: `https://github.com/acme/widget/releases/download/v1.2.3/${name}`, size, digest });
  return {
    source: { url: "https://github.com/acme/widget", commitSha: COMMIT, treeSha: TREE, license: "MIT" },
    application: { name: "widget" },
    analysis: {
      project: {
        kind: "electron",
        strategy: "electron",
        directory: "apps/client",
        artifactDirectories: ["apps/client/dist", "apps/client/out"],
        suggestedPackager: "electron-builder",
        suggestedBuildCommand: "npm ci && cd apps/client && npm run dist"
      },
      dependencies: { lockfiles: [{ path: "package-lock.json", kind: "npm-package-lock" }] },
      latestRelease: { tag: "v1.2.3", url: "https://github.com/acme/widget/releases/tag/v1.2.3" }
    },
    targets: [
      { id: "windows-x64", status: "available", artifact: "installer", selectedAsset: asset("widget-setup.exe", null), reason: "Installer asset available: widget-setup.exe" },
      { id: "macos-universal", status: "available", artifact: "installer", selectedAsset: asset("widget.dmg", `sha256:${"c".repeat(64)}`, 20), reason: "Installer asset available: widget.dmg" },
      { id: "linux-x64", status: "likely", artifact: null, selectedAsset: null, reason: "electron commonly supports native cross-platform builds" }
    ],
    ...overrides
  };
}

test("pack plans reuse digest-pinned upstream installers and build the remaining platforms", () => {
  const plan = createPackPlan(report());
  assert.deepEqual(plan.targets.map((target) => [target.platform, target.origin]), [["windows-x64", "build"], ["macos-universal", "release"], ["linux-x64", "build"]]);
  assert.match(plan.targets[0].reason, /upstream widget-setup\.exe has no SHA-256 digest/);
  assert.equal(plan.targets[1].asset.name, "widget.dmg");
  assert.equal(plan.application.version, "1.2.3");
  assert.equal(plan.build.command, "npm ci && cd apps/client && npm run dist");
  assert.equal(plan.build.strategy, "electron");
  assert.equal(plan.build.needsNode, true);
  assert.deepEqual(plan.build.packageManager, { tool: "npm", version: null, berry: false });
  assert.equal(plan.build.tauri, false);
  assert.equal(plan.build.directory, "apps/client");
  assert.deepEqual(plan.source, { repository: "https://github.com/acme/widget", commit: COMMIT, license: "MIT" });
});

test("--source release refuses platforms without a verified upstream installer", () => {
  assert.throws(() => createPackPlan(report(), { source: "release" }), /Cannot reuse an upstream installer for windows-x64: upstream widget-setup\.exe has no SHA-256 digest/);
  const plan = createPackPlan(report(), { source: "release", targets: ["macos-universal"] });
  assert.deepEqual(plan.targets.map((target) => target.origin), ["release"]);
  assert.equal(plan.build, undefined);
});

test("--source build rebuilds every requested platform exactly once", () => {
  const plan = createPackPlan(report(), { source: "build", targets: ["macos-universal", "macos-universal"] });
  assert.deepEqual(plan.targets.map((target) => [target.platform, target.origin]), [["macos-universal", "build"]]);
  assert.throws(() => createPackPlan(report(), { targets: ["freebsd-x64"] }), /Unsupported target platform: freebsd-x64/);
  assert.throws(() => createPackPlan(report(), { source: "upstream" }), /--source must be one of: auto, release, build/);
});

test("projects without a derivable packaging command require --command", () => {
  const base = report({ analysis: { project: { kind: "go", strategy: "go-native", evidence: "go.mod found" }, dependencies: { lockfiles: [] }, latestRelease: null } });
  assert.throws(() => createPackPlan(base), /cannot derive a packaging command for this go project/);
  const plan = createPackPlan(base, { command: "goreleaser release --snapshot --clean", artifactDirectories: ["dist"] });
  assert.equal(plan.build.strategy, "go-native");
  assert.equal(plan.build.needsNode, false);
  assert.equal(plan.build.packageManager, undefined, "nothing to set up when the build does not need Node");
  assert.equal(plan.application.version, COMMIT.slice(0, 7));
});

test("custom commands on unrecognized projects record a custom strategy and reject Actions expressions", () => {
  const base = report({ analysis: { project: { kind: "unknown", strategy: "manual", evidence: "No supported root manifest found" }, dependencies: {}, latestRelease: null } });
  const plan = createPackPlan(base, { command: "./build.sh" });
  assert.equal(plan.build.strategy, "custom");
  assert.deepEqual(plan.build.artifactDirectories, ["dist", "build", "out", "release"]);
  assert.equal(createPackPlan(base, { command: "npm run package" }).build.needsNode, true);
  assert.throws(() => createPackPlan(base, { command: "echo ${{ secrets.GITHUB_TOKEN }}" }), /must not contain GitHub Actions expressions/);
});

test("electron-builder projects without a packaging script fall back to an explicit non-publishing build", () => {
  const base = report({
    analysis: {
      project: { kind: "electron", strategy: "electron", artifactDirectories: ["dist", "out"], suggestedPackager: "electron-builder", suggestedBuildCommand: null },
      dependencies: { lockfiles: [{ path: "pnpm-lock.yaml", kind: "pnpm-lock" }] },
      latestRelease: null
    }
  });
  const plan = createPackPlan(base);
  // pnpm 会把脚本名后的 -- 原样传给脚本，所以追加的参数直接用空格分隔
  assert.equal(plan.build.command, "pnpm install --frozen-lockfile && npx electron-builder --publish never");
  assert.equal(plan.build.macCommand, "pnpm install --frozen-lockfile && npx electron-builder --publish never --universal");
  assert.deepEqual(plan.build.packageManager, { tool: "pnpm", version: null, berry: false });
});

test("build commands follow the project's package manager and the way it passes arguments to scripts", () => {
  const spec = (project, analysis = {}, options = {}) => createPackPlan(report({
    analysis: { ...report().analysis, ...analysis, project: { directory: "", artifactDirectories: ["dist", "out"], ...project } }
  }), { source: "build", targets: ["macos-universal"], ...options }).build;
  const locks = (path, kind) => ({ lockfiles: [{ path, kind }] });
  const pnpm = locks("pnpm-lock.yaml", "pnpm-lock");
  const yarn = locks("yarn.lock", "yarn-lock");
  // 项目脚本以打包器结尾：追加 --publish never，macOS 再追加 --universal
  const script = { kind: "electron", strategy: "electron", suggestedPackager: "electron-builder", suggestedBuildCommand: "npm ci && npm run dist", directPackagerScript: true };

  // 声明了版本：corepack 负责安装这个版本，装依赖用冻结锁文件
  let build = spec({ ...script, packageManager: { name: "pnpm", version: "10.33.4" } }, { dependencies: pnpm });
  assert.equal(build.command, "pnpm install --frozen-lockfile && pnpm run dist --publish never");
  assert.equal(build.macCommand, "pnpm install --frozen-lockfile && pnpm run dist --publish never --universal");
  assert.deepEqual(build.packageManager, { tool: "pnpm", version: "10.33.4", berry: false });
  // Yarn 1 与 npm 一样会吞掉第一个 --，分隔符照旧
  build = spec(script, { dependencies: yarn });
  assert.equal(build.command, "yarn install --frozen-lockfile && yarn dist -- --publish never");
  assert.equal(build.macCommand, "yarn install --frozen-lockfile && yarn dist -- --publish never --universal");
  assert.deepEqual(build.packageManager, { tool: "yarn", version: null, berry: false });
  // Yarn 2+：版本以 packageManager 为准，没声明时看 .yarnrc.yml
  build = spec({ ...script, packageManager: { name: "yarn", version: "4.17.0" } }, { dependencies: yarn });
  assert.equal(build.command, "yarn install --frozen-lockfile && yarn dist --publish never");
  assert.equal(build.macCommand, "yarn install --frozen-lockfile && yarn dist --publish never --universal");
  build = spec(script, { dependencies: yarn, inspectedFiles: ["package.json", ".yarnrc.yml"] });
  assert.deepEqual(build.packageManager, { tool: "yarn", version: null, berry: true });
  // bun 与没有锁文件的项目
  build = spec(script, { dependencies: locks("bun.lock", "bun-lock") });
  assert.equal(build.command, "bun install --frozen-lockfile && bun run dist --publish never");
  assert.deepEqual(build.packageManager, { tool: "bun", version: null, berry: false });
  build = spec(script, { dependencies: { lockfiles: [] } });
  assert.equal(build.command, "npm install && npm run dist -- --publish never");

  // 仓库根目录没有 package.json 的项目（SiYuan 这类后端仓库带一个独立前端应用）：在子包里安装，
  // 决定包管理器的锁文件和 .yarnrc.yml 也取子包里的（检测时记在 installFiles）
  const standalone = (installFiles) => ({ ...script, directory: "app", installDirectory: "app", installFiles, suggestedBuildCommand: "cd app && npm ci && npm run dist", packageManager: { name: "pnpm", version: "12.6.0" } });
  build = spec(standalone(["app/pnpm-lock.yaml"]), { dependencies: { lockfiles: [{ path: "pnpm-lock.yaml", kind: "pnpm-lock" }] } });
  assert.equal(build.command, "cd app && pnpm install --frozen-lockfile && pnpm run dist --publish never");
  assert.deepEqual(build.packageManager, { tool: "pnpm", version: "12.6.0", berry: false });
  build = spec(standalone([]), { dependencies: { lockfiles: [{ path: "pnpm-lock.yaml", kind: "pnpm-lock" }] } });
  assert.equal(build.command, "cd app && pnpm install && pnpm run dist --publish never", "a lockfile elsewhere in the repository does not freeze this install");
  build = spec({ ...standalone(["app/yarn.lock", "app/.yarnrc.yml"]), packageManager: undefined }, {});
  assert.equal(build.command, "cd app && yarn install --frozen-lockfile && yarn dist --publish never");
  assert.deepEqual(build.packageManager, { tool: "yarn", version: null, berry: true });

  // 没有打包脚本时由 InstallerMarker 调用打包器：Yarn 2+ 的 PnP 模式没有 node_modules/.bin，npx 找不到它
  const noScript = { ...script, suggestedBuildCommand: null, directPackagerScript: false };
  build = spec(noScript, { dependencies: pnpm });
  assert.equal(build.command, "pnpm install --frozen-lockfile && npx electron-builder --publish never");
  build = spec({ ...noScript, packageManager: { name: "yarn", version: "4.17.0" } }, { dependencies: yarn });
  assert.equal(build.command, "yarn install --frozen-lockfile && yarn exec electron-builder --publish never");
  assert.equal(build.macCommand, "yarn install --frozen-lockfile && yarn exec electron-builder --publish never --universal");
  // Yarn 1 是 runner 自带的，node_modules 也在，npx 可用；Yarn 2+ 才换成 yarn exec
  build = spec({ ...noScript, suggestedPackager: "electron-forge" }, { dependencies: yarn });
  assert.equal(build.command, "yarn install --frozen-lockfile && npx electron-forge make");
  build = spec({ ...noScript, suggestedPackager: "electron-forge", packageManager: { name: "yarn", version: "4.17.0" } }, { dependencies: yarn });
  assert.equal(build.command, "yarn install --frozen-lockfile && yarn exec electron-forge make");
  assert.equal(build.macCommand, "yarn install --frozen-lockfile && yarn exec electron-forge make --arch universal");
  // 嵌套的子包：workflow 不再设置工作目录，命令自己先在 workspace 根目录安装、再进入子包调用打包器
  build = spec({ ...noScript, directory: "apps/client" }, { dependencies: pnpm });
  assert.equal(build.command, "pnpm install --frozen-lockfile && cd apps/client && npx electron-builder --publish never");
  assert.equal(build.macCommand, "pnpm install --frozen-lockfile && cd apps/client && npx electron-builder --publish never --universal");
  // 仓库根目录没有 package.json：在子包里安装后原地打包，不再重复 cd
  build = spec({ ...noScript, directory: "app", installDirectory: "app", installFiles: ["app/yarn.lock"] }, {});
  assert.equal(build.command, "cd app && yarn install --frozen-lockfile && npx electron-builder --publish never");

  // Tauri：tauri 的 build 子命令和 --target 之间不能再有 --，否则 --target 被当成位置参数
  build = spec({ kind: "tauri", strategy: "tauri", suggestedPackager: "tauri-cli", suggestedBuildCommand: "npm ci && npm run tauri -- build", packageManager: { name: "pnpm", version: "9.15.0" } }, { dependencies: pnpm });
  assert.equal(build.command, "pnpm install --frozen-lockfile && pnpm run tauri build");
  assert.equal(build.macCommand, "pnpm install --frozen-lockfile && pnpm run tauri build --target universal-apple-darwin");
  build = spec({ kind: "tauri", strategy: "tauri", suggestedPackager: "tauri-cli", suggestedBuildCommand: "npm ci && npm run tauri -- build" }, { dependencies: yarn });
  assert.equal(build.command, "yarn install --frozen-lockfile && yarn tauri -- build");
  // 用户给出的命令原样执行，但包管理器仍然照项目的准备
  build = spec({ kind: "unknown", strategy: "manual" }, { dependencies: pnpm }, { command: "pnpm exec vite build" });
  assert.equal(build.command, "pnpm exec vite build");
  assert.deepEqual(build.packageManager, { tool: "pnpm", version: null, berry: false });
  // 计划里说明将要用哪个包管理器，方便评审
  assert.match(formatPackPlan(createPackPlan(report({
    analysis: { ...report().analysis, project: { ...report().analysis.project, packageManager: { name: "pnpm", version: "10.33.4" } }, dependencies: pnpm }
  }), { source: "build" })), /Build strategy: electron; package manager: pnpm 10\.33\.4; artifact directories: /);
});

test("the macOS target gets a universal build command whenever the packager is known", () => {
  const base = report();
  const project = (overrides) => report({ analysis: { ...base.analysis, project: { ...base.analysis.project, directory: "", artifactDirectories: ["dist", "out"], ...overrides } } });
  const mac = (overrides, options) => createPackPlan(project(overrides), { source: "build", targets: ["macos-universal"], ...options }).build;

  // 项目脚本以打包器结尾：追加参数关闭发布（CI 里 electron-builder 默认会尝试发布），macOS 再要求 universal
  let build = mac({ suggestedBuildCommand: "npm ci && npm run build", directPackagerScript: true });
  assert.equal(build.command, "npm ci && npm run build -- --publish never");
  assert.equal(build.macCommand, "npm ci && npm run build -- --publish never --universal");
  assert.equal(build.packager, "electron-builder");
  build = mac({ suggestedPackager: "electron-forge", suggestedBuildCommand: "npm ci && npm run make", directPackagerScript: true });
  assert.equal(build.command, "npm ci && npm run make");
  assert.equal(build.macCommand, "npm ci && npm run make -- --arch universal");
  // 没有脚本时用 InstallerMarker 自己的打包命令
  build = mac({ suggestedBuildCommand: null });
  assert.equal(build.command, "npm ci && npx electron-builder --publish never");
  assert.equal(build.macCommand, "npm ci && npx electron-builder --publish never --universal");
  assert.equal(build.macArtifactDirectories, undefined);
  // 脚本内容无法判断时不追加参数，交给收集脚本按文件名核对
  build = mac({ suggestedBuildCommand: "npm ci && npm run dist" });
  assert.equal(build.command, "npm ci && npm run dist");
  assert.equal(build.macCommand, undefined);
  assert.equal(build.packager, "electron-builder");
  // 用户给出的命令原样执行
  build = createPackPlan(project({ kind: "unknown", strategy: "manual" }), { source: "build", command: "./build.sh", targets: ["macos-universal"] }).build;
  assert.equal(build.command, "./build.sh");
  assert.equal(build.macCommand, undefined);
  assert.equal(build.packager, undefined);

  const text = formatPackPlan(createPackPlan(project({ suggestedBuildCommand: "npm ci && npm run build", directPackagerScript: true }), { source: "build", targets: ["macos-universal", "windows-x64"] }));
  assert.match(text, /macos-universal\s+build\s+npm ci && npm run build -- --publish never --universal/);
  assert.match(text, /windows-x64\s+build\s+npm ci && npm run build -- --publish never\s+\[/);
});

test("Tauri macOS builds target both architectures and collect from the target-specific bundle directory", () => {
  const base = report({ analysis: { project: { kind: "tauri", strategy: "tauri", directory: "apps/desktop", artifactDirectories: ["apps/desktop/src-tauri/target/release/bundle"], suggestedPackager: "tauri-cli", suggestedBuildCommand: "npm ci && cd apps/desktop && npm run tauri -- build" }, dependencies: { lockfiles: [] }, latestRelease: null } });
  const { build } = createPackPlan(base, { targets: ["macos-universal", "linux-x64"] });
  // 没有锁文件时无法冻结依赖
  assert.equal(build.command, "npm install && cd apps/desktop && npm run tauri -- build");
  assert.equal(build.macCommand, "npm install && cd apps/desktop && npm run tauri -- build --target universal-apple-darwin");
  assert.deepEqual(build.macArtifactDirectories, ["apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle", "apps/desktop/src-tauri/target/release/bundle"]);
  assert.deepEqual(build.artifactDirectories, ["apps/desktop/src-tauri/target/release/bundle"]);
  assert.equal(build.tauri, true);
});

// 假的 GitHub API：根 package.json 声明 electron，最新 Release 只有一个带 digest 的 macOS 安装包
function fakeGitHub(payload, { lockfile = "package-lock.json", packageManager } = {}) {
  const dmgUrl = "https://github.com/acme/widget/releases/download/v1.2.3/widget.dmg";
  const requests = [];
  const authorizations = [];
  const fetch = async (url, init = {}) => {
    requests.push(url);
    authorizations.push(init.headers?.Authorization ?? null);
    if (url.endsWith("/repos/acme/widget")) return jsonResponse({ name: "widget", default_branch: "main", license: { spdx_id: "MIT" } });
    if (url.endsWith("/commits/main")) return jsonResponse({ sha: COMMIT, commit: { tree: { sha: TREE } } });
    if (url.includes(`/git/trees/${TREE}`)) return jsonResponse({ truncated: false, tree: [{ path: "package.json", type: "blob" }, { path: lockfile, type: "blob" }] });
    if (url.includes("/contents/package.json?ref=")) return jsonResponse({ encoding: "base64", size: 10, content: encode({ devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" }, scripts: { dist: "electron-builder build" }, ...(packageManager ? { packageManager } : {}) }) });
    if (url.endsWith("/releases/latest")) return jsonResponse({
      assets: [{ name: "widget.dmg", browser_download_url: dmgUrl, size: payload.length, digest: `sha256:${sha256(payload)}` }],
      tag_name: "v1.2.3",
      html_url: "https://github.com/acme/widget/releases/tag/v1.2.3"
    });
    if (url === dmgUrl) {
      const response = new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      Object.defineProperty(response, "url", { value: "https://release-assets.githubusercontent.com/github-production-release-asset/widget" });
      return response;
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  return { fetch, requests, authorizations };
}

const BUILT_NAMES = { "windows-x64": "widget-setup.exe", "linux-x64": "widget.AppImage" };

// runner 上的收集脚本留下的文件：一个安装包和它的清单
function builtPlatformFiles(platform) {
  const name = BUILT_NAMES[platform];
  const payload = Buffer.from(`built ${platform}`);
  const manifest = `${JSON.stringify({
    schemaVersion: 1,
    source: { repository: "https://github.com/acme/widget", commit: COMMIT, license: "MIT" },
    build: { strategy: "electron", command: "npm ci && npm run dist", platform },
    provenance: {
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
      runner: { nodeVersion: "v22.0.0", platform: "linux", arch: "x64" }
    },
    artifacts: [{ platform, name, size: payload.length, sha256: sha256(payload), sourcePath: `dist/${name}` }]
  }, null, 2)}\n`;
  return [[name, payload], ["build-artifacts.json", Buffer.from(manifest)]];
}

async function writeBuiltPlatform(directory, platform, { exclusive = false } = {}) {
  await mkdir(directory, { recursive: true });
  for (const [name, payload] of builtPlatformFiles(platform)) {
    await writeFile(join(directory, name), payload, { flag: exclusive ? "wx" : "w" });
  }
}

// 假的 gh：记录每次调用，按 Git Data API 的顺序返回固定的对象 SHA。
// networkFailures 让指定操作先失败几次：真实 gh 把网络原因写在 stderr 最后一行（不带 gh: 前缀），
// 且不会覆盖已存在的文件，所以中断的下载必须清理后才能重试
function fakeGh({ jobs, runStates = ["in_progress", "completed"], available = true, dmg = Buffer.from("upstream dmg"), networkFailures = {}, artifacts } = {}) {
  const calls = [];
  const bodies = {};
  const timeouts = {};
  let lists = 0;
  const drop = async (operation, detail, interrupted) => {
    if (!(networkFailures[operation] > 0)) return false;
    networkFailures[operation] -= 1;
    if (interrupted) await interrupted();
    throw Object.assign(new Error("gh failed with exit code 1."), { stdout: "", stderr: `${detail}\n` });
  };
  const TIMEOUT = 'net/http: TLS handshake timeout';
  const run = async (command, args, init = {}) => {
    assert.equal(command, "gh");
    calls.push(args);
    if (init.timeoutMs) timeouts[`${args[0]} ${args[1]}`] = init.timeoutMs;
    // downloadTimeouts 让指定的 gh 下载超过进程超时
    if (networkFailures.downloadTimeout && args.length > 1 && args[1] === "download" && networkFailures.downloadTimeout > 0) {
      networkFailures.downloadTimeout -= 1;
      throw new Error(`gh exceeded the ${init.timeoutMs}-ms timeout.`);
    }
    if (args[0] === "auth" && args[1] === "token") {
      if (available) return { stdout: "ghp_fake_login_token\n", stderr: "" };
      throw Object.assign(new Error("Could not start gh: spawn gh ENOENT"), { stdout: "", stderr: "" });
    }
    if (args.length === 1 && args[0] === "--version") {
      if (available) return { stdout: "gh version 2.73.0\n", stderr: "" };
      throw Object.assign(new Error("Could not start gh: spawn gh ENOENT"), { stdout: "", stderr: "" });
    }
    const [kind, sub] = args;
    if (kind === "api") {
      const method = args[2];
      // 不带 --method 的 GET 只有路径一个参数
      const path = args[3] ?? sub;
      const input = args.includes("--input") ? args[args.indexOf("--input") + 1] : undefined;
      const body = input ? JSON.parse(await readFile(input, "utf8")) : undefined;
      if (method === "POST" && path === "repos/acme/widget/forks") {
        await drop("fork", `Post "https://api.github.com/repos/acme/widget/forks": ${TIMEOUT}`);
        return { stdout: JSON.stringify({ full_name: "alice/widget" }), stderr: "" };
      }
      if (path === "repos/alice/widget") {
        await drop("forkLookup", `Get "https://api.github.com/repos/alice/widget": ${TIMEOUT}`);
        return { stdout: "{}", stderr: "" };
      }
      // 构建产物的清单。默认不带摘要：这样的产物没法并行下载，pack 应当退回 gh run download
      if (path === "repos/alice/widget/actions/runs/4242/artifacts") {
        await drop("artifactList", `Get "https://api.github.com/repos/alice/widget/actions/runs/4242/artifacts": ${TIMEOUT}`);
        const listed = artifacts ?? Object.keys(BUILT_NAMES).map((platform, id) => ({ id, name: `installermarker-pack-${platform}` }));
        return { stdout: JSON.stringify({ artifacts: listed }), stderr: "" };
      }
      if (path.endsWith("/actions/permissions")) return { stdout: "", stderr: "" };
      if (path.endsWith("/git/blobs")) { bodies.blob = body; return { stdout: JSON.stringify({ sha: "f".repeat(40) }), stderr: "" }; }
      if (path.endsWith("/git/trees")) { bodies.tree = body; return { stdout: JSON.stringify({ sha: "1".repeat(40) }), stderr: "" }; }
      if (path.endsWith("/git/commits")) { bodies.commit = body; return { stdout: JSON.stringify({ sha: HEAD }), stderr: "" }; }
      if (path.endsWith("/git/refs") && method === "POST") { bodies.ref = body; return { stdout: JSON.stringify({ ref: body.ref }), stderr: "" }; }
      if (method === "DELETE") return { stdout: "", stderr: "" };
    }
    if (kind === "run" && sub === "list") {
      lists += 1;
      const state = runStates[Math.min(lists - 1, runStates.length - 1)];
      await drop("runList", `failed to get runs: Get "https://api.github.com/repos/alice/widget/actions/runs?per_page=5": ${TIMEOUT}`);
      const runs = state === "none" ? [] : [{ databaseId: 4242, status: state, conclusion: state === "completed" ? "failure" : null, headSha: HEAD.toUpperCase() }];
      return { stdout: JSON.stringify(runs), stderr: "" };
    }
    if (kind === "run" && sub === "view" && args.includes("--json")) {
      await drop("runView", `failed to get run: Get "https://api.github.com/repos/alice/widget/actions/runs/4242": ${TIMEOUT}`);
      return { stdout: JSON.stringify({ jobs }), stderr: "" };
    }
    if (kind === "run" && sub === "view") return { stdout: "2026-01-01T00:00:00Z No linux-x64 installer was found in: dist, out.\n", stderr: "" };
    if (kind === "run" && sub === "download") {
      const directory = args[args.indexOf("--dir") + 1];
      const platform = args[args.indexOf("--name") + 1].replace("installermarker-pack-", "");
      // 中断的下载会留下一个截断的同名文件
      await drop("runDownload", `failed to download artifacts: Get "https://productionresultssa0.blob.core.windows.net/…": unexpected EOF`, async () => {
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, BUILT_NAMES[platform]), "half", { flag: "wx" });
      });
      await writeBuiltPlatform(directory, platform, { exclusive: true });
      return { stdout: "", stderr: "" };
    }
    if (kind === "release" && sub === "download") {
      const staging = args[args.indexOf("--dir") + 1];
      await drop("releaseDownload", 'Get "https://release-assets.githubusercontent.com/…": unexpected EOF', async () => {
        await mkdir(staging, { recursive: true });
        await writeFile(join(staging, args[args.indexOf("--pattern") + 1]), "half", { flag: "wx" });
      });
      await mkdir(staging, { recursive: true });
      await writeFile(join(staging, args[args.indexOf("--pattern") + 1]), dmg, { flag: "wx" });
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  const deletions = () => calls.filter((args) => args[2] === "DELETE").map((args) => args[3]);
  const downloads = () => calls.filter((args) => args[0] === "run" && args[1] === "download").map((args) => args[args.indexOf("--name") + 1]);
  return { run, calls, bodies, deletions, downloads, timeouts };
}

const SUCCESSFUL_JOBS = [{ name: "Build windows-x64", conclusion: "success" }, { name: "Build linux-x64", conclusion: "success" }];

async function withScratch(run) {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-pack-test-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// 没有摘要时 pack 不该尝试并行下载
async function unexpectedCurl() {
  throw new Error("curl must not be used while GitHub publishes no digest");
}

function harness({ payload = Buffer.from("upstream dmg"), jobs = SUCCESSFUL_JOBS, runStates, available, downloaded, networkFailures, lockfile, packageManager, artifacts, curl = unexpectedCurl } = {}) {
  const github = fakeGitHub(payload, { lockfile, packageManager });
  const gh = fakeGh({ jobs, runStates, available, dmg: downloaded ?? payload, networkFailures, artifacts });
  let now = 1_700_000_000_000;
  return {
    github,
    gh,
    options: {
      fetch: github.fetch,
      // gh 之外的那些调用是解压工具，交给真实的进程执行
      run: (command, args, init) => (command === "gh" ? gh.run(command, args, init) : runProcess(command, args, init)),
      curl,
      clock: () => now,
      sleep: async (ms) => { now += ms; },
      pollMs: 15_000,
      startupGraceMs: 30_000,
      downloadTimeoutMs: 60_000
    }
  };
}

test("pack builds missing platforms in a fork, reuses upstream installers, and writes a verified bundle", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { github, gh, options } = harness();
  const progress = [];
  const result = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output, progress: (message) => progress.push(message) });

  assert.deepEqual(result.bundle.platforms.map((platform) => `${platform.platform}:${platform.origin}`), ["windows-x64:build", "macos-universal:release", "linux-x64:build"]);
  assert.equal((await verifyArtifactDirectory(output)).artifacts.length, 3);
  assert.deepEqual(result.warnings, []);
  // 等待期间向用户报告进展：fork、运行页面、下载，以及没有摘要的产物为什么改用 GitHub CLI 下载。
  // 远端构建与上游下载并行进行，所以不比较顺序
  assert.deepEqual([...progress].sort(), [
    "Building in fork alice/widget",
    "Downloading build artifacts for windows-x64, linux-x64",
    "Downloading installermarker-pack-linux-x64 with the GitHub CLI instead: GitHub does not publish a SHA-256 digest for this artifact.",
    "Downloading installermarker-pack-windows-x64 with the GitHub CLI instead: GitHub does not publish a SHA-256 digest for this artifact.",
    "Downloading upstream widget.dmg for macos-universal",
    "Workflow run started: https://github.com/alice/widget/actions/runs/4242"
  ].sort());

  const lines = (await readFile(join(output, "SHA256SUMS"), "utf8")).trim().split("\n");
  assert.deepEqual(lines.map((line) => line.slice(66)), ["linux-x64/widget.AppImage", "macos-universal/widget.dmg", "windows-x64/widget-setup.exe"]);
  for (const line of lines) assert.equal(await hashFile(join(output, line.slice(66))), line.slice(0, 64));

  // 推送的是“上游 commit 之上只多一个 workflow”的临时分支，跑完后删除
  const branch = gh.bodies.ref.ref.replace("refs/heads/", "");
  assert.match(branch, /^installermarker-pack-/);
  assert.equal(gh.bodies.tree.base_tree, TREE);
  assert.deepEqual(gh.bodies.commit.parents, [COMMIT]);
  assert.equal(gh.bodies.tree.tree[0].path, ".github/workflows/installermarker-pack.yml");
  const workflow = Buffer.from(gh.bodies.blob.content, "base64").toString("utf8");
  assert.match(workflow, /name: InstallerMarker pack/);
  assert.match(workflow, /command: npm ci && npm run dist -- --publish never$/m);
  // 打 rpm 需要 rpmbuild；runner 镜像通常自带，缺失时才安装
  assert.match(workflow, /name: Install Linux packaging prerequisites\n\s+if: matrix\.target == 'linux-x64'\n\s+run: \|-\n\s+if ! command -v rpmbuild > \/dev\/null; then\n\s+sudo apt-get update\n\s+sudo apt-get install --yes rpm\n\s+fi/);
  assert.match(workflow, /run: \$\{\{ matrix\.command \}\}/);
  assert.match(workflow, /contents: read/);
  assert.doesNotMatch(workflow, /secrets\./);
  assert.deepEqual(gh.deletions(), [`repos/alice/widget/git/refs/heads/${branch}`]);
  assert.deepEqual(gh.downloads(), ["installermarker-pack-windows-x64", "installermarker-pack-linux-x64"]);
  const download = gh.calls.find((args) => args[0] === "release" && args[1] === "download");
  assert.deepEqual(download, ["release", "download", "v1.2.3", "--repo", "acme/widget", "--pattern", "widget.dmg", "--dir", download[download.indexOf("--dir") + 1]]);
  assert.equal(github.requests.includes("https://github.com/acme/widget/releases/download/v1.2.3/widget.dmg"), false, "downloads go through the GitHub CLI when it is installed");
  // 匿名访问 GitHub API 每个 IP 每小时只有 60 次：分析请求复用 gh 的登录，令牌只经过进程内存
  assert.ok(github.requests.length > 0);
  assert.ok(github.authorizations.every((header) => header === "Bearer ghp_fake_login_token"), "analysis requests use the GitHub CLI login");
  assert.equal(gh.calls.filter((args) => args[0] === "auth" && args[1] === "token").length, 1);
  // 下载受 INSTALLERMARKER_DOWNLOAD_TIMEOUT_MS 控制，而不是进程的默认超时
  assert.deepEqual(gh.timeouts, { "release download": 60_000, "run download": 60_000 });
  assert.match(formatPackPlan(result.plan), /macos-universal\s+release\s+widget\.dmg/);
}));

test("the pushed workflow prepares the project's package manager and runs every command from the repository root", async () => withScratch(async (directory) => {
  const { gh, options } = harness({ lockfile: "pnpm-lock.yaml", packageManager: "pnpm@10.33.4" });
  await packRepository("https://github.com/acme/widget", { ...options, targets: ["windows-x64", "linux-x64"], outputDir: join(directory, "bundle") });
  const workflow = Buffer.from(gh.bodies.blob.content, "base64").toString("utf8");
  // 声明了 pnpm 的版本：交给 corepack，准备步骤先于构建
  assert.match(workflow, /name: Set up pnpm\n\s+run: corepack enable\n/);
  assert.ok(workflow.indexOf("- name: Set up pnpm") < workflow.indexOf("- name: Build\n"));
  assert.match(workflow, /command: pnpm install --frozen-lockfile && pnpm run dist --publish never$/m);
  // 不再假设 npm，也不给嵌套项目设置工作目录（命令自己 cd，安装依赖必须在仓库根目录）
  assert.doesNotMatch(workflow, /npm ci|working-directory/);
  // 临时分支上的依赖缓存不会被再次读取
  assert.doesNotMatch(workflow, /cache:/);
}));

// 带摘要的产物清单，以及内存里的产物 zip：假的 curl 按区间从里面切出内容
function listedArtifacts(adjust = () => ({})) {
  const platforms = Object.keys(BUILT_NAMES);
  const zips = new Map(platforms.map((platform, index) => [String(index + 11), makeZip(builtPlatformFiles(platform))]));
  const artifacts = platforms.map((platform, index) => ({
    id: index + 11,
    name: `installermarker-pack-${platform}`,
    digest: `sha256:${sha256(zips.get(String(index + 11)))}`,
    size_in_bytes: zips.get(String(index + 11)).length,
    ...adjust(index)
  }));
  const fake = fakeCurl((location) => zips.get(/\/artifacts\/(\d+)\?/.exec(location)[1]));
  return { artifacts, curl: fake.curl, requests: fake.requests };
}

test("artifacts with a published digest are downloaded in parallel ranges and never through gh run download", async (t) => {
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  await withScratch(async (directory) => {
    const output = join(directory, "bundle");
    const { artifacts, curl, requests } = listedArtifacts();
    const { gh, options } = harness({ artifacts, curl });
    const result = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output, targets: ["windows-x64", "linux-x64"] });
    // 复用了 gh 的登录去解析下载地址
    assert.equal(gh.calls.filter((args) => args[0] === "auth").length, 1);
    assert.deepEqual(gh.downloads(), [], "the single-connection GitHub CLI download is not used");
    assert.equal((await verifyArtifactDirectory(output)).artifacts.length, 2);
    assert.deepEqual(result.warnings, []);
    // 每个产物一次取地址、一次探测、一次分块（产物很小，只有一块）；令牌只出现在取地址的请求里
    assert.equal(requests.length, 6);
    const authorized = requests.filter((options) => options.some(([key, value]) => key === "header" && value === "Authorization: Bearer ghp_fake_login_token"));
    assert.equal(authorized.length, 2);
    assert.ok(authorized.every((options) => options[0][1].startsWith("https://api.github.com/repos/alice/widget/actions/artifacts/")));
  });
});

test("a parallel download that disagrees with GitHub's digest is repeated through the GitHub CLI and reported", async (t) => {
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  await withScratch(async (directory) => {
    const output = join(directory, "bundle");
    const { artifacts, curl } = listedArtifacts((index) => (index === 0 ? { digest: `sha256:${"0".repeat(64)}` } : {}));
    const { gh, options } = harness({ artifacts, curl });
    const result = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output, targets: ["windows-x64", "linux-x64"] });
    assert.deepEqual(gh.downloads(), ["installermarker-pack-windows-x64"]);
    assert.deepEqual(result.warnings, ["The parallel download of installermarker-pack-windows-x64 did not match the SHA-256 digest GitHub publishes for it. It was downloaded again with the GitHub CLI."]);
    assert.equal((await verifyArtifactDirectory(output)).artifacts.length, 2);
  });
});

test("when the artifact storage ignores range requests, downloads fall back to the GitHub CLI and say why", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { artifacts } = listedArtifacts();
  const fake = fakeCurl(() => Buffer.alloc(16), { honorRange: false });
  const { curl } = fake;
  const progress = [];
  const { gh, options } = harness({ artifacts, curl });
  const result = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output, targets: ["windows-x64", "linux-x64"], progress: (message) => progress.push(message) });
  assert.deepEqual(gh.downloads(), ["installermarker-pack-windows-x64", "installermarker-pack-linux-x64"]);
  assert.deepEqual(result.warnings, []);
  assert.equal((await verifyArtifactDirectory(output)).artifacts.length, 2);
  assert.equal(fake.chunkRequests().length, 0, "nothing is downloaded when ranges are ignored");
  for (const platform of ["windows-x64", "linux-x64"]) {
    assert.ok(progress.includes(`Downloading installermarker-pack-${platform} with the GitHub CLI instead: The artifact storage did not honor the range request.`));
  }
}));

test("a download that exceeds the download timeout explains how to raise it and is not retried", async () => withScratch(async (directory) => {
  const { gh, options } = harness({ networkFailures: { downloadTimeout: 1 } });
  await assert.rejects(
    () => packRepository("https://github.com/acme/widget", { ...options, targets: ["windows-x64", "linux-x64"], outputDir: join(directory, "bundle") }),
    /Downloading installermarker-pack-windows-x64 did not finish within 60000ms on this network\. Raise INSTALLERMARKER_DOWNLOAD_TIMEOUT_MS.*HTTPS_PROXY/
  );
  assert.deepEqual(gh.downloads(), ["installermarker-pack-windows-x64"]);
  assert.equal(gh.deletions().length, 1, "the temporary branch is still removed");
}));

test("an explicit --token is used as-is and the GitHub CLI login is not read", async () => withScratch(async (directory) => {
  const { github, gh, options } = harness();
  await packRepository("https://github.com/acme/widget", { ...options, token: "ghp_explicit", outputDir: join(directory, "bundle") });
  assert.ok(github.authorizations.every((header) => header === "Bearer ghp_explicit"));
  assert.equal(gh.calls.some((args) => args[0] === "auth"), false);
}));

test("transient network failures while forking, polling, and downloading are retried instead of aborting the build", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { gh, options } = harness({ networkFailures: { fork: 1, forkLookup: 1, runList: 2, runView: 1, runDownload: 1, releaseDownload: 1 } });
  const result = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output });
  assert.deepEqual(result.warnings, []);
  assert.equal((await verifyArtifactDirectory(output)).artifacts.length, 3);
  assert.equal(gh.downloads().length, 3, "the interrupted artifact download was retried");
  assert.equal(gh.calls.filter((args) => args[0] === "release" && args[1] === "download").length, 2, "the interrupted installer download was retried");
  assert.equal(gh.deletions().length, 1);
}));

test("a network outage that outlasts the retries reports where the run can be found and still cleans up", async () => withScratch(async (directory) => {
  const { gh, options } = harness({ networkFailures: { runList: Number.POSITIVE_INFINITY } });
  await assert.rejects(
    () => packRepository("https://github.com/acme/widget", { ...options, outputDir: join(directory, "bundle") }),
    /Could not reach GitHub while waiting for the build in alice\/widget: .*TLS handshake timeout.*https:\/\/github\.com\/alice\/widget\/actions/
  );
  assert.equal(gh.deletions().length, 1);
}));

test("a failed build job reports the platform and log tail, and still removes the temporary branch", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { gh, options } = harness({ jobs: [{ name: "Build windows-x64", conclusion: "success" }, { name: "Build linux-x64", conclusion: "failure" }] });
  await assert.rejects(
    () => packRepository("https://github.com/acme/widget", { ...options, outputDir: output }),
    /Building linux-x64 failed in alice\/widget: https:\/\/github\.com\/alice\/widget\/actions\/runs\/4242\.[\s\S]*No linux-x64 installer was found/
  );
  assert.equal(gh.deletions().length, 1);
  assert.deepEqual(await readdir(output), []);
}));

test("dry runs produce the plan and workflow without touching the account or writing files", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { gh, options } = harness();
  const { plan, warnings } = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output, dryRun: true });
  assert.match(plan.build.workflow, /name: InstallerMarker pack/);
  assert.deepEqual(warnings, []);
  // 唯一的 gh 调用是在本机读取登录信息，供只读分析使用；不会创建 fork、推送分支或下载
  assert.deepEqual(gh.calls, [["auth", "token"]]);
  await assert.rejects(() => readdir(output), /ENOENT/);
}));

test("--keep-branch leaves the temporary branch in place for debugging", async () => withScratch(async (directory) => {
  const { gh, options } = harness();
  await packRepository("https://github.com/acme/widget", { ...options, outputDir: join(directory, "bundle"), keepBranch: true });
  assert.deepEqual(gh.deletions(), []);
}));

test("a workflow that never starts is reported with a hint and the branch is cleaned up", async () => withScratch(async (directory) => {
  const { gh, options } = harness({ runStates: ["none"] });
  await assert.rejects(
    () => packRepository("https://github.com/acme/widget", { ...options, outputDir: join(directory, "bundle") }),
    /No workflow run started for branch installermarker-pack-[\w-]+ in alice\/widget.*github\.com\/alice\/widget\/actions/
  );
  assert.equal(gh.deletions().length, 1);
}));

test("existing output is refused before anything is built or downloaded", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  await mkdir(join(output, "macos-universal"), { recursive: true });
  const { gh, options } = harness();
  await assert.rejects(() => packRepository("https://github.com/acme/widget", { ...options, outputDir: output }), /Refusing to overwrite existing output/);
  assert.deepEqual(gh.calls, [["auth", "token"]], "nothing is forked, pushed, or downloaded");
}));

test("without the GitHub CLI, upstream installers are downloaded with the built-in downloader", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { github, gh, options } = harness({ available: false });
  const result = await packRepository("https://github.com/acme/widget", { ...options, outputDir: output });
  assert.equal(gh.calls.filter((args) => args[0] === "release").length, 0);
  assert.ok(github.requests.includes("https://github.com/acme/widget/releases/download/v1.2.3/widget.dmg"));
  assert.equal(result.bundle.platforms.find((platform) => platform.origin === "release").artifacts[0].name, "widget.dmg");
}));

test("a GitHub CLI download that disagrees with the upstream digest is rejected", async () => withScratch(async (directory) => {
  const output = join(directory, "bundle");
  const { options } = harness({ downloaded: Buffer.from("tampered dmg!!") });
  await assert.rejects(
    () => packRepository("https://github.com/acme/widget", { ...options, outputDir: output }),
    /Size mismatch for widget\.dmg|SHA-256 mismatch for widget\.dmg\.[\s\S]*set HTTPS_PROXY/
  );
  await assert.rejects(() => readdir(join(output, "macos-universal")), /ENOENT/);
}));
