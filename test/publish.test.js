import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { formatPublishPreview, formatPublishResult, publishArtifacts } from "../src/publish.js";

const COMMIT = "a".repeat(40);
const sha256 = (payload) => createHash("sha256").update(payload).digest("hex");
const REPOSITORY = "acme/releases";

// 与 test/verify.test.js 相同结构的 bundle：windows 是物化产物，linux 是带 SBOM 文档的构建产物
async function createBundleDirectory() {
  const root = await mkdtemp(join(tmpdir(), "installermarker-publish-test-"));
  const source = { repository: "https://github.com/acme/widget", commit: COMMIT, license: "MIT" };
  const installer = Buffer.from("windows installer");
  const appImage = Buffer.from("linux appimage");
  const sbom = Buffer.from('{"bomFormat":"CycloneDX"}');
  await mkdir(join(root, "windows-x64"));
  await mkdir(join(root, "linux-x64"));
  await writeFile(join(root, "windows-x64", "widget-setup.exe"), installer);
  await writeFile(join(root, "windows-x64", "artifacts.json"), `${JSON.stringify({
    schemaVersion: 1,
    source,
    artifacts: [{ platform: "windows-x64", name: "widget-setup.exe", size: installer.length, sha256: sha256(installer), sourceUrl: "https://github.com/acme/widget/releases/download/v1/widget-setup.exe" }],
    skipped: []
  }, null, 2)}\n`);
  await writeFile(join(root, "linux-x64", "widget.AppImage"), appImage);
  await writeFile(join(root, "linux-x64", "widget.cdx.json"), sbom);
  await writeFile(join(root, "linux-x64", "build-artifacts.json"), `${JSON.stringify({
    schemaVersion: 1,
    source,
    build: { strategy: "custom", command: "reviewed-packager", platform: "linux-x64" },
    provenance: {
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
      runner: { nodeVersion: "v22.0.0", platform: "linux", arch: "x64" }
    },
    sbom: { documents: [{ name: "widget.cdx.json", format: "cyclonedx", size: sbom.length, sha256: sha256(sbom), sourcePath: "dist/widget.cdx.json" }] },
    artifacts: [{ platform: "linux-x64", name: "widget.AppImage", size: appImage.length, sha256: sha256(appImage), sourcePath: "dist/widget.AppImage" }]
  }, null, 2)}\n`);
  await writeFile(join(root, "bundle-manifest.json"), `${JSON.stringify({
    schemaVersion: 1,
    generatedAt: "2026-01-01T00:00:02.000Z",
    source,
    application: { name: "widget", version: "1.0.0" },
    platforms: [
      { platform: "windows-x64", origin: "release", directory: "windows-x64", manifest: "artifacts.json", artifacts: [{ name: "widget-setup.exe", size: installer.length, sha256: sha256(installer) }] },
      { platform: "linux-x64", origin: "build", directory: "linux-x64", manifest: "build-artifacts.json", artifacts: [{ name: "widget.AppImage", size: appImage.length, sha256: sha256(appImage) }] }
    ]
  }, null, 2)}\n`);
  return root;
}

// 逐码位排序后的全部上传文件（含校验和文件）
const ASSET_NAMES = [
  "SHA256SUMS",
  "bundle-manifest.json",
  "linux-x64.build-artifacts.json",
  "widget-setup.exe",
  "widget.AppImage",
  "widget.cdx.json",
  "windows-x64.artifacts.json"
];

// 假的 gh：保留 GitHub 的两个关键约束——
// 1) 草稿 Release 只出现在 Release 列表里，按标签查询一律 404；
// 2) 上传后的资产带大小和 digest
// tag 模拟仓库里已有的同名 git 标签：annotated 为 false 时直接指向 commit，否则指向标签对象
function fakeGh({ existing = null, digestFor, tag = null } = {}) {
  const calls = [];
  let release = existing ? { tag_name: "v1.0.0", ...existing } : null;
  const recordAsset = async (path) => {
    const payload = await readFile(path);
    return {
      name: basename(path),
      size: payload.length,
      state: "uploaded",
      digest: digestFor ? digestFor(basename(path), payload) : `sha256:${sha256(payload)}`
    };
  };
  const run = async (command, args) => {
    assert.equal(command, "gh");
    calls.push(args);
    const [kind, sub] = args;
    if (kind === "api") {
      assert.equal(args[1], "--method");
      assert.equal(args[2], "GET");
      const path = args.at(-1);
      if (path === `repos/${REPOSITORY}/releases?per_page=100`) {
        assert.ok(args.includes("--paginate"), "the release list must be paginated");
        const others = [{ id: 1, tag_name: "v0.9.0", draft: false, prerelease: false, html_url: `https://github.com/${REPOSITORY}/releases/tag/v0.9.0`, assets: [] }];
        return { stdout: JSON.stringify(release ? [release, ...others] : others), stderr: "" };
      }
      assert.doesNotMatch(path, /\/releases\/tags\//, "draft releases cannot be looked up by tag through the REST API");
      if (tag && path === `repos/${REPOSITORY}/git/ref/tags/v1.0.0`) {
        return { stdout: JSON.stringify({ object: { type: tag.annotated ? "tag" : "commit", sha: tag.sha } }), stderr: "" };
      }
      if (tag?.annotated && path === `repos/${REPOSITORY}/git/tags/${tag.sha}`) {
        return { stdout: JSON.stringify({ object: { type: "commit", sha: tag.commit } }), stderr: "" };
      }
      throw Object.assign(new Error("gh failed with exit code 1"), { stdout: "", stderr: "gh: Not Found (HTTP 404)\n" });
    }
    assert.equal(kind, "release");
    if (sub === "create") {
      const assets = [];
      for (const file of args.slice(3, args.indexOf("--repo"))) assets.push(await recordAsset(file));
      release = { id: 101, tag_name: "v1.0.0", draft: true, prerelease: args.includes("--prerelease"), html_url: `https://github.com/${REPOSITORY}/releases/download/untagged-1`, assets };
      return { stdout: `${release.html_url}\n`, stderr: "" };
    }
    if (sub === "upload") {
      for (const file of args.slice(3, args.indexOf("--repo"))) release.assets.push(await recordAsset(file));
      return { stdout: "", stderr: "" };
    }
    if (sub === "edit") {
      release = { ...release, draft: false, html_url: `https://github.com/${REPOSITORY}/releases/tag/v1.0.0` };
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  const call = (name) => calls.find((args) => args[1] === name);
  const uploadedFiles = (name) => call(name).slice(3, call(name).indexOf("--repo")).map((path) => basename(path)).sort();
  return { run, calls, call, uploadedFiles };
}

async function withBundle(run) {
  const root = await createBundleDirectory();
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const options = (gh, overrides = {}) => ({ repository: REPOSITORY, releaseTag: "v1.0.0", confirmed: true, run: gh.run, sleep: async () => {}, ...overrides });

test("the publish plan flattens a verified bundle into uniquely named release assets", async () => withBundle(async (root) => {
  const gh = fakeGh();
  const { plan, uploaded } = await publishArtifacts(root, options(gh, { dryRun: true }));
  assert.equal(uploaded, false);
  assert.deepEqual(plan.assets.map((asset) => `${asset.type} ${asset.name}`), [
    "installer widget-setup.exe",
    "artifact-manifest windows-x64.artifacts.json",
    "installer widget.AppImage",
    "build-sbom widget.cdx.json",
    "build-artifact-manifest linux-x64.build-artifacts.json",
    "bundle-manifest bundle-manifest.json"
  ]);
  assert.equal(plan.title, "widget v1.0.0");
  assert.equal(plan.draft, true);
  const checksums = plan.checksums.trim().split("\n");
  assert.deepEqual(checksums.map((line) => line.slice(66)), ASSET_NAMES.filter((name) => name !== "SHA256SUMS"));
  assert.match(plan.notes, /\| `widget-setup\.exe` \| windows-x64 \| `/);
  assert.equal(plan.notes.includes("widget.cdx.json"), false);
  assert.match(formatPublishPreview(plan), /Release: acme\/releases v1\.0\.0 \(draft\)/);
  assert.equal(gh.calls.length, 0);
}));

test("publish creates a draft release by default and verifies GitHub-side digests", async () => withBundle(async (root) => {
  const gh = fakeGh();
  const result = await publishArtifacts(root, options(gh));
  const create = gh.call("create");
  assert.ok(create.includes("--draft"));
  assert.equal(create.includes("--prerelease"), false);
  assert.equal(create[create.indexOf("--repo") + 1], REPOSITORY);
  assert.equal(create[create.indexOf("--target") + 1], COMMIT);
  assert.equal(create[create.indexOf("--title") + 1], "widget v1.0.0");
  assert.deepEqual(gh.uploadedFiles("create"), ASSET_NAMES);
  assert.equal(gh.call("edit"), undefined);
  assert.equal(result.release.draft, true);
  assert.equal(result.release.assets.length, ASSET_NAMES.length);
  assert.ok(result.release.assets.every((asset) => asset.digestVerified));
  assert.match(formatPublishResult(result), /Created draft release v1\.0\.0 in acme\/releases: https:\/\/github\.com\/acme\/releases/);
}));

test("a git tag that points to another commit is refused before anything is uploaded", async () => withBundle(async (root) => {
  for (const tag of [
    { annotated: false, sha: "c".repeat(40) },
    { annotated: true, sha: "d".repeat(40), commit: "c".repeat(40) }
  ]) {
    const gh = fakeGh({ tag });
    await assert.rejects(
      () => publishArtifacts(root, options(gh)),
      new RegExp(`Tag v1\\.0\\.0 already exists in acme/releases and points to ${"c".repeat(40)}, not to the packaged commit ${COMMIT}\\. Choose another --release-tag\\.`)
    );
    assert.equal(gh.calls.some((args) => args[0] === "release"), false);
  }
}));

test("a git tag that already points to the packaged commit is accepted", async () => withBundle(async (root) => {
  const gh = fakeGh({ tag: { annotated: true, sha: "d".repeat(40), commit: COMMIT } });
  const result = await publishArtifacts(root, options(gh));
  assert.equal(result.release.draft, true);
  assert.equal(gh.call("create").length > 0, true);
}));

test("--public verifies the upload first and then publishes the draft", async () => withBundle(async (root) => {
  const gh = fakeGh();
  const result = await publishArtifacts(root, options(gh, { draft: false, prerelease: true }));
  assert.ok(gh.call("create").includes("--prerelease"));
  assert.deepEqual(gh.call("edit"), ["release", "edit", "v1.0.0", "--repo", REPOSITORY, "--draft=false"]);
  assert.ok(gh.calls.indexOf(gh.call("edit")) > gh.calls.indexOf(gh.call("create")) + 1, "verification requests happen before publishing");
  assert.equal(result.release.draft, false);
  assert.equal(result.release.prerelease, true);
  assert.match(formatPublishResult(result, "json"), /"draft": false/);
}));

test("without --yes nothing is uploaded", async () => withBundle(async (root) => {
  const gh = fakeGh();
  const result = await publishArtifacts(root, options(gh, { confirmed: false }));
  assert.equal(result.uploaded, false);
  assert.equal(result.plan.tag, "v1.0.0");
  assert.equal(gh.calls.length, 0);
}));

test("a published release with the same tag is never modified", async () => withBundle(async (root) => {
  const gh = fakeGh({ existing: { id: 7, draft: false, prerelease: false, html_url: `https://github.com/${REPOSITORY}/releases/tag/v1.0.0`, assets: [] } });
  await assert.rejects(() => publishArtifacts(root, options(gh)), /A published release v1\.0\.0 already exists in acme\/releases/);
  assert.equal(gh.calls.some((args) => args[0] === "release"), false);
}));

test("an existing draft is reused: matching assets are skipped and conflicting content is refused", async () => withBundle(async (root) => {
  const installer = await readFile(join(root, "windows-x64", "widget-setup.exe"));
  const existing = {
    id: 7,
    draft: true,
    prerelease: false,
    html_url: `https://github.com/${REPOSITORY}/releases/download/untagged-7`,
    assets: [{ name: "widget-setup.exe", size: installer.length, digest: `sha256:${sha256(installer)}`, state: "uploaded" }]
  };
  const gh = fakeGh({ existing });
  const result = await publishArtifacts(root, options(gh));
  assert.equal(gh.call("create"), undefined);
  assert.deepEqual(gh.uploadedFiles("upload"), ASSET_NAMES.filter((name) => name !== "widget-setup.exe"));
  assert.equal(result.release.assets.length, ASSET_NAMES.length);

  const conflicting = fakeGh({ existing: { ...existing, assets: [{ name: "widget-setup.exe", size: 3, digest: `sha256:${"0".repeat(64)}` }] } });
  await assert.rejects(() => publishArtifacts(root, options(conflicting)), /already contains widget-setup\.exe with different content/);
  assert.equal(conflicting.call("upload"), undefined);
}));

test("a GitHub-side digest that disagrees with the local file fails the publish", async () => withBundle(async (root) => {
  const gh = fakeGh({ digestFor: (name, payload) => name === "widget.AppImage" ? `sha256:${"f".repeat(64)}` : `sha256:${sha256(payload)}` });
  await assert.rejects(() => publishArtifacts(root, options(gh)), /Uploaded asset widget\.AppImage does not match the local SHA-256/);
}));

test("assets without a server-side digest are reported as size-verified only", async () => withBundle(async (root) => {
  const gh = fakeGh({ digestFor: (name, payload) => name === "widget.AppImage" ? null : `sha256:${sha256(payload)}` });
  const result = await publishArtifacts(root, options(gh));
  assert.equal(result.release.assets.find((asset) => asset.name === "widget.AppImage").digestVerified, false);
  assert.match(formatPublishResult(result), /widget\.AppImage  sha256:[0-9a-f]{64}  \(GitHub returned no digest; size verified\)/);
}));

test("single-platform directories publish with their own manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "installermarker-publish-single-"));
  try {
    const payload = Buffer.from("installer");
    await writeFile(join(root, "widget.msi"), payload);
    await writeFile(join(root, "artifacts.json"), `${JSON.stringify({
      schemaVersion: 1,
      source: { repository: "https://github.com/acme/widget", commit: COMMIT, license: "MIT" },
      artifacts: [{ platform: "windows-x64", name: "widget.msi", size: payload.length, sha256: sha256(payload), sourceUrl: "https://github.com/acme/widget/releases/download/v1/widget.msi" }],
      skipped: []
    }, null, 2)}\n`);
    const gh = fakeGh();
    const { plan, release } = await publishArtifacts(root, options(gh, { title: "Widget 1.0.0", notesFile: undefined }));
    assert.deepEqual(plan.assets.map((asset) => asset.name), ["widget.msi", "artifacts.json"]);
    assert.deepEqual(release.assets.map((asset) => asset.name).sort(), ["SHA256SUMS", "artifacts.json", "widget.msi"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("custom release notes and validation errors", async () => withBundle(async (root) => {
  const gh = fakeGh();
  const notesFile = join(root, "..", `installermarker-notes-${Date.now()}.md`);
  await writeFile(notesFile, "Custom notes");
  try {
    await publishArtifacts(root, options(gh, { notesFile }));
    const notes = await readFile(gh.call("create")[gh.call("create").indexOf("--notes-file") + 1], "utf8").catch(() => "staging removed");
    assert.equal(notes, "staging removed");
  } finally {
    await rm(notesFile, { force: true });
  }

  await assert.rejects(() => publishArtifacts(root, options(gh, { repository: "not a repo" })), /--repo must look like owner\/repository/);
  await assert.rejects(() => publishArtifacts(root, options(gh, { releaseTag: "v 1.0" })), /publish requires a safe --release-tag/);
  await writeFile(join(root, "linux-x64", "widget.AppImage"), "tampered");
  await assert.rejects(() => publishArtifacts(root, options(gh)), /Artifact (size|SHA-256) mismatch/);
}));

test("the publish command only prints a plan until --yes is given", async () => withBundle(async (root) => {
  const run = promisify(execFile);
  const cwd = process.cwd();
  const plan = await run(process.execPath, ["./bin/installermarker.js", "publish", root, "--repo", REPOSITORY, "--release-tag", "v1.0.0", "--json"], { cwd });
  const parsed = JSON.parse(plan.stdout);
  assert.equal(parsed.repository, REPOSITORY);
  assert.equal(parsed.draft, true);
  assert.match(plan.stderr, /No files were uploaded\. Re-run with --yes/);
  const dry = await run(process.execPath, ["./bin/installermarker.js", "publish", root, "--repo", REPOSITORY, "--release-tag", "v1.0.0", "--dry-run"], { cwd });
  assert.match(dry.stdout, /Publish plan for https:\/\/github\.com\/acme\/widget@/);
  assert.equal(dry.stderr, "");
  await assert.rejects(
    () => run(process.execPath, ["./bin/installermarker.js", "publish", root, "--release-tag", "v1.0.0"], { cwd }),
    (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /publish requires --repo owner\/repository/);
      return true;
    }
  );
}));
