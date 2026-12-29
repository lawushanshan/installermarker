import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, cp, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { analyzeRepository } from "./analyze.js";
import { runProcess } from "./build.js";
import { packageManagerCommand } from "./detect.js";
import { hashFile } from "./file-hash.js";
import { parseGitHubUrl } from "./github.js";
import { ghApi, ghJson, ghText, isTransientNetworkError } from "./gh.js";
import { materializeRecipe } from "./materialize.js";
import { ArtifactDigestMismatchError, DEFAULT_DOWNLOAD_CONNECTIONS, downloadBuildArtifact, runCurl, UnsupportedDownloadError } from "./pack-download.js";
import { createPackWorkflow, formatPackWorkflow, packArtifactName, packJobName, PACK_BRANCH_PREFIX } from "./pack-workflow.js";
import { withRetry } from "./retry.js";
import { createRecipe } from "./recipe.js";
import { verifyArtifactDirectory } from "./verify.js";

export const PACK_PLATFORMS = ["windows-x64", "macos-universal", "linux-x64"];
const PACK_SOURCES = ["auto", "release", "build"];
const BUILD_STRATEGIES = new Set(["electron", "tauri", "go-native", "rust-native", "python-native"]);
const NODE_PROJECTS = new Set(["electron", "tauri", "node"]);
const FORK_REFERENCE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EXPRESSION = /\$\{\{/;
const MAX_POLL_FAILURES = 5;

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function releaseVersion(tag, commit) {
  return tag ? tag.replace(/^[vV]/, "") : commit.slice(0, 7);
}

// 检测给出的建议命令按 npm 写成 "npm ci && cd app && npm run tauri -- build"：换成项目自己的包管理器
function withPackageManager(command, manager) {
  return command
    .replace(/\bnpm ci(?=\s|&)/, manager.install)
    .replace(/\bnpm run (\S+)( -- )?/g, (_, script, separator) => `${manager.run} ${script}${separator ? manager.separator : ""}`);
}

// 在安装目录里装好依赖、再进入子包之后执行命令（与 detect 的建议命令同一个顺序）
function afterInstall(manager, project) {
  const directory = project.directory ?? "";
  const installDirectory = project.installDirectory ?? "";
  const enter = installDirectory ? `cd ${installDirectory} && ` : "";
  return `${enter}${manager.install} && ${directory && directory !== installDirectory ? `cd ${directory} && ` : ""}`;
}

// 按项目类型推导源码构建所需的信息；推导不出打包命令时明确要求评审人提供
function createBuildSpec(project, { command, artifactDirectories, lockfiles, inspectedFiles }) {
  const directory = project.directory ?? "";
  const directories = artifactDirectories?.length
    ? artifactDirectories
    : project.artifactDirectories?.length
      ? project.artifactDirectories
      : ["dist", "build", "out", "release"];
  // 依赖在 workspace 根目录或子包里安装：只用安装目录里的锁文件和 .yarnrc.yml 判断包管理器。
  // 旧的分析报告没有 installFiles 时退回根目录的锁文件和已读取的文件
  const installFiles = project.installFiles ?? (lockfiles ?? []).filter((item) => !item.path.includes("/")).map((item) => item.path);
  const manager = packageManagerCommand(installFiles, project.packageManager ?? null, {
    berryConfig: [...installFiles, ...(inspectedFiles ?? [])].some((path) => /(?:^|\/)\.yarnrc\.yml$/.test(path))
  });
  let buildCommand = command;
  let scriptCommand;
  let packager;
  let fallback;
  if (!buildCommand) {
    packager = project.suggestedPackager;
    if (project.kind === "electron") {
      if (project.suggestedBuildCommand) {
        scriptCommand = withPackageManager(project.suggestedBuildCommand, manager);
        // CI 环境里 electron-builder 默认会把产物发布到已有的草稿 Release，没有令牌时整个构建以失败告终；
        // 脚本以打包器本身结尾时，追加参数把发布显式关掉
        buildCommand = project.directPackagerScript && packager === "electron-builder"
          ? `${scriptCommand}${manager.separator}--publish never`
          : scriptCommand;
      } else if (packager === "electron-forge" || packager === "electron-builder") {
        // 不设置工作目录，命令自己负责进入子包
        fallback = packager;
        buildCommand = `${afterInstall(manager, project)}${manager.exec} ${packager} ${packager === "electron-forge" ? "make" : "--publish never"}`;
      }
    } else if (project.kind === "tauri") {
      buildCommand = withPackageManager(project.suggestedBuildCommand, manager);
    }
  }
  if (!buildCommand) {
    throw new Error(`InstallerMarker cannot derive a packaging command for this ${project.kind} project. Pass --command with the command that produces installers and --artifact-dir with the directory that receives them.`);
  }
  if ([buildCommand, directory, ...directories].some((value) => EXPRESSION.test(value))) {
    throw new Error("The build command, working directory, and artifact directories must not contain GitHub Actions expressions.");
  }
  const needsNode = NODE_PROJECTS.has(project.kind) || /\b(?:npm|npx|yarn|pnpm|bun|node)\b/.test(buildCommand);
  return {
    strategy: BUILD_STRATEGIES.has(project.strategy) ? project.strategy : "custom",
    command: buildCommand,
    artifactDirectories: directories,
    ...(directory ? { directory } : {}),
    ...(packager ? { packager } : {}),
    ...(needsNode ? { packageManager: { tool: manager.tool, version: manager.version, berry: manager.berry } } : {}),
    ...macBuildSpec(project, buildCommand, { scriptCommand, fallback, separator: manager.separator, directories, userCommand: command }),
    needsNode,
    tauri: project.kind === "tauri"
  };
}

// macOS 目标名为 universal，而 GitHub 的 macOS runner 是 arm64：照默认配置构建只会得到 arm64 产物。
// 能确定打包器时显式要求 universal 构建；自定义命令无法判断，交给收集脚本按文件名核对架构
function macBuildSpec(project, buildCommand, { scriptCommand, fallback, separator, directories, userCommand }) {
  if (userCommand) return {};
  if (project.kind === "tauri") {
    // --target 会把产物移到按三元组命名的目录下
    const bundle = `${project.directory ? `${project.directory}/` : ""}src-tauri/target/universal-apple-darwin/release/bundle`;
    return {
      macCommand: `${buildCommand} --target universal-apple-darwin`,
      macArtifactDirectories: [...new Set([bundle, ...directories])]
    };
  }
  if (project.kind !== "electron") return {};
  const universal = project.suggestedPackager === "electron-forge" ? "--arch universal" : "--universal";
  if (fallback || (project.directPackagerScript && scriptCommand && buildCommand.startsWith(scriptCommand))) {
    // 已经为 --publish never 分隔过一次的话，universal 参数跟在它后面即可
    const glue = buildCommand === scriptCommand ? separator : " ";
    return { macCommand: `${buildCommand}${glue}${universal}` };
  }
  return {};
}

// 为每个目标平台决定来源：上游 Release 里带 digest 的安装包优先，其余交给源码构建
export function createPackPlan(report, { source = "auto", command, artifactDirectories, targets } = {}) {
  if (!PACK_SOURCES.includes(source)) throw new Error(`--source must be one of: ${PACK_SOURCES.join(", ")}.`);
  const platforms = [...new Set(targets?.length ? targets : PACK_PLATFORMS)];
  for (const platform of platforms) {
    if (!PACK_PLATFORMS.includes(platform)) throw new Error(`Unsupported target platform: ${platform}.`);
  }
  const project = report.analysis.project;
  const release = report.analysis.latestRelease;
  let build;
  const resolved = platforms.map((platform) => {
    const target = report.targets.find((item) => item.id === platform);
    const asset = source !== "build" && target?.artifact === "installer" ? target.selectedAsset : null;
    if (asset?.digest) {
      return { platform, origin: "release", asset: { name: asset.name, url: asset.url, size: asset.size, digest: asset.digest } };
    }
    const missing = source === "build"
      ? "--source build was requested"
      : asset
        ? `upstream ${asset.name} has no SHA-256 digest`
        : `no upstream installer for this platform (${target?.reason ?? "target not assessed"})`;
    if (source === "release") throw new Error(`Cannot reuse an upstream installer for ${platform}: ${missing}. Use --source auto to build it instead.`);
    build ??= createBuildSpec(project, {
      command,
      artifactDirectories,
      lockfiles: report.analysis.dependencies?.lockfiles,
      inspectedFiles: report.analysis.inspectedFiles
    });
    return { platform, origin: "build", reason: missing };
  });
  return {
    schemaVersion: 1,
    source: { repository: report.source.url, commit: report.source.commitSha, license: report.source.license },
    application: { name: report.application.name, version: releaseVersion(release?.tag, report.source.commitSha) },
    ...(release ? { release: { tag: release.tag, url: release.url } } : {}),
    targets: resolved,
    ...(build ? { build } : {})
  };
}

async function resolveFork(repositoryUrl, requested, run, sleep) {
  const { owner, repository } = parseGitHubUrl(repositoryUrl);
  const upstream = `${owner}/${repository}`.toLowerCase();
  if (requested) {
    if (!FORK_REFERENCE.test(requested)) throw new Error("--fork must look like owner/repository.");
    const candidate = await ghApi(`repos/${requested}`, { run });
    if (!candidate.fork || candidate.parent?.full_name?.toLowerCase() !== upstream) {
      throw new Error(`--fork must name a fork of ${owner}/${repository}; ${candidate.full_name} is not.`);
    }
    return candidate.full_name;
  }
  // 在当前登录账号下取得（或创建）源仓库的 fork；对已存在的 fork，GitHub 直接返回它，所以可以安全重试
  const fork = await withRetry(() => ghApi(`repos/${owner}/${repository}/forks`, { method: "POST", run }), { sleep });
  return fork.full_name;
}

// 新建的 fork 不是立刻可用的，短暂重试直到能读到它
async function ensureForkReady(fork, run, sleep, attempts = 10) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await ghApi(`repos/${fork}`, { run });
    } catch (error) {
      const waiting = /HTTP 404/.test(error.message) || isTransientNetworkError(error);
      if (attempt >= attempts || !waiting) throw error;
      await sleep(2000);
    }
  }
}

// fork 上的 Actions 默认可能是关闭的；尽力开启，失败只记为警告
async function enableActions(fork, run, warnings, sleep) {
  try {
    await withRetry(() => ghApi(`repos/${fork}/actions/permissions`, { method: "PUT", body: { enabled: true }, run }), { sleep });
  } catch (error) {
    warnings.push(`Could not enable GitHub Actions on ${fork}: ${error.message}`);
  }
}

// 用 Git Data API 在上游 commit 之上追加一个只含 workflow 文件的 commit，推成分支触发构建；本机不需要克隆任何源码
async function pushWorkflow({ fork, baseTree, parent, workflow, branch, run }) {
  const blob = await ghApi(`repos/${fork}/git/blobs`, {
    method: "POST",
    body: { content: Buffer.from(workflow).toString("base64"), encoding: "base64" },
    run
  });
  const tree = await ghApi(`repos/${fork}/git/trees`, {
    method: "POST",
    body: { base_tree: baseTree, tree: [{ path: ".github/workflows/installermarker-pack.yml", mode: "100644", type: "blob", sha: blob.sha }] },
    run
  });
  const commit = await ghApi(`repos/${fork}/git/commits`, {
    method: "POST",
    body: { message: "InstallerMarker temporary pack workflow", tree: tree.sha, parents: [parent] },
    run
  });
  await ghApi(`repos/${fork}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha }, run });
  return commit.sha;
}

async function waitForRun({ fork, branch, head, timeoutMinutes, startupGraceMs, run, sleep, clock, pollMs, progress }) {
  const startedAt = clock();
  const deadline = timeoutMinutes * 60_000;
  const listRuns = () => ghJson(["run", "list", "--repo", fork, "--branch", branch, "--limit", "5", "--json", "databaseId,status,conclusion,headSha"], { run });
  let failures = 0;
  let announced = false;
  for (;;) {
    let runs;
    try {
      runs = await withRetry(listRuns, { sleep, attempts: 3 });
      failures = 0;
    } catch (error) {
      if (!isTransientNetworkError(error)) throw error;
      // 连续多轮都联系不上 GitHub 才放弃；远端的构建不受影响，所以把运行页面链接留给用户
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) {
        throw new Error(`Could not reach GitHub while waiting for the build in ${fork}: ${error.message} Check the network connection and run pack again. The workflow run may still be in progress: https://github.com/${fork}/actions`);
      }
      await sleep(pollMs);
      continue;
    }
    const match = runs.find((item) => String(item.headSha).toLowerCase() === head.toLowerCase());
    if (match && !announced) {
      // 构建动辄几分钟，runner 排队时更久：先把运行页面的链接告诉用户
      announced = true;
      progress(`Workflow run started: https://github.com/${fork}/actions/runs/${match.databaseId}`);
    }
    if (match?.status === "completed") return match.databaseId;
    const elapsed = clock() - startedAt;
    if (!match && elapsed >= startupGraceMs) {
      throw new Error(`No workflow run started for branch ${branch} in ${fork}. Make sure GitHub Actions is enabled on the fork (https://github.com/${fork}/actions) and try again.`);
    }
    if (elapsed >= deadline) {
      throw new Error(`Timed out after ${timeoutMinutes} minute(s) waiting for the workflow run in ${fork}. Re-run with a larger --timeout-minutes.`);
    }
    await sleep(pollMs);
  }
}

function lastLines(text, count = 12, width = 300) {
  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-count).map((line) => line.slice(-width));
  return lines.length ? `\n--- last log lines ---\n${lines.join("\n")}` : "";
}

// 产物动辄上百 MB：慢速网络上 gh 可能超过进程超时，这时说明是哪一步、该如何调整，而不是只报一个进程超时
async function download(args, label, { run, downloadTimeoutMs }) {
  try {
    await ghText(args, { run, timeoutMs: downloadTimeoutMs });
  } catch (error) {
    if (/exceeded the \d+-ms timeout/.test(error.message)) {
      throw new Error(`Downloading ${label} did not finish within ${downloadTimeoutMs}ms on this network. Raise INSTALLERMARKER_DOWNLOAD_TIMEOUT_MS, or set HTTPS_PROXY if this network reaches GitHub through a proxy (the GitHub CLI honors it).`);
    }
    throw error;
  }
}

// 分块下载和 gh 的下载走同一套重试：瞬时网络错误（包括 curl 报告的那些）清空目录后再来
function isTransientDownloadError(error) {
  return error.transient === true || isTransientNetworkError(error);
}

async function collectBuilds({ fork, runId, targets, destination, run, curl, token, connections, sleep, progress, warnings, downloadTimeoutMs }) {
  const runUrl = `https://github.com/${fork}/actions/runs/${runId}`;
  const { jobs } = await withRetry(() => ghJson(["run", "view", String(runId), "--repo", fork, "--json", "jobs"], { run }), { sleep });
  const failed = targets.filter((target) => jobs.find((job) => job.name === packJobName(target.platform))?.conclusion !== "success");
  if (failed.length) {
    let detail = "";
    try {
      detail = lastLines(await ghText(["run", "view", String(runId), "--repo", fork, "--log-failed"], { run }));
    } catch {
      // 日志不可得时仍然报告失败和运行链接
    }
    throw new Error(`Building ${failed.map((target) => target.platform).join(", ")} failed in ${fork}: ${runUrl}.${detail}`);
  }
  progress(`Downloading build artifacts for ${targets.map((target) => target.platform).join(", ")}`);
  for (const target of targets) {
    const directory = join(destination, target.platform);
    const name = packArtifactName(target.platform);
    // 每次重试都从空目录开始：gh 不会覆盖已有文件
    await withRetry(async () => {
      await rm(directory, { recursive: true, force: true });
      if (token) {
        // 优先并行分块下载（单个连接被限速很严），内容与 GitHub 的摘要比对后才解压；
        // 这台机器用不了这个方式时退回 gh 的单连接下载
        try {
          await downloadBuildArtifact({ repository: fork, runId, name, directory, token, connections, run, curl, sleep, timeoutMs: downloadTimeoutMs });
          return;
        } catch (error) {
          if (error instanceof ArtifactDigestMismatchError) {
            warnings.push(`The parallel download of ${name} did not match the SHA-256 digest GitHub publishes for it. It was downloaded again with the GitHub CLI.`);
          } else if (error instanceof UnsupportedDownloadError) {
            progress(`Downloading ${name} with the GitHub CLI instead: ${error.message}`);
          } else {
            throw error;
          }
          await rm(directory, { recursive: true, force: true });
        }
      }
      await download(["run", "download", String(runId), "--repo", fork, "--name", name, "--dir", directory], name, { run, downloadTimeoutMs });
    }, { sleep, isTransient: isTransientDownloadError });
  }
}

async function ghInstalled(run) {
  try {
    await run("gh", ["--version"], { capture: true });
    return true;
  } catch {
    return false;
  }
}

// 分析仓库的请求默认是匿名的，每个 IP 每小时只有 60 次。已经用 GitHub CLI 登录时复用这个登录：
// 令牌只留在进程内存里，不写入任何文件，也不会出现在输出中
async function ghLoginToken(run) {
  try {
    const { stdout } = await run("gh", ["auth", "token"], { capture: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

// 通过 gh 下载上游安装包：gh 会读取 HTTPS_PROXY，也能访问需要登录的私有仓库，而 Node 22 及更早版本的
// 内置 fetch 不支持代理。下载之后同样校验大小和 SHA-256，所以安全边界与内置下载完全一致。
async function downloadWithGh({ repository, tag, asset, platform, directory, run, sleep, downloadTimeoutMs }) {
  const staging = await mkdtemp(join(tmpdir(), "installermarker-pack-download-"));
  try {
    // --pattern 按 glob 匹配资产名；调用 gh 的封装会在失败时带上 gh 自己的报错说明。
    // 安装包动辄上百 MB，代理不稳时中途断开很常见，所以清掉半成品后重试
    await withRetry(async () => {
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true });
      await download(["release", "download", tag, "--repo", repository, "--pattern", asset.name, "--dir", staging], asset.name, { run, downloadTimeoutMs });
    }, { sleep });
    const downloaded = join(staging, asset.name);
    const metadata = await lstat(downloaded);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`Downloaded ${asset.name} is not a regular file.`);
    if (metadata.size !== asset.size) throw new Error(`Size mismatch for ${asset.name}: expected ${asset.size}, received ${metadata.size}.`);
    const sha256 = await hashFile(downloaded);
    if (sha256 !== asset.digest.replace(/^sha256:/i, "").toLowerCase()) throw new Error(`SHA-256 mismatch for ${asset.name}.`);
    const platformDirectory = join(directory, platform);
    await mkdir(platformDirectory, { recursive: true });
    await copyFile(downloaded, join(platformDirectory, asset.name), constants.COPYFILE_EXCL);
    return { platform, name: asset.name, size: metadata.size, sha256, sourceUrl: asset.url };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function runRemoteBuild(context) {
  const { report, plan, buildTargets, fork, keepBranch, scratch, run, curl, token, connections, sleep, clock, warnings, progress, downloadTimeoutMs } = context;
  const forkName = await resolveFork(report.source.url, fork, run, sleep);
  await ensureForkReady(forkName, run, sleep);
  progress(`Building in fork ${forkName}`);
  await enableActions(forkName, run, warnings, sleep);
  const branch = `${PACK_BRANCH_PREFIX}${clock().toString(36)}-${randomUUID().slice(0, 8)}`;
  try {
    const head = await pushWorkflow({ fork: forkName, baseTree: report.source.treeSha, parent: report.source.commitSha, workflow: plan.build.workflow, branch, run });
    const runId = await waitForRun({ ...context, fork: forkName, branch, head });
    await collectBuilds({ fork: forkName, runId, targets: buildTargets, destination: scratch, run, curl, token, connections, sleep, progress, warnings, downloadTimeoutMs });
  } finally {
    if (!keepBranch) {
      try {
        await ghApi(`repos/${forkName}/git/refs/heads/${branch}`, { method: "DELETE", run });
      } catch (error) {
        warnings.push(`Could not delete the temporary branch ${branch} in ${forkName}: ${error.message}`);
      }
    }
  }
}

export async function packRepository(url, {
  fetch,
  token,
  timeoutMs,
  downloadTimeoutMs,
  connections = DEFAULT_DOWNLOAD_CONNECTIONS,
  curl = runCurl,
  source = "auto",
  command,
  artifactDirectories,
  targets,
  fork,
  outputDir,
  dryRun = false,
  keepBranch = false,
  timeoutMinutes = 60,
  progress = () => {},
  run = runProcess,
  sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
  clock = () => Date.now(),
  pollMs = 15_000,
  startupGraceMs = 120_000
} = {}) {
  if (!Number.isInteger(connections) || connections < 1 || connections > 32) throw new Error("connections must be an integer between 1 and 32.");
  // 没有 --token 时复用 GitHub CLI 的登录：分析请求与解析产物的下载地址都用它，令牌只留在进程内存里
  const login = token ?? await ghLoginToken(run);
  const report = await analyzeRepository(url, { fetch, token: login, timeoutMs });
  const plan = createPackPlan(report, { source, command, artifactDirectories, targets });
  const buildTargets = plan.targets.filter((target) => target.origin === "build");
  const releaseTargets = plan.targets.filter((target) => target.origin === "release");
  if (plan.build) {
    plan.build.workflow = formatPackWorkflow(createPackWorkflow({
      targets: buildTargets.map((target) => target.platform),
      build: plan.build,
      source: plan.source,
      startedAt: new Date(clock()).toISOString()
    }));
  }
  if (dryRun) return { plan, warnings: [] };
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes <= 0) throw new Error("timeoutMinutes must be a positive integer.");

  const directory = resolve(outputDir ?? join("dist", report.application.name.replace(/[^\w.-]+/g, "-")));
  // 开始之前先确认所有输出位置都是空的
  const occupied = [
    join(directory, "bundle-manifest.json"),
    join(directory, "SHA256SUMS"),
    ...plan.targets.map((target) => join(directory, target.platform))
  ];
  for (const path of occupied) {
    if (await pathExists(path)) throw new Error(`Refusing to overwrite existing output: ${path}. Choose another --output-dir or remove it first.`);
  }

  const warnings = [];
  const scratch = await mkdtemp(join(tmpdir(), "installermarker-pack-"));
  const created = [];
  try {
    // 源码构建在 GitHub Actions 上异步进行，等待期间同时下载可复用的上游安装包
    const buildTask = buildTargets.length
      ? runRemoteBuild({ report, plan, buildTargets, fork, keepBranch, scratch, run, curl, token: login, connections, sleep, clock, warnings, progress, downloadTimeoutMs, timeoutMinutes, startupGraceMs, pollMs })
      : null;
    buildTask?.catch(() => {});
    const useGh = releaseTargets.length > 0 && await ghInstalled(run);
    const { owner, repository: upstreamRepository } = parseGitHubUrl(report.source.url);
    for (const target of releaseTargets) {
      const platformDirectory = join(directory, target.platform);
      progress(`Downloading upstream ${target.asset.name} for ${target.platform}`);
      if (useGh) {
        try {
          const artifact = await downloadWithGh({ repository: `${owner}/${upstreamRepository}`, tag: plan.release.tag, asset: target.asset, platform: target.platform, directory, run, sleep, downloadTimeoutMs });
          await writeFile(join(platformDirectory, "artifacts.json"), `${JSON.stringify({ schemaVersion: 1, source: plan.source, artifacts: [artifact], skipped: [] }, null, 2)}\n`, { flag: "wx" });
        } catch (error) {
          throw new Error(/timeout|timed out|connection|dial|reset|EOF|unreachable|TLS|proxy/i.test(error.message)
            ? `${error.message} If this network needs a proxy, set HTTPS_PROXY: the GitHub CLI honors it.`
            : error.message);
        }
      } else {
        await materializeRecipe(createRecipe(report), { fetch, outputDir: platformDirectory, targetPlatform: target.platform, downloadTimeoutMs });
      }
      created.push(platformDirectory);
    }
    if (buildTask) await buildTask;
    await mkdir(directory, { recursive: true });
    for (const target of buildTargets) {
      const platformDirectory = join(directory, target.platform);
      await cp(join(scratch, target.platform), platformDirectory, { recursive: true, errorOnExist: true, force: false });
      created.push(platformDirectory);
    }

    const platforms = [];
    const checksums = [];
    for (const target of plan.targets) {
      const verified = await verifyArtifactDirectory(join(directory, target.platform));
      if (verified.artifacts.some((artifact) => artifact.platform !== target.platform)) {
        throw new Error(`The ${target.platform} directory contains an installer for another platform.`);
      }
      const artifacts = verified.artifacts.map(({ name, size, sha256 }) => ({ name, size, sha256 }));
      platforms.push({ platform: target.platform, origin: target.origin, directory: target.platform, manifest: verified.manifest, artifacts });
      checksums.push(...artifacts.map((artifact) => ({ path: `${target.platform}/${artifact.name}`, sha256: artifact.sha256 })));
      checksums.push(...(verified.sbomDocuments ?? []).map((document) => ({ path: `${target.platform}/${document.name}`, sha256: document.sha256 })));
    }
    const bundle = {
      schemaVersion: 1,
      generatedAt: new Date(clock()).toISOString(),
      source: plan.source,
      application: plan.application,
      ...(plan.release ? { release: plan.release } : {}),
      platforms
    };
    const manifestPath = join(directory, "bundle-manifest.json");
    await writeFile(manifestPath, `${JSON.stringify(bundle, null, 2)}\n`, { flag: "wx" });
    created.push(manifestPath);
    const checksumsPath = join(directory, "SHA256SUMS");
    // 校验和按路径逐码位排序，输出不随运行机器的 locale 变化
    const lines = checksums.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)).map((item) => `${item.sha256}  ${item.path}`);
    await writeFile(checksumsPath, `${lines.join("\n")}\n`, { flag: "wx" });
    created.push(checksumsPath);
    return { plan, bundle, directory, warnings };
  } catch (error) {
    // 失败时不留下半成品 bundle
    await Promise.all(created.map((path) => rm(path, { recursive: true, force: true })));
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function formatPackPlan(plan, format = "text") {
  if (format === "json") return JSON.stringify(plan, null, 2);
  const lines = [
    `Pack plan for ${plan.source.repository}@${plan.source.commit}`,
    `Application: ${plan.application.name} ${plan.application.version}${plan.release ? ` (upstream release ${plan.release.tag})` : ""}`
  ];
  for (const target of plan.targets) {
    if (target.origin === "release") {
      lines.push(`  ${target.platform.padEnd(16)} release   ${target.asset.name}`);
      continue;
    }
    const command = target.platform === "macos-universal" ? plan.build.macCommand ?? plan.build.command : plan.build.command;
    lines.push(`  ${target.platform.padEnd(16)} build     ${command}${target.reason ? `  [${target.reason}]` : ""}`);
  }
  if (plan.build) {
    const { packageManager } = plan.build;
    const manager = packageManager ? `; package manager: ${packageManager.tool}${packageManager.version ? ` ${packageManager.version}` : ""}` : "";
    lines.push(`Build strategy: ${plan.build.strategy}${manager}; artifact directories: ${plan.build.artifactDirectories.join(", ")}`);
  }
  return lines.join("\n");
}

export function formatPackResult(result, format = "text") {
  if (format === "json") return JSON.stringify({ directory: result.directory, warnings: result.warnings, bundle: result.bundle }, null, 2);
  const lines = [
    `Packed ${result.bundle.application.name} ${result.bundle.application.version} into ${result.directory}`,
    "Verified installers:"
  ];
  for (const platform of result.bundle.platforms) {
    for (const artifact of platform.artifacts) lines.push(`  ${platform.platform.padEnd(16)} ${platform.origin.padEnd(8)} ${artifact.name}  sha256:${artifact.sha256}`);
  }
  lines.push(`Checksums: ${join(result.directory, "SHA256SUMS")}`);
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}
