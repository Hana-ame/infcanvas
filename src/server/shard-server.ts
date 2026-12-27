/**
 * server/shard-server.ts —— 分布式版 shard：一个独立 OS 进程里跑一个 shard 的 Kernel，通过 TCP 对外服务（跨机可部署）。
 *
 * 启动：node --import tsx src/server/shard-server.ts '<JSON 配置>'
 *   配置 = { shardId, seed, nextIdBase?, modulesEntry, modulesConfig?, host?, port? }（port 缺省 0 = 系统分配空闲端口）
 * 启动成功向 stdout 打一行：{"ready":true,"shardId":"A","host":"127.0.0.1","port":12345,"pid":123}
 * 协议：与 shard-worker 同一套（换行分隔 JSON）：请求 { rid, op, ... } → 回复 { rid, ok:true, result } | { rid, ok:false, error }。
 * 并发：同一 shard 的请求由 shard-core 内部串行队列逐个执行（多连接 / 连续来包也不会并发重入 Kernel）。
 * 部署到别的机器：把那台机器的 IP 作为 host 启动本进程，主进程（RemoteCluster）用 host:port 连过来即可。
 */
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createShardCore, type ShardCore, type ShardInit } from './shard-core';

export interface ShardServerConfig extends Omit<ShardInit, 'state' | 'extraInfo'> {
  host?: string;
  port?: number;
}

const MAX_INPUT_CHARS = 64 * 1024 * 1024;

function writeReply(socket: Socket, msg: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(JSON.stringify(msg) + '\n');
  } catch {
    /* 对端已断开：丢弃回复 */
  }
}

async function handleLine(socket: Socket, core: ShardCore, line: string): Promise<void> {
  let msg: { rid?: number; op: string; [k: string]: unknown };
  try {
    msg = JSON.parse(line) as { rid?: number; op: string; [k: string]: unknown };
  } catch {
    return;
  }
  try {
    const result = await core.handle(msg);
    writeReply(socket, { rid: msg.rid, ok: true, result });
  } catch (err) {
    writeReply(socket, { rid: msg.rid, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

async function main(): Promise<void> {
  const cfg = JSON.parse(process.argv[2] ?? '{}') as ShardServerConfig;
  const core = await createShardCore({ ...cfg, extraInfo: () => ({ pid: process.pid }) });

  const server = createServer((socket: Socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_INPUT_CHARS) {
        // 防止无换行/超大包把主内存打爆：超限直接断开该连接
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) void handleLine(socket, core, line);
      }
    });
    socket.on('error', () => {});
  });

  const host = cfg.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port ?? 0, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  process.stdout.write(JSON.stringify({ ready: true, shardId: cfg.shardId, host, port, pid: process.pid }) + '\n');

  const exit = (): void => {
    server.close();
    process.exit(0);
  };
  process.on('SIGTERM', exit);
  process.on('SIGINT', exit);
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ready: false, error: err instanceof Error ? err.message : String(err) }) + '\n');
  process.exit(1);
});