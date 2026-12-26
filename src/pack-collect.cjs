"use strict";

// 在构建 runner 上收集安装包并写出 build-artifacts.json。
// 这是 src/build.js 里收集逻辑的独立副本：runner 上不安装 installermarker，所以只依赖 Node 内置模块。

const { createHash } = require("node:crypto");
const { createReadStream, constants } = require("node:fs");
const { copyFile, lstat, mkdir, readdir, stat, writeFile } = require("node:fs/promises");
const { basename, join, relative, sep } = require("node:path");

const EXTENSIONS = {
  "windows-x64": /\.(msi|exe)$/i,
  "macos-universal": /\.(dmg|pkg)$/i,
  "linux-x64": /\.(appimage|deb|rpm)$/i
};
const SBOM_FILENAME = /(?:^|[._-])(?:sbom|bom|cyclonedx|cdx|spdx)(?:[._-]|\.|$)|\.spdx(?:\.(?:json|ya?ml))?$/i;
// 目标平台名带有架构含义。文件名里写明了架构、且与目标不符的产物不能收进来：
// x64 目标沿用 src/detect.js 的兼容规则；macos-universal 要求 universal，否则 arm64 runner 上
// 按默认配置构建出的 arm64-only 安装包会被贴上 universal 的标签
const X64 = /(?:^|[._+-])(?:x86[-_]64|x64|amd64)(?:[._+-]|$)/i;
const ARM64 = /(?:^|[._+-])(?:arm64|aarch64)(?:[._+-]|$)/i;
const NOT_X64 = /(?:^|[._+-])(?:ia32|i[3-6]86|x86(?![-_]64)|armv\d+|riscv64|ppc64le|loongarch64|s390x)(?:[._+-]|$)/i;
const STRATEGIES = new Set(["electron", "tauri", "go-native", "rust-native", "python-native", "custom"]);
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;
const MAX_SBOM_BYTES = 20 * 1024 * 1024;
const FILE_LIMIT = 10000;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function declaredArchitecture(name) {
  if (X64.test(name)) return ARM64.test(name) ? "universal" : "x64";
  if (ARM64.test(name)) return "arm64";
  return NOT_X64.test(name) ? "other" : null;
}

// 返回 null 表示可以收录；否则返回不能收录的原因
function architectureProblem(name, platform) {
  const declared = declaredArchitecture(name);
  if (!declared) return null;
  if (platform === "macos-universal") return declared === "universal" ? null : `${declared}-only`;
  return declared === "x64" || declared === "universal" || !platform.endsWith("-x64") ? null : declared;
}

async function walk(root, files) {
  let metadata;
  try {
    metadata = await lstat(root);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (metadata.isSymbolicLink()) throw new Error(`Artifact directory must not be a symbolic link: ${root}`);
  if (!metadata.isDirectory()) return;
  // electron-builder 把解包后的应用放在 *-unpacked 目录里，其中的 .exe 是程序本体而不是安装包
  if (/-unpacked$/i.test(basename(root))) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await walk(path, files);
    else if (entry.isFile()) {
      files.push(path);
      if (files.length > FILE_LIMIT) throw new Error(`Build produced more than ${FILE_LIMIT} files in configured artifact directories.`);
    }
  }
}

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function sbomFormat(name) {
  if (/spdx/i.test(name)) return "spdx";
  if (/(?:cyclonedx|cdx|bom)/i.test(name)) return "cyclonedx";
  return "unknown";
}

async function main() {
  const [platform, outputDirectory] = process.argv.slice(2);
  if (!EXTENSIONS[platform]) throw new Error(`Unsupported target platform: ${platform}.`);
  if (!outputDirectory) throw new Error("An output directory argument is required.");
  const strategy = required("INSTALLERMARKER_STRATEGY");
  if (!STRATEGIES.has(strategy)) throw new Error(`Unsupported build strategy: ${strategy}.`);
  const command = required("INSTALLERMARKER_COMMAND");
  const repository = required("INSTALLERMARKER_SOURCE_REPOSITORY");
  const commit = required("INSTALLERMARKER_SOURCE_COMMIT");
  const startedAt = Date.parse(required("INSTALLERMARKER_STARTED_AT"));
  if (Number.isNaN(startedAt)) throw new Error("INSTALLERMARKER_STARTED_AT must be an ISO-8601 timestamp.");
  const license = process.env.INSTALLERMARKER_SOURCE_LICENSE;
  const directories = required("INSTALLERMARKER_ARTIFACT_DIRECTORIES").split(",").map((item) => item.trim()).filter(Boolean);
  if (!directories.length) throw new Error("INSTALLERMARKER_ARTIFACT_DIRECTORIES must list at least one directory.");

  const workspace = process.cwd();
  const files = [];
  for (const directory of directories) await walk(join(workspace, directory), files);
  const found = files.filter((file) => EXTENSIONS[platform].test(file));
  if (!found.length) throw new Error(`No ${platform} installer was found in: ${directories.join(", ")}.`);
  const installers = [];
  const skipped = [];
  for (const file of found) {
    const problem = architectureProblem(basename(file), platform);
    if (problem) skipped.push(`${basename(file)} (${problem})`);
    else installers.push(file);
  }
  if (!installers.length) {
    const list = skipped.join(", ");
    throw new Error(platform === "macos-universal"
      ? `The macOS build is not universal: ${list}. Build a universal binary (Electron Builder: --universal; Tauri: --target universal-apple-darwin) or pass --command that produces one.`
      : `No ${platform} installer was built: ${list} declare another architecture.`);
  }
  for (const item of skipped) console.error(`installermarker collect: skipping ${item}; the target is ${platform}.`);
  const documents = files.filter((file) => SBOM_FILENAME.test(basename(file)));

  await mkdir(outputDirectory, { recursive: true });
  const names = new Set(["build-artifacts.json"]);
  const publish = async (path, label, maxBytes) => {
    const name = basename(path);
    if (names.has(name)) throw new Error(`Build produced duplicate output filenames: ${name}.`);
    names.add(name);
    if ((await stat(path)).size > maxBytes) throw new Error(`${label} exceeds the ${maxBytes}-byte limit: ${name}.`);
    const target = join(outputDirectory, name);
    await copyFile(path, target, constants.COPYFILE_EXCL);
    const metadata = await stat(target);
    return { name, size: metadata.size, sha256: await hashFile(target), sourcePath: relative(workspace, path).split(sep).join("/") };
  };
  const order = (left, right) => relative(workspace, left).localeCompare(relative(workspace, right));
  const artifacts = [];
  for (const installer of [...installers].sort(order)) {
    artifacts.push({ platform, ...(await publish(installer, "Build artifact", MAX_ARTIFACT_BYTES)) });
  }
  const sbomDocuments = [];
  for (const document of [...documents].sort(order)) {
    const { sourcePath, ...evidence } = await publish(document, "Build SBOM document", MAX_SBOM_BYTES);
    sbomDocuments.push({ ...evidence, format: sbomFormat(document), sourcePath });
  }
  const finishedAt = new Date();
  const manifest = {
    schemaVersion: 1,
    source: { repository, commit, ...(license ? { license } : {}) },
    build: { strategy, command, platform },
    provenance: {
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedAt),
      runner: { nodeVersion: process.version, platform: process.platform, arch: process.arch }
    },
    ...(sbomDocuments.length ? { sbom: { documents: sbomDocuments } } : {}),
    artifacts
  };
  await writeFile(join(outputDirectory, "build-artifacts.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
}

main().catch((error) => {
  console.error(`installermarker collect failed: ${error.message}`);
  process.exitCode = 1;
});
