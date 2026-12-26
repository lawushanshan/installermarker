import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runProcess } from "./build.js";
import { hashFile } from "./file-hash.js";
import { ghApi, ghApiOptional } from "./gh.js";
import { verifyArtifactDirectory } from "./verify.js";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHECKSUMS = "SHA256SUMS";
const NOTES = "RELEASE_NOTES.md";
const VERIFY_ATTEMPTS = 10;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const pause = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function assertRepository(repository) {
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) throw new Error("--repo must look like owner/repository.");
  return repository;
}

function assertReleaseTag(releaseTag) {
  if (typeof releaseTag !== "string" || !RELEASE_TAG.test(releaseTag)) {
    throw new Error("publish requires a safe --release-tag using letters, numbers, dot, underscore, or hyphen.");
  }
  return releaseTag;
}

function releaseNotes(source, assets) {
  const rows = assets.filter((asset) => asset.type === "installer").map((asset) => `| \`${asset.name}\` | ${asset.platform} | \`${asset.sha256}\` |`);
  return [
    `Packaged by InstallerMarker from ${source.repository}@${source.commit}.`,
    "",
    "| Asset | Platform | SHA-256 |",
    "|---|---|---|",
    ...rows
  ].join("\n");
}

// 把已校验的目录整理成待上传的平铺文件清单；bundle 里各平台的清单文件按平台重命名，重名即拒绝
export async function preparePublish(verification, directory, { repository, releaseTag, title, notes, draft = true, prerelease = false }) {
  assertRepository(repository);
  assertReleaseTag(releaseTag);
  const groups = verification.manifest === "bundle-manifest.json"
    ? verification.platforms.map((platform) => ({
      name: platform.platform,
      directory: join(directory, platform.directory),
      manifest: platform.manifest,
      manifestName: `${platform.platform}.${platform.manifest}`,
      artifacts: platform.artifacts,
      sbomDocuments: platform.sbomDocuments ?? []
    }))
    : [{
      name: verification.artifacts[0]?.platform ?? "",
      directory,
      manifest: verification.manifest,
      manifestName: verification.manifest,
      artifacts: verification.artifacts,
      sbomDocuments: verification.sbomDocuments ?? []
    }];
  const assets = [];
  const names = new Set();
  const add = async (path, name, type, platform) => {
    if (names.has(name)) throw new Error(`Two files would be uploaded as ${name}. Rename one of them before publishing.`);
    names.add(name);
    assets.push({ path, name, type, platform, size: (await stat(path)).size, sha256: await hashFile(path) });
  };
  for (const group of groups) {
    for (const artifact of group.artifacts) await add(join(group.directory, artifact.name), artifact.name, "installer", group.name);
    for (const document of group.sbomDocuments) await add(join(group.directory, document.name), document.name, "build-sbom", group.name);
    await add(join(group.directory, group.manifest), group.manifestName, group.manifest === "build-artifacts.json" ? "build-artifact-manifest" : "artifact-manifest", group.name);
  }
  if (verification.manifest === "bundle-manifest.json") await add(join(directory, "bundle-manifest.json"), "bundle-manifest.json", "bundle-manifest", "");
  const applicationName = verification.manifestData.application?.name ?? verification.source.repository.split("/").pop();
  // 校验和文件按文件名逐码位排序（与运行机器的 locale 无关，保证输出逐字节稳定），并与 sha256sum 工具链的惯例一致
  const checksums = `${[...assets].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)).map((asset) => `${asset.sha256}  ${asset.name}`).join("\n")}\n`;
  return {
    schemaVersion: 1,
    repository,
    tag: releaseTag,
    title: title ?? `${applicationName} ${releaseTag}`,
    draft,
    prerelease,
    source: verification.source,
    notes: notes ?? releaseNotes(verification.source, assets),
    assets,
    checksums
  };
}

function assertConsistent(name, present, wanted) {
  const digest = typeof present.digest === "string" ? present.digest.toLowerCase() : null;
  if (present.size !== wanted.size || (digest && digest !== `sha256:${wanted.sha256}`)) {
    throw new Error(`The draft release already contains ${name} with different content. Delete the draft release or choose another --release-tag.`);
  }
}

// 草稿 Release 无法按标签查询：REST 的 releases/tags/<tag> 只返回已发布的 Release。
// Release 列表对有推送权限的用户包含草稿，所以统一从列表里按 tag_name 查找。
async function findRelease(repository, releaseTag, { run }) {
  const releases = await ghApi(`repos/${repository}/releases?per_page=100`, { run, paginate: true });
  return releases.find((release) => release.tag_name === releaseTag) ?? null;
}

// GitHub 在标签已存在时会忽略 --target，Release 会指向该标签所在的 commit，而那未必是
// 产出这些安装包的 commit；上传之前先核对，避免 Release 的来源与产物对不上
async function assertTagPointsToCommit(repository, releaseTag, commit, { run }) {
  const reference = await ghApiOptional(`repos/${repository}/git/ref/tags/${releaseTag}`, { run });
  if (!reference) return;
  const { object } = reference;
  // 附注标签指向的是标签对象，再解引用一次才是 commit
  const sha = object?.type === "tag" ? (await ghApi(`repos/${repository}/git/tags/${object.sha}`, { run })).object?.sha : object?.sha;
  if (sha !== commit) {
    throw new Error(`Tag ${releaseTag} already exists in ${repository}${sha ? ` and points to ${sha}` : ""}, not to the packaged commit ${commit}. Choose another --release-tag.`);
  }
}

// 上传后逐个核对 GitHub 记录的资产大小和 digest；digest 在服务端是异步生成的，所以短暂轮询
async function verifyUploadedAssets({ repository, releaseTag, expected, run, sleep, attempts }) {
  let release;
  for (let attempt = 0; ; attempt += 1) {
    release = await findRelease(repository, releaseTag, { run });
    const assets = new Map(release.assets.map((asset) => [asset.name, asset]));
    let pending = false;
    for (const [name, wanted] of expected) {
      const asset = assets.get(name);
      if (!asset) throw new Error(`The release is missing the uploaded asset ${name}: ${release.html_url}`);
      if (asset.state && asset.state !== "uploaded") pending = true;
      if (asset.size !== wanted.size) throw new Error(`Uploaded asset ${name} has size ${asset.size}, expected ${wanted.size}.`);
      const digest = typeof asset.digest === "string" ? asset.digest.toLowerCase() : null;
      if (digest && digest !== `sha256:${wanted.sha256}`) throw new Error(`Uploaded asset ${name} does not match the local SHA-256.`);
      if (!digest) pending = true;
    }
    if (!pending || attempt >= attempts) return release;
    await sleep(3000);
  }
}

// 把已校验的产物目录发布成 GitHub Release。这是本工具里唯一有外部副作用的命令：
// 必须同时给出 --yes；默认只创建草稿，--public 才会对外公开。
export async function publishArtifacts(directory, {
  repository,
  releaseTag,
  title,
  notesFile,
  draft = true,
  prerelease = false,
  confirmed = false,
  dryRun = false,
  run = runProcess,
  sleep = pause,
  attempts = VERIFY_ATTEMPTS
} = {}) {
  const verification = await verifyArtifactDirectory(directory);
  const root = resolve(directory);
  const notes = notesFile ? await readFile(notesFile, "utf8") : undefined;
  const plan = await preparePublish(verification, root, { repository, releaseTag, title, notes, draft, prerelease });
  if (dryRun || !confirmed) return { plan, uploaded: false, release: null };

  const staging = await mkdtemp(join(tmpdir(), "installermarker-publish-"));
  try {
    for (const asset of plan.assets) await copyFile(asset.path, join(staging, asset.name));
    await writeFile(join(staging, CHECKSUMS), plan.checksums);
    await writeFile(join(staging, NOTES), `${plan.notes}\n`);

    const existing = await findRelease(repository, releaseTag, { run });
    if (existing && !existing.draft) {
      throw new Error(`A published release ${releaseTag} already exists in ${repository}. Choose another --release-tag or delete that release first.`);
    }
    await assertTagPointsToCommit(repository, releaseTag, verification.source.commit, { run });
    const expected = new Map(plan.assets.map((asset) => [asset.name, { size: asset.size, sha256: asset.sha256 }]));
    expected.set(CHECKSUMS, { size: Buffer.byteLength(plan.checksums), sha256: sha256(plan.checksums) });
    // 幂等：草稿里已经有一致的资产就不再上传；同名但内容不同则拒绝
    const uploads = [...expected.keys()].filter((name) => {
      const present = existing?.assets?.find((asset) => asset.name === name);
      if (!present) return true;
      assertConsistent(name, present, expected.get(name));
      return false;
    });
    const files = uploads.map((name) => join(staging, name));
    if (!existing) {
      // 标签指向实际构建的 commit，而不是默认分支的最新提交
      await run("gh", [
        "release", "create", releaseTag, ...files, "--repo", repository, "--draft",
        ...(prerelease ? ["--prerelease"] : []),
        "--title", plan.title, "--notes-file", join(staging, NOTES), "--target", verification.source.commit
      ], { capture: true });
    } else if (files.length) {
      await run("gh", ["release", "upload", releaseTag, ...files, "--repo", repository], { capture: true });
    }

    const verified = await verifyUploadedAssets({ repository, releaseTag, expected, run, sleep, attempts });
    if (!draft) await run("gh", ["release", "edit", releaseTag, "--repo", repository, "--draft=false"], { capture: true });
    const release = draft ? verified : await findRelease(repository, releaseTag, { run });
    if (!draft && release.draft) throw new Error(`The release is still a draft after publishing: ${release.html_url}`);
    const digests = new Map(release.assets.map((asset) => [asset.name, asset.digest]));
    return {
      plan,
      uploaded: true,
      release: {
        id: release.id,
        url: release.html_url,
        draft: Boolean(release.draft),
        prerelease: Boolean(release.prerelease),
        assets: [...expected.keys()].map((name) => ({ name, ...expected.get(name), digestVerified: Boolean(digests.get(name)) }))
      }
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function formatPublishPreview(plan, format = "text") {
  if (format === "json") return JSON.stringify(plan, null, 2);
  const lines = [
    `Publish plan for ${plan.source.repository}@${plan.source.commit}`,
    `Release: ${plan.repository} ${plan.tag} (${plan.draft ? "draft" : "public"}${plan.prerelease ? ", prerelease" : ""})`,
    `Title: ${plan.title}`,
    "Assets:"
  ];
  for (const asset of plan.assets) lines.push(`  ${asset.type.padEnd(22)} ${asset.name}  sha256:${asset.sha256}`);
  lines.push(`  ${"checksums".padEnd(22)} ${CHECKSUMS}`);
  return lines.join("\n");
}

export function formatPublishResult(result, format = "text", { generatedAt = new Date().toISOString() } = {}) {
  const { plan, release } = result;
  if (format === "json") {
    return JSON.stringify({
      schemaVersion: 1,
      generatedAt,
      repository: plan.repository,
      tag: plan.tag,
      title: plan.title,
      draft: release.draft,
      prerelease: release.prerelease,
      url: release.url,
      source: plan.source,
      assets: release.assets
    }, null, 2);
  }
  const lines = [
    `${release.draft ? "Created draft release" : "Published release"} ${plan.tag} in ${plan.repository}: ${release.url}`,
    "Assets:"
  ];
  for (const asset of release.assets) {
    lines.push(`  ${asset.name}  sha256:${asset.sha256}${asset.digestVerified ? "" : "  (GitHub returned no digest; size verified)"}`);
  }
  if (release.draft) lines.push("The release is a draft. Run again with --public to publish it.");
  return lines.join("\n");
}
