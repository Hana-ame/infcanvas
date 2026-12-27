/**
 * server/remote-cluster.ts —— 分布式版 shard 集群：每个 shard 跑在自己的独立 OS 进程里（TCP 通信，跨机可部署）。
 *
 * 主进程不碰 Kernel：只负责按 tick 定序、把命令 / inbox 发给各 shard 进程、收 outbox 路由、对账。
 * 计算全部落在各 shard 进程里并行跑（shard-server.ts）；管线复用 shard-cluster.ts，与进程内 Cluster 同语义。
 * 传输：TCP + 换行分隔 JSON（一次请求一行 { rid, op, ... }，一次回复一行 { rid, ok, result|error }）。
 * 本机演示/测试用 shard-process.ts 起进程；跨机部署：在目标机器单独跑 shard-server.ts，把 host 改成那台机器的地址。
 */
import { connect as netConnect, type Socket } from 'node:net';
import { ShardedCluster, type ShardCaller } from './shard-cluster';

export interface RemoteShardSpec {
  id: string;
  /** 缺省 127.0.0.1 */
  host?: string;
  port: number;
}

export interface RemoteClusterOptions {
  seed: number;
  shards: readonly RemoteShardSpec[];
  /** 单次 TCP RPC 超时（毫秒，含建连/发送/等待回复），缺省 10000 */
  timeoutMs?: number;
  /** 与各 shard-server 的 SHARD_AUTH_TOKEN 一致的共享 Token；跨机/非回环必须配置（除非 allowInsecureRemote） */
  authToken?: string;
  /** 显式允许非回环地址无 Token 明文连接（仅隔离内网/测试；缺省 fail-closed） */
  allowInsecureRemote?: boolean;
}

const MAX_REPLY_BUF_CHARS = 64 * 1024 * 1024;

interface Reply {
  rid: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 连到一个 shard-server 的 TCP 客户端（rid 配对请求-响应；断连后下一次调用会自动尝试重连同一 host:port） */
export class RpcShardClient implements ShardCaller {
  private socket: Socket | null = null;
  private pendingSocket: Socket | null = null;
  private connected = false;
  private closed = false;
  private buf = '';
  private readonly waiters = new Map<number, Waiter>();
  private nextRid = 1;
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs: number,
    private readonly authToken?: string,
    private readonly maxReplyBufChars = MAX_REPLY_BUF_CHARS,
  ) {}

  static async connect(
    host: string,
    port: number,
    timeoutMs = 10000,
    authToken?: string,
    maxReplyBufChars = MAX_REPLY_BUF_CHARS,
  ): Promise<RpcShardClient> {
    const c = new RpcShardClient(host, port, timeoutMs, authToken, maxReplyBufChars);
    await c.ensureSocket();
    return c;
  }

  ensureSocket(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('shard server 连接已关闭'));
    if (this.connected && this.socket && !this.socket.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;

    const attempt = new Promise<void>((resolve, reject) => {
      const socket = netConnect({ host: this.host, port: this.port });
      this.pendingSocket = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connecting = null;
        if (this.pendingSocket === socket) this.pendingSocket = null;
        socket.destroy();
        reject(new Error(`连接 shard server 超时：${this.host}:${this.port}`));
      }, this.timeoutMs);
      const failConnect = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connecting = null;
        if (this.pendingSocket === socket) this.pendingSocket = null;
        if (this.socket === socket) {
          this.socket = null;
          this.connected = false;
          this.buf = '';
        }
        socket.destroy();
        reject(err);
      };
      // 建连期间被 close() 销毁（或对端在 connect 前断开）也要立刻失败，不能挂满 timeoutMs
      socket.once('close', () => failConnect(new Error('shard server 连接已关闭')));
      socket.once('error', (err) => {
        if (!settled) failConnect(err instanceof Error ? err : new Error(String(err)));
        else if (this.socket === socket) this.dropSocket(socket, err instanceof Error ? err : new Error(String(err)));
      });
      socket.once('connect', () => {
        if (settled) return;
        if (this.closed) {
          failConnect(new Error('shard server 连接已关闭'));
          return;
        }
        if (this.pendingSocket === socket) this.pendingSocket = null;
        this.socket = socket;
        // 注意：connected 必须等 auth 往返成功（finishConnect）后才置 true，
        // 否则 auth 在途时并发 ensureSocket() 会提前放行并把未鉴权请求发出去
        this.buf = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          if (this.socket !== socket) return;
          this.onData(chunk);
        });
        socket.on('close', () => this.dropSocket(socket, new Error('shard server 连接已关闭')));
        socket.on('error', (err) => this.dropSocket(socket, err instanceof Error ? err : new Error(String(err))));
        const finishConnect = (): void => {
          if (settled) return;
          if (this.closed) {
            failConnect(new Error('shard server 连接已关闭'));
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.connecting = null;
          this.connected = true;
          resolve();
        };
        if (this.authToken) {
          // 启用 Token 后：建连完成先做 auth 往返，成功才 resolve（断线重连同样自动重鉴权）
          this.sendRequest(socket, 'auth', { token: this.authToken })
            .then(() => finishConnect())
            .catch((err: unknown) => failConnect(err instanceof Error ? err : new Error(String(err))));
        } else {
          finishConnect();
        }
      });
    });
    this.connecting = attempt;
    return attempt;
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > this.maxReplyBufChars) {
      const s = this.socket;
      if (s) this.dropSocket(s, new Error('shard server 回复缓冲超过上限'));
      return;
    }
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: Reply;
      try {
        msg = JSON.parse(line) as Reply;
      } catch {
        continue;
      }
      const w = this.waiters.get(msg.rid);
      if (!w) continue;
      this.waiters.delete(msg.rid);
      clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg.result);
      else w.reject(new Error(msg.error ?? 'shard server 错误'));
    }
  }

  private dropSocket(socket: Socket, err: Error): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.connected = false;
    this.buf = '';
    if (!socket.destroyed) socket.destroy();
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters.clear();
  }

  private sendRequest<T>(
    socket: Socket,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const rid = this.nextRid++;
      const timer = setTimeout(() => {
        const err = new Error(`shard server RPC 超时（${this.timeoutMs}ms）：op=${op}`);
        // 超时说明对端可能假死或 TCP 半开：丢弃该连接（并拒绝同连接上的其他等待者），
        // 让下一次 call()/restore() 走 ensureSocket() 重连，而不是继续复用假死 socket
        if (this.socket === socket) this.dropSocket(socket, err);
        else {
          this.waiters.delete(rid);
          reject(err);
        }
      }, timeoutMs);
      this.waiters.set(rid, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        socket.write(JSON.stringify({ rid, op, ...payload }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.waiters.delete(rid);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) throw new Error('shard server 连接已关闭');
    // 断连后按需重连同一 host:port（适用于对端进程重启后 restore(snapshot) 重建连接）
    await this.ensureSocket();
    const socket = this.socket;
    if (!socket || !this.connected || socket.destroyed) throw new Error('shard server 未连接');
    return this.sendRequest<T>(socket, op, payload);
  }

  close(): Promise<void> {
    this.closed = true;
    this.connecting = null;
    const pending = this.pendingSocket;
    this.pendingSocket = null;
    // 传 Error 让 socket 触发 error → failConnect 立刻清理 attempt 的 timer 并 reject
    if (pending && !pending.destroyed) pending.destroy(new Error('shard server 连接已关闭'));
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer);
      w.reject(new Error('shard server 连接已关闭'));
    }
    this.waiters.clear();
    if (!sock || sock.destroyed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      sock.once('close', () => resolve());
      sock.destroy();
    });
  }
}

export class RemoteCluster extends ShardedCluster {
  private constructor(seed: number, clients: Map<string, ShardCaller>) {
    super(seed, clients);
  }

  static async create(opts: RemoteClusterOptions): Promise<RemoteCluster> {
    const seed = opts.seed >>> 0;
    const ids = opts.shards.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw new Error(`shard id 重复：${ids.join(', ')}`);
    const clients = new Map<string, ShardCaller>();
    const timeoutMs = opts.timeoutMs ?? 10000;
    const authToken = opts.authToken && opts.authToken.length > 0 ? opts.authToken : undefined;
    for (const spec of opts.shards) {
      const host = spec.host ?? '127.0.0.1';
      const loop = host === '127.0.0.1' || host === '::1' || host === 'localhost';
      if (!loop && !authToken && !opts.allowInsecureRemote) {
        throw new Error(`拒绝无 Token 连接非回环 shard ${host}:${spec.port}（配置 authToken，或显式 allowInsecureRemote）`);
      }
    }
    try {
      for (const spec of opts.shards) {
        const host = spec.host ?? '127.0.0.1';
        clients.set(spec.id, await RpcShardClient.connect(host, spec.port, timeoutMs, authToken));
      }
      const cluster = new RemoteCluster(seed, clients);
      await cluster.initHashes();
      return cluster;
    } catch (err) {
      await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})));
      throw err;
    }
  }
}