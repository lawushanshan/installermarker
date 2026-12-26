import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { lstat, readFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { hashFile } from "./file-hash.js";

const BUNDLE_MANIFEST = "bundle-manifest.json";
const manifestSchemas = {
  "artifacts.json": JSON.parse(await readFile(new URL("../schema/artifact-manifest.schema.json", import.meta.url), "utf8")),
  "build-artifacts.json": JSON.parse(await readFile(new URL("../schema/build-artifact-manifest.schema.json", import.meta.url), "utf8")),
  [BUNDLE_MANIFEST]: JSON.parse(await readFile(new URL("../schema/bundle-manifest.schema.json", import.meta.url), "utf8"))
};
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validateManifest = Object.fromEntries(Object.entries(manifestSchemas).map(([name, schema]) => [name, ajv.compile(schema)]));

async function existingPath(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function resolveInside(root, name) {
  if (typeof name !== "string" || !name || basename(name) !== name || name === "." || name === "..") {
    throw new Error(`Artifact manifest contains an unsafe filename: ${name}`);
  }
  const path = resolve(root, name);
  if (!path.startsWith(`${root}${sep}`)) throw new Error(`Artifact path escapes its directory: ${name}`);
  return path;
}

async function readManifest(path) {
  const stat = await existingPath(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Artifact manifest must be a regular file: ${path}`);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`Artifact manifest must be valid JSON: ${error.message}`);
  }
  const validate = validateManifest[basename(path)];
  if (!validate(manifest)) {
    const error = validate.errors[0];
    throw new Error(`Artifact manifest is invalid at ${error.instancePath || "/"}: ${error.message}`);
  }
  return manifest;
}

// 校验目录里恰好有一种受支持的清单，并返回它
async function locateManifest(root, names) {
  const candidates = [];
  for (const name of names) {
    const path = join(root, name);
    const stat = await existingPath(path);
    if (stat) candidates.push({ name, path, stat });
  }
  if (candidates.length === 0) throw new Error(`No ${names.join(", or ")} found in: ${root}`);
  if (candidates.length > 1) throw new Error(`Artifact directory contains more than one supported manifest: ${root}`);
  const [manifestFile] = candidates;
  return { name: manifestFile.name, manifest: await readManifest(manifestFile.path) };
}

// 校验单个平台目录：清单里列出的每个安装包和构建产出 SBOM 文档都必须是普通文件，且大小与 SHA-256 一致
async function verifyPlatformDirectory(root, manifest, name) {
  const names = new Set([name]);
  const verified = async (entry, label) => {
    if (names.has(entry.name)) throw new Error(`Artifact manifest contains a duplicate filename: ${entry.name}`);
    names.add(entry.name);
    const path = resolveInside(root, entry.name);
    const stat = await existingPath(path);
    if (!stat) throw new Error(`${label} is missing: ${entry.name}`);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${label} must be a regular file: ${entry.name}`);
    if (stat.size !== entry.size) throw new Error(`${label} size mismatch for ${entry.name}: expected ${entry.size}, received ${stat.size}.`);
    const sha256 = await hashFile(path);
    if (sha256 !== entry.sha256) throw new Error(`${label} SHA-256 mismatch for ${entry.name}.`);
    return sha256;
  };
  const artifacts = [];
  for (const artifact of manifest.artifacts) {
    const sha256 = await verified(artifact, "Artifact");
    artifacts.push({ platform: artifact.platform, name: artifact.name, size: artifact.size, sha256 });
  }
  const sbomDocuments = [];
  for (const document of manifest.sbom?.documents ?? []) {
    const sha256 = await verified(document, "SBOM document");
    sbomDocuments.push({ name: document.name, format: document.format, size: document.size, sha256, sourcePath: document.sourcePath });
  }
  return {
    valid: true,
    manifest: name,
    source: manifest.source,
    artifacts,
    ...(sbomDocuments.length ? { sbomDocuments } : {}),
    manifestData: manifest
  };
}

function sourceKey(source) {
  return `${source.repository}@${source.commit}`;
}

function sameArtifactSet(left, right) {
  if (left.length !== right.length) return false;
  // bundle 清单里的产物不带 platform 字段，平台归属单独校验
  const key = (artifact) => `${artifact.name}\0${artifact.size}\0${artifact.sha256}`;
  const leftKeys = left.map(key).sort();
  const rightKeys = right.map(key).sort();
  return leftKeys.every((item, index) => item === rightKeys[index]);
}

// 校验多平台打包目录：逐个平台递归校验子目录，再与 bundle 清单逐项比对
async function verifyBundleDirectory(root, manifest) {
  const directories = new Set([BUNDLE_MANIFEST]);
  const platforms = [];
  const artifacts = [];
  const recordedArtifacts = [];
  const sbomDocuments = [];
  for (const entry of manifest.platforms) {
    if (directories.has(entry.directory)) throw new Error(`Bundle manifest contains a duplicate platform directory: ${entry.directory}`);
    directories.add(entry.directory);
    const platform = await verifyArtifactDirectory(resolveInside(root, entry.directory));
    if (platform.manifest !== entry.manifest) throw new Error(`Platform ${entry.platform} lists ${entry.manifest} but its directory contains ${platform.manifest}.`);
    if (sourceKey(platform.source) !== sourceKey(manifest.source)) throw new Error(`Platform ${entry.platform} source does not match the bundle manifest.`);
    if (!sameArtifactSet(platform.artifacts, entry.artifacts)) throw new Error(`Platform ${entry.platform} artifacts do not match the bundle manifest.`);
    if (platform.artifacts.some((artifact) => artifact.platform !== entry.platform)) throw new Error(`Platform ${entry.platform} directory contains an installer for another platform.`);
    platforms.push({
      platform: entry.platform,
      origin: entry.origin,
      directory: entry.directory,
      manifest: entry.manifest,
      artifacts: platform.artifacts,
      ...(platform.sbomDocuments?.length ? { sbomDocuments: platform.sbomDocuments } : {})
    });
    for (const [index, artifact] of platform.artifacts.entries()) {
      artifacts.push(artifact);
      recordedArtifacts.push(platform.manifestData.artifacts[index]);
    }
    sbomDocuments.push(...platform.sbomDocuments ?? []);
  }
  return {
    valid: true,
    manifest: BUNDLE_MANIFEST,
    source: manifest.source,
    artifacts,
    platforms,
    ...(sbomDocuments.length ? { sbomDocuments } : {}),
    manifestData: { ...manifest, artifacts: recordedArtifacts }
  };
}

export async function verifyArtifactDirectory(directory) {
  const root = resolve(directory);
  const rootStat = await existingPath(root);
  if (!rootStat) throw new Error(`Artifact directory does not exist: ${root}`);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`Artifact directory must be a real directory: ${root}`);

  const { name, manifest } = await locateManifest(root, Object.keys(manifestSchemas));
  const result = name === BUNDLE_MANIFEST
    ? await verifyBundleDirectory(root, manifest)
    : await verifyPlatformDirectory(root, manifest, name);
  // manifestData 供后续只读投影使用，不属于公开输出
  const { manifestData, ...publicResult } = result;
  Object.defineProperty(publicResult, "manifestData", { value: manifestData, enumerable: false });
  return publicResult;
}

export function formatArtifactVerification(result, format = "text") {
  if (format === "json") return JSON.stringify(result, null, 2);
  const sbomSummary = result.sbomDocuments?.length ? ` and ${result.sbomDocuments.length} SBOM document(s)` : "";
  if (result.manifest === BUNDLE_MANIFEST) {
    const platforms = result.platforms.map((item) => `${item.platform}: ${item.artifacts.length}`).join(", ");
    return `Verified ${result.artifacts.length} artifact(s)${sbomSummary} across ${result.platforms.length} platform(s) [${platforms}] against ${result.manifest} from ${result.source.repository}@${result.source.commit}.`;
  }
  return `Verified ${result.artifacts.length} artifact(s)${sbomSummary} against ${result.manifest} from ${result.source.repository}@${result.source.commit}.`;
}
