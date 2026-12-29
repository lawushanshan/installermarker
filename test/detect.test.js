import test from "node:test";
import assert from "node:assert/strict";
import { classifyTargets, detectProject, packageManagerCommand, rankNestedDesktopManifests } from "../src/detect.js";

test("detects Electron from package.json", () => {
  const project = detectProject([{ path: "package.json", content: JSON.stringify({ devDependencies: { electron: "^30.0.0" } }) }]);
  assert.equal(project.kind, "electron");
  assert.equal(project.strategy, "electron");
  assert.deepEqual(project.artifactDirectories, ["dist", "out"]);
});

test("suggests Electron packaging tools when manifests name one", () => {
  const project = detectProject([{
    path: "package.json",
    content: JSON.stringify({ devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" }, scripts: { build: "vite build", compile: "npm run build && electron-builder build" } })
  }]);
  assert.equal(project.kind, "electron");
  assert.equal(project.suggestedPackager, "electron-builder");
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run compile");
});

test("marks build scripts that end with the packager itself so arguments can be appended", () => {
  const detect = (scripts) => detectProject([{ path: "package.json", content: JSON.stringify({ devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" }, scripts }) }]);
  for (const script of ["electron-builder", "electron-builder -m", "vite build && electron-builder", "npx electron-builder --publish never", "tsc && vite build && electron-builder -m"]) {
    const project = detect({ build: script });
    assert.equal(project.suggestedBuildCommand, "npm ci && npm run build", script);
    assert.equal(project.directPackagerScript, true, script);
  }
  for (const script of ["electron-builder && node scripts/post.js", "electron-builder | tee build.log", "vite build"]) {
    const project = detect({ build: script });
    assert.equal(project.suggestedBuildCommand, "npm ci && npm run build", script);
    assert.equal(project.directPackagerScript, undefined, script);
  }
});

test("x86-64 is an x64 spelling, not a 32-bit build", () => {
  const targets = classifyTargets([{ name: "widget_linux_x86-64.deb" }, { name: "widget_linux_i386.deb" }], { kind: "unknown" });
  assert.equal(targets.find((target) => target.id === "linux-x64").selectedAsset.name, "widget_linux_x86-64.deb");
});

test("packager scripts that do not build installers are never chosen as the build command", () => {
  const detect = (manifest) => detectProject([{ path: "package.json", content: JSON.stringify({ devDependencies: { electron: "^30.0.0", ...manifest.devDependencies }, scripts: manifest.scripts }) }]);
  // install-app-deps 是 electron-builder 的子命令，不产出安装包
  let project = detect({ devDependencies: { "electron-builder": "^24.0.0" }, scripts: { postinstall: "electron-builder install-app-deps", build: "electron-builder" } });
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run build");
  assert.equal(project.directPackagerScript, true);

  project = detect({ devDependencies: { "electron-builder": "^24.0.0" }, scripts: { postinstall: "electron-builder install-app-deps", dist: "vite build" } });
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run dist");
  assert.equal(project.directPackagerScript, undefined);

  // 显式要求发布到别处的脚本不能用：构建流程不发布任何东西
  project = detect({ devDependencies: { "electron-builder": "^24.0.0" }, scripts: { release: "electron-builder --publish always", dist: "npm run compile && electron-builder -m" } });
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run dist");
  project = detect({ devDependencies: { "electron-builder": "^24.0.0" }, scripts: { release: "electron-builder --publish=onTagOrDraft", dist: "vite build" } });
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run dist");
  assert.equal(project.directPackagerScript, undefined);
  project = detect({ devDependencies: { "electron-builder": "^24.0.0" }, scripts: { dist: "electron-builder --publish never" } });
  assert.equal(project.directPackagerScript, true);

  // electron-forge 只有 make 产出安装包，package 只是解包
  project = detect({ devDependencies: { "@electron-forge/cli": "^7.0.0" }, scripts: { package: "electron-forge package", make: "electron-forge make" } });
  assert.equal(project.suggestedPackager, "electron-forge");
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run make");
  assert.equal(project.directPackagerScript, true);
});

test("the project's configured electron-builder output directory is searched first", () => {
  const detect = (build) => detectProject([{ path: "package.json", content: JSON.stringify({ devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" }, build }) }]);
  assert.deepEqual(detect({ directories: { output: "release/" } }).artifactDirectories, ["release", "dist", "out"]);
  assert.deepEqual(detect({ directories: { output: "dist" } }).artifactDirectories, ["dist", "out"]);
  // 仓库之外的路径一律忽略
  assert.deepEqual(detect({ directories: { output: "../shared-out" } }).artifactDirectories, ["dist", "out"]);
  assert.deepEqual(detect({ directories: { output: "/tmp/out" } }).artifactDirectories, ["dist", "out"]);
  assert.deepEqual(detect({ appId: "com.example.widget" }).artifactDirectories, ["dist", "out"]);
});

test("detects Python projects as reviewed native-build candidates", () => {
  const project = detectProject([{ path: "pyproject.toml", content: "[project]\nname = 'widget'\n" }]);
  assert.equal(project.kind, "python");
  assert.equal(project.strategy, "python-native");
  assert.deepEqual(project.artifactDirectories, ["dist", "build"]);
  assert.deepEqual(classifyTargets([], project).map((target) => target.status), ["likely", "likely", "likely"]);
});

test("suggests Python packagers when manifests already name one", async (t) => {
  const cases = [
    {
      name: "briefcase in pyproject",
      files: [{ path: "pyproject.toml", content: "[project]\nname = 'widget'\n[tool.briefcase]\nproject_name = 'Widget'\n" }],
      packager: "briefcase",
      command: "python -m pip install briefcase && briefcase package"
    },
    {
      name: "pyinstaller in requirements",
      files: [{ path: "requirements.txt", content: "PyInstaller==6.16.0\n" }],
      packager: "pyinstaller",
      command: "python -m pip install pyinstaller && pyinstaller TODO: confirm executable entrypoint"
    },
    {
      name: "nuitka in setup.py",
      files: [{ path: "setup.py", content: "install_requires=['Nuitka']\n" }],
      packager: "nuitka",
      command: "python -m pip install nuitka && python -m nuitka --standalone TODO: confirm executable entrypoint"
    },
    {
      name: "cx_Freeze in pyproject",
      files: [{ path: "pyproject.toml", content: "[project]\nname = 'widget'\ndependencies = ['Cx_Freeze']\n" }],
      packager: "cx_Freeze",
      command: "python -m pip install cx_Freeze && python setup.py build"
    }
  ];

  for (const { name, files, packager, command } of cases) {
    await t.test(name, () => {
      const project = detectProject(files);
      assert.equal(project.kind, "python");
      assert.equal(project.suggestedPackager, packager);
      assert.equal(project.suggestedBuildCommand, command);
    });
  }
});

test("does not treat a Briefcase dependency as an application configuration", () => {
  const project = detectProject([{ path: "pyproject.toml", content: "[project]\nname = 'briefcase-template'\ndependencies = ['briefcase']\n" }]);
  assert.equal(project.kind, "python");
  assert.equal(project.suggestedPackager, undefined);
  assert.equal(project.suggestedBuildCommand, undefined);
});

test("suggests Tauri packaging tools when manifests name the CLI", () => {
  const project = detectProject([
    { path: "package.json", content: JSON.stringify({ devDependencies: { "@tauri-apps/cli": "^2.0.0" }, scripts: { build: "vite build" } }) },
    { path: "src-tauri/tauri.conf.json", content: "{}" }
  ]);
  assert.equal(project.kind, "tauri");
  assert.equal(project.suggestedPackager, "tauri-cli");
  assert.equal(project.suggestedBuildCommand, "npm ci && npm run tauri -- build");
});

test("release assets override inferred target support", () => {
  const targets = classifyTargets([{ name: "widget-1.0.0-win-x64.msi" }, { name: "widget-1.0.0-macos.dmg" }, { name: "widget-1.0.0.AppImage" }], { kind: "unknown" });
  assert.deepEqual(targets.map((target) => target.status), ["available", "available", "available"]);
  assert.deepEqual(targets.map((target) => target.artifact), ["installer", "installer", "installer"]);
});

test("an archive is available but still needs installer wrapping", () => {
  const [target] = classifyTargets([{ name: "widget-macos-arm64.zip" }], { kind: "unknown" }).filter((item) => item.id === "macos-universal");
  assert.equal(target.status, "available");
  assert.equal(target.artifact, "release-asset");
});

test("x64 targets never select 386 or arm64 assets", () => {
  const assets = [
    { name: "widget_windows_386.msi" },
    { name: "widget_windows_arm64.msi" },
    { name: "widget_windows_amd64.msi" },
    { name: "widget_linux_386.deb" },
    { name: "widget_linux_arm64.deb" },
    { name: "widget_linux_amd64.deb" }
  ];
  const targets = classifyTargets(assets, { kind: "unknown" });
  assert.equal(targets.find((target) => target.id === "windows-x64").selectedAsset.name, "widget_windows_amd64.msi");
  assert.equal(targets.find((target) => target.id === "linux-x64").selectedAsset.name, "widget_linux_amd64.deb");
});

test("universal macOS assets are preferred over architecture-specific assets", () => {
  const targets = classifyTargets([
    { name: "widget_macOS_arm64.pkg" },
    { name: "widget_macOS_x86_64.pkg" },
    { name: "widget_macOS_universal.pkg" }
  ], { kind: "unknown" });
  assert.equal(targets.find((target) => target.id === "macos-universal").selectedAsset.name, "widget_macOS_universal.pkg");
});

test("unknown projects require manual target review", () => {
  const targets = classifyTargets([], { kind: "unknown" });
  assert.deepEqual(targets.map((target) => target.status), ["needs_review", "needs_review", "needs_review"]);
});

test("treats Windows setup executables as reusable installers and ranks installers above portable builds", () => {
  const targets = classifyTargets([{ name: "JoplinPortable.exe" }, { name: "Joplin-Setup-3.7.27.exe" }], { kind: "unknown" });
  const windows = targets.find((target) => target.id === "windows-x64");
  assert.equal(windows.artifact, "installer");
  assert.equal(windows.selectedAsset.name, "Joplin-Setup-3.7.27.exe");
});

test("prefers an unlabelled macOS installer over an arm64-only build", () => {
  const targets = classifyTargets([{ name: "app-3.7.27-arm64.dmg" }, { name: "app-3.7.27.dmg" }], { kind: "unknown" });
  assert.equal(targets.find((target) => target.id === "macos-universal").selectedAsset.name, "app-3.7.27.dmg");
});

test("detects an Electron app declared in a monorepo package", () => {
  const project = detectProject([
    { path: "package.json", content: JSON.stringify({ name: "root", workspaces: ["apps/*"], dependencies: { turbo: "^2" } }) },
    { path: "apps/client/package.json", content: JSON.stringify({ devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" }, scripts: { build: "vite build", dist: "electron-builder build" } }) }
  ]);
  assert.equal(project.kind, "electron");
  assert.equal(project.directory, "apps/client");
  assert.equal(project.evidence, "apps/client/package.json declares Electron tooling");
  assert.deepEqual(project.artifactDirectories, ["apps/client/dist", "apps/client/out"]);
  assert.equal(project.suggestedBuildCommand, "npm ci && cd apps/client && npm run dist");
});

test("detects a Tauri app inside a monorepo package", () => {
  const project = detectProject([
    { path: "package.json", content: JSON.stringify({ name: "root", workspaces: ["apps/*"] }) },
    { path: "apps/desktop/package.json", content: JSON.stringify({ devDependencies: { "@tauri-apps/cli": "^2.0.0" } }) },
    { path: "apps/desktop/src-tauri/tauri.conf.json", content: "{}" }
  ]);
  assert.equal(project.kind, "tauri");
  assert.equal(project.directory, "apps/desktop");
  assert.deepEqual(project.artifactDirectories, ["apps/desktop/src-tauri/target/release/bundle"]);
  assert.equal(project.suggestedPackager, "tauri-cli");
  assert.equal(project.suggestedBuildCommand, "npm ci && cd apps/desktop && npm run tauri -- build");
});

test("keeps the root result when nested desktop apps compete or declare no desktop toolchain", () => {
  const root = { path: "package.json", content: JSON.stringify({ workspaces: ["apps/*"] }) };
  const electron = (name) => ({ path: `apps/${name}/package.json`, content: JSON.stringify({ devDependencies: { electron: "^30.0.0" } }) });
  assert.equal(detectProject([root, electron("desktop"), electron("shell")]).kind, "node");
  assert.equal(detectProject([root, { path: "apps/client/package.json", content: JSON.stringify({ dependencies: { react: "^18" } }) }]).kind, "node");
});

test("finds the nested desktop app when the repository root only describes a backend or a container", () => {
  const electron = { path: "app/package.json", content: JSON.stringify({ devDependencies: { electron: "^30.0.0", "electron-builder": "^24.0.0" }, scripts: { dist: "electron-builder build" } }) };
  const tauri = (directory) => [
    { path: `${directory}/package.json`, content: JSON.stringify({ devDependencies: { "@tauri-apps/cli": "^2.0.0" }, packageManager: "pnpm@12.31.0" }) },
    { path: `${directory}/src-tauri/tauri.conf.json`, content: "{}" }
  ];
  // SiYuan：根目录只有 Dockerfile，Electron 界面和它的依赖都在 app/ 里。
  // 仓库根目录没有 package.json 时依赖只能在子包里安装，所以先 cd 再安装
  const siyuan = detectProject(
    [{ path: "Dockerfile", content: "FROM node:22\n" }, electron],
    { repositoryPaths: ["Dockerfile", "app/package.json", "app/pnpm-lock.yaml", "kernel/go.mod"] }
  );
  assert.equal(siyuan.kind, "electron");
  assert.equal(siyuan.directory, "app");
  assert.equal(siyuan.installDirectory, "app");
  // 安装目录里的锁文件随结果带出，打包时据此决定包管理器和是否冻结依赖
  assert.deepEqual(siyuan.installFiles, ["app/pnpm-lock.yaml"]);
  assert.equal(siyuan.suggestedBuildCommand, "cd app && npm ci && npm run dist");
  const nested = detectProject([{ path: "go.mod", content: "" }, electron]);
  assert.equal(nested.suggestedBuildCommand, "cd app && npm ci && npm run dist");
  // 根目录有 package.json（workspace 根）时在根目录安装，再进入子包
  const workspace = detectProject([{ path: "package.json", content: JSON.stringify({ workspaces: ["apps/*"] }) }, { ...electron, path: "apps/client/package.json" }]);
  assert.equal(workspace.installDirectory, undefined);
  assert.equal(workspace.suggestedBuildCommand, "npm ci && cd apps/client && npm run dist");
  assert.equal(detectProject([{ path: "Dockerfile", content: "" }, ...tauri("apps/desktop")]).suggestedBuildCommand, "cd apps/desktop && npm ci && npm run tauri -- build");
  // 声明了包管理器版本的项目把它带在检测结果里
  assert.deepEqual(detectProject([{ path: "Dockerfile", content: "" }, ...tauri("apps/desktop")]).packageManager, { name: "pnpm", version: "12.31.0" });
  // 子包里有多个桌面应用时无法替用户决定，仍然报告根项目
  assert.equal(detectProject([{ path: "Dockerfile", content: "" }, electron, ...tauri("apps/desktop")]).kind, "container");
  assert.equal(detectProject([{ path: "go.mod", content: "" }, { path: "go.sum", content: "" }]).kind, "go");
});

test("package manager commands follow the lockfile, the packageManager field, and how each tool passes arguments", () => {
  const behaviour = (lockfiles, declared = null, options) => {
    const { tool, version, install, run, exec, separator } = packageManagerCommand(lockfiles, declared, options);
    return [tool, version ?? "none", install, `${run} build${separator}--publish never`, `${exec} electron-builder`].join(" | ");
  };
  // npm 与 Yarn 1 会吞掉脚本名后的第一个 --，pnpm、Yarn 2+、bun 则把它原样传给脚本
  assert.equal(behaviour(["package-lock.json"]), "npm | none | npm ci | npm run build -- --publish never | npx electron-builder");
  assert.equal(behaviour(["yarn.lock"]), "yarn | none | yarn install --frozen-lockfile | yarn build -- --publish never | npx electron-builder");
  assert.equal(behaviour(["yarn.lock"], { name: "yarn", version: "1.22.22" }), "yarn | 1.22.22 | yarn install --frozen-lockfile | yarn build -- --publish never | npx electron-builder");
  assert.equal(behaviour(["yarn.lock"], { name: "yarn", version: "4.17.0" }), "yarn | 4.17.0 | yarn install --frozen-lockfile | yarn build --publish never | yarn exec electron-builder");
  assert.equal(behaviour(["yarn.lock"], null, { berryConfig: true }), "yarn | none | yarn install --frozen-lockfile | yarn build --publish never | yarn exec electron-builder");
  assert.equal(behaviour(["pnpm-lock.yaml"], { name: "pnpm", version: "10.33.4" }), "pnpm | 10.33.4 | pnpm install --frozen-lockfile | pnpm run build --publish never | npx electron-builder");
  assert.equal(behaviour(["bun.lockb"]), "bun | none | bun install --frozen-lockfile | bun run build --publish never | npx electron-builder");
  // 迁移之后常残留旧的 package-lock.json：pnpm / yarn / bun 的锁文件优先，npm 排在最后
  assert.equal(behaviour(["pnpm-lock.yaml", "package-lock.json"]).startsWith("pnpm |"), true);
  // packageManager 是显式声明（corepack 也按它执行），优先于可能是残留的锁文件；没有对应锁文件时不冻结依赖
  assert.equal(behaviour(["yarn.lock"], { name: "pnpm", version: "10.33.4" }), "pnpm | 10.33.4 | pnpm install | pnpm run build --publish never | npx electron-builder");
  assert.equal(behaviour(["package-lock.json"], { name: "PNPM", version: "9.1.0" }), "pnpm | 9.1.0 | pnpm install | pnpm run build --publish never | npx electron-builder");
  assert.equal(behaviour([], { name: "npm", version: "10.9.2" }), "npm | 10.9.2 | npm install | npm run build -- --publish never | npx electron-builder");
  assert.equal(behaviour([]), "npm | none | npm install | npm run build -- --publish never | npx electron-builder");
});

test("nested manifest lookup skips vendored and deep paths and ranks likely desktop packages first", () => {
  const paths = [
    "apps/client/package.json",
    "node_modules/left-pad/package.json",
    "packages/ui/src/deep/package.json",
    "apps/desktop/src-tauri/tauri.conf.json",
    "libs/tools/package.json"
  ];
  assert.deepEqual(rankNestedDesktopManifests(paths), [
    "apps/desktop/src-tauri/tauri.conf.json",
    "apps/client/package.json",
    "libs/tools/package.json"
  ]);
});
