import { isTransientNetworkError } from "./gh.js";

export const RETRY_ATTEMPTS = 4;
export const RETRY_PAUSE_MS = 2000;

// 只读或幂等的网络操作遇到瞬时错误时重试：构建在远端照常进行，本地一次请求失败不该让整个流程作废
export async function withRetry(task, { sleep, attempts = RETRY_ATTEMPTS, isTransient = isTransientNetworkError } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= attempts - 1 || !isTransient(error)) throw error;
      await sleep(RETRY_PAUSE_MS * (attempt + 1));
    }
  }
}
