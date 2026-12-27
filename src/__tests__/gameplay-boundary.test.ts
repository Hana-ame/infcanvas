/**
 * gameplay-boundary.test.ts —— 玩法层静态边界（把原 engine-core 里只扫 card-draw 的扫描扩到整个 src/gameplays/**）。
 *
 * 钉住（Gemini 评审：边界守卫漏扫新玩法 needs）：
 *  - 每个玩法文件（含 worker-entry）只能 import 引擎（src/engine）或同层玩法（src/gameplays/**）；
 *    不许摸旧 src/sim、src/mods、src/server、src/client、src/shared，也不直接 import node 内置模块
 *  - 扫描非空跑：至少扫到 card-draw / needs / pawn 三个玩法目录
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, sep } from 'node:path';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const ENGINE = join(SRC, 'engine');
const GAMEPLAYS = join(SRC, 'gameplays');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (ent.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('边界：src/gameplays/** 只 import 引擎或同层玩法', () => {
  const files = walk(GAMEPLAYS);

  it('扫描非空跑：至少扫到 card-draw / pawn / stockpile / world / needs / gathering 六个玩法目录', () => {
    expect(files.length).toBeGreaterThanOrEqual(7);
    const dirs = new Set(files.map((f) => f.slice(GAMEPLAYS.length + 1).split(/[\\/]/)[0]));
    expect([...dirs]).toEqual(expect.arrayContaining(['card-draw', 'pawn', 'stockpile', 'world', 'needs', 'gathering']));
  });

  it('每个玩法文件的相对 import 都落在 engine/ 或 gameplays/ 内（不摸旧 sim / mods / server / client / shared）', () => {
    const bad: string[] = [];
    let checked = 0;
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        const imp = m[1];
        checked++;
        if (!imp.startsWith('.')) {
          bad.push(`${f.split(/[\\/]/).slice(-2).join('/')}: 非相对 import ${imp}`);
          continue;
        }
        const target = resolve(dirname(f), imp);
        const insideEngine = target === ENGINE || target === join(ENGINE, 'index') || target.startsWith(ENGINE + sep);
        const insideGameplays = target.startsWith(GAMEPLAYS + sep);
        if (!insideEngine && !insideGameplays) bad.push(`${f.split(/[\\/]/).slice(-2).join('/')}: 越界 import ${imp}`);
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});