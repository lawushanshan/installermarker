import test from "node:test";
import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactSbom } from "../src/sbom.js";
import { createSmokePlan } from "../src/smoke.js";
import { formatArtifactVerification } from "../src/verify.js";
import { verifyArtifactDirectory } from "../src/verify.js";

const sha256 = (payload) => createHash("sha256").update(payload).digest("hex");

async function createArtifactDirectory(payload) {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-verify-test-"));
  const name = "widget.msi";
  await writeFile(join(directory, name), payload);
  const manifest = {
    schemaVersion: 1,
    source: { repository: "https://github.com/acme/widget", commit: "a".repeat(40), license: "MIT" },
    artifacts: [{ platform: "windows-x64", name, size: payload.length, sha256: createHash("sha256").update(payload).digest("hex"), sourceUrl: "https://github.com/acme/widget/releases/download/v1/widget.msi" }],
    skipped: []
  };
  await writeFile(join(directory, "artifacts.json"), `${JSON.stringify(manifest)}\n`);
  return directory;
}

test("verifies a materialized artifact manifest and its bytes", async () => {
  const directory = await createArtifactDirectory(Buffer.from("verified installer"));
  try {
    const result = await verifyArtifactDirectory(directory);
    assert.equal(result.valid, true);
    assert.equal(result.manifest, "artifacts.json");
    assert.equal(result.source.license, "MIT");
    assert.equal(result.artifacts[0].platform, "windows-x64");
    assert.equal(Object.prototype.propertyIsEnumerable.call(result, "manifestData"), false);
    assert.doesNotMatch(formatArtifactVerification(result, "json"), /manifestData/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a tampered artifact after materialization", async () => {
  const directory = await createArtifactDirectory(Buffer.from("verified installer"));
  try {
    await writeFile(join(directory, "widget.msi"), "tampered installer");
    await assert.rejects(() => verifyArtifactDirectory(directory), /size mismatch|SHA-256 mismatch/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("verifies source-build SBOM documents listed in the manifest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installermarker-verify-test-"));
  const artifactPayload = Buffer.from("built installer");
  const sbomPayload = Buffer.from("{\"bomFormat\":\"CycloneDX\"}");
  try {
    await writeFile(join(directory, "widget.AppImage"), artifactPayload);
    await writeFile(join(directory, "widget.cdx.json"), sbomPayload);
    await writeFile(join(directory, "build-artifacts.json"), `${JSON.stringify({
      schemaVersion: 1,
      source: { repository: "https://github.com/acme/widget", commit: "a".repeat(40) },
      build: { strategy: "go-native", command: "reviewed-native-packager", platform: "linux-x64" },
      provenance: {
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        durationMs: 1000,
        runner: { nodeVersion: "v22.0.0", platform: "linux", arch: "x64" }
      },
      sbom: {
        documents: [{
          name: "widget.cdx.json",
          format: "cyclonedx",
          size: sbomPayload.length,
          sha256: createHash("sha256").update(sbomPayload).digest("hex"),
          sourcePath: "dist/widget.cdx.json"
        }]
      },
      artifacts: [{
        platform: "linux-x64",
        name: "widget.AppImage",
        size: artifactPayload.length,
        sha256: createHash("sha256").update(artifactPayload).digest("hex"),
        sourcePath: "dist/widget.AppImage"
      }]
    })}\n`);
    const result = await verifyArtifactDirectory(directory);
    assert.equal(result.sbomDocuments[0].name, "widget.cdx.json");
    assert.equal(result.sbomDocuments[0].format, "cyclonedx");
    assert.match(formatArtifactVerification(result), /1 SBOM document/);

    await writeFile(join(directory, "widget.cdx.json"), "tampered sbom");
    await assert.rejects(() => verifyArtifactDirectory(directory), /SBOM document size mismatch|SBOM document SHA-256 mismatch/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// 一个 bundle：windows 子目录是物化产物（sourceUrl），linux 子目录是构建产物（sourcePath + SBOM 文档）
async function createBundleDirectory() {
  const root = await mkdtemp(join(tmpdir(), "installermarker-bundle-test-"));
  const source = { repository: "https://github.com/acme/widget", commit: "a".repeat(40), license: "MIT" };
  const installer = Buffer.from("windows installer");
  const appImage = Buffer.from("linux appimage");
  const sbom = Buffer.from('{"bomFormat":"CycloneDX"}');
  await mkdir(join(root, "windows-x64"));
  await mkdir(join(root, "linux-x64"));
  await writeFile(join(root, "windows-x64", "widget-setup.exe"), installer);
  await writeFile(join(root, "windows-x64", "artifacts.json"), `${JSON.stringify({
    schemaVersion: 1,
    source,
    artifacts: [{
      platform: "windows-x64",
      name: "widget-setup.exe",
      size: installer.length,
      sha256: sha256(installer),
      sourceUrl: "https://github.com/acme/widget/releases/download/v1/widget-setup.exe"
    }],
    skipped: []
  }, null, 2)}\n`);
  await writeFile(join(root, "linux-x64", "widget.AppImage"), appImage);
  await writeFile(join(root, "linux-x64", "widget.cdx.json"), sbom);
  await writeFile(join(root, "linux-x64", "build-artifacts.json"), `${JSON.stringify({
    schemaVersion: 1,
    source,
    build: { strategy: "custom", command: "reviewed-packager", platform: "linux-x64" },
    provenance: {
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
      runner: { nodeVersion: "v22.0.0", platform: "linux", arch: "x64" }
    },
    sbom: {
      documents: [{ name: "widget.cdx.json", format: "cyclonedx", size: sbom.length, sha256: sha256(sbom), sourcePath: "dist/widget.cdx.json" }]
    },
    artifacts: [{ platform: "linux-x64", name: "widget.AppImage", size: appImage.length, sha256: sha256(appImage), sourcePath: "dist/widget.AppImage" }]
  }, null, 2)}\n`);
  const bundle = {
    schemaVersion: 1,
    generatedAt: "2026-01-01T00:00:02.000Z",
    source,
    application: { name: "widget", version: "1.0.0" },
    platforms: [
      { platform: "windows-x64", origin: "release", directory: "windows-x64", manifest: "artifacts.json", artifacts: [{ name: "widget-setup.exe", size: installer.length, sha256: sha256(installer) }] },
      { platform: "linux-x64", origin: "build", directory: "linux-x64", manifest: "build-artifacts.json", artifacts: [{ name: "widget.AppImage", size: appImage.length, sha256: sha256(appImage) }] }
    ]
  };
  const writeBundle = () => writeFile(join(root, "bundle-manifest.json"), `${JSON.stringify(bundle, null, 2)}\n`);
  await writeBundle();
  return { root, bundle, writeBundle };
}

test("verifies a multi-platform bundle and keeps per-artifact provenance", async () => {
  const { root } = await createBundleDirectory();
  try {
    const result = await verifyArtifactDirectory(root);
    assert.equal(result.manifest, "bundle-manifest.json");
    assert.deepEqual(result.platforms.map((item) => [item.platform, item.origin]), [["windows-x64", "release"], ["linux-x64", "build"]]);
    assert.equal(result.artifacts.length, 2);
    assert.equal(result.sbomDocuments.length, 1);
    assert.doesNotMatch(formatArtifactVerification(result, "json"), /manifestData/);
    assert.match(formatArtifactVerification(result), /2 artifact\(s\) and 1 SBOM document\(s\) across 2 platform\(s\) \[windows-x64: 1, linux-x64: 1\]/);

    const ajv = new Ajv2020({ strict: true });
    addFormats(ajv);
    const schema = async (name) => ajv.compile(JSON.parse(await readFile(new URL(`../schema/${name}.schema.json`, import.meta.url), "utf8")));
    const options = { generatedAt: "2026-01-01T00:00:03.000Z" };
    assert.equal(result.manifestData.artifacts.length, 2, "recorded provenance is available to read-only projections");
    assert.equal((await schema("sbom"))(createArtifactSbom(result, options)), true);
    assert.equal((await schema("smoke-plan"))(createSmokePlan(result, options)), true);
    const components = createArtifactSbom(result, options).components;
    assert.equal(components[0].provenance.sourceUrl, "https://github.com/acme/widget/releases/download/v1/widget-setup.exe");
    assert.equal(components[1].provenance.sourcePath, "dist/widget.AppImage");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a bundle whose platform directories disagree with the bundle manifest", async () => {
  const { root, bundle, writeBundle } = await createBundleDirectory();
  try {
    bundle.platforms[0].artifacts[0].sha256 = "f".repeat(64);
    await writeBundle();
    await assert.rejects(() => verifyArtifactDirectory(root), /windows-x64 artifacts do not match the bundle manifest/);

    bundle.platforms[0].artifacts[0].sha256 = sha256("windows installer");
    bundle.platforms[1].manifest = "artifacts.json";
    await writeBundle();
    await assert.rejects(() => verifyArtifactDirectory(root), /lists artifacts\.json but its directory contains build-artifacts\.json/);

    bundle.platforms[1].manifest = "build-artifacts.json";
    await writeBundle();
    await writeFile(join(root, "linux-x64", "widget.AppImage"), "tampered appimage");
    await assert.rejects(() => verifyArtifactDirectory(root), /Artifact (size|SHA-256) mismatch for widget\.AppImage/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
