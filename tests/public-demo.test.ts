import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEmptyState } from '../src/core';

test('public practice build isolates storage and refuses real ledgers before touching IndexedDB', async () => {
  const root = process.cwd();
  const outdir = path.join(root, '.test-build', 'public-practice');
  await mkdir(outdir, { recursive: true });
  const modules: Record<string, any> = {};
  for (const mode of ['public-demo', 'production']) {
    const outfile = path.join(outdir, `${mode}.mjs`);
    await build({
      stdin: { contents: "export * from './src/platform/runtime'; export * from './src/platform/storage';", resolveDir: root },
      outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external',
      define: { 'import.meta.env.MODE': JSON.stringify(mode) }, logLevel: 'silent',
    });
    modules[mode] = await import(pathToFileURL(outfile).href);
  }
  const demo = modules['public-demo'], desktop = modules.production;
  assert.equal(demo.publicDemo, true);
  assert.notEqual(demo.ledgerDatabaseName, desktop.ledgerDatabaseName);
  assert.notEqual(demo.ledgerBroadcastName, desktop.ledgerBroadcastName);
  const real = createEmptyState();
  assert.throws(() => demo.assertWorkspaceDocument('main', real), /在线演示/);
  await assert.rejects(demo.loadState('main'), /在线演示不读取真实账套/);
  await assert.rejects(demo.saveState('main', { ...real, revision: 1 }, 0), /在线演示/);
  assert.throws(() => demo.assertWorkspaceDocument('demo', real), /不能互相覆盖/);
  assert.doesNotThrow(() => demo.assertWorkspaceDocument('demo', { ...real, demo: true }));
  assert.equal(desktop.publicDemo, false);
  assert.equal(desktop.ledgerDatabaseName, 'indiebiz-manager-v9');
  assert.doesNotThrow(() => desktop.assertWorkspaceDocument('main', real));
});
