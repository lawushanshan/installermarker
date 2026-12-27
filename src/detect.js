const TARGETS = [
  { id: "windows-x64", label: "Windows x64", patterns: [/\.msi$/i, /\.exe$/i, /windows|win32|win64|win-/i], installer: /\.(msi|exe)$/i },
  { id: "macos-universal", label: "macOS", patterns: [/\.dmg$/i, /\.pkg$/i, /macos|darwin|osx/i], installer: /\.(dmg|pkg)$/i },
  { id: "linux-x64", label: "Linux x64", patterns: [/\.appimage$/i, /\.deb$/i, /\.rpm$/i, /linux/i], installer: /\.(appimage|deb|rpm)$/i }
];
const DESKTOP_DIRECTORY = /(?:^|[._-])(?:apps?|desktop|client|electron|tauri|gui|shell|renderer)(?:$|[._-])/i;

const LOCKFILE_NAMES = {
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
  npm: ["package-lock.json", "npm-shrinkwrap.json"]
};
const FROZEN_INSTALLS = {
  npm: "npm ci",
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --frozen-lockfile",
  bun: "bun install --frozen-lockfile"
};

// package.json 的 packageManager 字段（corepack 约定），例如 "pnpm@9.12.3+sha512.…"
export function declaredPackageManager(manifest) {
  const match = /^([a-z]+)@(\d[\w.]*)/i.exec(typeof manifest?.packageManager === "string" ? manifest.packageManager.trim() : "");
  return match && Object.hasOwn(FROZEN_INSTALLS, match[1].toLowerCase()) ? { name: match[1].toLowerCase(), version: match[2] } : null;
}

// 按锁文件和 packageManager 字段决定安装与运行命令。npm ci 要求 package-lock.json，对 pnpm / yarn / bun
// 项目会直接失败；迁移之后常残留旧的 package-lock.json，所以没有声明时 npm 排在最后。没有锁文件时无法冻结依赖
export function packageManagerCommand(lockfilePaths, declared = null, { berryConfig = false } = {}) {
  // 调用方给出的是安装目录下的路径，这里只比较文件名
  const present = new Set(lockfilePaths.map((path) => path.slice(path.lastIndexOf("/") + 1)));
  const declaredName = declared?.name?.toLowerCase() ?? null;
  // packageManager 是显式声明，corepack 也会按它拒绝运行别的管理器，所以优先于可能是迁移后残留的锁文件
  const tool = declaredName
    ?? ["pnpm", "yarn", "bun"].find((name) => LOCKFILE_NAMES[name].some((lockfile) => present.has(lockfile)))
    ?? "npm";
  const locked = LOCKFILE_NAMES[tool].some((name) => present.has(name));
  // Yarn 2+（Berry）：版本以 packageManager 为准，没声明时看 .yarnrc.yml 是否存在
  const berry = tool === "yarn" && (declaredName === "yarn" ? Number.parseInt(declared.version, 10) >= 2 : berryConfig);
  return {
    tool,
    version: declaredName === tool ? declared.version : null,
    locked,
    berry,
    install: locked ? FROZEN_INSTALLS[tool] : `${tool} install`,
    // Yarn 的任何版本都支持 yarn <script>，不必写 run
    run: tool === "yarn" ? "yarn" : `${tool} run`,
    // Yarn 2+ 的 PnP 模式没有 node_modules/.bin，npx 找不到依赖里的可执行文件
    exec: berry ? "yarn exec" : "npx",
    // 给脚本追加参数时的分隔：npm 与 Yarn 1 会吞掉脚本名后的第一个 --，pnpm、Yarn 2+、bun 则把它原样传给脚本，
    // 而 electron-builder 这类工具遇到 -- 就停止解析选项。bun 未实测，不加分隔符在两种行为下都正确
    separator: tool === "npm" || (tool === "yarn" && !berry) ? " -- " : " "
  };
}

function isCompatibleArchitecture(name, targetId) {
  if (!targetId.endsWith("-x64")) return true;
  if (/(?:x86[-_]64|x64|amd64)/i.test(name)) return true;
  if (/(?:arm64|aarch64|armv\d*)/i.test(name)) return false;
  return !/(?:^|[._-])(?:386|i[3-6]86|x86(?![-_]64))(?:[._-]|$)/i.test(name);
}

function architectureScore(name, targetId) {
  if (targetId === "macos-universal" && /universal/i.test(name)) return 60;
  if (/(?:x86_64|x64|amd64)/i.test(name)) return 50;
  if (/(?:arm64|aarch64)/i.test(name)) return 30;
  // 不带架构标记的桌面安装包按惯例是 x64，任何 Mac 都能运行，所以排在仅 arm64 的构建之前
  return targetId === "macos-universal" ? 40 : 10;
}

// Windows 的 .exe 常见 setup 与 portable 两种：安装器优先，便携版靠后
function packagingScore(name) {
  if (/portable/i.test(name)) return -20;
  return /(?:^|[._-])(?:setup|install(?:er)?)(?:[._-]|$)/i.test(name) ? 20 : 0;
}

function within(directory, path) {
  return directory ? `${directory}/${path}` : path;
}

function changeDirectory(directory) {
  return directory ? `cd ${directory} && ` : "";
}

// 脚本最后一条命令是否是打包器的“构建”调用，是的话才能作为构建脚本、也才能安全地在末尾追加参数（例如 --universal）。
// electron-builder 不带子命令时默认就是 build，但 install-app-deps 之类的子命令不产出安装包；electron-forge 必须是 make。
// 显式要求发布到别处的脚本（--publish always 等）不能用：构建流程不发布任何东西，也没法可靠地覆盖它
const EXTERNAL_PUBLISH = /(?:^|\s)--?(?:publish|p)[ =](?!never\b)\S+/i;

export function isPackagerBuild(command, packager) {
  if (typeof command !== "string") return false;
  const last = command.split(/&&|\|\||[;|]/).map((part) => part.trim()).filter(Boolean).at(-1)?.replace(/^(?:npx|npm exec)\s+/, "");
  const [name, ...args] = last?.split(/\s+/) ?? [];
  if (packager === "electron-builder") {
    return name === "electron-builder"
      && (args.length === 0 || args[0] === "build" || args[0].startsWith("-"))
      && !EXTERNAL_PUBLISH.test(args.join(" "));
  }
  return packager === "electron-forge" && name === "electron-forge" && args[0] === "make";
}

// 项目自己配置的 electron-builder 输出目录；只接受仓库内的相对路径
function configuredOutput(manifest, directory) {
  const output = manifest.build?.directories?.output;
  if (typeof output !== "string") return null;
  const path = output.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!path || /^(?:\/|~\/)/.test(path) || path.split("/").some((segment) => segment === "..")) return null;
  return within(directory, path);
}

// 安装依赖和运行脚本可能不在同一个目录：workspace 在仓库根目录安装、再进入子包运行脚本；
// 仓库根目录没有 package.json 时（后端仓库里带一个独立的前端应用），依赖只能在子包里安装
function installAndRun(installDirectory, directory) {
  const run = changeDirectory(directory && directory !== installDirectory ? directory : "");
  return `${changeDirectory(installDirectory)}npm ci && ${run}npm run`;
}

function suggestedNpmBuildCommand(manifest, suggestedPackager, { directory = "", installDirectory = "" } = {}) {
  const scripts = manifest.scripts ?? {};
  const packagerScript = suggestedPackager
    ? Object.entries(scripts).find(([, command]) => isPackagerBuild(command, suggestedPackager))?.[0] ?? null
    : null;
  const script = packagerScript ?? ["dist", "make", "package", "build"].find((name) => scripts[name]);
  return { command: script ? `${installAndRun(installDirectory, directory)} ${script}` : null, directPackagerScript: Boolean(packagerScript) };
}

// 安装目录里决定包管理器的文件：锁文件，加上说明用的是 Yarn 2+ 的 .yarnrc.yml。
// 仓库树不一定拿得到（本地检查时自己读目录），拿不到时返回 undefined
function installFilesIn(repositoryPaths, directory) {
  if (!repositoryPaths) return undefined;
  const prefix = directory ? `${directory}/` : "";
  const names = new Set([...Object.values(LOCKFILE_NAMES).flat(), ".yarnrc.yml"]);
  return repositoryPaths.filter((path) => path.startsWith(prefix) && names.has(path.slice(prefix.length)));
}

function packageJsonDetails(content, { directory = "", installDirectory = "", installFiles } = {}) {
  let manifest;
  try {
    manifest = JSON.parse(content);
  } catch {
    return { kind: "node", strategy: "node", evidence: "package.json found but could not be parsed" };
  }
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const names = Object.keys(dependencies);
  const suggestedPackager = names.includes("electron-builder")
    ? "electron-builder"
    : names.includes("@electron-forge/cli")
      ? "electron-forge"
      : null;
  if (names.includes("electron") || names.includes("electron-builder") || names.includes("@electron-forge/cli")) {
    const build = suggestedNpmBuildCommand(manifest, suggestedPackager, { directory, installDirectory });
    const packageManager = declaredPackageManager(manifest);
    return {
      kind: "electron",
      strategy: "electron",
      evidence: directory ? `${directory}/package.json declares Electron tooling` : "package.json declares Electron tooling",
      ...(directory ? { directory } : {}),
      ...(installDirectory ? { installDirectory } : {}),
      ...(installFiles ? { installFiles } : {}),
      // 项目自己配置的输出目录优先，其后是 electron-builder 与 electron-forge 的默认目录
      artifactDirectories: [...new Set([configuredOutput(manifest, directory), "dist", "out"].filter(Boolean).map((path) => within(directory, path)))],
      ...(suggestedPackager ? { suggestedPackager } : {}),
      suggestedBuildCommand: build.command,
      ...(build.directPackagerScript ? { directPackagerScript: true } : {}),
      ...(packageManager ? { packageManager } : {})
    };
  }
  return { kind: "node", strategy: "node", evidence: "package.json found" };
}

function tauriPackagerHint(content) {
  try {
    const manifest = JSON.parse(content);
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    const names = Object.keys(dependencies);
    return names.includes("@tauri-apps/cli") ? "tauri-cli" : null;
  } catch {
    return null;
  }
}

function tauriDetails(packageRoot, packageJsonContent, configPath, { installDirectory = "", installFiles } = {}) {
  const suggestedPackager = tauriPackagerHint(packageJsonContent ?? "");
  let packageManager;
  try {
    packageManager = packageJsonContent ? declaredPackageManager(JSON.parse(packageJsonContent)) : null;
  } catch {
    packageManager = null;
  }
  return {
    kind: "tauri",
    strategy: "tauri",
    evidence: `${configPath} found`,
    ...(packageRoot ? { directory: packageRoot } : {}),
    ...(installDirectory ? { installDirectory } : {}),
    ...(installFiles ? { installFiles } : {}),
    artifactDirectories: [within(packageRoot, "src-tauri/target/release/bundle")],
    ...(suggestedPackager ? { suggestedPackager } : {}),
    suggestedBuildCommand: `${installAndRun(installDirectory, packageRoot)} tauri -- build`,
    ...(packageManager ? { packageManager } : {})
  };
}

const PYTHON_PACKAGER_HINTS = [
  {
    pattern: /^\s*\[tool\.briefcase(?:\.|\])/m,
    packager: "briefcase",
    command: "python -m pip install briefcase && briefcase package"
  },
  {
    pattern: /\bpyinstaller\b/,
    packager: "pyinstaller",
    command: "python -m pip install pyinstaller && pyinstaller TODO: confirm executable entrypoint"
  },
  {
    pattern: /\bnuitka\b/,
    packager: "nuitka",
    command: "python -m pip install nuitka && python -m nuitka --standalone TODO: confirm executable entrypoint"
  },
  {
    pattern: /\bcx[_-]?freeze\b/,
    packager: "cx_Freeze",
    command: "python -m pip install cx_Freeze && python setup.py build"
  }
];

function pythonDetails(contents) {
  const text = contents.join("\n").toLowerCase();
  const base = {
    kind: "python",
    strategy: "python-native",
    evidence: "Python project manifest found",
    artifactDirectories: ["dist", "build"]
  };
  const hint = PYTHON_PACKAGER_HINTS.find(({ pattern }) => pattern.test(text));
  if (hint) {
    return {
      ...base,
      suggestedPackager: hint.packager,
      suggestedBuildCommand: hint.command
    };
  }
  return base;
}

export function isIgnoredProjectDirectory(name) {
  return name === "node_modules" || name === "vendor" || name.startsWith(".");
}

// 判断仓库树或本地目录里的路径是否是值得额外读取的嵌套桌面应用清单（monorepo 的子包）
export function isNestedDesktopManifestPath(path) {
  const segments = path.split("/");
  if (segments.length < 2 || segments.length > 4 || segments.slice(0, -1).some(isIgnoredProjectDirectory)) return false;
  const name = segments.at(-1);
  if (name === "package.json") return true;
  return (name === "tauri.conf.json" || name === "tauri.conf.json5") && segments.at(-2) === "src-tauri";
}

// 嵌套清单的读取顺序：Tauri 配置和名字像桌面应用的目录优先，让有限的额外 API 请求先落在最可能的候选上
export function rankNestedDesktopManifests(paths) {
  const rank = (path) => {
    const segments = path.split("/");
    const priority = (segments.at(-1).startsWith("tauri.conf.json") ? 0 : 1)
      + (segments.slice(0, -1).some((segment) => DESKTOP_DIRECTORY.test(segment)) ? 0 : 1);
    return [priority, segments.length, path];
  };
  return [...new Set(paths.filter(isNestedDesktopManifestPath))].sort((left, right) => {
    const [leftPriority, leftDepth] = rank(left);
    const [rightPriority, rightDepth] = rank(right);
    return leftPriority - rightPriority || leftDepth - rightDepth || left.localeCompare(right);
  });
}

// 嵌套应用的依赖在哪里安装：仓库根目录有 package.json 时它是 workspace 的根，否则只能在子包里安装
function installDirectoryFor(files, packageDirectory) {
  return files.has("package.json") ? "" : packageDirectory;
}

function nestedDesktopCandidates(files, repositoryPaths) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const candidates = [];
  const install = (packageDirectory) => {
    const installDirectory = installDirectoryFor(byPath, packageDirectory);
    return { installDirectory, installFiles: installFilesIn(repositoryPaths, installDirectory) };
  };
  for (const file of files) {
    if (isRootProjectFile(file.path)) continue;
    if (/\/src-tauri\/tauri\.conf\.json5?$/.test(file.path)) {
      const packageRoot = file.path.slice(0, file.path.indexOf("/src-tauri/"));
      if (!packageRoot) continue;
      candidates.push(tauriDetails(packageRoot, byPath.get(`${packageRoot}/package.json`)?.content, file.path, install(packageRoot)));
      continue;
    }
    if (!file.path.endsWith("/package.json")) continue;
    const directory = file.path.slice(0, file.path.lastIndexOf("/"));
    const details = packageJsonDetails(file.content, { directory, ...install(directory) });
    if (details.kind === "electron") candidates.push(details);
  }
  return candidates.sort((left, right) => String(left.directory).split("/").length - String(right.directory).split("/").length
    || String(left.directory).localeCompare(String(right.directory)));
}

function detectRootProject(files, repositoryPaths) {
  const paths = new Set(files.map((file) => file.path));
  const file = (path) => files.find((item) => item.path === path);
  const installFiles = installFilesIn(repositoryPaths, "");
  if (paths.has("src-tauri/tauri.conf.json") || paths.has("src-tauri/tauri.conf.json5")) {
    const configPath = paths.has("src-tauri/tauri.conf.json") ? "src-tauri/tauri.conf.json" : "src-tauri/tauri.conf.json5";
    return tauriDetails("", file("package.json")?.content, configPath, { installFiles });
  }
  if (paths.has("package.json")) return packageJsonDetails(file("package.json")?.content ?? "", { installFiles });
  if (paths.has("go.mod")) return { kind: "go", strategy: "go-native", evidence: "go.mod found" };
  if (paths.has("Cargo.toml")) return { kind: "rust", strategy: "rust-native", evidence: "Cargo.toml found" };
  if (paths.has("pyproject.toml") || paths.has("requirements.txt") || paths.has("setup.py")) {
    return pythonDetails([
      file("pyproject.toml")?.content ?? "",
      file("requirements.txt")?.content ?? "",
      file("setup.py")?.content ?? ""
    ]);
  }
  if (paths.has("pom.xml") || paths.has("build.gradle") || paths.has("build.gradle.kts")) {
    return { kind: "java", strategy: "java-runtime", evidence: "Java build manifest found" };
  }
  if (paths.has("Dockerfile") || paths.has("compose.yaml") || paths.has("docker-compose.yml")) {
    return { kind: "container", strategy: "container-service", evidence: "Container configuration found" };
  }
  return { kind: "unknown", strategy: "manual", evidence: "No supported root manifest found" };
}

// 根项目的清单：仓库根目录下的文件，加上根项目自己的 Tauri 配置
function isRootProjectFile(path) {
  return !path.includes("/") || /^src-tauri\/tauri\.conf\.json5?$/.test(path);
}

export function isDesktopProject(project) {
  return project.kind === "electron" || project.kind === "tauri";
}

// repositoryPaths 是仓库里的全部文件路径（本地检查时可以不传）：用来找安装目录里的锁文件
export function detectProject(files, { repositoryPaths } = {}) {
  const rootFiles = files.filter((file) => isRootProjectFile(file.path));
  const root = detectRootProject(rootFiles, repositoryPaths);
  // 根目录看不出桌面应用时（monorepo 很常见，根目录也可能只有 Dockerfile 或 go.mod）才到子包里找，
  // 而且必须恰好有一个候选才采信
  if (isDesktopProject(root)) return root;
  const candidates = nestedDesktopCandidates(files, repositoryPaths);
  return candidates.length === 1 ? candidates[0] : root;
}

export function classifyTargets(releaseAssets, project) {
  return TARGETS.map((target) => {
    const { patterns, installer, ...identity } = target;
    const score = (asset) => (installer.test(asset.name) ? 100 : 0) + packagingScore(asset.name) + architectureScore(asset.name, target.id);
    const matchingAssets = releaseAssets
      .filter((asset) => patterns.some((pattern) => pattern.test(asset.name)))
      .filter((asset) => isCompatibleArchitecture(asset.name, target.id))
      .sort((left, right) => score(right) - score(left) || left.name.localeCompare(right.name));
    if (matchingAssets.length) {
      const selectedAsset = matchingAssets[0];
      const artifact = installer.test(selectedAsset.name) ? "installer" : "release-asset";
      return {
        ...identity,
        status: "available",
        artifact,
        reason: artifact === "installer" ? `Installer asset available: ${selectedAsset.name}` : `Target release asset available: ${selectedAsset.name}`,
        selectedAsset,
        assets: matchingAssets
      };
    }
    if (["go", "rust", "electron", "tauri", "python"].includes(project.kind)) {
      return { ...identity, status: "likely", artifact: null, reason: `${project.kind} commonly supports native cross-platform builds`, selectedAsset: null, assets: [] };
    }
    if (project.kind === "container") {
      return { ...identity, status: "needs_review", artifact: null, reason: "Package as a local service only after confirming its runtime and ports", selectedAsset: null, assets: [] };
    }
    return { ...identity, status: "needs_review", artifact: null, reason: "No target-specific release asset or verified cross-platform build signal", selectedAsset: null, assets: [] };
  });
}
