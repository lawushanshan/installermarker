import test from "node:test";
import assert from "node:assert/strict";
import { analyzeRepository } from "../src/analyze.js";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

test("analyzes static repository metadata without executing project code", async () => {
  const commitSha = "a".repeat(40);
  const treeSha = "b".repeat(40);
  const packageContent = Buffer.from(JSON.stringify({ name: "sample", dependencies: { electron: "1.0.0" } })).toString("base64");
  const goModContent = Buffer.from(`module example.com/sample

require github.com/acme/lib v1.2.3
`).toString("base64");
  const fetch = async (url) => {
    if (url.endsWith("/repos/acme/sample")) return jsonResponse({ name: "sample", description: "A sample app", homepage: "", default_branch: "main", pushed_at: "2026-01-01T00:00:00Z", license: { spdx_id: "MIT" } });
    if (url.endsWith("/commits/main")) return jsonResponse({ sha: commitSha, commit: { tree: { sha: treeSha }, committer: { date: "2026-01-01T00:00:00Z" } } });
    if (url.includes(`/git/trees/${treeSha}`)) return jsonResponse({ truncated: false, tree: [
      { path: "package.json", type: "blob" },
      { path: "package-lock.json", type: "blob" },
      { path: "go.mod", type: "blob" },
      { path: "go.sum", type: "blob" }
    ] });
    if (url.includes(`/contents/package.json?ref=${commitSha}`)) return jsonResponse({ encoding: "base64", size: packageContent.length, content: packageContent });
    if (url.includes(`/contents/go.mod?ref=${commitSha}`)) return jsonResponse({ encoding: "base64", size: goModContent.length, content: goModContent });
    if (url.endsWith("/releases/latest")) return jsonResponse({ assets: [{ name: "sample-win.msi", browser_download_url: "https://example.test/sample-win.msi", size: 1024, digest: "sha256:abc" }], tag_name: "v1.0.0", published_at: "2026-01-01T00:00:00Z", html_url: "https://example.test/release" });
    throw new Error(`Unexpected request: ${url}`);
  };

  const report = await analyzeRepository("https://github.com/acme/sample", { fetch });
  assert.equal(report.analysis.project.kind, "electron");
  assert.equal(report.source.commitSha, commitSha);
  assert.equal(report.source.treeSha, treeSha);
  assert.equal(report.analysis.dependencies.manifestCount, 2);
  assert.equal(report.analysis.dependencies.dependencyCount, 2);
  assert.equal(report.analysis.dependencies.lockfileCount, 2);
  assert.equal(report.analysis.dependencies.manifests[0].path, "go.mod");
  assert.equal(report.analysis.dependencies.manifests[0].locked, true);
  assert.equal(report.analysis.dependencies.manifests[1].path, "package.json");
  assert.equal(report.analysis.dependencies.manifests[1].locked, true);
  assert.equal(report.analysis.dependencyRisks.findingCount, 0);
  assert.equal(report.targets[0].status, "available");
  assert.equal(report.targets[0].selectedAsset.digest, "sha256:abc");
  assert.match(report.analysis.safety, /No repository code/);
});

function monorepoFetch(commitSha, treeSha, rootManifest, nestedManifest, requests) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
  return async (url) => {
    requests.push(url);
    if (url.endsWith("/repos/acme/sample")) return jsonResponse({ name: "sample", default_branch: "main", license: { spdx_id: "MIT" } });
    if (url.endsWith("/commits/main")) return jsonResponse({ sha: commitSha, commit: { tree: { sha: treeSha } } });
    if (url.includes(`/git/trees/${treeSha}`)) return jsonResponse({ truncated: false, tree: [
      { path: "package.json", type: "blob" },
      { path: "apps/client/package.json", type: "blob" },
      { path: "node_modules/dep/package.json", type: "blob" }
    ] });
    if (url.includes("/contents/package.json?ref=")) return jsonResponse({ encoding: "base64", size: 10, content: encode(rootManifest) });
    if (url.includes("/contents/apps/client/package.json?ref=")) return jsonResponse({ encoding: "base64", size: 10, content: encode(nestedManifest) });
    if (url.endsWith("/releases/latest")) return new Response("", { status: 404 });
    throw new Error(`Unexpected request: ${url}`);
  };
}

test("reads nested monorepo manifests when the root does not reveal a desktop app", async () => {
  const requests = [];
  const report = await analyzeRepository("https://github.com/acme/sample", {
    fetch: monorepoFetch("a".repeat(40), "b".repeat(40), { name: "sample", workspaces: ["apps/*"] }, { devDependencies: { electron: "^30.0.0" }, scripts: { dist: "electron-builder build" } }, requests)
  });
  assert.equal(report.analysis.project.kind, "electron");
  assert.equal(report.analysis.project.directory, "apps/client");
  assert.ok(report.analysis.inspectedFiles.includes("apps/client/package.json"));
  assert.equal(requests.some((url) => url.includes("/contents/node_modules/")), false);
});

test("does not read nested manifests when the root already declares a desktop app", async () => {
  const requests = [];
  const report = await analyzeRepository("https://github.com/acme/sample", {
    fetch: monorepoFetch("a".repeat(40), "b".repeat(40), { name: "sample", devDependencies: { electron: "^30.0.0" } }, { devDependencies: { electron: "^30.0.0" } }, requests)
  });
  assert.equal(report.analysis.project.kind, "electron");
  assert.equal(report.analysis.project.directory, undefined);
  assert.equal(requests.some((url) => url.includes("/contents/apps/client/")), false);
});

test("looks inside a repository whose root only describes a backend or a container", async () => {
  const commitSha = "a".repeat(40);
  const treeSha = "b".repeat(40);
  const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
  const contents = {
    "Dockerfile": "FROM node:22\n",
    "go.mod": "module example.com/sample\n",
    // Yarn 2+ 的配置文件：存在即说明项目不用 runner 预装的 Yarn 1
    ".yarnrc.yml": "nodeLinker: node-modules\n",
    "apps/desktop/package.json": { devDependencies: { "@tauri-apps/cli": "^2.0.0" }, packageManager: "yarn@4.17.0" },
    "apps/desktop/src-tauri/tauri.conf.json": "{}"
  };
  // 锁文件不需要读内容，仓库树里有它的路径就够了
  const tree = [...Object.keys(contents), "apps/desktop/yarn.lock", "node_modules/dep/package.json"];
  const requests = [];
  const report = await analyzeRepository("https://github.com/acme/sample", { fetch: async (url) => {
    requests.push(url);
    if (url.endsWith("/repos/acme/sample")) return jsonResponse({ name: "sample", default_branch: "main", license: { spdx_id: "MIT" } });
    if (url.endsWith("/commits/main")) return jsonResponse({ sha: commitSha, commit: { tree: { sha: treeSha } } });
    if (url.includes(`/git/trees/${treeSha}`)) return jsonResponse({ truncated: false, tree: tree.map((path) => ({ path, type: "blob" })) });
    const path = url.match(/\/contents\/([^?]+)\?ref=/)?.[1];
    if (path && Object.hasOwn(contents, path)) return jsonResponse({ encoding: "base64", size: 10, content: encode(contents[path]) });
    if (url.endsWith("/releases/latest")) return new Response("", { status: 404 });
    throw new Error(`Unexpected request: ${url}`);
  } });
  assert.equal(report.analysis.project.kind, "tauri");
  assert.equal(report.analysis.project.directory, "apps/desktop");
  assert.deepEqual(report.analysis.project.packageManager, { name: "yarn", version: "4.17.0" });
  // 仓库根目录没有 package.json：依赖在子包里安装，锁文件也只认子包里的
  assert.equal(report.analysis.project.installDirectory, "apps/desktop");
  assert.deepEqual(report.analysis.project.installFiles, ["apps/desktop/yarn.lock"]);
  assert.deepEqual([...report.analysis.inspectedFiles].sort(), Object.keys(contents).sort());
  assert.equal(requests.some((url) => url.includes("/contents/node_modules/")), false);
});