import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

function normalizeModuleIdToFile(id) {
  if (!id || id.startsWith('\0')) return null;
  const clean = id.split('?')[0]?.split('#')[0] ?? '';
  if (!clean || !path.isAbsolute(clean)) return null;
  return clean;
}

function collectFilesRecursive(dirPath) {
  const out = [];
  if (!fs.existsSync(dirPath)) return out;
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const d of entries) {
      const abs = path.join(dir, d.name);
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) walk(abs, rel);
      else if (d.isFile()) out.push(rel);
    }
  };
  walk(dirPath, '');
  return out;
}

async function runTasks(payload) {
  const { projectDir, pluginConfig, tasks } = payload;
  const req = createRequire(path.join(projectDir, 'package.json'));
  const ViteConfigGenerator = req('@electron-forge/plugin-vite/dist/ViteConfig.js').default;
  const vite = req('vite');
  const generator = new ViteConfigGenerator(pluginConfig, projectDir, true);
  const disableMinify = process.env.CINDY_VITE_MINIFY === '0';
  const results = [];

  for (const task of tasks) {
    const t0 = Date.now();
    const rawEntry =
      task.kind === 'renderer'
        ? pluginConfig.renderer[task.index]
        : pluginConfig.build[task.index];
    const targetType = task.kind === 'renderer' ? 'renderer' : (rawEntry.target ?? 'main');
    const userConfig = await generator.resolveConfig(rawEntry, targetType);

    const buildCfg = {
      ...(userConfig.build ?? {}),
      reportCompressedSize: false,
      ...(disableMinify ? { minify: false, cssMinify: false } : {}),
    };

    const inputFiles = new Set();
    const emittedFiles = new Set();

    const trackerPlugin = {
      name: `cindy-vite-worker:track-${task.kind}`,
      buildEnd(err) {
        if (err) return;
        for (const id of this.getModuleIds()) {
          const file = normalizeModuleIdToFile(id);
          if (file) inputFiles.add(file);
        }
        for (const file of this.getWatchFiles()) {
          const norm = normalizeModuleIdToFile(file);
          if (norm) inputFiles.add(norm);
        }
      },
      ...(task.kind === 'build'
        ? {
            writeBundle(_opts, bundle) {
              for (const fileName of Object.keys(bundle)) {
                emittedFiles.add(fileName);
              }
            },
          }
        : {}),
    };

    const plugins =
      task.kind === 'build'
        ? [trackerPlugin, ...(userConfig.plugins ?? [])]
        : [...(userConfig.plugins ?? []), trackerPlugin];

    await vite.build({
      configFile: false,
      logLevel: task.kind === 'renderer' ? 'error' : 'silent',
      ...userConfig,
      build: buildCfg,
      plugins,
      clearScreen: false,
    });

    let finalEmitted;
    if (task.kind === 'renderer') {
      const rendererOutDir = path.resolve(
        projectDir,
        userConfig.build?.outDir || path.join('.vite/renderer', task.targetName),
      );
      finalEmitted = collectFilesRecursive(rendererOutDir);
    } else {
      finalEmitted = [...emittedFiles].sort();
    }

    results.push({
      kind: task.kind,
      index: task.index,
      targetName: task.targetName,
      inputFiles: [...inputFiles].sort(),
      emittedFiles: finalEmitted,
      durationMs: Date.now() - t0,
    });
  }

  return results;
}

function sendAndExit(payload, code) {
  if (typeof process.send === 'function') {
    process.send(payload, undefined, undefined, () => {
      process.exit(code);
    });
  } else {
    process.exit(code);
  }
}

process.on('message', async (msg) => {
  try {
    const results = await runTasks(msg);
    sendAndExit({ ok: true, results }, 0);
  } catch (err) {
    sendAndExit(
      {
        ok: false,
        error: err instanceof Error ? err.stack || err.message : String(err),
      },
      1,
    );
  }
});
