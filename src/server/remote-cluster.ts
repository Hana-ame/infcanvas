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
}

interface Reply {
  rid: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** 连到一个 shard-server 的 TCP 客户端（rid 配对请求-响应） */
class RpcShardClient implements ShardCaller {
  private readonly socket: Socket;
  private readonly waiters = new Map<number, Waiter>();
  private nextRid = 1;
  private buf = '';
  private closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buf += chunk;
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
        if (msg.ok) w.resolve(msg.result);
        else w.reject(new Error(msg.error ?? 'shard server 错误'));
      }
    });
    const fail = (err: Error): void => {
      this.closed = true;
      for (const w of this.waiters.values()) w.reject(err);
      this.waiters.clear();
    };
    socket.on('close', () => fail(new Error('shard server 连接已关闭')));
    socket.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  }

  static connect(host: string, port: number, timeoutMs = 5000): Promise<RpcShardClient> {
    return new Promise((resolve, reject) => {
      const socket = netConnect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`连接 shard server 超时：${host}:${port}`));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(new RpcShardClient(socket));
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('shard server 连接已关闭'));
        return;
      }
      const rid = this.nextRid++;
      this.waiters.set(rid, { resolve: resolve as (v: unknown) => void, reject });
      this.socket.write(JSON.stringify({ rid, op, ...payload }) + '\n');
    });
  }

  close(): Promise<void> {
    this.closed = true;
    for (const w of this.waiters.values()) w.reject(new Error('shard server 连接已关闭'));
    this.waiters.clear();
    return new Promise<void>((resolve) => {
      if (this.socket.destroyed) {
        resolve();
        return;
      }
      this.socket.once('close', () => resolve());
      this.socket.end();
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
    try {
      for (const spec of opts.shards) {
        const host = spec.host ?? '127.0.0.1';
        clients.set(spec.id, await RpcShardClient.connect(host, spec.port));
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