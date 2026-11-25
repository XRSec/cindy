import { createRequire } from 'node:module';
import * as path from 'node:path';

const _require = createRequire(__filename);

export interface PackagerUnzipModule {
  extractElectronZip: (zipPath: string, targetDir: string) => Promise<void>;
}

interface ElectronInternalExtractZipModule {
  extract?: (zipPath: string, opts: { dir: string }) => Promise<void>;
  default?: (zipPath: string, opts: { dir: string }) => Promise<void>;
}

/**
 * `@electron/packager@18` extracts the cached Electron archive with `extract-zip@2.0.1`
 * (`yauzl@2.10.0` + `get-stream@5.2.0`), which deadlocks on Node >= 24 when reading
 * framework symlinks on macOS and can silently half-extract on Windows + Node >= 24.
 * Delegate to `@electron-internal/extract-zip` (already shipped by `electron@42`) so
 * Forge packaging uses the same native extractor as `electron/install.js`.
 */
export async function extractElectronZipCompat(zipPath: string, targetDir: string): Promise<void> {
  const mod = (await import('@electron-internal/extract-zip')) as ElectronInternalExtractZipModule;
  const extract = mod.extract ?? mod.default;
  if (typeof extract !== 'function') {
    throw new Error('[forge] @electron-internal/extract-zip does not export an extract function');
  }
  await extract(path.resolve(zipPath), { dir: path.resolve(targetDir) });
}

export function installPackagerZipExtractorPatch(target?: PackagerUnzipModule): void {
  if (target) {
    target.extractElectronZip = extractElectronZipCompat;
    return;
  }

  const targets = new Set<PackagerUnzipModule>();
  try {
    targets.add(_require('@electron/packager/dist/unzip') as PackagerUnzipModule);
  } catch {
    // Ignore if not directly resolvable from apps/desktop.
  }
  try {
    const forgeCorePkg = _require.resolve('@electron-forge/core/package.json');
    const forgeCoreRequire = createRequire(forgeCorePkg);
    targets.add(forgeCoreRequire('@electron/packager/dist/unzip') as PackagerUnzipModule);
  } catch {
    // Ignore if @electron-forge/core is unavailable in isolated unit contexts.
  }

  for (const mod of targets) {
    mod.extractElectronZip = extractElectronZipCompat;
  }
}

/**
 * Supply the local `electron/checksums.json` map to `@electron/packager` (`@electron/get`)
 * when packaging the workspace's pinned Electron version, matching `electron/install.js`
 * and `scripts/ensure-deps.mjs` so cached Electron archives validate offline without
 * blocking on a fresh GitHub Releases `SHASUMS256.txt` download on every build.
 */
export function resolveBundledElectronDownloadOptions(
  env: NodeJS.ProcessEnv = process.env,
  loadJson: (specifier: string) => unknown = _require,
): { checksums: Record<string, string> } | undefined {
  if (env.electron_use_remote_checksums || env.npm_config_electron_use_remote_checksums) {
    return undefined;
  }
  try {
    const desktopPkg = loadJson('./package.json') as {
      devDependencies?: { electron?: string };
    };
    const electronPkg = loadJson('electron/package.json') as { version?: string };
    const pinnedVersion = desktopPkg.devDependencies?.electron?.replace(/^[~^]/, '');
    if (!electronPkg.version || !pinnedVersion || electronPkg.version !== pinnedVersion) {
      return undefined;
    }
    const checksums = loadJson('electron/checksums.json') as Record<string, string> | undefined;
    if (!checksums || typeof checksums !== 'object' || Object.keys(checksums).length === 0) {
      return undefined;
    }
    return { checksums };
  } catch {
    return undefined;
  }
}
