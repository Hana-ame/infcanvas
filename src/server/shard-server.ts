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
import { isLoopbackHost, timingSafeEqualStr } from './auth';
import { createShardCore, type ShardCore, type ShardInit } from './shard-core';
export { isLoopbackHost };

export interface ShardServerConfig extends Omit<ShardInit, 'state' | 'extraInfo'> {
  host?: string;
  port?: number;
  /** 允许非回环地址在无 Token 下明文监听（仅测试/内网隔离环境显式开启；缺省 fail-closed） */
  allowInsecureRemote?: boolean;
  /** 单连接写缓冲上限（字节，缺省 64MB；超限直接断开慢连接） */
  maxWriteBytes?: number;
  /** 未鉴权连接空闲超时（毫秒，缺省 5000；超时未发有效 auth 直接断开） */
  authTimeoutMs?: number;
}

const MAX_INPUT_CHARS = 64 * 1024 * 1024;
/** 未完成鉴权前允许缓存的最大输入字符数（防止匿名连接用无换行大包占满 64MB 内存） */
export const MAX_UNAUTH_INPUT_CHARS = 64 * 1024;
export const DEFAULT_MAX_WRITE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_AUTH_TIMEOUT_MS = 5000;
/** 鉴权失败/未鉴权回错并 end() 后，若对端故意不回 FIN，最多再等这么久就强制 destroy */
const REJECT_FORCE_CLOSE_MS = 1000;

export function writeReply(socket: Socket, msg: unknown, maxWriteBytes = DEFAULT_MAX_WRITE_BYTES): void {
  if (socket.destroyed || !socket.writable) return;
  if (socket.writableLength > maxWriteBytes) {
    // 慢客户端写缓冲堆积超限：直接断开，避免它拖住 shard 的回复循环
    socket.destroy();
    return;
  }
  try {
    socket.write(JSON.stringify(msg) + '\n');
  } catch {
    /* 对端已断开：丢弃回复 */
  }
}

/** 已判定拒绝/待关闭的连接：同一 chunk 里后续行不再分发（避免拒后还继续跑 auth 等行） */
const rejectedSockets = new WeakSet<Socket>();
/** 未鉴权空闲定时器：鉴权成功或连接关闭时清理，避免短连接高频探测堆积定时器 */
const authTimers = new WeakMap<Socket, ReturnType<typeof setTimeout>>();

function rejectAndClose(
  socket: Socket,
  reply: { rid?: number; error: string },
  maxWriteBytes: number,
): void {
  if (rejectedSockets.has(socket)) return;
  rejectedSockets.add(socket);
  writeReply(socket, { rid: reply.rid, ok: false, error: reply.error }, maxWriteBytes);
  if (socket.destroyed) return;
  // 鉴权失败/未鉴权：回错误后主动断开，不让匿名连接继续占着连接试探
  try {
    socket.end();
  } catch {
    socket.destroy();
    return;
  }
  // 对端收到 FIN 后故意不回 FIN 的兜底：短延时后强制销毁
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, REJECT_FORCE_CLOSE_MS);
  timer.unref?.();
  socket.once('close', () => clearTimeout(timer));
}

async function handleLine(
  socket: Socket,
  core: ShardCore,
  line: string,
  authToken: string | null,
  maxWriteBytes: number,
  authed: WeakSet<Socket>,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // 未鉴权时非法 JSON 不能静默放过（否则匿名连接可以一直发垃圾行占着不走）
    if (authToken && !authed.has(socket)) rejectAndClose(socket, { error: '非法请求' }, maxWriteBytes);
    return;
  }
  // JSON 合法但非对象（null / 数组 / 字符串 / 数字）：不能当请求对象去读 msg.op，否则会二次抛错打崩 shard 进程
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (authToken && !authed.has(socket)) rejectAndClose(socket, { error: '非法请求' }, maxWriteBytes);
    else writeReply(socket, { ok: false, error: '非法请求' }, maxWriteBytes);
    return;
  }
  const msg = parsed as { rid?: number; op: string; token?: unknown; [k: string]: unknown };
  try {
    if (authToken) {
      if (msg.op === 'auth') {
        const provided = typeof msg.token === 'string' ? msg.token : '';
        if (!timingSafeEqualStr(authToken, provided)) {
          rejectAndClose(socket, { rid: msg.rid, error: 'shard 鉴权失败' }, maxWriteBytes);
          return;
        }
        authed.add(socket);
        const timer = authTimers.get(socket);
        if (timer) {
          clearTimeout(timer);
          authTimers.delete(socket);
        }
        writeReply(socket, { rid: msg.rid, ok: true, result: { ok: true } }, maxWriteBytes);
        return;
      }
      if (!authed.has(socket)) {
        rejectAndClose(socket, { rid: msg.rid, error: '未鉴权：需先发送 auth' }, maxWriteBytes);
        return;
      }
    }
    const result = await core.handle(msg);
    writeReply(socket, { rid: msg.rid, ok: true, result }, maxWriteBytes);
  } catch (err) {
    writeReply(socket, { rid: msg.rid, ok: false, error: err instanceof Error ? err.message : String(err) }, maxWriteBytes);
  }
}

async function main(): Promise<void> {
  const cfg = JSON.parse(process.argv[2] ?? '{}') as ShardServerConfig;
  const host = cfg.host ?? '127.0.0.1';
  // Token 只从环境变量读，不经 argv JSON（避免出现在 ps / 进程列表）
  const authToken =
    process.env.SHARD_AUTH_TOKEN && process.env.SHARD_AUTH_TOKEN.length > 0 ? process.env.SHARD_AUTH_TOKEN : null;
  if (!isLoopbackHost(host) && !authToken && !cfg.allowInsecureRemote) {
    throw new Error(`拒绝在非回环地址 ${host} 无 Token 明文监听（请设 SHARD_AUTH_TOKEN，或显式 allowInsecureRemote）`);
  }
  const maxWriteBytes =
    cfg.maxWriteBytes !== undefined && Number.isFinite(cfg.maxWriteBytes) && cfg.maxWriteBytes > 0
      ? cfg.maxWriteBytes
      : DEFAULT_MAX_WRITE_BYTES;
  const authTimeoutMs =
    cfg.authTimeoutMs !== undefined && Number.isFinite(cfg.authTimeoutMs) && cfg.authTimeoutMs > 0
      ? cfg.authTimeoutMs
      : DEFAULT_AUTH_TIMEOUT_MS;
  const core = await createShardCore({ ...cfg, extraInfo: () => ({ pid: process.pid }) });
  const authed = new WeakSet<Socket>();

  const server = createServer((socket: Socket) => {
    socket.setEncoding('utf8');
    if (authToken) {
      // 未鉴权连接空闲超时：连上不发字节 / 只发半截包，也不能永久占 FD
      const authTimer = setTimeout(() => {
        if (!authed.has(socket)) socket.destroy();
      }, authTimeoutMs);
      authTimer.unref?.();
      authTimers.set(socket, authTimer);
      socket.once('close', () => {
        const t = authTimers.get(socket);
        if (t) clearTimeout(t);
        authTimers.delete(socket);
      });
    }
    let buf = '';
    socket.on('data', (chunk: string) => {
      if (rejectedSockets.has(socket)) {
        buf = '';
        return;
      }
      buf += chunk;
      // 鉴权完成前用更小的缓冲上限（默认 64KiB）：匿名连接不能靠无换行大包先把 64MB 内存占住
      const inputLimit = authToken && !authed.has(socket) ? MAX_UNAUTH_INPUT_CHARS : MAX_INPUT_CHARS;
      if (buf.length > inputLimit) {
        // 防止无换行/超大包把主内存打爆：超限直接断开该连接
        socket.destroy();
        return;
      }
      let nl: number;
      while (!rejectedSockets.has(socket) && (nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) void handleLine(socket, core, line, authToken, maxWriteBytes, authed);
      }
      if (rejectedSockets.has(socket)) buf = '';
    });
    socket.on('error', () => {});
  });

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

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main().catch((err) => {
    process.stdout.write(JSON.stringify({ ready: false, error: err instanceof Error ? err.message : String(err) }) + '\n');
    process.exit(1);
  });
}