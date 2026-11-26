#!/usr/bin/env node

// =============================================================================
// package-local.mjs — macOS 本地快速打包入口（可选 --ditto 覆盖安装到 /Applications）
//
// 相比 release:package (package-desktop.mjs)，专为本地迭代优化：
//   1. 增量快速路径（默认）：当原生依赖/静态资源/打包配置未变时，复用本地
//      asar-base 与已签名的 .app 骨架，仅增量重编变更的 Vite 目标（多进程并发）、
//      同步资源、重打 app.asar + 更新 ElectronAsarIntegrity、单次外层签名；
//   2. 走 `forge package`（--full 或基线变更时）：跳过 maker-zip，并发编译/缓存
//      原生 helper 与 better-sqlite3，并行签名 621 个 Mach-O；
//   3. 安装阶段使用 APFS clonefile（cp -cRp）原子替换目标 .app，仅做单次
//      codesign --verify --deep --strict 校验。
//
// 用法：
//   pnpm package:local -- --region cn --ditto
//   pnpm package:local -- --region cn --ditto --full
//   pnpm package:local -- --region cn --ditto --minify
//   pnpm package:local -- --region global --ditto
//   pnpm package:local -- --region cn --no-cache
// =============================================================================

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBinary } from '../../../scripts/ensure-agent-binaries.mjs';
import { desktopClientBuildEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import { desktopLogUploadBuildEnv } from '../../../scripts/shared/log-upload-build-env.mjs';
import {
  DESKTOP_ROOT,
  PROJECT_ROOT,
  RELEASE_DIR,
  packagedAppName,
  loadDotenv,
  runDbValidate,
  writeMacEntitlements,
  resolveLocalMacSignIdentity,
  fastLocalSignMacApp,
  signMacAppOuterBundleOnly,
  verifyMacContactsPermissions,
} from './ci/lib.mjs';
import { SUPPORTED_REGIONS, VERSIONLESS_VERSION } from './ci/package-lib.mjs';
import {
  FULL_ASAR_UNPACK_GLOB,
  VITE_BUILD_TARGETS,
  VITE_RENDERER_TARGETS,
} from '../vite-targets.mjs';
import { runCachedViteBuilds } from './local-vite-runner.mjs';
import { formatDuration, stepHeader, stepOk, stepWarn } from './local-log.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _require = createRequire(path.join(DESKTOP_ROOT, 'package.json'));
const SUPPORTED_DARWIN_ARCHS = Object.freeze(['arm64', 'x64']);
const LOCAL_BASE_SCHEMA_VERSION = 'v1';

const REMOTE_BUNDLE_DIRS = [
  'agent-net',
  'cc-manager',
  'anthropic-compat-proxy',
  'remote-file-service',
  'device-link-relay',
  'pi-manager',
];

/**
 * 解析 package-local.mjs 命令行参数。
 * 遵循 docs/product-rules/region-and-editions.md §2.2：缺省区域落在 global。
 */
export function parseLocalPackageArgs(argv, defaults = {}) {
  const out = {
    region: 'global',
    arch: defaults.arch ?? process.arch,
    ditto: false,
    dest: null,
    nativeCache: true,
    viteCache: true,
    noSign: false,
    dbValidate: false,
    full: false,
    minify: false,
  };
  let regionSpecified = false;

  const takeValue = (flag, i) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} 需要一个值`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--') continue;
    const eqIndex = raw.indexOf('=');
    const flag = eqIndex === -1 ? raw : raw.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? null : raw.slice(eqIndex + 1);
    const readVal = () => {
      if (inlineValue !== null) {
        if (!inlineValue) throw new Error(`${flag} 需要一个值`);
        return inlineValue;
      }
      const v = takeValue(flag, i);
      i++;
      return v;
    };

    switch (flag) {
      case '--region':
        if (regionSpecified) throw new Error('--region 只能传一次');
        regionSpecified = true;
        out.region = readVal();
        break;
      case '--arch':
        out.arch = readVal();
        break;
      case '--ditto':
      case '--install':
        out.ditto = true;
        break;
      case '--dest':
        out.dest = readVal();
        out.ditto = true;
        break;
      case '--no-cache':
        out.nativeCache = false;
        out.viteCache = false;
        break;
      case '--no-native-cache':
        out.nativeCache = false;
        break;
      case '--no-vite-cache':
        out.viteCache = false;
        break;
      case '--no-sign':
        out.noSign = true;
        break;
      case '--db-validate':
        out.dbValidate = true;
        break;
      case '--full':
        out.full = true;
        break;
      case '--minify':
        out.minify = true;
        break;
      default:
        throw new Error(
          `未知参数: ${raw}（支持 --region/--arch/--ditto/--install/--dest/--no-cache/--no-native-cache/--no-vite-cache/--no-sign/--db-validate/--full/--minify）`,
        );
    }
  }

  if (!SUPPORTED_REGIONS.includes(out.region)) {
    throw new Error(`不支持的 region: ${out.region}（可选 ${SUPPORTED_REGIONS.join('/')}）`);
  }
  if (!SUPPORTED_DARWIN_ARCHS.includes(out.arch)) {
    throw new Error(`不支持的 darwin arch: ${out.arch}（可选 ${SUPPORTED_DARWIN_ARCHS.join('/')}）`);
  }
  return out;
}

function localPackageNodeOptions(env) {
  const existing = env.NODE_OPTIONS?.trim() ?? '';
  const args = existing.match(/(?:[^"\s]|"(?:\\.|[^"\\])*")+/g) ?? [];
  const hasLimit = args.some((arg) =>
    /^--max[-_]old[-_]space[-_]size(?:=|$)/.test(arg.replaceAll('"', '')),
  );
  return hasLimit
    ? existing
    : [existing, '--max-old-space-size=4096'].filter(Boolean).join(' ');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function copyFileFast(src, dst) {
  try {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

function computeMacToolchainFingerprintOnce() {
  const probe = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    if (r.status !== 0) return 'unavailable';
    return (r.stdout || '').split(/\r?\n/)[0]?.trim() || 'empty';
  };
  return [
    `sdk=${probe('xcrun', ['--sdk', 'macosx', '--show-sdk-version'])}`,
    `sdkBuild=${probe('xcrun', ['--sdk', 'macosx', '--show-sdk-build-version'])}`,
    `swift=${probe('swiftc', ['--version'])}`,
    `clang=${probe('xcrun', ['clang', '--version'])}`,
  ].join('|');
}

function hashStatTree(targetPath) {
  if (!fs.existsSync(targetPath)) return 'missing';
  const st = fs.lstatSync(targetPath);
  if (st.isFile()) return `F:${st.mtimeMs}:${st.size}`;
  if (!st.isDirectory()) return `O:${st.mode}`;
  const rows = [];
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const d of entries) {
      if (d.name === '.git' || d.name === '.build' || d.name === 'target' || d.name === 'node_modules' || d.name === '.DS_Store') {
        continue;
      }
      const abs = path.join(dir, d.name);
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(abs, rel);
      } else if (d.isFile()) {
        const fst = fs.statSync(abs);
        rows.push(`${rel}:${fst.mtimeMs}:${fst.size}`);
      }
    }
  };
  walk(targetPath, '');
  return crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
}

function computeLocalBaseFingerprint({ region, arch, appName, signIdentity, toolchainFingerprint }) {
  const hash = crypto.createHash('sha256');
  hash.update(`schema:${LOCAL_BASE_SCHEMA_VERSION}\n`);
  hash.update(`region:${region}\narch:${arch}\nappName:${appName}\nversion:${VERSIONLESS_VERSION}\n`);
  hash.update(`sign:${signIdentity}\ntoolchain:${toolchainFingerprint}\n`);

  const lockfile = path.join(PROJECT_ROOT, 'pnpm-lock.yaml');
  if (fs.existsSync(lockfile)) {
    const st = fs.statSync(lockfile);
    hash.update(`lock:${st.mtimeMs}:${st.size}\n`);
  }

  const contentFiles = [
    path.join(DESKTOP_ROOT, 'package.json'),
    path.join(DESKTOP_ROOT, 'forge.config.ts'),
    path.join(DESKTOP_ROOT, 'vite-targets.mjs'),
    path.join(DESKTOP_ROOT, 'forge-runtime-deps.ts'),
    path.join(DESKTOP_ROOT, 'forge-prune-runtime.ts'),
    path.join(DESKTOP_ROOT, 'forge-node-pty.ts'),
    path.join(DESKTOP_ROOT, 'forge-mac-locales.ts'),
    path.join(DESKTOP_ROOT, 'forge-third-party-notices.ts'),
    path.join(DESKTOP_ROOT, 'forge-electron-zip.ts'),
    path.join(DESKTOP_ROOT, 'resources', 'mac-permission-locales.json'),
    path.join(DESKTOP_ROOT, 'resources', 'icon.icns'),
    path.join(DESKTOP_ROOT, 'resources', 'icon.png'),
    path.join(DESKTOP_ROOT, 'resources', 'icon-dock.png'),
    path.join(DESKTOP_ROOT, 'resources', 'ghost-trust.json'),
    path.join(DESKTOP_ROOT, 'resources', 'cindy-version-protocol.json'),
    path.join(DESKTOP_ROOT, 'resources', 'teammate-portrait-gallery.png'),
    path.join(PROJECT_ROOT, 'tools', 'ripgrep', 'latest.json'),
  ];
  for (const file of contentFiles) {
    hash.update(`file:${file}:${fs.existsSync(file) ? sha256File(file) : 'missing'}\n`);
  }

  const statDirs = [
    path.join(DESKTOP_ROOT, 'resources', 'app-icons'),
    path.join(DESKTOP_ROOT, 'resources', 'cli'),
    path.join(DESKTOP_ROOT, 'resources', 'legacy-teammate-avatars'),
    path.join(DESKTOP_ROOT, 'resources', 'companion-preset-avatars'),
    path.join(DESKTOP_ROOT, 'native'),
    path.join(PROJECT_ROOT, 'packages', 'remote-credentials-native'),
    path.join(PROJECT_ROOT, 'apps', 'mobile', 'plugins', 'usage-widgets'),
  ];
  for (const dir of statDirs) {
    hash.update(`tree:${dir}:${hashStatTree(dir)}\n`);
  }

  return hash.digest('hex');
}

function syncDirIncremental(srcDir, dstDir, { excludeFile } = {}) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  let copied = 0;
  const expectedFiles = new Set();

  const walkSrc = (curSrc, curDst, relPrefix) => {
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (excludeFile && excludeFile(rel)) continue;
      const srcPath = path.join(curSrc, entry.name);
      const dstPath = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        walkSrc(srcPath, dstPath, rel);
      } else if (entry.isFile()) {
        expectedFiles.add(rel);
        const srcStat = fs.statSync(srcPath);
        let needCopy = true;
        if (fs.existsSync(dstPath)) {
          const dstStat = fs.statSync(dstPath);
          if (
            dstStat.isFile() &&
            dstStat.size === srcStat.size &&
            fs.readFileSync(srcPath).equals(fs.readFileSync(dstPath))
          ) {
            needCopy = false;
          }
        }
        if (needCopy) {
          copyFileFast(srcPath, dstPath);
          fs.chmodSync(dstPath, srcStat.mode & 0o777);
          copied++;
        }
      }
    }
  };
  walkSrc(srcDir, dstDir, '');

  const pruneDst = (curDst, relPrefix) => {
    if (!fs.existsSync(curDst)) return;
    for (const entry of fs.readdirSync(curDst, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const dstPath = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        pruneDst(dstPath, rel);
        if (fs.readdirSync(dstPath).length === 0) fs.rmdirSync(dstPath);
      } else if (entry.isFile() && !expectedFiles.has(rel)) {
        fs.rmSync(dstPath, { force: true });
      }
    }
  };
  pruneDst(dstDir, '');
  return copied;
}

function writeFreshCindySourceMetadata(destPath) {
  let sourceCommit = '';
  try {
    sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: DESKTOP_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    sourceCommit = '';
  }
  const date = new Date();
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOff = Math.abs(offsetMinutes);
  const builtAt = [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
    `${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`,
  ].join('');
  fs.writeFileSync(destPath, `${JSON.stringify({ sourceCommit, builtAt }, null, 2)}\n`, 'utf8');
}

export async function repackIncrementalAsar({
  asarBaseDir,
  viteDir,
  appAsarPath,
  infoPlistPath,
}) {
  const asar = _require('@electron/asar');
  // @electron/asar matches options.unpack against absolute paths using minimatch(..., { matchBase: true })
  // without `{ dot: true }`. Staging under a dot-prefixed directory (like `.cache` or `.stage-*`)
  // causes every native `.node` / `.dylib` file to fail the unpack glob and stay inside app.asar.
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-asar-stage-'));
  const appResources = path.dirname(appAsarPath);
  const tmpAsarPath = path.join(appResources, `.app.asar.tmp-${process.pid}-${Date.now()}`);
  try {
    for (const item of ['package.json', 'node_modules', 'native']) {
      const src = path.join(asarBaseDir, item);
      if (!fs.existsSync(src)) continue;
      const cpRes = spawnSync('/bin/cp', ['-cRp', src, path.join(stageDir, item)], {
        stdio: 'pipe',
      });
      if (cpRes.status !== 0) {
        fs.cpSync(src, path.join(stageDir, item), { recursive: true, dereference: true });
      }
    }
    const cpVite = spawnSync('/bin/cp', ['-cRp', viteDir, path.join(stageDir, '.vite')], {
      stdio: 'pipe',
    });
    if (cpVite.status !== 0) {
      fs.cpSync(viteDir, path.join(stageDir, '.vite'), { recursive: true, dereference: true });
    }
    await asar.createPackageWithOptions(stageDir, tmpAsarPath, {
      unpack: FULL_ASAR_UNPACK_GLOB,
    });
    if (
      fs.existsSync(path.join(stageDir, 'node_modules')) &&
      !fs.existsSync(`${tmpAsarPath}.unpacked`)
    ) {
      throw new Error(
        `createPackageWithOptions produced no unpacked native files at ${tmpAsarPath}.unpacked (check stageDir=${stageDir} and FULL_ASAR_UNPACK_GLOB)`,
      );
    }
    fs.renameSync(tmpAsarPath, appAsarPath);
    if (infoPlistPath) {
      updateAsarIntegrityInPlist(infoPlistPath, appAsarPath);
    }
  } finally {
    fs.rmSync(tmpAsarPath, { force: true });
    fs.rmSync(`${tmpAsarPath}.unpacked`, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function updateAsarIntegrityInPlist(infoPlistPath, asarPath) {
  const asar = _require('@electron/asar');
  const rawHeader = asar.getRawHeader(asarPath);
  const hashHex = crypto.createHash('sha256').update(rawHeader.headerString).digest('hex');
  const py = [
    'import plistlib, sys',
    'plist_path, asar_hash = sys.argv[1], sys.argv[2]',
    'with open(plist_path, "rb") as f: data = plistlib.load(f)',
    'integrity = data.setdefault("ElectronAsarIntegrity", {})',
    'entry = integrity.setdefault("Resources/app.asar", {})',
    'entry["algorithm"] = "SHA256"',
    'entry["hash"] = asar_hash',
    'with open(plist_path, "wb") as f: plistlib.dump(data, f)',
  ].join('\n');
  execFileSync('/usr/bin/python3', ['-c', py, infoPlistPath, hashHex], { stdio: 'pipe' });
}

function installAppFast(appPath, installDest) {
  const t0 = Date.now();
  const destParent = path.dirname(installDest);
  fs.mkdirSync(destParent, { recursive: true });
  const sameDevice =
    fs.statSync(appPath).dev === fs.statSync(destParent).dev;

  let mode = 'ditto';
  if (sameDevice) {
    const staging = `${installDest}.staging-${process.pid}`;
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      const cpRes = spawnSync('/bin/cp', ['-cRp', appPath, staging], { stdio: 'pipe' });
      if (cpRes.status === 0) {
        fs.rmSync(installDest, { recursive: true, force: true });
        fs.renameSync(staging, installDest);
        mode = 'APFS clone';
      } else {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    } catch {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  if (mode === 'ditto') {
    fs.rmSync(installDest, { recursive: true, force: true });
    execFileSync('/usr/bin/ditto', [appPath, installDest], { stdio: 'pipe' });
  }

  const bundleId = execFileSync(
    'defaults',
    ['read', path.join(installDest, 'Contents', 'Info.plist'), 'CFBundleIdentifier'],
    { encoding: 'utf8' },
  ).trim();
  stepOk(`Installed to ${installDest} (${mode} · ${bundleId})`, {
    indent: 2,
    ms: Date.now() - t0,
  });
}

function runRemoteBundlesQuietly() {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, ['scripts/build-remote-bundles.mjs'], {
    cwd: DESKTOP_ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (res.status !== 0) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    throw new Error(`build-remote-bundles.mjs exited with ${res.status}`);
  }
  const changed = (res.stdout || '')
    .split('\n')
    .filter((l) => l.includes('bundling') || l.includes('staged')).length;
  stepOk(
    `Building remote bundles (${changed > 0 ? `${changed} updated` : 'up-to-date'})`,
    { indent: 2, ms: Date.now() - t0 },
  );
}

async function main() {
  if (process.platform !== 'darwin') {
    console.error(`ERROR: package-local.mjs 目前仅支持 macOS（当前平台 ${process.platform}）`);
    process.exit(1);
  }

  loadDotenv(undefined, { refreshReleaseConfig: false });

  let args;
  try {
    args = parseLocalPackageArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }

  const { region, arch, ditto, dest, nativeCache, viteCache, noSign, dbValidate, full, minify } =
    args;
  const appName = packagedAppName(region);
  const installDest = dest ? path.resolve(dest) : path.join('/Applications', `${appName}.app`);
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${appName}-darwin-${arch}`);
  const appPath = path.join(packagedDir, `${appName}.app`);
  const signIdentity = noSign ? 'unsigned' : resolveLocalMacSignIdentity();
  const toolchainFingerprint = computeMacToolchainFingerprintOnce();

  const localBaseCacheDir = path.join(
    DESKTOP_ROOT,
    'node_modules',
    '.cache',
    'cindy-local-base',
    `${region}-${arch}`,
  );
  const asarBaseDir = path.join(localBaseCacheDir, 'asar-base');
  const baseMetaPath = path.join(packagedDir, '.local-base-meta.json');
  const baseFingerprint = computeLocalBaseFingerprint({
    region,
    arch,
    appName,
    signIdentity,
    toolchainFingerprint,
  });

  let canUseIncremental = false;
  if (
    !full &&
    nativeCache &&
    viteCache &&
    fs.existsSync(appPath) &&
    fs.existsSync(asarBaseDir) &&
    fs.existsSync(baseMetaPath) &&
    fs.existsSync(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked'))
  ) {
    try {
      const meta = JSON.parse(fs.readFileSync(baseMetaPath, 'utf8'));
      canUseIncremental =
        meta?.schemaVersion === LOCAL_BASE_SCHEMA_VERSION &&
        meta?.baseFingerprint === baseFingerprint;
    } catch {
      canUseIncremental = false;
    }
  }

  process.env.CINDY_AUTH_REGION = region;
  const modeLabel = canUseIncremental ? 'incremental' : 'full';
  const totalStart = Date.now();
  const timings = [];
  const timeStep = async (name, fn) => {
    const start = Date.now();
    await fn();
    timings.push({ name, ms: Date.now() - start });
  };

  stepHeader(
    `==> Local package ${appName} (${region} · darwin-${arch} · ${modeLabel} · minify=${minify ? 'on' : 'off'})`,
  );

  const sharedBuildEnv = {
    ...process.env,
    NODE_ENV: 'production',
    NODE_OPTIONS: localPackageNodeOptions(process.env),
    ELECTRON_FORGE_PLATFORM: 'darwin',
    ELECTRON_FORGE_ARCH: arch,
    ...desktopClientBuildEnv({ allowEnvOverride: false, authRegion: region }),
    ...desktopLogUploadBuildEnv({ authRegion: region, allowMissing: true }),
    CINDY_AUTH_REGION: region,
    VITE_CINDY_AUTH_REGION: region,
    APP_VERSION: VERSIONLESS_VERSION,
    CINDY_WEBAUTHN_APPLE_TEAM_ID: '',
    CINDY_VITE_MINIFY: minify ? '1' : '0',
    CINDY_LOCAL_FORMATTED: '1',
    CINDY_MAC_TOOLCHAIN_FINGERPRINT: toolchainFingerprint,
  };

  if (canUseIncremental) {
    if (dbValidate) {
      await timeStep('db-validate', () => {
        runDbValidate();
      });
    }

    await timeStep('remote-bundles', () => {
      runRemoteBundlesQuietly();
      const appResources = path.join(appPath, 'Contents', 'Resources');
      for (const dir of REMOTE_BUNDLE_DIRS) {
        syncDirIncremental(
          path.join(DESKTOP_ROOT, 'resources', dir),
          path.join(appResources, dir),
        );
      }
    });

    await timeStep('vite-build', async () => {
      const viteCacheDir = process.env.CINDY_VITE_CACHE_DIR?.trim()
        ? path.resolve(process.env.CINDY_VITE_CACHE_DIR.trim())
        : path.join(DESKTOP_ROOT, 'node_modules', '.cache', 'cindy-vite');
      await runCachedViteBuilds({
        projectDir: DESKTOP_ROOT,
        baseDir: path.join(DESKTOP_ROOT, '.vite'),
        pluginConfig: {
          build: VITE_BUILD_TARGETS,
          renderer: VITE_RENDERER_TARGETS,
        },
        cacheRoot: viteCacheDir,
        env: sharedBuildEnv,
        indent: 2,
      });
    });

    await timeStep('sync-resources', () => {
      const t0 = Date.now();
      const appResources = path.join(appPath, 'Contents', 'Resources');
      writeFreshCindySourceMetadata(path.join(appResources, 'cindy-source.json'));
      syncDirIncremental(
        path.join(DESKTOP_ROOT, 'drizzle'),
        path.join(appResources, 'drizzle'),
        { excludeFile: (rel) => /^meta\/\d{4}_snapshot\.json$/.test(rel) },
      );
      syncDirIncremental(
        path.join(DESKTOP_ROOT, 'resources', 'system-skills'),
        path.join(appResources, 'system-skills'),
      );
      syncDirIncremental(
        path.join(DESKTOP_ROOT, 'resources', 'bot-packages'),
        path.join(appResources, 'bot-packages'),
      );
      const noticesRoot = path.join(PROJECT_ROOT, 'docs', 'legal', 'notices');
      copyFileFast(
        path.join(noticesRoot, 'desktop-macos.txt'),
        path.join(appResources, 'THIRD-PARTY-NOTICES.txt'),
      );
      copyFileFast(
        path.join(noticesRoot, 'desktop-macos-restricted.txt'),
        path.join(appResources, 'THIRD-PARTY-RESTRICTED.txt'),
      );
      stepOk('Synced packaged resources & metadata', { indent: 2, ms: Date.now() - t0 });
    });

    await timeStep('repack-asar', async () => {
      const t0 = Date.now();
      await repackIncrementalAsar({
        asarBaseDir,
        viteDir: path.join(DESKTOP_ROOT, '.vite'),
        appAsarPath: path.join(appPath, 'Contents', 'Resources', 'app.asar'),
        infoPlistPath: path.join(appPath, 'Contents', 'Info.plist'),
      });
      stepOk('Repacked app.asar & updated ElectronAsarIntegrity', {
        indent: 2,
        ms: Date.now() - t0,
      });
    });

    if (!noSign) {
      await timeStep('codesign', () => {
        fs.mkdirSync(RELEASE_DIR, { recursive: true });
        const mainEntitlementsPath = path.join(RELEASE_DIR, 'build-main.entitlements');
        writeMacEntitlements(mainEntitlementsPath, { appleEvents: true });
        signMacAppOuterBundleOnly(appPath, mainEntitlementsPath, {
          signIdentity,
          skipVerify: ditto,
          indent: 2,
        });
      });
    }
  } else {
    await timeStep('ensure-ripgrep', async () => {
      const t0 = Date.now();
      await ensureBinary('ripgrep', `darwin-${arch}`);
      stepOk(`Ensured ripgrep (darwin-${arch})`, { indent: 2, ms: Date.now() - t0 });
    });

    if (dbValidate) {
      await timeStep('db-validate', () => {
        runDbValidate();
      });
    }

    await timeStep('remote-bundles', () => {
      runRemoteBundlesQuietly();
    });

    await timeStep('forge-package', () => {
      if (fs.existsSync(packagedDir)) {
        fs.rmSync(packagedDir, { recursive: true, force: true });
      }
      const forgeEnv = {
        ...sharedBuildEnv,
        CINDY_SKIP_LOCAL_MAC_SIGN: '1',
        CINDY_NATIVE_CACHE: nativeCache ? '1' : '0',
        CINDY_VITE_CACHE: viteCache ? '1' : '0',
        CINDY_RIPGREP_ALREADY_ENSURED: `darwin-${arch}`,
        CINDY_LOCAL_ASAR_BASE_DIR: asarBaseDir,
      };
      execFileSync(
        process.execPath,
        [path.join(__dirname, 'forge-cli.mjs'), 'package', '--platform', 'darwin', '--arch', arch],
        {
          cwd: DESKTOP_ROOT,
          stdio: 'inherit',
          env: forgeEnv,
        },
      );
    });

    if (!fs.existsSync(appPath)) {
      throw new Error(`Expected packaged app not found at ${appPath}`);
    }

    if (!noSign) {
      await timeStep('codesign', async () => {
        fs.mkdirSync(RELEASE_DIR, { recursive: true });
        const helperEntitlementsPath = path.join(RELEASE_DIR, 'build-helper.entitlements');
        const mainEntitlementsPath = path.join(RELEASE_DIR, 'build-main.entitlements');
        writeMacEntitlements(helperEntitlementsPath);
        writeMacEntitlements(mainEntitlementsPath, { appleEvents: true });
        await fastLocalSignMacApp(appPath, helperEntitlementsPath, mainEntitlementsPath, {
          skipVerify: ditto,
          indent: 2,
        });
      });
    }

    fs.writeFileSync(
      baseMetaPath,
      JSON.stringify(
        {
          schemaVersion: LOCAL_BASE_SCHEMA_VERSION,
          baseFingerprint,
          region,
          arch,
          signIdentity,
          builtAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );
  }

  if (ditto) {
    await timeStep('install', () => {
      const exePattern = path.join(installDest, 'Contents', 'MacOS', appName);
      let running = '';
      try {
        running = execFileSync('pgrep', ['-fl', exePattern], { encoding: 'utf8' }).trim();
      } catch {
        // pgrep exits 1 when no matching process is running.
      }
      if (running) {
        stepWarn(`${installDest} 当前正在运行，覆盖后请重启应用`, { indent: 2 });
      }
      installAppFast(appPath, installDest);
      if (!noSign) {
        const tv = Date.now();
        execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', installDest], {
          stdio: 'pipe',
        });
        const origLog = console.log;
        console.log = () => {};
        try {
          verifyMacContactsPermissions(installDest);
        } finally {
          console.log = origLog;
        }
        stepOk('Verified codesign & Contacts entitlements', { indent: 2, ms: Date.now() - tv });
      }
    });
  }

  const totalMs = Date.now() - totalStart;
  console.log('');
  stepOk(
    `Local package complete (${timings.map((t) => `${t.name}=${formatDuration(t.ms)}`).join(' · ')})`,
    { ms: totalMs },
  );
  if (ditto) {
    console.log(`  App: ${installDest}`);
  } else {
    console.log(`  App: ${appPath}`);
  }
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
