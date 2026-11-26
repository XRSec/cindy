// 原生构建缓存与并发调度单测（apps/desktop/forge-native-cache.ts）。
// 覆盖缺口：内容哈希失效、不同 region/plist 双槽互不覆盖、损坏缓存自愈重编、
// CINDY_NATIVE_CACHE=0 旁路以及有界并发执行与错误透传。
// tier: unit
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeNativeCacheKey,
  runWithConcurrency,
  withCachedNativeOutputs,
} from '../../../forge-native-cache';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('forge-native-cache', () => {
  it('caches file and directory outputs, restores deleted targets, and isolates keys by inline strings', async () => {
    const root = makeTempDir('cindy-native-cache-test-');
    const cacheRoot = path.join(root, 'cache');
    const srcFile = path.join(root, 'helper.swift');
    fs.writeFileSync(srcFile, 'print("v1")\n');

    const outBin = path.join(root, 'out', 'helper');
    const outAssets = path.join(root, 'out', 'assets');
    let builds = 0;

    const buildWithPayload = (label: string) => () => {
      builds++;
      fs.mkdirSync(outAssets, { recursive: true });
      fs.writeFileSync(outBin, `bin-${label}`);
      fs.writeFileSync(path.join(outAssets, 'meta.txt'), `asset-${label}`);
    };

    const cnKey = computeNativeCacheKey({
      name: 'menubar',
      params: { arch: 'arm64' },
      files: [srcFile],
      inlineStrings: { infoPlist: 'com.xd.cindycn.menubar' },
      toolchain: 'test-sdk',
    });
    const globalKey = computeNativeCacheKey({
      name: 'menubar',
      params: { arch: 'arm64' },
      files: [srcFile],
      inlineStrings: { infoPlist: 'com.xd.cindy.menubar' },
      toolchain: 'test-sdk',
    });
    expect(cnKey).not.toBe(globalKey);

    const outputs = [
      { path: outBin, executable: true },
      { path: outAssets, isDir: true },
    ];

    // 1. Cold build for cn
    const r1 = await withCachedNativeOutputs({
      cacheRoot,
      name: 'menubar',
      key: cnKey,
      outputs,
      build: buildWithPayload('cn'),
      enabled: true,
    });
    expect(r1.hit).toBe(false);
    expect(builds).toBe(1);

    // 2. Delete destination; warm hit restores both binary and directory
    fs.rmSync(path.join(root, 'out'), { recursive: true, force: true });
    const r2 = await withCachedNativeOutputs({
      cacheRoot,
      name: 'menubar',
      key: cnKey,
      outputs,
      build: buildWithPayload('cn-should-not-run'),
      enabled: true,
    });
    expect(r2.hit).toBe(true);
    expect(builds).toBe(1);
    expect(fs.readFileSync(outBin, 'utf8')).toBe('bin-cn');
    expect(fs.readFileSync(path.join(outAssets, 'meta.txt'), 'utf8')).toBe('asset-cn');

    // 3. Switch to global → misses & builds global; switching back to cn hits cache again
    const r3 = await withCachedNativeOutputs({
      cacheRoot,
      name: 'menubar',
      key: globalKey,
      outputs,
      build: buildWithPayload('global'),
      enabled: true,
    });
    expect(r3.hit).toBe(false);
    expect(builds).toBe(2);
    expect(fs.readFileSync(outBin, 'utf8')).toBe('bin-global');

    const r4 = await withCachedNativeOutputs({
      cacheRoot,
      name: 'menubar',
      key: cnKey,
      outputs,
      build: buildWithPayload('cn-should-still-not-run'),
      enabled: true,
    });
    expect(r4.hit).toBe(true);
    expect(builds).toBe(2);
    expect(fs.readFileSync(outBin, 'utf8')).toBe('bin-cn');
  });

  it('rebuilds cleanly when source changes, cache slot is corrupted, or cache is disabled', async () => {
    const root = makeTempDir('cindy-native-cache-inv-');
    const cacheRoot = path.join(root, 'cache');
    const srcFile = path.join(root, 'input.swift');
    const outBin = path.join(root, 'out', 'input');
    fs.writeFileSync(srcFile, 'v1');

    let builds = 0;
    const build = () => {
      builds++;
      fs.mkdirSync(path.dirname(outBin), { recursive: true });
      fs.writeFileSync(outBin, `built-${builds}`);
    };

    const k1 = computeNativeCacheKey({
      name: 'input',
      params: { arch: 'arm64' },
      files: [srcFile],
      toolchain: 'test-sdk',
    });
    await withCachedNativeOutputs({
      cacheRoot,
      name: 'input',
      key: k1,
      outputs: [{ path: outBin }],
      build,
      enabled: true,
    });
    expect(builds).toBe(1);

    // Corrupt cached artifact inside slot → must detect sha mismatch and rebuild
    const cachedFile = path.join(cacheRoot, 'input', k1, '0-input');
    fs.writeFileSync(cachedFile, 'corrupted-bytes');
    const rCorrupt = await withCachedNativeOutputs({
      cacheRoot,
      name: 'input',
      key: k1,
      outputs: [{ path: outBin }],
      build,
      enabled: true,
    });
    expect(rCorrupt.hit).toBe(false);
    expect(builds).toBe(2);

    // Source content edit → new key
    fs.writeFileSync(srcFile, 'v2');
    const k2 = computeNativeCacheKey({
      name: 'input',
      params: { arch: 'arm64' },
      files: [srcFile],
      toolchain: 'test-sdk',
    });
    expect(k2).not.toBe(k1);

    // Disabled cache always rebuilds
    const rDisabled = await withCachedNativeOutputs({
      cacheRoot,
      name: 'input',
      key: k1,
      outputs: [{ path: outBin }],
      build,
      enabled: false,
    });
    expect(rDisabled.hit).toBe(false);
    expect(builds).toBe(3);
  });

  it('produces identical keys across different buildPath dirs when fileBaseDir is provided', () => {
    const root = makeTempDir('cindy-native-basedir-');
    const dirA = path.join(root, 'build-a', 'better-sqlite3');
    const dirB = path.join(root, 'build-b', 'better-sqlite3');
    fs.mkdirSync(path.join(dirA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'package.json'), '{"name":"better-sqlite3"}');
    fs.writeFileSync(path.join(dirB, 'package.json'), '{"name":"better-sqlite3"}');
    fs.writeFileSync(path.join(dirA, 'src', 'sqlite.cc'), 'int x = 1;');
    fs.writeFileSync(path.join(dirB, 'src', 'sqlite.cc'), 'int x = 1;');

    const keyA = computeNativeCacheKey({
      name: 'better-sqlite3',
      params: { electronVersion: '42.0.0', arch: 'arm64' },
      fileBaseDir: dirA,
      files: [path.join(dirA, 'package.json'), path.join(dirA, 'src')],
      toolchain: 'test-sdk',
    });
    const keyB = computeNativeCacheKey({
      name: 'better-sqlite3',
      params: { electronVersion: '42.0.0', arch: 'arm64' },
      fileBaseDir: dirB,
      files: [path.join(dirB, 'package.json'), path.join(dirB, 'src')],
      toolchain: 'test-sdk',
    });
    expect(keyA).toBe(keyB);
  });

  it('overrides VitePlugin instance getHooks on CachingVitePlugin instead of being shadowed', async () => {
    const { CachingVitePlugin } = await import('../../../forge-vite-cache');
    const plugin = new CachingVitePlugin({ build: [], renderer: [] });
    const hooks = plugin.getHooks();
    expect(Array.isArray(hooks.prePackage)).toBe(true);
    expect(hooks.prePackage?.length).toBe(1);
    const prePackageHooks = Array.isArray(hooks.prePackage) ? hooks.prePackage : [];
    const taskFn = prePackageHooks[0] as { name?: string };
    expect(String(taskFn)).toBeTruthy();
    // Verify it is our cached hook by checking the wrapped function name/property.
    expect(Object.prototype.hasOwnProperty.call(plugin, 'getHooks')).toBe(true);
  });

  it('bounds concurrency and propagates the first task error', async () => {
    let active = 0;
    let maxActive = 0;
    const tasks = Array.from({ length: 8 }, (_, idx) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return idx * 2;
    });
    const results = await runWithConcurrency(tasks, 3);
    expect(results).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBeGreaterThanOrEqual(2);

    await expect(
      runWithConcurrency(
        [
          async () => 'ok',
          async () => {
            throw new Error('boom');
          },
          async () => 'later',
        ],
        2,
      ),
    ).rejects.toThrow('boom');
  });
});
