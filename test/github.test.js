import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubClient, decodeContent } from "../src/github.js";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

test("rejects oversized manifests before decoding", () => {
  assert.throws(() => decodeContent({ encoding: "base64", size: 300_000, content: "eA==" }), /inspection limit/);
});

test("wraps timeouts raised while reading an error response body", async () => {
  // 模拟真实慢网络下的 504：响应头先到达，body 读取因超时中止
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  const fetchImplementation = async () => ({
    ok: false,
    status: 504,
    text: () => Promise.reject(timeout)
  });
  const client = createGitHubClient(fetchImplementation, null);
  await assert.rejects(() => client.repository("acme", "widget"), /timed out for \/repos\/acme\/widget after 15000ms/);
});

test("wraps timeouts raised while reading a success response body", async () => {
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  let calls = 0;
  const fetchImplementation = async () => {
    calls += 1;
    return { ok: true, status: 200, text: () => Promise.reject(timeout) };
  };
  const client = createGitHubClient(fetchImplementation, null, { pause: async () => {} });
  await assert.rejects(() => client.repository("acme", "widget"), /timed out for \/repos\/acme\/widget/);
  assert.equal(calls, 1);
});

test("keeps non-timeout body failures unwrapped", async () => {
  const fetchImplementation = async () => ({
    ok: true,
    status: 200,
    text: () => Promise.resolve("not json")
  });
  const client = createGitHubClient(fetchImplementation, null, { pause: async () => {} });
  await assert.rejects(() => client.repository("acme", "widget"), /Unexpected token/);
});

test("retries a response body terminated mid-transfer", async () => {
  let calls = 0;
  const client = createGitHubClient(async () => {
    calls += 1;
    if (calls === 1) return { ok: true, status: 200, text: () => Promise.reject(new TypeError("terminated", { cause: new Error("other side closed") })) };
    return jsonResponse({ ok: true });
  }, null, { pause: async () => {} });
  assert.deepEqual(await client.repository("acme", "widget"), { ok: true });
  assert.equal(calls, 2);
});

test("reports the underlying cause after transient failures exhaust the retries", async () => {
  let calls = 0;
  const client = createGitHubClient(async () => {
    calls += 1;
    throw new TypeError("fetch failed", { cause: new Error("connection reset") });
  }, null, { retries: 2, pause: async () => {} });
  await assert.rejects(() => client.repository("acme", "widget"), /\/repos\/acme\/widget after 3 attempts: connection reset/);
  assert.equal(calls, 3);
});

test("retries transient server errors but fails client errors immediately", async () => {
  let calls = 0;
  const flaky = createGitHubClient(async () => {
    calls += 1;
    return calls === 1 ? jsonResponse({ message: "maintenance" }, 503) : jsonResponse({ ok: true });
  }, null, { pause: async () => {} });
  assert.deepEqual(await flaky.repository("acme", "widget"), { ok: true });
  assert.equal(calls, 2);

  let notFoundCalls = 0;
  const missing = createGitHubClient(async () => {
    notFoundCalls += 1;
    return jsonResponse({ message: "Not Found" }, 404);
  }, null, { pause: async () => {} });
  await assert.rejects(() => missing.repository("acme", "widget"), /GitHub API 404 for \/repos\/acme\/widget: \{"message":"Not Found"\}/);
  assert.equal(notFoundCalls, 1);
});
