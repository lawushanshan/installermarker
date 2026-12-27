import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../src/build.js";
import { fakeCurl } from "../test-support/curl.js";
import { extractorAvailable, makeZip } from "../test-support/zip.js";
import { ArtifactDigestMismatchError, chunkPlan, DEFAULT_DOWNLOAD_CONNECTIONS, downloadBuildArtifact, UnsupportedDownloadError } from "../src/pack-download.js";

const NAME = "installermarker-pack-windows-x64";
const option = (options, key) => options.find(([name]) => name === key)?.[1];
const headers = (options) => options.filter(([name]) => name === "header").map(([, value]) => value);
const sha256 = (payload) => createHash("sha256").update(payload).digest("hex");

// gh 负责列出产物；解压交给系统里真实的工具
function listing(artifact, extractor = runProcess) {
  return async (command, args, init) => {
    if (command !== "gh") return extractor(command, args, init);
    assert.deepEqual(args, ["api", "repos/acme/widget/actions/runs/4242/artifacts"]);
    return { stdout: JSON.stringify({ artifacts: [artifact] }), stderr: "" };
  };
}

async function withDestination(task) {
  const root = await mkdtemp(join(tmpdir(), "installermarker-pack-download-test-"));
  try {
    return await task(join(root, "windows-x64"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const noSleep = async () => {};

test("chunks are contiguous, cover the whole file, and stay above a minimum size", () => {
  assert.deepEqual(chunkPlan(10, 8), [{ index: 0, start: 0, end: 9 }]);
  // 64 MB 分给 8 个连接、每个连接四块：每块约 2 MB，最后一块到文件末尾
  const size = 64 * 1024 * 1024 + 3;
  const large = chunkPlan(size, DEFAULT_DOWNLOAD_CONNECTIONS);
  const length = Math.ceil(size / 32);
  assert.equal(large.length, 32);
  assert.equal(large[0].start, 0);
  assert.equal(large.at(-1).end, size - 1);
  for (const [index, chunk] of large.entries()) {
    if (index) assert.equal(chunk.start, large[index - 1].end + 1);
    assert.ok(chunk.end - chunk.start + 1 <= length);
  }
  // 文件很小时每块至少 1 MB，不会为了凑满连接数发出大量小请求
  assert.equal(chunkPlan(1024 * 1024 + 1, 8).length, 2);
  assert.equal(chunkPlan(1, 8).length, 1);
});

test("an artifact is downloaded in parallel ranges, checked against GitHub's digest, and extracted", async (t) => {
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  const entries = [["build-artifacts.json", Buffer.from('{"schemaVersion":1}\n')], ["widget-setup.exe", randomBytes(4 * 1024 * 1024)]];
  const zip = makeZip(entries);
  const fake = fakeCurl(() => zip);
  await withDestination(async (directory) => {
    await downloadBuildArtifact({
      repository: "acme/widget",
      runId: 4242,
      name: NAME,
      directory,
      token: "ghp_test_token",
      connections: 4,
      run: listing({ id: 7, name: NAME, digest: `sha256:${sha256(zip)}`, size_in_bytes: zip.length }),
      curl: fake.curl,
      sleep: noSleep
    });
    assert.deepEqual((await readdir(directory)).sort(), ["build-artifacts.json", "widget-setup.exe"]);
    assert.ok((await readFile(join(directory, "widget-setup.exe"))).equals(entries[1][1]));
    assert.equal(await readFile(join(directory, "build-artifacts.json"), "utf8"), "{\"schemaVersion\":1}\n");
  });
  // 取地址一次、探测一次，然后按 1 MB 的块并行下载（zip 的头和目录让文件比 4 MB 多几十个字节，所以有第五块）
  const plan = chunkPlan(zip.length, 4);
  assert.equal(plan.length, 5);
  assert.equal(fake.requests.length, 2 + plan.length);
  assert.equal(fake.chunkRequests().length, plan.length);
  assert.ok(fake.peak() > 1, "chunks are requested concurrently");
  // 多个连接各自取下一块，发出的先后不固定，所以不比较顺序
  assert.deepEqual(fake.chunkRequests().map(headers).map((values) => values.find((value) => value.startsWith("Range:"))).sort(), [
    "Range: bytes=0-1048575", "Range: bytes=1048576-2097151", "Range: bytes=2097152-3145727", "Range: bytes=3145728-4194303", `Range: bytes=4194304-${zip.length - 1}`
  ].sort());
  // 令牌只发给 GitHub 自己，带签名的地址和令牌都不出现在请求之外
  const [location, ...rest] = fake.requests;
  assert.match(option(location, "url"), /^https:\/\/api\.github\.com\/repos\/acme\/widget\/actions\/artifacts\/7\/zip$/);
  assert.deepEqual(headers(location), ["Authorization: Bearer ghp_test_token", "Accept: application/vnd.github+json"]);
  assert.equal(rest.some((options) => headers(options).includes("Authorization: Bearer ghp_test_token")), false, "the storage never sees the GitHub token");
});

test("a chunk that breaks off is retried from an empty part file", async (t) => {
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  const zip = makeZip([["widget-setup.exe", randomBytes(1024 * 1024 + 5)]]);
  const fake = fakeCurl(() => zip, { transientFailures: 1 });
  await withDestination(async (directory) => {
    await downloadBuildArtifact({ repository: "acme/widget", runId: 4242, name: NAME, directory, token: "ghp", connections: 2, run: listing({ id: 7, name: NAME, digest: `sha256:${sha256(zip)}` }), curl: fake.curl, sleep: noSleep });
    assert.deepEqual(await readdir(directory), ["widget-setup.exe"]);
  });
  // 两块，其中中断的那一块重新请求了一次
  assert.equal(fake.chunkRequests().length, 3, "the interrupted chunk was requested again");
});

test("an expired download location is replaced and the interrupted chunk is retried", async (t) => {
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  // 5 MB 的产物按 1 MB 一块切（zip 的头和目录让它多出一小块）；第一个地址只允许成功一块，之后的分块请求都得到 403
  const payload = randomBytes(5 * 1024 * 1024);
  const zip = makeZip([["widget.AppImage", payload]]);
  const plan = chunkPlan(zip.length, 2);
  const fake = fakeCurl(() => zip, { expireAfter: 1 });
  await withDestination(async (directory) => {
    await downloadBuildArtifact({ repository: "acme/widget", runId: 4242, name: NAME, directory, token: "ghp", connections: 2, run: listing({ id: 7, name: NAME, digest: `sha256:${sha256(zip)}` }), curl: fake.curl, sleep: noSleep });
    assert.ok((await readFile(join(directory, "widget.AppImage"))).equals(payload));
  });
  // 只有第一块能在初始地址上下载；之后每块都会撞上 403。并发撞上的几块共用同一次刷新，所以换址的次数
  // 在 1 与块数之间，取决于时序，不写死
  assert.ok(fake.locationRequests().length >= 2, "the expired location was replaced");
  assert.ok(fake.locationRequests().length <= 1 + plan.length);
  assert.ok(fake.chunkRequests().length >= plan.length + 1, "interrupted chunks were requested again");
  assert.ok(fake.chunkRequests().length <= 3 * plan.length, "no chunk loops forever");
});

test("the environment signals when the parallel download cannot be used", async () => {
  const zip = makeZip([["widget-setup.exe", Buffer.from("installer")]]);
  const digest = `sha256:${sha256(zip)}`;
  const base = { repository: "acme/widget", runId: 4242, name: NAME, directory: join(tmpdir(), "installermarker-never-written"), curl: fakeCurl(() => zip).curl, sleep: noSleep };

  // GitHub 没给摘要、没有登录、curl 缺失、存储不支持 Range：都退回 GitHub CLI
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, token: "ghp", run: listing({ id: 7, name: NAME, digest: null }) }),
    (error) => error instanceof UnsupportedDownloadError && /SHA-256 digest/.test(error.message)
  );
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, run: listing({ id: 7, name: NAME, digest }) }),
    (error) => error instanceof UnsupportedDownloadError && /No GitHub login/.test(error.message)
  );
  const missingCurl = async () => { throw new UnsupportedDownloadError("The curl command is required for parallel downloads and was not found."); };
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, token: "ghp", curl: missingCurl, run: listing({ id: 7, name: NAME, digest }) }),
    (error) => error instanceof UnsupportedDownloadError && /curl/.test(error.message)
  );
  const ignoringRange = fakeCurl(() => zip, { honorRange: false });
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, token: "ghp", curl: ignoringRange.curl, run: listing({ id: 7, name: NAME, digest }) }),
    (error) => error instanceof UnsupportedDownloadError && /did not honor/.test(error.message)
  );
  assert.equal(ignoringRange.chunkRequests().length, 0, "nothing is downloaded when ranges are ignored");
  // 取地址时的 HTTP 错误（例如 GitHub 企业版的主机与默认的不一致）同样是环境问题
  const rejectedLocation = async (options) => {
    if (option(options, "write-out")) throw Object.assign(new Error("curl exited with code 22: curl: (22) The requested URL returned error: 404"), { exitCode: 22 });
    throw new Error("nothing should be requested after a rejected location");
  };
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, token: "ghp", curl: rejectedLocation, run: listing({ id: 7, name: NAME, digest }) }),
    (error) => error instanceof UnsupportedDownloadError && /download location for the artifact: curl exited with code 22/.test(error.message)
  );
  // 产物不存在，或 GitHub 报告的大小与存储不一致：不是环境问题，照常报错
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, token: "ghp", run: listing({ id: 7, name: "another-artifact", digest }) }),
    /GitHub lists no artifact named installermarker-pack-windows-x64 for run 4242/
  );
  await assert.rejects(
    () => downloadBuildArtifact({ ...base, token: "ghp", run: listing({ id: 7, name: NAME, digest, size_in_bytes: zip.length + 1 }) }),
    /GitHub reports \d+ bytes for installermarker-pack-windows-x64, but its storage serves \d+ bytes/
  );
  await assert.rejects(() => access(base.directory), /ENOENT/);
});

test("bytes that disagree with GitHub's digest are rejected before anything is extracted", async () => {
  const listed = makeZip([["widget-setup.exe", Buffer.from("original")]]);
  const tampered = makeZip([["widget-setup.exe", Buffer.from("tampered!")]]);
  const fake = fakeCurl(() => tampered);
  await withDestination(async (directory) => {
    await assert.rejects(
      () => downloadBuildArtifact({ repository: "acme/widget", runId: 4242, name: NAME, directory, token: "ghp", run: listing({ id: 7, name: NAME, digest: sha256(listed) }), curl: fake.curl, sleep: noSleep }),
      (error) => error instanceof ArtifactDigestMismatchError && /does not match the SHA-256 digest/.test(error.message)
    );
    await assert.rejects(() => readdir(directory), /ENOENT/);
  });
});

test("an artifact with a single top-level directory is flattened like gh run download does", async (t) => {
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  const zip = makeZip([["installermarker-artifacts/build-artifacts.json", Buffer.from("{}")], ["installermarker-artifacts/widget-setup.exe", Buffer.from("installer")]]);
  await withDestination(async (directory) => {
    await downloadBuildArtifact({ repository: "acme/widget", runId: 4242, name: NAME, directory, token: "ghp", run: listing({ id: 7, name: NAME, digest: `sha256:${sha256(zip)}` }), curl: fakeCurl(() => zip).curl, sleep: noSleep });
    assert.deepEqual((await readdir(directory)).sort(), ["build-artifacts.json", "widget-setup.exe"]);
  });
});

// 真实的 curl 对着本机支持 Range 的服务器：验证配置文件的写法、重定向地址的提取和分块请求
test("the real curl downloads in parallel ranges from a server that honors them", async (t) => {
  try {
    await runProcess("curl", ["--version"], { capture: true });
  } catch {
    return t.skip("curl is not installed");
  }
  if (!(await extractorAvailable())) return t.skip("none of unzip, tar, python3 is installed");
  const zip = makeZip([["build-artifacts.json", Buffer.from("{}")], ["widget.AppImage", randomBytes(3 * 1024 * 1024)]]);
  const ranges = [];
  let active = 0;
  let peak = 0;
  const authorizations = [];
  const server = createServer((request, response) => {
    if (request.url === "/repos/acme/widget/actions/artifacts/7/zip") {
      // 令牌换成一个带签名的存储地址
      const authorized = request.headers.authorization === "Bearer ghp_real_curl";
      response.writeHead(authorized ? 302 : 401, authorized ? { Location: `http://127.0.0.1:${server.address().port}/artifact.zip?sig=a%2Fb%3D&sp=r` } : {});
      response.end();
      return;
    }
    authorizations.push(request.headers.authorization ?? null);
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
    if (!range) {
      response.writeHead(200, { "Content-Length": zip.length });
      response.end(zip);
      return;
    }
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), zip.length - 1);
    ranges.push([start, end]);
    active += 1;
    peak = Math.max(peak, active);
    setTimeout(() => { active -= 1; }, 20);
    response.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${zip.length}`, "Content-Length": end - start + 1 });
    response.end(zip.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await withDestination(async (directory) => {
      await downloadBuildArtifact({
        repository: "acme/widget",
        runId: 4242,
        name: NAME,
        directory,
        token: "ghp_real_curl",
        connections: 3,
        apiOrigin: `http://127.0.0.1:${server.address().port}`,
        run: listing({ id: 7, name: NAME, digest: `sha256:${sha256(zip)}`, size_in_bytes: zip.length }),
        sleep: noSleep
      });
      assert.deepEqual((await readdir(directory)).sort(), ["build-artifacts.json", "widget.AppImage"]);
    });
    // 3 MB 按 3 个连接、每个连接四块来切：每块 1 MB，最后一块到文件末尾（含 zip 的目录，所以有第四块），并行请求。
    // ranges 里还有一个只取 1 字节的探测请求
    const sorted = [...ranges].sort((left, right) => left[0] - right[0]);
    assert.deepEqual(sorted, [[0, 0], [0, 1048575], [1048576, 2097151], [2097152, 3145727], [3145728, zip.length - 1]]);
    assert.ok(peak > 1, "chunks were in flight at the same time");
    assert.ok(authorizations.every((value) => value === null), "the storage never receives the GitHub token");
  } finally {
    server.close();
  }
});
