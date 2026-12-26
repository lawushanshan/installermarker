import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./build.js";

// GitHub CLI 的失败输出里最后一行通常是原因，例如 "gh: Not Found (HTTP 404)"
function failureDetail(error) {
  const lines = String(error?.stderr ?? "").trim().split(/\r?\n/).filter(Boolean);
  const lastGhLine = lines.findLast((line) => line.trim().startsWith("gh:"));
  const detail = (lastGhLine ?? lines.at(-1) ?? "").replace(/^gh:\s*/, "").trim();
  return detail ? `${error.message} (${detail})` : error.message;
}

function notFound(error) {
  return /HTTP 404/.test(error?.message ?? "");
}

// gh 的网络类错误：握手超时、连接被重置等。重试即可恢复，不该让一次失败的轮询中断整个流程
export function isTransientNetworkError(error) {
  const text = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
  return /TLS handshake timeout|context deadline exceeded|i\/o timeout|connection (?:reset|refused|closed)|unexpected EOF|dial tcp|no such host|proxyconnect|Failed to connect to|Client\.Timeout|net\/http: request canceled/i.test(text);
}

async function gh(args, { run = runProcess, cwd, timeoutMs } = {}) {
  try {
    return await run("gh", args, { capture: true, cwd, ...(timeoutMs ? { timeoutMs } : {}) });
  } catch (error) {
    if (/Could not start gh/.test(error.message)) {
      throw new Error("The GitHub CLI (gh) is required for this command. Install it from https://cli.github.com and run `gh auth login`.");
    }
    throw new Error(`GitHub CLI request failed (gh ${args.filter((arg) => !/\s/.test(arg)).join(" ")}): ${failureDetail(error)}`);
  }
}

export async function ghText(args, options) {
  const { stdout } = await gh(args, options);
  return stdout;
}

// 运行 gh 并把 stdout 解析为 JSON；认证完全交给 gh，本工具不读取也不保存令牌
export async function ghJson(args, options) {
  const output = (await ghText(args, options)).trim();
  return output ? JSON.parse(output) : null;
}

// 通过 `gh api` 调用 REST API；请求体写入临时文件，避免出现在进程参数里
export async function ghApi(path, { method = "GET", body, paginate = false, ...options } = {}) {
  const args = ["api", "--method", method];
  // 列表接口需要翻页时，gh 会把各页合并成一个 JSON 数组输出
  if (paginate) args.push("--paginate");
  args.push(path);
  let directory;
  if (body !== undefined) {
    directory = await mkdtemp(join(tmpdir(), "installermarker-gh-"));
    const input = join(directory, "body.json");
    await writeFile(input, JSON.stringify(body));
    args.push("--input", input);
  }
  try {
    return await ghJson(args, options);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

// 判断资源是否存在；非 404 的失败照常抛出
export async function ghApiOptional(path, options) {
  try {
    return await ghApi(path, options);
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}
