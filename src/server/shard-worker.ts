/**
 * server/shard-worker.ts —— WorkerCluster 的 shard worker：一个 worker 线程长驻一个 shard 的 Kernel。
 *
 * workerData: { shardId, seed, nextIdBase?, modulesEntry, modulesConfig?, state? }
 * 协议（每个请求带 rid，回复 { rid, ok:true, result } 或 { rid, ok:false, error }）：
 *   { op:'info' }                                  → { hash, tick, epoch }
 *   { op:'step', dt, inbox, commands:[{type,args}] }
 *                                                  → { outbox, hash, tick }
 *       步骤：state.inbox = inbox → 逐条 command → await tickAsync(dt) → 取走 state.outbox
 *   { op:'snapshot' }                              → KernelState
 *   { op:'exportEntity', eid }                     → { packet, seq } | null（只做 handoff 第一步：逐模块 handoffOut 打包 + despawn；
 *                                                    不自己发消息 —— packet 交回主线程，由主线程放进目标 shard 的 pending，下一 tick 收编）
 *   { op:'loadState', state }                      → { hash }（用快照重建 Kernel）
 * 启动完成 post { ready:true } / { ready:false, error }。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { Kernel, type GameplayModule, type InMessage, type KernelState } from '../engine';
import { loadWorkerModules } from './worker-modules';

interface InitData {
  shardId: string;
  seed: number;
  /** 本 shard 实体 id 段起点（Cluster 按 rank 分配；缺省 1） */
  nextIdBase?: number;
  modulesEntry: string;
  modulesConfig?: unknown;
  state?: KernelState;
}

const port = parentPort!;
let kernel: Kernel | null = null;
let modules: GameplayModule[] = [];

function build(mods: GameplayModule[], seed: number, state?: KernelState, nextIdBase?: number): Kernel {
  if (state) return Kernel.create({ state, modules: mods });
  const k = Kernel.create({ seed, modules: mods });
  if (nextIdBase !== undefined) {
    k.state.idBase = nextIdBase;
    k.state.nextId = nextIdBase;
  }
  return k;
}

const readyPromise = (async () => {
  const data = workerData as InitData;
  modules = await loadWorkerModules(data.modulesEntry, { shardId: data.shardId, config: data.modulesConfig ?? null });
  kernel = build(modules, data.seed, data.state, data.nextIdBase);
})();

readyPromise
  .then(() => port.postMessage({ ready: true }))
  .catch((err) => port.postMessage({ ready: false, error: err instanceof Error ? err.message : String(err) }));

port.on('message', async (msg: { rid: number; op: string; [k: string]: unknown }) => {
  try {
    await readyPromise;
    if (!kernel) throw new Error('shard kernel 未初始化');
    const k = kernel;
    let result: unknown = null;
    switch (msg.op) {
      case 'info':
        result = { hash: k.stateHash(), tick: k.state.tick, epoch: k.state.epoch };
        break;
      case 'step': {
        k.state.inbox = (msg.inbox as InMessage[]) ?? [];
        for (const c of (msg.commands as { type: string; args?: Record<string, unknown> }[]) ?? []) {
          k.command(c.type, c.args ?? {});
        }
        await k.tickAsync(msg.dt as number);
        const outbox = k.state.outbox;
        k.state.outbox = [];
        result = { outbox, hash: k.stateHash(), tick: k.state.tick };
        break;
      }
      case 'snapshot':
        result = k.snapshot();
        break;
      case 'exportEntity': {
        // 与 Cluster.handoff 同语义：exportEntity 摘除并打包，seq 取自 state.outSeq；主线程把消息直接路由进目标 pending
        const packet = k.exportEntity(msg.eid as number);
        if (!packet) throw new Error(`shard 没有实体 ${String(msg.eid)}`);
        result = { packet, seq: k.state.outSeq++ };
        break;
      }
      case 'loadState': {
        kernel = build(modules, (workerData as InitData).seed, msg.state as KernelState);
        result = { hash: kernel.stateHash() };
        break;
      }
      default:
        throw new Error(`未知 op：${msg.op}`);
    }
    port.postMessage({ rid: msg.rid, ok: true, result });
  } catch (err) {
    port.postMessage({ rid: msg.rid, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});