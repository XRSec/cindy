// 本地快速打包入口参数解析单测（apps/desktop/scripts/package-local.mjs）。
// 覆盖缺口：默认 region 必须落在 global（docs/product-rules/region-and-editions.md §2.2），
// --region/--arch/--dest 同时支持空格与 = 写法，--full/--minify 开关，非法参数与重复 --region 必须 fail closed，
// 以及 findMachOFiles 精确识别 Mach-O 并排除 Java .class 魔数冲突。
// tier: unit (node:test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseLocalPackageArgs } from '../../apps/desktop/scripts/package-local.mjs';
import { findMachOFiles } from '../../apps/desktop/scripts/ci/lib.mjs';

test('parseLocalPackageArgs: 缺省 region 落在 global 且默认开启双缓存', () => {
  const out = parseLocalPackageArgs([], { arch: 'arm64' });
  assert.equal(out.region, 'global');
  assert.equal(out.arch, 'arm64');
  assert.equal(out.ditto, false);
  assert.equal(out.dest, null);
  assert.equal(out.nativeCache, true);
  assert.equal(out.viteCache, true);
  assert.equal(out.noSign, false);
  assert.equal(out.dbValidate, false);
  assert.equal(out.full, false);
  assert.equal(out.minify, false);
});

test('parseLocalPackageArgs: 支持 pnpm 透传 --、空格与等号形式及缓存/安装开关', () => {
  const out = parseLocalPackageArgs(
    ['--', '--region=cn', '--arch', 'x64', '--dest=/tmp/CustomCindy.app', '--no-vite-cache', '--db-validate', '--full', '--minify'],
    { arch: 'arm64' },
  );
  assert.equal(out.region, 'cn');
  assert.equal(out.arch, 'x64');
  assert.equal(out.ditto, true);
  assert.equal(out.dest, '/tmp/CustomCindy.app');
  assert.equal(out.nativeCache, true);
  assert.equal(out.viteCache, false);
  assert.equal(out.dbValidate, true);
  assert.equal(out.full, true);
  assert.equal(out.minify, true);

  const noCache = parseLocalPackageArgs(['--region', 'dev', '--ditto', '--no-cache', '--no-sign'], {
    arch: 'arm64',
  });
  assert.equal(noCache.region, 'dev');
  assert.equal(noCache.ditto, true);
  assert.equal(noCache.nativeCache, false);
  assert.equal(noCache.viteCache, false);
  assert.equal(noCache.noSign, true);
});

test('parseLocalPackageArgs: 非法参数、未知区域/架构与重复 --region 立即拒绝', () => {
  assert.throws(() => parseLocalPackageArgs(['--unknown'], { arch: 'arm64' }), /未知参数/);
  assert.throws(() => parseLocalPackageArgs(['--region', 'jp'], { arch: 'arm64' }), /不支持的 region/);
  assert.throws(() => parseLocalPackageArgs(['--arch', 'ia32'], { arch: 'arm64' }), /不支持的 darwin arch/);
  assert.throws(
    () => parseLocalPackageArgs(['--region', 'cn', '--region', 'global'], { arch: 'arm64' }),
    /--region 只能传一次/,
  );
  assert.throws(() => parseLocalPackageArgs(['--region='], { arch: 'arm64' }), /需要一个值/);
});

test('findMachOFiles: 精确识别 32/64/Fat Mach-O 并排除 Java .class 文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-macho-test-'));
  try {
    const macho64 = path.join(tmp, 'bin64');
    const buf64 = Buffer.alloc(16);
    buf64.writeUInt32BE(0xcffaedfe, 0);
    fs.writeFileSync(macho64, buf64);

    const fatMacho = path.join(tmp, 'fat');
    const bufFat = Buffer.alloc(16);
    bufFat.writeUInt32BE(0xcafebabe, 0);
    bufFat.writeUInt32BE(2, 4); // nfat_arch = 2
    fs.writeFileSync(fatMacho, bufFat);

    const javaClass = path.join(tmp, 'Foo.class');
    const bufJava = Buffer.alloc(16);
    bufJava.writeUInt32BE(0xcafebabe, 0);
    bufJava.writeUInt32BE(0x00000041, 4); // Java class version 65
    fs.writeFileSync(javaClass, bufJava);

    const textFile = path.join(tmp, 'readme.txt');
    fs.writeFileSync(textFile, 'hello');

    const found = findMachOFiles(tmp);
    assert.deepEqual(found, [macho64, fatMacho].sort());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
