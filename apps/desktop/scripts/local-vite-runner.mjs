import { execFileSync, fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stepOk } from './local-log.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, 'vite-build-worker.mjs');
const VITE_CACHE_SCHEMA_VERSION = 'v2';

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

function sanitizeTargetId(raw) {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function parseInputOptionToString(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.join(' ');
  if (input && typeof input === 'object') return Object.keys(input).join(' ');
  return '';
}

function snapshotDirectory(dirPath, filter) {
  if (!fs.existsSync(dirPath)) return 'missing';
  const rows = [];
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const d of entries) {
      if (d.name === 'node_modules' || d.name === '.git' || d.name === '.DS_Store') continue;
      const abs = path.join(dir, d.name);
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(abs, rel);
      } else if (d.isFile()) {
        if (filter && !filter(rel)) continue;
        rows.push(`${rel}:${sha256File(abs)}`);
      }
    }
  };
  walk(dirPath, '');
  return crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
}

function collectRelevantEnv(env) {
  const out = {};
  const excluded = new Set([
    'CINDY_VITE_CACHE',
    'CINDY_VITE_CACHE_DIR',
    'CINDY_NATIVE_CACHE',
    'CINDY_NATIVE_CACHE_DIR',
    'CINDY_SKIP_LOCAL_MAC_SIGN',
    'CINDY_LOCAL_SIGN_IDENTITY',
    'CINDY_LOCAL_ASAR_BASE_DIR',
    'CINDY_LOCAL_FORMATTED',
    'CINDY_RIPGREP_ALREADY_ENSURED',
    'CINDY_MAC_TOOLCHAIN_FINGERPRINT',
  ]);
  for (const key of Object.keys(env).sort()) {
    if (excluded.has(key)) continue;
    if (
      key === 'NODE_ENV' ||
      key === 'APP_VERSION' ||
      key === 'ELECTRON_FORGE_PLATFORM' ||
      key === 'ELECTRON_FORGE_ARCH' ||
      key === 'TRIAGE_BOT_TOKEN' ||
      key === 'CINDY_VITE_MINIFY' ||
      key.startsWith('VITE_') ||
      key.startsWith('XDT_') ||
      key.startsWith('CINDY_')
    ) {
      out[key] = env[key] ?? '';
    }
  }
  return out;
}

function captureRuntimeSource(root) {
  const git = (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    const commit = git(['rev-parse', 'HEAD']).trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) return {};
    const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
    let dirty = status.length > 0;
    if (status === ' M apps/desktop/package.json\0') {
      const original = JSON.parse(git(['show', 'HEAD:apps/desktop/package.json']));
      const packaged = JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8'));
      delete original.version;
      delete packaged.version;
      dirty = JSON.stringify(original) !== JSON.stringify(packaged);
    }
    if (git(['rev-parse', 'HEAD']).trim() !== commit) return {};
    return { commit, dirty };
  } catch {
    return {};
  }
}

function getCachedLockfileHash(lockfilePath, cacheRoot) {
  if (!fs.existsSync(lockfilePath)) return 'no-lock';
  const st = fs.statSync(lockfilePath);
  const stampPath = path.join(cacheRoot, '.lockfile-hash.json');
  try {
    const prev = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    if (prev.mtimeMs === st.mtimeMs && prev.size === st.size && typeof prev.sha256 === 'string') {
      return prev.sha256;
    }
  } catch {
    // Recompute lockfile hash.
  }
  const sha256 = sha256File(lockfilePath);
  try {
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.writeFileSync(stampPath, JSON.stringify({ mtimeMs: st.mtimeMs, size: st.size, sha256 }));
  } catch {
    // Non-fatal.
  }
  return sha256;
}

function computeTargetDirSnapshots(kind, targetName, repoRoot, projectDir) {
  if (kind === 'build' && targetName.endsWith('src/main/index.ts')) {
    return {
      browserRecipes: snapshotDirectory(path.join(repoRoot, 'packages/lizi-mcps/src/browser/recipes')),
      browserCindyRecipes: snapshotDirectory(
        path.join(repoRoot, 'packages/lizi-mcps/src/browser/cindy-recipes'),
      ),
    };
  }
  if (kind === 'renderer' && targetName === 'main_window') {
    return {
      settingsSearch: snapshotDirectory(
        path.join(projectDir, 'src/renderer/components/settings'),
        (rel) => rel.endsWith('.settings-search.ts'),
      ),
      appIcons: snapshotDirectory(path.join(projectDir, 'resources/app-icons'), (rel) =>
        rel.endsWith('.png'),
      ),
    };
  }
  return {};
}

function snapshotsStillMatch(recorded, current) {
  const keysA = Object.keys(recorded).sort();
  const keysB = Object.keys(current).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i] || recorded[keysA[i]] !== current[keysB[i]]) return false;
  }
  return true;
}

function inputsStillMatch(inputs) {
  for (const [filePath, expected] of Object.entries(inputs)) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    if (stat.mtimeMs === expected.mtimeMs && stat.size === expected.size) {
      continue;
    }
    if (!expected.sha256) {
      return false;
    }
    if (sha256File(filePath) !== expected.sha256) {
      return false;
    }
  }
  return true;
}

function isImmutableThirdPartyFile(filePath, repoRoot) {
  let resolved = filePath;
  try {
    resolved = fs.realpathSync(filePath);
  } catch {
    // Keep original path.
  }
  const packagesRoot = path.join(repoRoot, 'packages') + path.sep;
  const appsRoot = path.join(repoRoot, 'apps') + path.sep;
  if (resolved.startsWith(packagesRoot) || resolved.startsWith(appsRoot)) return false;
  return resolved.includes(`${path.sep}node_modules${path.sep}`);
}

function buildInputRecords(inputFiles, prevInputs, repoRoot) {
  const inputs = {};
  for (const file of inputFiles) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (isImmutableThirdPartyFile(file, repoRoot)) {
      inputs[file] = { mtimeMs: st.mtimeMs, size: st.size };
      continue;
    }
    const prev = prevInputs?.[file];
    const sha256 =
      prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.sha256
        ? prev.sha256
        : sha256File(file);
    inputs[file] = { mtimeMs: st.mtimeMs, size: st.size, sha256 };
  }
  return inputs;
}

function destOutputsAlreadyValid(destDir, meta, stampEntry) {
  if (!stampEntry || stampEntry.configFingerprint !== meta.configFingerprint) return false;
  for (const output of meta.outputs) {
    const destFile = path.join(destDir, output.relPath);
    try {
      const st = fs.statSync(destFile);
      if (!st.isFile()) return false;
      if (typeof output.size === 'number' && st.size !== output.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function restoreCachedTargetOutputs(targetCacheDir, destDir, meta, stampEntry) {
  if (destOutputsAlreadyValid(destDir, meta, stampEntry)) {
    return true;
  }
  const filesDir = path.join(targetCacheDir, 'files');
  for (const output of meta.outputs) {
    const cachedFile = path.join(filesDir, output.relPath);
    try {
      const st = fs.statSync(cachedFile);
      if (!st.isFile()) return false;
      if (typeof output.size === 'number' && st.size !== output.size) return false;
    } catch {
      return false;
    }
  }
  for (const output of meta.outputs) {
    const cachedFile = path.join(filesDir, output.relPath);
    const destFile = path.join(destDir, output.relPath);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    copyFileFast(cachedFile, destFile);
  }
  return true;
}

function saveTargetCache(targetCacheDir, destDir, metaWithoutOutputs, outputRelPaths) {
  const parent = path.dirname(targetCacheDir);
  fs.mkdirSync(parent, { recursive: true });
  const tempDir = path.join(
    parent,
    `.tmp-${path.basename(targetCacheDir)}-${process.pid}-${Date.now()}`,
  );
  const filesDir = path.join(tempDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  try {
    const outputs = [];
    for (const relPath of [...new Set(outputRelPaths)].sort()) {
      const src = path.join(destDir, relPath);
      const st = fs.existsSync(src) ? fs.statSync(src) : null;
      if (!st || !st.isFile()) {
        throw new Error(`[vite-cache] missing emitted output: ${src}`);
      }
      const dst = path.join(filesDir, relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      copyFileFast(src, dst);
      outputs.push({ relPath, size: st.size, sha256: sha256File(src) });
    }
    const meta = { ...metaWithoutOutputs, outputs };
    fs.writeFileSync(path.join(tempDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    fs.rmSync(targetCacheDir, { recursive: true, force: true });
    fs.renameSync(tempDir, targetCacheDir);
    return outputs;
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }
}

function pruneOrphanBuildFiles(buildOutDir, expectedRelPaths) {
  if (!fs.existsSync(buildOutDir)) return;
  const keep = new Set(expectedRelPaths);
  keep.add('.cache-manifest.json');
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
        if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
      } else if (entry.isFile() && !keep.has(rel)) {
        fs.rmSync(abs, { force: true });
      }
    }
  };
  walk(buildOutDir, '');
}

function runWorkerBatch(projectDir, pluginConfig, tasks, env, maxOldSpaceMb = 4096) {
  return new Promise((resolve, reject) => {
    const child = fork(WORKER_SCRIPT, [], {
      cwd: projectDir,
      env,
      execArgv: [`--max-old-space-size=${maxOldSpaceMb}`],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    let settled = false;
    child.on('message', (msg) => {
      if (settled) return;
      settled = true;
      if (msg?.ok) {
        resolve(msg.results);
      } else {
        reject(new Error(msg?.error || 'Vite worker failed'));
      }
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Vite worker exited unexpectedly with code ${code}`));
      }
    });
    child.send({ projectDir, pluginConfig, tasks });
  });
}

function partitionMissedTargets(missed) {
  const heavy = [];
  const small = [];
  for (const item of missed) {
    if (
      (item.kind === 'build' && item.targetName.endsWith('src/main/index.ts')) ||
      (item.kind === 'renderer' && item.targetName === 'main_window')
    ) {
      heavy.push(item);
    } else {
      small.push(item);
    }
  }
  const batches = heavy.map((h) => [h]);
  if (small.length > 0) {
    const workerCount = Math.min(3, small.length);
    const buckets = Array.from({ length: workerCount }, () => []);
    for (let i = 0; i < small.length; i++) {
      buckets[i % workerCount].push(small[i]);
    }
    for (const bucket of buckets) {
      if (bucket.length > 0) batches.push(bucket);
    }
  }
  return batches;
}

export async function runCachedViteBuilds({
  projectDir,
  baseDir,
  pluginConfig,
  cacheRoot,
  env = process.env,
  indent = 2,
}) {
  const t0 = Date.now();
  const buildOutDir = path.join(baseDir, 'build');
  const rendererBaseDir = path.join(baseDir, 'renderer');
  fs.mkdirSync(buildOutDir, { recursive: true });
  fs.mkdirSync(rendererBaseDir, { recursive: true });

  const repoRoot = path.resolve(projectDir, '../..');
  const lockfilePath = path.join(repoRoot, 'pnpm-lock.yaml');
  const pkgJsonPath = path.join(projectDir, 'package.json');
  const runtimeSourcePluginPath = path.join(projectDir, 'cindy-runtime-source.ts');

  const sharedBaseHash = crypto
    .createHash('sha256')
    .update(VITE_CACHE_SCHEMA_VERSION)
    .update(JSON.stringify(collectRelevantEnv(env)))
    .update(getCachedLockfileHash(lockfilePath, cacheRoot))
    .update(fs.existsSync(pkgJsonPath) ? sha256File(pkgJsonPath) : 'no-pkg')
    .update(fs.existsSync(runtimeSourcePluginPath) ? sha256File(runtimeSourcePluginPath) : 'no-rt')
    .digest('hex');

  const mainRuntimeSource = JSON.stringify(captureRuntimeSource(repoRoot));
  const buildManifestPath = path.join(buildOutDir, '.cache-manifest.json');
  let buildManifest = {};
  try {
    buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8'));
  } catch {
    buildManifest = {};
  }

  let buildCached = 0;
  let buildRebuilt = 0;
  let rendererCached = 0;
  let rendererRebuilt = 0;

  const missed = [];
  const allExpectedBuildFiles = [];
  const nextBuildManifest = {};

  for (let index = 0; index < pluginConfig.build.length; index++) {
    const rawEntry = pluginConfig.build[index];
    const targetName =
      rawEntry?.entry || parseInputOptionToString(rawEntry?.input) || `build-${index}`;
    const targetId = sanitizeTargetId(`build__${targetName}`);
    const configFileAbs = rawEntry?.config ? path.resolve(projectDir, rawEntry.config) : '';
    const configFingerprint = crypto
      .createHash('sha256')
      .update(sharedBaseHash)
      .update(targetName)
      .update(configFileAbs && fs.existsSync(configFileAbs) ? sha256File(configFileAbs) : '')
      .update(targetName.endsWith('src/main/index.ts') ? mainRuntimeSource : '')
      .digest('hex');
    const dirSnapshots = computeTargetDirSnapshots('build', targetName, repoRoot, projectDir);
    const targetCacheDir = path.join(cacheRoot, targetId);
    const metaPath = path.join(targetCacheDir, 'meta.json');

    let prevMeta = null;
    let hit = false;
    if (fs.existsSync(metaPath)) {
      try {
        prevMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (
          prevMeta.schemaVersion === VITE_CACHE_SCHEMA_VERSION &&
          prevMeta.configFingerprint === configFingerprint &&
          snapshotsStillMatch(prevMeta.dirSnapshots, dirSnapshots) &&
          inputsStillMatch(prevMeta.inputs) &&
          restoreCachedTargetOutputs(targetCacheDir, buildOutDir, prevMeta, buildManifest[targetId])
        ) {
          hit = true;
        }
      } catch {
        prevMeta = null;
      }
    }

    if (hit) {
      buildCached++;
      for (const o of prevMeta.outputs) allExpectedBuildFiles.push(o.relPath);
      nextBuildManifest[targetId] = {
        configFingerprint,
        outputs: prevMeta.outputs.map((o) => ({ relPath: o.relPath, size: o.size })),
      };
    } else {
      missed.push({
        kind: 'build',
        index,
        targetName,
        targetId,
        targetCacheDir,
        destDir: buildOutDir,
        configFingerprint,
        dirSnapshots,
        prevInputs: prevMeta?.inputs ?? null,
      });
    }
  }

  for (let index = 0; index < pluginConfig.renderer.length; index++) {
    const rawRenderer = pluginConfig.renderer[index];
    const targetName = rawRenderer?.name || `renderer-${index}`;
    const targetId = sanitizeTargetId(`renderer__${targetName}`);
    const configFileAbs = rawRenderer?.config ? path.resolve(projectDir, rawRenderer.config) : '';
    const configFingerprint = crypto
      .createHash('sha256')
      .update(sharedBaseHash)
      .update(targetName)
      .update(configFileAbs && fs.existsSync(configFileAbs) ? sha256File(configFileAbs) : '')
      .digest('hex');
    const dirSnapshots = computeTargetDirSnapshots('renderer', targetName, repoRoot, projectDir);
    const targetCacheDir = path.join(cacheRoot, targetId);
    const rendererOutDir = path.join(rendererBaseDir, targetName);
    const stampPath = path.join(rendererOutDir, '.cache-stamp.json');

    let rendererStamp = null;
    try {
      rendererStamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    } catch {
      rendererStamp = null;
    }

    const metaPath = path.join(targetCacheDir, 'meta.json');
    let prevMeta = null;
    let hit = false;
    if (fs.existsSync(metaPath)) {
      try {
        prevMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (
          prevMeta.schemaVersion === VITE_CACHE_SCHEMA_VERSION &&
          prevMeta.configFingerprint === configFingerprint &&
          snapshotsStillMatch(prevMeta.dirSnapshots, dirSnapshots) &&
          inputsStillMatch(prevMeta.inputs) &&
          restoreCachedTargetOutputs(targetCacheDir, rendererOutDir, prevMeta, rendererStamp)
        ) {
          hit = true;
        }
      } catch {
        prevMeta = null;
      }
    }

    if (hit) {
      rendererCached++;
      fs.mkdirSync(rendererOutDir, { recursive: true });
      fs.writeFileSync(
        stampPath,
        JSON.stringify({
          configFingerprint,
          outputs: prevMeta.outputs.map((o) => ({ relPath: o.relPath, size: o.size })),
        }),
      );
    } else {
      missed.push({
        kind: 'renderer',
        index,
        targetName,
        targetId,
        targetCacheDir,
        destDir: rendererOutDir,
        stampPath,
        configFingerprint,
        dirSnapshots,
        prevInputs: prevMeta?.inputs ?? null,
      });
    }
  }

  if (missed.length > 0) {
    const missedByKey = new Map(missed.map((m) => [`${m.kind}:${m.index}`, m]));
    const batches = partitionMissedTargets(missed);
    const batchResults = await Promise.all(
      batches.map((batch) => {
        const isHeavy = batch.some(
          (item) =>
            (item.kind === 'build' && item.targetName.endsWith('src/main/index.ts')) ||
            (item.kind === 'renderer' && item.targetName === 'main_window'),
        );
        return runWorkerBatch(
          projectDir,
          pluginConfig,
          batch.map(({ kind, index, targetName }) => ({ kind, index, targetName })),
          env,
          isHeavy ? 6144 : 4096,
        );
      }),
    );

    for (const results of batchResults) {
      for (const res of results) {
        const entry = missedByKey.get(`${res.kind}:${res.index}`);
        if (!entry) continue;
        const inputs = buildInputRecords(res.inputFiles, entry.prevInputs, repoRoot);
        const outputRelPaths = res.emittedFiles.filter((f) => f !== '.cache-stamp.json');
        const savedOutputs = saveTargetCache(
          entry.targetCacheDir,
          entry.destDir,
          {
            schemaVersion: VITE_CACHE_SCHEMA_VERSION,
            targetId: entry.targetId,
            kind: entry.kind,
            configFingerprint: entry.configFingerprint,
            dirSnapshots: entry.dirSnapshots,
            inputs,
          },
          outputRelPaths,
        );
        if (entry.kind === 'build') {
          buildRebuilt++;
          for (const o of savedOutputs) allExpectedBuildFiles.push(o.relPath);
          nextBuildManifest[entry.targetId] = {
            configFingerprint: entry.configFingerprint,
            outputs: savedOutputs.map((o) => ({ relPath: o.relPath, size: o.size })),
          };
        } else {
          rendererRebuilt++;
          fs.writeFileSync(
            entry.stampPath,
            JSON.stringify({
              configFingerprint: entry.configFingerprint,
              outputs: savedOutputs.map((o) => ({ relPath: o.relPath, size: o.size })),
            }),
          );
        }
        if (env.CINDY_LOCAL_FORMATTED === '1') {
          stepOk(`Built target ${entry.targetName}`, { indent: indent + 2, ms: res.durationMs });
        }
      }
    }
  }

  pruneOrphanBuildFiles(buildOutDir, allExpectedBuildFiles);
  fs.writeFileSync(buildManifestPath, JSON.stringify(nextBuildManifest));

  const elapsedMs = Date.now() - t0;
  const totalBuild = pluginConfig.build.length;
  const totalRenderer = pluginConfig.renderer.length;
  if (env.CINDY_LOCAL_FORMATTED === '1') {
    stepOk(
      `[plugin-vite] Production bundles (main/preload ${buildCached}/${totalBuild} cached, ${buildRebuilt} rebuilt | renderer ${rendererCached}/${totalRenderer} cached, ${rendererRebuilt} rebuilt)`,
      { indent, ms: elapsedMs },
    );
  } else {
    console.log(
      `[forge:vite-cache] build: ${buildCached}/${totalBuild} cached (${buildRebuilt} rebuilt) | renderer: ${rendererCached}/${totalRenderer} cached (${rendererRebuilt} rebuilt) in ${(elapsedMs / 1000).toFixed(1)}s`,
    );
  }

  return {
    buildCached,
    buildRebuilt,
    rendererCached,
    rendererRebuilt,
    anyRebuilt: buildRebuilt > 0 || rendererRebuilt > 0,
    elapsedMs,
  };
}
