#!/usr/bin/env node
/**
 * scripts/build-demo-playable-page.mjs —— 重打 demo-playable-page.html 里内嵌的 V4 浏览器包。
 *
 * 页面是单文件（无外链）：把 engine 公开面 + 七个玩法插件用 esbuild 打成 IIFE 挂到 window.V4，
 * 再替换回 <script>"use strict"; ... </script> 那一段。改完玩法插件后跑：
 *   node scripts/build-demo-playable-page.mjs
 * 然后用 `npx tsx scripts/demo-playable-server.ts --http 18877 --ws 18878` 打开页面验证。
 */
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pagePath = join(root, 'scripts', 'demo-playable-page.html');

const entry = [
  "export * from './src/engine';",
  "export * from './src/gameplays/card-draw';",
  "export * from './src/gameplays/pawn';",
  "export * from './src/gameplays/stockpile';",
  "export * from './src/gameplays/world';",
  "export * from './src/gameplays/needs';",
  "export * from './src/gameplays/gathering';",
  "export * from './src/gameplays/tower-defense';",
  "export * from './src/gameplays/turn-tactics';",
].join('\n');

const result = await build({
  stdin: {
    contents: entry,
    resolveDir: root,
    sourcefile: '.tmp-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  globalName: 'V4',
  platform: 'browser',
  target: ['es2020'],
  write: false,
  legalComments: 'none',
  logLevel: 'warning',
});

const js = result.outputFiles[0].text.trim();
const html = readFileSync(pagePath, 'utf8');
const startMarker = '<script>"use strict";\n';
const start = html.indexOf(startMarker);
if (start < 0) throw new Error('页面里找不到内嵌包起始标记 <script>"use strict";');
const contentStart = start + startMarker.length;
const end = html.indexOf('\n</script>', contentStart);
if (end < 0) throw new Error('页面里找不到内嵌包结束标记 </script>');
const next = html.slice(0, contentStart) + js + html.slice(end);
writeFileSync(pagePath, next, 'utf8');
console.log(`已重打内嵌 V4 包：${js.length} 字符 → ${pagePath}`);