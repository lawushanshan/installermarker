const GITHUB_URL = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/\s]+)\/([^/#\s]+?)(?:\.git)?\/?(?:#.*)?$/i;

export function parseGitHubUrl(url) {
  const match = String(url).trim().match(GITHUB_URL);
  if (!match) throw new Error("Use a GitHub repository URL such as https://github.com/owner/repository.");
  return { owner: match[1], repository: match[2] };
}

function isTimeout(error) {
  let current = error;
  while (current) {
    if (current.name === "TimeoutError" || current.name === "AbortError") return true;
    current = current.cause;
  }
  return false;
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

// undici 的网络错误外层只有 "fetch failed"/"terminated" 之类的话，取 cause 链最里层的说明才有诊断价值
function rootCauseMessage(error) {
  let message = error?.message ?? "unknown network error";
  for (let current = error?.cause; current; current = current.cause) message = current.message;
  return message;
}

function defaultPause(attempt) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, 250 * attempt));
}

export function createGitHubClient(fetchImplementation, token, { timeoutMs = 15_000, retries = 2, pause = defaultPause } = {}) {
  if (typeof fetchImplementation !== "function") throw new Error("A fetch implementation is required.");
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "installermarker"
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  // 将中止/超时形态的错误（含包装在 cause 链中的）统一转换为可操作的提示信息
  function timeoutError(error, path) {
    return isTimeout(error) ? new Error(`GitHub API request timed out for ${path} after ${timeoutMs}ms. Raise INSTALLERMARKER_TIMEOUT_MS on slow networks.`) : error;
  }

  // 瞬时故障（连接被断开、限流、服务端错误）做有限重试；超时、客户端错误和坏 JSON 立即失败
  async function request(path, optional = false) {
    let failure;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await pause(attempt);
      let response;
      try {
        response = await fetchImplementation(`https://api.github.com${path}`, {
          headers,
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (error) {
        if (isTimeout(error)) throw timeoutError(error, path);
        failure = error;
        continue;
      }
      if (optional && response.status === 404) return null;
      let body;
      try {
        // 响应头已到达但 body 读取仍可能因超时中止，因此同样纳入超时包装
        body = await response.text();
      } catch (error) {
        if (isTimeout(error)) throw timeoutError(error, path);
        failure = error;
        continue;
      }
      if (!response.ok) {
        failure = new Error(`GitHub API ${response.status} for ${path}${body ? `: ${body.slice(0, 160)}` : ""}`);
        if (isRetryableStatus(response.status)) continue;
        throw failure;
      }
      try {
        return JSON.parse(body);
      } catch (error) {
        throw new Error(`GitHub returned invalid JSON for ${path}: ${error.message}`);
      }
    }
    throw new Error(`GitHub API request failed for ${path} after ${retries + 1} attempts: ${rootCauseMessage(failure)}. Check the network connection and retry.`);
  }

  return {
    repository: (owner, repository) => request(`/repos/${owner}/${repository}`),
    commit: (owner, repository, ref) => request(`/repos/${owner}/${repository}/commits/${encodeURIComponent(ref)}`),
    tree: (owner, repository, ref) => request(`/repos/${owner}/${repository}/git/trees/${encodeURIComponent(ref)}?recursive=1`),
    content: (owner, repository, path, ref) => request(`/repos/${owner}/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, true),
    latestRelease: (owner, repository) => request(`/repos/${owner}/${repository}/releases/latest`, true)
  };
}

export function decodeContent(content, maxBytes = 256 * 1024) {
  if (!content?.content || content.encoding !== "base64") return "";
  if (content.size > maxBytes) throw new Error(`Manifest exceeds the ${maxBytes}-byte inspection limit.`);
  return Buffer.from(content.content.replace(/\n/g, ""), "base64").toString("utf8");
}
