import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CACHE_SCHEMA_VERSION = 'v1';
const MAX_SLOTS_PER_COMPONENT = 4;
const SKIP_DIR_NAMES = new Set(['.git', '.build', 'target', 'node_modules', '.DS_Store']);

export interface NativeCacheOutputSpec {
  /** Absolute destination path of the file or directory produced by the build. */
  path: string;
  /** Restore 0o755 mode on POSIX when copying back from cache. */
  executable?: boolean;
  /** True when `path` is a directory tree rather than a single file. */
  isDir?: boolean;
}

interface CachedOutputManifestEntry {
  index: number;
  name: string;
  isDir: boolean;
  executable: boolean;
  sha256: string;
}

interface NativeCacheManifest {
  schemaVersion: string;
  name: string;
  key: string;
  createdAt: string;
  outputs: CachedOutputManifestEntry[];
}

export function isNativeCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CINDY_NATIVE_CACHE !== '0';
}

export function resolveNativeCacheRoot(
  desktopRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env.CINDY_NATIVE_CACHE_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.join(desktopRoot, 'node_modules', '.cache', 'cindy-native');
}

let cachedMacToolchainFingerprint: string | null = null;

export function getMacToolchainFingerprint(): string {
  if (process.platform !== 'darwin') return 'non-darwin';
  if (cachedMacToolchainFingerprint !== null) return cachedMacToolchainFingerprint;
  const fromEnv = process.env.CINDY_MAC_TOOLCHAIN_FINGERPRINT?.trim();
  if (fromEnv) {
    cachedMacToolchainFingerprint = fromEnv;
    return cachedMacToolchainFingerprint;
  }
  const probe = (cmd: string, args: string[]): string => {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    if (r.status !== 0) return 'unavailable';
    return (r.stdout || '').split(/\r?\n/)[0]?.trim() || 'empty';
  };
  const parts = [
    `sdk=${probe('xcrun', ['--sdk', 'macosx', '--show-sdk-version'])}`,
    `sdkBuild=${probe('xcrun', ['--sdk', 'macosx', '--show-sdk-build-version'])}`,
    `swift=${probe('swiftc', ['--version'])}`,
    `clang=${probe('xcrun', ['clang', '--version'])}`,
  ];
  cachedMacToolchainFingerprint = parts.join('|');
  return cachedMacToolchainFingerprint;
}

function copyFileFast(src: string, dst: string): void {
  try {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

function hashSingleFile(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function hashPathRecursive(targetPath: string): string {
  const stat = fs.lstatSync(targetPath);
  const hash = crypto.createHash('sha256');
  if (stat.isFile()) {
    hash.update('file:');
    hash.update(fs.readFileSync(targetPath));
    return hash.digest('hex');
  }
  if (stat.isSymbolicLink()) {
    hash.update(`symlink:${fs.readlinkSync(targetPath)}`);
    return hash.digest('hex');
  }
  if (!stat.isDirectory()) {
    hash.update(`other:${stat.mode}`);
    return hash.digest('hex');
  }
  const entries: Array<{ rel: string; abs: string }> = [];
  const walk = (dir: string, relPrefix: string): void => {
    const dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const d of dirents) {
      if (SKIP_DIR_NAMES.has(d.name)) continue;
      const abs = path.join(dir, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(abs, rel);
      } else {
        entries.push({ rel, abs });
      }
    }
  };
  walk(targetPath, '');
  hash.update('dir:\n');
  for (const entry of entries) {
    const st = fs.lstatSync(entry.abs);
    if (st.isSymbolicLink()) {
      hash.update(`L:${entry.rel}:${fs.readlinkSync(entry.abs)}\n`);
    } else if (st.isFile()) {
      hash.update(`F:${entry.rel}:${hashSingleFile(entry.abs)}\n`);
    }
  }
  return hash.digest('hex');
}

export function computeNativeCacheKey(input: {
  name: string;
  params: Record<string, unknown>;
  files?: string[];
  fileBaseDir?: string;
  inlineStrings?: Record<string, string>;
  toolchain?: string;
}): string {
  const hash = crypto.createHash('sha256');
  hash.update(`schema:${CACHE_SCHEMA_VERSION}\n`);
  hash.update(`name:${input.name}\n`);
  hash.update(`toolchain:${input.toolchain ?? getMacToolchainFingerprint()}\n`);
  const sortedParams: Record<string, unknown> = {};
  for (const k of Object.keys(input.params).sort()) {
    sortedParams[k] = input.params[k];
  }
  hash.update(`params:${JSON.stringify(sortedParams)}\n`);
  if (input.inlineStrings) {
    for (const k of Object.keys(input.inlineStrings).sort()) {
      hash.update(`inline:${k}:${input.inlineStrings[k]}\n`);
    }
  }
  const fileEntries = (input.files ?? []).map((filePath) => {
    const label = input.fileBaseDir
      ? path.relative(input.fileBaseDir, filePath).replaceAll('\\', '/')
      : filePath;
    return { filePath, label };
  });
  fileEntries.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  for (const { filePath, label } of fileEntries) {
    if (!fs.existsSync(filePath)) {
      hash.update(`missing:${label}\n`);
    } else {
      hash.update(`path:${label}:${hashPathRecursive(filePath)}\n`);
    }
  }
  return hash.digest('hex');
}

function slotEntryPath(slotDir: string, entry: CachedOutputManifestEntry): string {
  return path.join(slotDir, `${entry.index}-${entry.name}`);
}

function tryRestoreFromSlot(
  slotDir: string,
  expectedKey: string,
  outputs: NativeCacheOutputSpec[],
): boolean {
  const manifestPath = path.join(slotDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return false;
  let manifest: NativeCacheManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as NativeCacheManifest;
  } catch {
    return false;
  }
  if (
    manifest.schemaVersion !== CACHE_SCHEMA_VERSION ||
    manifest.key !== expectedKey ||
    !Array.isArray(manifest.outputs) ||
    manifest.outputs.length !== outputs.length
  ) {
    return false;
  }
  // Verify every cached artifact in the slot before touching any destination.
  for (let i = 0; i < outputs.length; i++) {
    const entry = manifest.outputs[i];
    const spec = outputs[i];
    if (!entry || entry.index !== i || entry.isDir !== Boolean(spec.isDir)) return false;
    const cachedPath = slotEntryPath(slotDir, entry);
    if (!fs.existsSync(cachedPath)) return false;
    try {
      if (hashPathRecursive(cachedPath) !== entry.sha256) return false;
    } catch {
      return false;
    }
  }

  for (let i = 0; i < outputs.length; i++) {
    const entry = manifest.outputs[i];
    const spec = outputs[i];
    const cachedPath = slotEntryPath(slotDir, entry);
    // Skip disk write when destination already holds the exact same bytes.
    if (fs.existsSync(spec.path)) {
      try {
        if (hashPathRecursive(spec.path) === entry.sha256) {
          if (spec.executable && !spec.isDir && process.platform !== 'win32') {
            fs.chmodSync(spec.path, 0o755);
          }
          continue;
        }
      } catch {
        // Fall through and overwrite destination from cache.
      }
    }
    fs.mkdirSync(path.dirname(spec.path), { recursive: true });
    if (spec.isDir) {
      fs.rmSync(spec.path, { recursive: true, force: true });
      fs.cpSync(cachedPath, spec.path, { recursive: true, verbatimSymlinks: true });
    } else {
      copyFileFast(cachedPath, spec.path);
      if (spec.executable && process.platform !== 'win32') {
        fs.chmodSync(spec.path, 0o755);
      }
    }
  }
  // Bump slot mtime for LRU pruning.
  try {
    const now = new Date();
    fs.utimesSync(slotDir, now, now);
  } catch {
    // Ignore utimes errors.
  }
  return true;
}

function saveToSlot(
  componentDir: string,
  slotDir: string,
  name: string,
  key: string,
  outputs: NativeCacheOutputSpec[],
): void {
  fs.mkdirSync(componentDir, { recursive: true });
  const tempSlot = path.join(
    componentDir,
    `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(tempSlot, { recursive: true });
  try {
    const manifestOutputs: CachedOutputManifestEntry[] = [];
    for (let i = 0; i < outputs.length; i++) {
      const spec = outputs[i];
      if (!fs.existsSync(spec.path)) {
        throw new Error(`[forge:cache] expected output missing after build: ${spec.path}`);
      }
      const entry: CachedOutputManifestEntry = {
        index: i,
        name: path.basename(spec.path),
        isDir: Boolean(spec.isDir),
        executable: Boolean(spec.executable),
        sha256: hashPathRecursive(spec.path),
      };
      const dest = slotEntryPath(tempSlot, entry);
      if (spec.isDir) {
        fs.cpSync(spec.path, dest, { recursive: true, verbatimSymlinks: true });
      } else {
        copyFileFast(spec.path, dest);
        if (spec.executable && process.platform !== 'win32') {
          fs.chmodSync(dest, 0o755);
        }
      }
      manifestOutputs.push(entry);
    }
    const manifest: NativeCacheManifest = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      name,
      key,
      createdAt: new Date().toISOString(),
      outputs: manifestOutputs,
    };
    fs.writeFileSync(path.join(tempSlot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.rmSync(slotDir, { recursive: true, force: true });
    fs.renameSync(tempSlot, slotDir);
  } catch (err) {
    fs.rmSync(tempSlot, { recursive: true, force: true });
    throw err;
  }

  // Keep only the most recent MAX_SLOTS_PER_COMPONENT slots.
  try {
    const entries = fs
      .readdirSync(componentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.tmp-'))
      .map((d) => {
        const full = path.join(componentDir, d.name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(MAX_SLOTS_PER_COMPONENT)) {
      fs.rmSync(stale.full, { recursive: true, force: true });
    }
  } catch {
    // Non-fatal cache pruning failure.
  }
}

export async function withCachedNativeOutputs(options: {
  cacheRoot: string;
  name: string;
  key: string;
  outputs: NativeCacheOutputSpec[];
  build: () => void | Promise<void>;
  enabled?: boolean;
  quiet?: boolean;
}): Promise<{ hit: boolean }> {
  const enabled = options.enabled ?? isNativeCacheEnabled();
  const quiet = options.quiet ?? process.env.CINDY_LOCAL_FORMATTED === '1';
  if (!enabled) {
    await options.build();
    return { hit: false };
  }
  const componentDir = path.join(options.cacheRoot, options.name);
  const slotDir = path.join(componentDir, options.key);
  if (tryRestoreFromSlot(slotDir, options.key, options.outputs)) {
    if (!quiet) {
      console.log(`[forge:cache] hit ${options.name} (${options.key.slice(0, 10)})`);
    }
    return { hit: true };
  }
  const t0 = Date.now();
  await options.build();
  saveToSlot(componentDir, slotDir, options.name, options.key, options.outputs);
  if (!quiet) {
    console.log(
      `[forge:cache] built ${options.name} (${options.key.slice(0, 10)}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
  }
  return { hit: false };
}

export function runCommandAsync(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; label?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      reject(new Error(`[forge] ${options.label ?? command} spawn failed: ${err.message}`));
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        const detail = (stderr || stdout).trim();
        reject(
          new Error(
            `[forge] ${options.label ?? command} failed with exit code ${code}${detail ? `:\n${detail}` : ''}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  let firstError: unknown = null;

  async function worker(): Promise<void> {
    while (true) {
      if (firstError !== null) return;
      const index = nextIndex++;
      if (index >= tasks.length) return;
      try {
        results[index] = await tasks[index]();
      } catch (err) {
        if (firstError === null) firstError = err;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  if (firstError !== null) throw firstError;
  return results;
}
