/**
 * gameplay-boundary.test.ts —— 玩法插件静态边界（「每个玩法只建在引擎上、可任意叠」的静态证据）。
 *
 * 钉住：
 *  - 玩法文件（src/gameplays/<插件>/**）只允许 import 引擎（src/engine）、公共契约（src/gameplays/contracts.ts）
 *    或自己插件目录内的文件；**禁止 import 别的玩法目录**（玩法之间不互相依赖）。
 *  - 不摸旧 src/sim、src/mods、src/server、src/client、src/shared，也不直接 import node 内置模块。
 *  - 唯一的例外：needs/worker-entry.ts 是 worker/演示的「装配入口」（组合根，负责列出挂哪些插件），
 *    允许 import 各玩法；contracts.ts 是公共契约薄层，只许 import 引擎。
 *  - 扫描非空跑：至少扫到 card-draw / pawn / stockpile / world / needs / gathering / tower-defense / turn-tactics 八个玩法目录 + contracts.ts。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const ENGINE = join(SRC, 'engine');
const GAMEPLAYS = join(SRC, 'gameplays');
const CONTRACTS = join(GAMEPLAYS, 'contracts.ts');
const CONTRACTS_NO_EXT = join(GAMEPLAYS, 'contracts');
const isContractsTarget = (target: string): boolean => target === CONTRACTS || target === CONTRACTS_NO_EXT;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (/\.(?:ts|mts|cts|js|mjs)$/.test(ent.name)) out.push(p);
  }
  return out;
}

/** 收集静态 import/export from、副作用 import '...'、动态 import('...')、require('...') 的模块说明符 */
function importSpecifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g)) out.push(m[1]);
  for (const m of src.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  for (const m of src.matchAll(/\bimport\s*\(\s*`([^`]+)`\s*\)/g)) out.push(m[1]);
  for (const m of src.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  for (const m of src.matchAll(/\brequire\s*\(\s*`([^`]+)`\s*\)/g)) out.push(m[1]);
  return out;
}

function inside(target: string, dir: string): boolean {
  return target === dir || target.startsWith(dir + sep);
}

describe('边界：src/gameplays/** 插件只 import 引擎 / 公共契约 / 自己', () => {
  const files = walk(GAMEPLAYS);

  it('扫描非空跑：至少扫到八个玩法目录 + contracts.ts', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
    const dirs = new Set(files.map((f) => relative(GAMEPLAYS, f).split(/[\\/]/)[0]));
    expect([...dirs]).toEqual(
      expect.arrayContaining(['card-draw', 'pawn', 'stockpile', 'world', 'needs', 'gathering', 'tower-defense', 'turn-tactics', 'contracts.ts']),
    );
  });

  it('每个玩法文件不 import 别的玩法目录（只许 engine / contracts / 自己插件目录）', () => {
    const bad: string[] = [];
    let checked = 0;
    for (const f of files) {
      const rel = relative(GAMEPLAYS, f).split(sep).join('/');
      const pluginDir = rel.split('/')[0];
      const isCompositionRoot = rel === 'needs/worker-entry.ts';
      const isContracts = isContractsTarget(f);
      const src = readFileSync(f, 'utf8');
      for (const imp of importSpecifiers(src)) {
        checked++;
        if (!imp.startsWith('.')) {
          bad.push(`${rel}: 非相对 import ${imp}`);
          continue;
        }
        const target = resolve(dirname(f), imp);
        const inEngine = inside(target, ENGINE) || target === join(ENGINE, 'index');
        const inContracts = isContractsTarget(target);
        const inOwnPlugin = !isContracts && inside(target, join(GAMEPLAYS, pluginDir));
        if (isCompositionRoot) {
          if (!inEngine && !inContracts && !inside(target, GAMEPLAYS)) bad.push(`${rel}: 越界 import ${imp}`);
          continue;
        }
        if (isContracts) {
          if (!inEngine) bad.push(`${rel}: 公共契约只许 import 引擎，发现 ${imp}`);
          continue;
        }
        if (!inEngine && !inContracts && !inOwnPlugin) {
          bad.push(`${rel}: 玩法不得 import 别的玩法/越界：${imp}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});