/**
 * demo-playable-wiring.test.ts —— 本地单权威可玩演示页的「塔防 + 战棋插件装配」接线测试。
 *
 * 钉住：
 *  - worker-entry 装配表 = 八件套（card-draw/pawn/stockpile/world/needs/gathering/tower-defense/turn-tactics），
 *    且 towerDefense / turnTactics 配置原样传给对应插件（demo 服务器与浏览器副本同构）。
 *  - 同一 Kernel 里殖民地插件、塔防、回合制战棋互不干扰地一起跑。
 *  - 演示页内嵌 V4 包、页面按钮、服务器命令白名单都已接上塔防和战棋。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../engine';
import needsWorkerEntry, { type PlayConfig } from '../gameplays/needs/worker-entry';
import { getNeeds } from '../gameplays/needs';
import { getTowerDefense, TOWER_DEFENSE_MODULE_ID } from '../gameplays/tower-defense';
import { getTurnTactics, TURN_TACTICS_MODULE_ID } from '../gameplays/turn-tactics';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const pageHtml = readFileSync(ROOT + 'scripts/demo-playable-page.html', 'utf8');
const serverSrc = readFileSync(ROOT + 'scripts/demo-playable-server.ts', 'utf8');

const DEMO_CONFIG: PlayConfig = {
  needs: { initialNeeds: { food: 55, rest: 55, mood: 60, san: 70 } },
  stockpile: { initial: { food: 8 } },
  gathering: {},
  towerDefense: { firstWaveDelay: 4, waveInterval: 20, enemySpeed: 0.35, enemyBaseCount: 1, lives: 15, gold: 30 },
  turnTactics: {
    size: 6,
    playerHp: 12,
    playerAtk: 4,
    playerMove: 2,
    playerRange: 2,
    enemyHp: 5,
    enemyAtk: 2,
    enemyMove: 1,
    enemyRange: 1,
  },
};

describe('demo-playable 演示页接线：同一引擎叠八个插件（含塔防、战棋）', () => {
  it('worker-entry 装配八件套，塔防/战棋配置原样生效，与殖民地插件同 Kernel 互不干扰', async () => {
    const mods = needsWorkerEntry({ shardId: 'A', config: DEMO_CONFIG });
    expect(mods.map((m) => m.id)).toEqual([
      'card-draw',
      'pawn',
      'stockpile',
      'world',
      'needs',
      'gathering',
      TOWER_DEFENSE_MODULE_ID,
      TURN_TACTICS_MODULE_ID,
    ]);
    const k = Kernel.create({ seed: 42, modules: mods });
    expect(getNeeds(k).food()).toBe(8);
    const td = getTowerDefense(k);
    expect(td.state()).toMatchObject({ wave: 0, lives: 15, gold: 30, score: 0, over: false });
    const tt = getTurnTactics(k);
    expect(tt.state()).toMatchObject({ round: 1, turn: 'player', winner: null });
    expect(tt.hero()).toMatchObject({ team: 'player', x: 0, y: 0, hp: 12, maxHp: 12 });
    expect(tt.units().filter((u) => u.team === 'enemy')).toHaveLength(2);

    await k.tickAsync(4); // 首波到点开波：数量 = 1 + 1 = 2，血量 = 2 + 1 = 3
    expect(td.state().wave).toBe(1);
    expect(td.enemies()).toHaveLength(2);
    for (const e of td.enemies()) expect(e.hp).toBe(3);

    // 同一 Kernel 里的殖民地插件和战棋照常：库存 8、需求可选口在、棋局还在等玩家走
    expect(getNeeds(k).food()).toBe(8);
    expect(tt.state()).toMatchObject({ round: 1, turn: 'player', winner: null });
  });

  it('演示页内嵌包/按钮/服务器白名单都接上了塔防和战棋', () => {
    expect(pageHtml).toContain('createTowerDefenseModule: () => createTowerDefenseModule');
    expect(pageHtml).toContain('getTowerDefense: () => getTowerDefense');
    expect(pageHtml).toContain('V4.createTowerDefenseModule(tdCfg)');
    expect(pageHtml).toContain('data-act="td"');
    expect(pageHtml).toContain('data-act="td-reset"');
    expect(pageHtml).toContain('data-td-shard=');
    expect(serverSrc).toContain("'tdPlaceTower'");
    expect(serverSrc).toContain("'tdReset'");
    expect(serverSrc).toContain('towerDefense:');
    expect(pageHtml).toContain('createTurnTacticsModule: () => createTurnTacticsModule');
    expect(pageHtml).toContain('getTurnTactics: () => getTurnTactics');
    expect(pageHtml).toContain('V4.createTurnTacticsModule(ttCfg)');
    expect(pageHtml).toContain('data-act="tt-end"');
    expect(pageHtml).toContain('data-act="tt-reset"');
    expect(pageHtml).toContain('data-tt-shard=');
    expect(serverSrc).toContain("'ttMove'");
    expect(serverSrc).toContain("'ttAttack'");
    expect(serverSrc).toContain("'ttEndTurn'");
    expect(serverSrc).toContain("'ttReset'");
    expect(serverSrc).toContain('turnTactics:');
  });
});