import path from 'node:path';
import { namedHookWithTaskFn } from '@electron-forge/plugin-base';
import { VitePlugin } from '@electron-forge/plugin-vite';
import type { ForgeMultiHookMap } from '@electron-forge/shared-types';
// @ts-expect-error local build helper is an untyped .mjs script
import { runCachedViteBuilds } from './scripts/local-vite-runner.mjs';

/**
 * Local-only opt-in subclass of Electron Forge's VitePlugin (enabled when
 * `CINDY_VITE_CACHE=1`).
 *
 * Note: `@electron-forge/plugin-vite` assigns `this.getHooks = () => ...` as
 * an own instance property in its constructor, which shadows prototype methods.
 * We therefore wrap `this.getHooks` on the instance after `super(config)`.
 */
export class CachingVitePlugin extends VitePlugin {
  constructor(config: ConstructorParameters<typeof VitePlugin>[0]) {
    super(config);
    const baseGetHooks = this.getHooks;
    this.getHooks = (): ForgeMultiHookMap => {
      const hooks = baseGetHooks();
      return {
        ...hooks,
        prePackage: [
          namedHookWithTaskFn(async () => {
            const self = this as unknown as {
              isProd: boolean;
              baseDir: string;
              projectDir: string;
              config: ConstructorParameters<typeof VitePlugin>[0];
            };
            self.isProd = true;
            const custom = process.env.CINDY_VITE_CACHE_DIR?.trim();
            const cacheRoot = custom
              ? path.resolve(custom)
              : path.join(self.projectDir, 'node_modules', '.cache', 'cindy-vite');
            await runCachedViteBuilds({
              projectDir: self.projectDir,
              baseDir: self.baseDir,
              pluginConfig: self.config,
              cacheRoot,
              env: process.env,
              indent: 4,
            });
          }, 'Building production Vite bundles (cached)'),
        ],
      };
    };
  }
}
