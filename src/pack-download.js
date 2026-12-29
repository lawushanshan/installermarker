import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./build.js";
import { hashFile } from "./file-hash.js";
import { ghJson, isTransientNetworkError } from "./gh.js";
import { withRetry } from "./retry.js";

// GitHub Actions 的产物存储对单个连接限速很严（实测每连接几十 KB/s），但多个连接互不影响：
// 按 Range 分块并行下载，拼回 zip 后与 GitHub API 给出的 SHA-256 比对，再解压。
// 用 curl 是因为它读取 HTTPS_PROXY 等代理设置；令牌和带签名的下载地址只经 stdin 传给 curl，
// 不出现在进程参数和任何输出里
export const DEFAULT_DOWNLOAD_CONNECTIONS = 8;
const MIN_CHUNK_BYTES = 1024 * 1024;
// 每个连接分到几块：块太小请求数就多，太大则一个连接卡住时损失也大
const CHUNKS_PER_CONNECTION = 4;
// curl 的退出码：无法解析主机、连接失败、传输中断、操作超时、TLS 握手失败、空回复、发送失败
const TRANSIENT_CURL_EXIT_CODES = new Set([5, 6, 7, 18, 28, 35, 52, 55, 56]);
// curl 超过了 max-filesize：服务器忽略了 Range，返回的是整个对象
const CURL_FILESIZE_EXCEEDED = 63;
// curl 带 --fail 时遇到 HTTP 4xx/5xx
const CURL_HTTP_ERROR = 22;
// GitHub 签发的存储地址实测只有 10 分钟有效期；过期后换一个新地址，但次数要有上限
const MAX_LOCATION_REFRESHES = 8;

// 这台机器或这个产物用不了并行下载（没有 curl、GitHub 没给摘要、存储不支持 Range、没有解压工具）：
// 调用方据此退回 GitHub CLI 的单连接下载
export class UnsupportedDownloadError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsupportedDownloadError";
    this.code = "UNSUPPORTED_DOWNLOAD";
  }
}

export class ArtifactDigestMismatchError extends Error {
  constructor(name) {
    super(`The downloaded ${name} does not match the SHA-256 digest GitHub publishes for it.`);
    this.name = "ArtifactDigestMismatchError";
    this.code = "ARTIFACT_DIGEST_MISMATCH";
  }
}

function quoted(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

// curl 的配置文件格式：每个选项一行，布尔选项只有名字
function curlConfig(options) {
  return `${options.map(([key, value]) => (value === true ? key : `${key} = ${quoted(value)}`)).join("\n")}\n`;
}

// 真正执行 curl：配置从 stdin 读入，所以不出现在进程参数里
export function runCurl(options, { timeoutMs = 20 * 60_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("curl", ["--config", "-"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    // curl 提前退出时再写 stdin 会报 EPIPE，真正的失败由 close 事件报告
    child.stdin.on("error", () => {});
    const timeout = setTimeout(() => {
      child.kill();
      rejectPromise(Object.assign(new Error(`curl exceeded the ${timeoutMs}-ms timeout.`), { transient: true }));
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timeout);
      rejectPromise(new UnsupportedDownloadError("The curl command is required for parallel downloads and was not found."));
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      // 报错里不回显任何地址
      const detail = stderr.trim().split(/\r?\n/).at(-1)?.replace(/https?:\/\/\S+/g, "<url>").trim();
      rejectPromise(Object.assign(new Error(`curl exited with code ${code}${detail ? `: ${detail}` : ""}`), {
        exitCode: code,
        transient: TRANSIENT_CURL_EXIT_CODES.has(code)
      }));
    });
    child.stdin.end(curlConfig(options));
  });
}

function isTransientDownloadError(error) {
  return error.transient === true || isTransientNetworkError(error);
}

// 把文件切成连续的字节区间；规定最小的块，请求数不至于过多
export function chunkPlan(size, connections) {
  const length = Math.max(MIN_CHUNK_BYTES, Math.ceil(size / (connections * CHUNKS_PER_CONNECTION)));
  const chunks = [];
  for (let start = 0; start < size; start += length) {
    chunks.push({ index: chunks.length, start, end: Math.min(start + length, size) - 1 });
  }
  return chunks;
}

async function withScratch(task) {
  const scratch = await mkdtemp(join(tmpdir(), "installermarker-pack-download-"));
  try {
    return await task(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const REQUEST = [["silent", true], ["show-error", true], ["fail", true]];

// 每个请求都用 max-filesize 限制长度：服务器忽略 Range、返回整个对象时 curl 会立即中止（退出码 63），
// 既不会把整个对象用单个连接下载下来，也能据此判断存储不支持分块
function honoringRange(task) {
  return task().catch((error) => {
    if (error.exitCode === CURL_FILESIZE_EXCEEDED) throw new UnsupportedDownloadError("The artifact storage did not honor the range request.");
    throw error;
  });
}

// GitHub 把产物地址重定向到带签名的临时存储地址；不跟随重定向，只取出地址。
// 地址必须是 https；只有 API 本身走明文 http（本机的测试服务器）时才允许 http
async function resolveLocation(apiUrl, token, curl, scratch) {
  const { stdout } = await curl([
    ["url", apiUrl],
    // 令牌只发给 GitHub 自己
    ["header", `Authorization: Bearer ${token}`],
    ["header", "Accept: application/vnd.github+json"],
    ...REQUEST,
    ["output", join(scratch, "location-body")],
    ["write-out", "%{redirect_url}"]
  ]);
  const location = stdout.trim();
  const accepted = new URL(apiUrl).protocol === "https:" ? /^https:\/\/\S+$/ : /^https?:\/\/\S+$/;
  if (!accepted.test(location)) throw new UnsupportedDownloadError("GitHub did not return a download location for the artifact.");
  return location;
}

// 用一个字节的请求确认存储支持 Range，并取得真实大小
async function probeSize(location, curl, scratch) {
  const headers = join(scratch, "probe-headers");
  const body = join(scratch, "probe-body");
  await honoringRange(() => curl([
    ["url", location],
    ["header", "Range: bytes=0-0"],
    ...REQUEST,
    ["max-filesize", 1],
    ["output", body],
    ["dump-header", headers]
  ]));
  // 响应头里可能有多段，以最后一段的状态行为准
  const text = (await readFile(headers, "utf8")).toLowerCase();
  const status = [...text.matchAll(/^http\/\S+\s+(\d{3})/gm)].at(-1)?.[1];
  const total = /content-range:\s*bytes\s+\d+-\d+\/(\d+)/.exec(text)?.[1];
  if (status !== "206" || !total || (await stat(body)).size !== 1) {
    throw new UnsupportedDownloadError("The artifact storage did not honor a range request.");
  }
  return Number(total);
}

function partPath(scratch, chunk) {
  return join(scratch, `part-${String(chunk.index).padStart(6, "0")}`);
}

async function downloadChunk(location, chunk, scratch, curl, timeoutMs) {
  const part = partPath(scratch, chunk);
  const expected = chunk.end - chunk.start + 1;
  await rm(part, { force: true });
  await honoringRange(() => curl([
    ["url", location()],
    ["header", `Range: bytes=${chunk.start}-${chunk.end}`],
    ...REQUEST,
    ["max-filesize", expected],
    ["retry", 2],
    ["retry-delay", 2],
    // 一分钟内速度低于 1 KB/s 就放弃这次连接，交给重试
    ["speed-limit", 1024],
    ["speed-time", 60],
    ["output", part]
  ], { timeoutMs }));
  const size = (await stat(part)).size;
  if (size !== expected) throw new UnsupportedDownloadError(`The artifact storage returned ${size} bytes for a ${expected}-byte range.`);
}

// 多个连接各取下一块。带签名的地址会在下载途中过期（HTTP 错误），这时换一个新地址重试这一块；
// 并发碰到的几块共用同一次刷新
async function downloadChunks({ locate, location, plan, scratch, connections, curl, sleep, timeoutMs }) {
  let current = location;
  let refreshing = null;
  let refreshes = 0;
  const refresh = () => {
    refreshes += 1;
    if (refreshes > MAX_LOCATION_REFRESHES) throw new Error("GitHub kept rejecting the artifact's download location.");
    refreshing ??= locate().then((fresh) => { current = fresh; }).finally(() => { refreshing = null; });
    return refreshing;
  };
  let next = 0;
  const worker = async () => {
    while (next < plan.length) {
      const chunk = plan[next];
      next += 1;
      for (;;) {
        try {
          await withRetry(() => downloadChunk(() => current, chunk, scratch, curl, timeoutMs), { sleep, isTransient: isTransientDownloadError });
          break;
        } catch (error) {
          if (error.exitCode !== CURL_HTTP_ERROR) throw error;
          await refresh();
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(connections, plan.length) }, () => worker()));
}

async function assemble(parts, zip) {
  for (const [index, part] of parts.entries()) {
    await new Promise((resolvePromise, rejectPromise) => {
      const source = createReadStream(part);
      const target = createWriteStream(zip, { flags: index === 0 ? "w" : "a" });
      source.on("error", rejectPromise);
      target.on("error", rejectPromise);
      target.on("finish", resolvePromise);
      source.pipe(target);
    });
  }
}

// 依次尝试系统里可能有的解压工具。unzip 在 Linux 和 macOS 上常见；Windows 10+ 与 macOS 自带的 tar（bsdtar）
// 能读 zip，Linux 上的 GNU tar 不能；最后是 Python 的标准库
const EXTRACTORS = [
  { command: "unzip", args: (zip, directory) => ["-q", zip, "-d", directory] },
  { command: "tar", args: (zip, directory) => ["-xf", zip, "-C", directory] },
  { command: "python3", args: (zip, directory) => ["-I", "-m", "zipfile", "-e", zip, directory] }
];

export async function extractZip(zip, directory, run = runProcess) {
  const failures = [];
  for (const { command, args } of EXTRACTORS) {
    try {
      await run(command, args(zip, directory), { capture: true });
      return command;
    } catch (error) {
      failures.push(`${command}: ${error.message}`);
    }
  }
  throw new UnsupportedDownloadError(`None of ${EXTRACTORS.map((extractor) => extractor.command).join(", ")} could extract the artifact. ${failures.join(" ")}`);
}

// 产物只有一个顶层目录时，与 gh run download 和网页下载一致：把内容直接放到目标目录下
async function flattenSingleRoot(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return;
  const root = join(directory, entries[0].name);
  for (const entry of await readdir(root)) {
    await rename(join(root, entry), join(directory, entry));
  }
  await rm(root, { recursive: true, force: true });
}

// 下载一个构建产物并解压到 directory。签名地址和令牌只在进程内存与 curl 的 stdin 里存在。
// 环境不支持时抛出 UnsupportedDownloadError，内容与 GitHub 的摘要不一致时抛出 ArtifactDigestMismatchError
export async function downloadBuildArtifact({
  repository,
  runId,
  name,
  directory,
  token,
  connections = DEFAULT_DOWNLOAD_CONNECTIONS,
  run = runProcess,
  curl = runCurl,
  sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
  timeoutMs,
  // 测试时指向本机的服务器
  apiOrigin = "https://api.github.com"
}) {
  const { artifacts } = await withRetry(() => ghJson(["api", `repos/${repository}/actions/runs/${runId}/artifacts`], { run }), { sleep });
  const artifact = artifacts?.find((item) => item.name === name);
  if (!artifact) throw new Error(`GitHub lists no artifact named ${name} for run ${runId} in ${repository}.`);
  // GitHub 写作 "sha256:<十六进制>"；别的前缀或别的算法都不认
  const digest = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(artifact.digest ?? "")?.[1].toLowerCase();
  if (!digest) throw new UnsupportedDownloadError("GitHub does not publish a SHA-256 digest for this artifact.");
  if (!token) throw new UnsupportedDownloadError("No GitHub login is available to resolve the artifact's download location.");
  const retry = (task) => withRetry(task, { sleep, isTransient: isTransientDownloadError });

  return withScratch(async (scratch) => {
    // 取不到地址（例如 GitHub 企业版的主机与这里写死的不一致、curl 太旧）是环境问题，退回 GitHub CLI；
    // 网络瞬时错误先重试，重试用尽后照常报错
    const locate = async () => {
      try {
        return await retry(() => resolveLocation(`${apiOrigin}/repos/${repository}/actions/artifacts/${artifact.id}/zip`, token, curl, scratch));
      } catch (error) {
        if (error instanceof UnsupportedDownloadError || error.transient === true) throw error;
        throw new UnsupportedDownloadError(`GitHub did not return a download location for the artifact: ${error.message}`);
      }
    };
    const location = await locate();
    const size = await retry(() => probeSize(location, curl, scratch));
    if (size < 1) throw new UnsupportedDownloadError("GitHub reports an empty artifact.");
    if (artifact.size_in_bytes && artifact.size_in_bytes !== size) {
      throw new Error(`GitHub reports ${artifact.size_in_bytes} bytes for ${name}, but its storage serves ${size} bytes.`);
    }
    const plan = chunkPlan(size, connections);
    await downloadChunks({ locate, location, plan, scratch, connections, curl, sleep, timeoutMs });
    const zip = join(scratch, "artifact.zip");
    await assemble(plan.map((chunk) => partPath(scratch, chunk)), zip);
    if (await hashFile(zip) !== digest) throw new ArtifactDigestMismatchError(name);
    await mkdir(directory, { recursive: true });
    await extractZip(zip, directory, run);
    await flattenSingleRoot(directory);
  });
}
