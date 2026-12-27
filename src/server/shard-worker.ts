/**
 * server/shard-worker.ts —— WorkerCluster 的 shard worker：一个 worker 线程长驻一个 shard 的 Kernel。
 *
 * 请求处理逻辑统一在 shard-core.ts（含内部串行队列：连续 postMessage 不会并发重入 Kernel）；这里只做 worker_threads 的 parentPort 收发。
 * workerData: { shardId, seed, nextIdBase?, modulesEntry, modulesConfig?, state? }
 * 启动完成 post { ready:true } / { ready:false, error }。
 */
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { createShardCore, type ShardInit } from './shard-core';

const port = parentPort!;

const corePromise = createShardCore({
  ...(workerData as ShardInit),
  extraInfo: () => ({ threadId }),
});

corePromise.then(
  () => port.postMessage({ ready: true }),
  (err) => port.postMessage({ ready: false, error: err instanceof Error ? err.message : String(err) }),
);

port.on('message', async (msg: { rid: number; op: string; [k: string]: unknown }) => {
  try {
    const core = await corePromise;
    const result = await core.handle(msg);
    port.postMessage({ rid: msg.rid, ok: true, result });
  } catch (err) {
    port.postMessage({ rid: msg.rid, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});