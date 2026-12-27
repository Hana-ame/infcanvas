/**
 * 测试用模块入口：顶层 await 永不 resolve，模拟 shard worker / shard 子进程启动卡死。
 * 用于验证 WorkerCluster 与 spawnShardProcess 的 ready 超时（而不是永远挂住 create()）。
 */
setInterval(() => {}, 1000);
await new Promise<void>(() => {});

export default function hangModules(): never {
  throw new Error('unreachable');
}