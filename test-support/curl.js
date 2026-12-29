import { writeFile } from "node:fs/promises";

const option = (options, key) => options.find(([name]) => name === key)?.[1];
const headers = (options) => options.filter(([name]) => name === "header").map(([, value]) => value);

// 假的 curl：按 GitHub 的行为回应三类请求。每次取地址都得到一个新的 https://storage.example/artifacts/<id>?sig=secret-<n>，
// 之后由 served(location) 给出产物的字节，探测和分块请求都从它里面切。
// honorRange 为 false 时模拟忽略 Range 的存储；transientFailures 让最先的几次分块请求以网络超时中断；
// expireAfter 模拟带签名的地址过期：同一个地址成功下载这么多块之后的分块请求一律得到 HTTP 403
export function fakeCurl(served, { honorRange = true, transientFailures = 0, expireAfter = Number.POSITIVE_INFINITY } = {}) {
  const requests = [];
  let locations = 0;
  const delivered = new Map();
  let chunks = 0;
  let active = 0;
  let peak = 0;
  const curl = async (options) => {
    requests.push(options);
    const location = option(options, "url");
    if (option(options, "write-out")) {
      const id = /\/artifacts\/(\d+)\/zip$/.exec(location)?.[1];
      locations += 1;
      return { stdout: `https://storage.example/artifacts/${id}?sig=secret-${locations}\n`, stderr: "" };
    }
    const bytes = served(location);
    if (option(options, "dump-header")) {
      if (!honorRange) throw Object.assign(new Error("curl exited with code 63: curl: (63) Maximum file size limit exceeded!"), { exitCode: 63 });
      await writeFile(option(options, "dump-header"), `HTTP/1.1 200 Connection established\r\n\r\nHTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/${bytes.length}\r\nContent-Length: 1\r\n\r\n`);
      await writeFile(option(options, "output"), bytes.subarray(0, 1));
      return { stdout: "", stderr: "" };
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(headers(options).find((value) => value.startsWith("Range:")));
    active += 1;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if ((delivered.get(location) ?? 0) >= expireAfter) {
        throw Object.assign(new Error("curl exited with code 22: curl: (22) The requested URL returned error: 403"), { exitCode: 22 });
      }
      if (chunks < transientFailures) {
        chunks += 1;
        // 中断的传输会留下截断的文件
        await writeFile(option(options, "output"), "half");
        throw Object.assign(new Error("curl exited with code 28: curl: (28) Operation timed out."), { exitCode: 28, transient: true });
      }
      chunks += 1;
      delivered.set(location, (delivered.get(location) ?? 0) + 1);
      await writeFile(option(options, "output"), bytes.subarray(Number(start), Number(end) + 1));
      return { stdout: "", stderr: "" };
    } finally {
      active -= 1;
    }
  };
  // 探测请求也带 Range 头，不算分块
  const chunkRequests = () => requests.filter((options) => !option(options, "dump-header") && headers(options).some((value) => value.startsWith("Range:")));
  const locationRequests = () => requests.filter((options) => option(options, "write-out"));
  return { curl, requests, chunkRequests, locationRequests, peak: () => peak };
}
