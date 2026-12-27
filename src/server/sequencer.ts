/**
 * server/sequencer.ts —— 网络 Sequencer（权威服务器 + 副本客户端）。给分布式逻辑引擎接上网络：
 *
 * 职责（对应 docs/REWRITE_ENGINE.md §6 的「真分布式落点」）：
 *  - 定序：客户端上行 `{t:'cmd', type, args, target?}` → 服务器分配 (tick = 当前待跑 tick, seq = 单调递增) →
 *    submit 进权威后端的命令队列 → 下一个 step() 按 (tick, seq) 全序应用，append-only 进 commandLog；
 *  - 广播：每个 tick 结束广播 `{t:'frame', tick, dt, commands, hashes, hash}`（commands = 该 tick 应用的全部命令）；
 *  - 重连 / 迟加入：新连接（含重连）立即收 `{t:'snapshot', dt, snapshot: ClusterSnapshot, hashes}`（全量 state + pending +
 *    commandLog），然后接着收后续 frame —— 客户端从快照起跑本地副本 Cluster，把 frame.commands 逐 tick 喂进去，
 *    用 compareHashes(本地副本 hashes, 帧里的 hashes) 对账：同 seed + 同命令 ⇒ 副本与权威逐位一致。
 *
 * 权威后端（三选一，同一套协议 / 帧格式 / 客户端不变）：
 *  - shards      ：进程内 Cluster（单线程，最轻；测试 / 小规模）
 *  - workerShards：WorkerCluster（每个 shard 一个 worker 线程：本机多核并行算）
 *  - remoteShards：RemoteCluster（每个 shard 一个独立进程，TCP 连接：分布式演算，可跨机部署）
 * 分布式后端是异步的：step() 返回 Promise；tick 与 snapshot 互斥串行（快照不会取到半路状态）。
 *
 * 测试模式：autoTick:false 时不起定时器，由测试显式 await seq.step()（无时序抖动，确定性可断言）。
 */
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  Cluster,
  compareHashes,
  HANDOFF_COMMAND,
  hashValue,
  type ClusterHashes,
  type ClusterSnapshot,
  type KernelState,
  type ShardSpec,
  type TickCommand,
} from '../engine';
import { extractToken, isLoopbackHost, timingSafeEqualStr } from './auth';
import { WorkerCluster, type WorkerShardSpec } from './cluster-worker';
import { RemoteCluster, type RemoteShardSpec } from './remote-cluster';

/** Sequencer 的权威后端（进程内 Cluster / 线程分片 WorkerCluster / 进程分片 RemoteCluster 都满足） */
export interface SequencerAuthority {
  readonly currentTick: number;
  readonly shardIds: readonly string[];
  hasShard(id: string): boolean;
  submit(cmd: TickCommand): void;
  tick(dt: number): void | Promise<void>;
  /** 可选：有异步系统的权威后端（进程内 Cluster）用异步 tick 驱动；没有则由 tick() 返回 Promise 承担 */
  tickAsync?(dt: number): Promise<void>;
  /** 可选：实体跨 shard 迁移（会记保留命令进 commandLog，随下一帧广播给副本） */
  handoff?(from: string, to: string, eid: number): void | Promise<void>;
  hashes(): ClusterHashes;
  /** 必须等价于 hashValue(hashes())；Sequencer.step 会复用同一次 hashes() 结果算帧 hash，不再单独调用此方法 */
  stateHash(): string;
  snapshot(): ClusterSnapshot | Promise<ClusterSnapshot>;
  /** 可选：从快照原地恢复（Cluster / ShardedCluster 都提供）；Sequencer.restore 统一调用 */
  restore?(snap: ClusterSnapshot): void | Promise<void>;
  /** 可选：重置单个 shard（Cluster / ShardedCluster 都提供）；成功后 Sequencer 向在线副本重推快照 */
  resetShard?(id: string, opts?: { seed?: number; state?: KernelState }): unknown | Promise<unknown>;
  appliedCommands(): readonly TickCommand[];
  /** 可选：压缩命令日志，移除 tick < currentTick - keepLastTicks 的旧命令；返回移除条数与 baseTick（Cluster / ShardedCluster 均提供） */
  compactCommandLog?(keepLastTicks: number): { removed: number; baseTick: number };
  terminate?(): Promise<void>;
}

export interface SequencerOptions {
  seed: number;
  /** 进程内 Cluster 的 shard 规格（shards / workerShards / remoteShards 三选一） */
  shards?: readonly ShardSpec[];
  /** 分布式后端 ①（多核）：每个 shard 一个 worker 线程；Sequencer 负责起停 */
  workerShards?: readonly WorkerShardSpec[];
  /** 分布式后端 ②（多进程 / 跨机）：每个 shard 一个独立进程（先由 spawnShardProcesses 或独立部署起好，TCP 连过去） */
  remoteShards?: readonly RemoteShardSpec[];
  /** 每 tick 的 dt（秒），缺省 0.1 */
  dt?: number;
  /** 实时循环间隔（毫秒），缺省 100（仅 autoTick=true 用） */
  tickMs?: number;
  /** 是否自动按 tickMs 跑 tick（缺省 true；测试设 false 手动 await step()） */
  autoTick?: boolean;
  /** 监听端口，缺省 0（随机空闲端口） */
  port?: number;
  /** 监听地址，缺省 127.0.0.1 */
  host?: string;
  /** 允许的命令 type 白名单（不给 = 不限制，原型用） */
  allowCommands?: readonly string[];
  /** 可选共享 Token：配了则 WS 握手必须带 Authorization: Bearer <token> 或 ?token=<token>；remoteShards 也用同一 Token 与 shard-server 握手；缺省不鉴权（本机开发） */
  authToken?: string;
  /** 显式允许 remoteShards 非回环地址无 Token 连接（缺省 fail-closed） */
  allowInsecureRemote?: boolean;
  /** 后端单次 RPC 超时（毫秒，缺省 10000）；透传给 WorkerCluster / RemoteCluster */
  timeoutMs?: number;
  /** workerShards 启动 ready 超时（毫秒，缺省 10000）；与 RPC 超时分开，避免短 RPC 超时误杀启动 */
  readyTimeoutMs?: number;
  /** 单条 WS 消息负载上限（字节），缺省 256 KiB */
  maxPayloadBytes?: number;
  /** 单连接发送缓冲上限（字节，ws.bufferedAmount），超限踢慢客户端，缺省 4 MiB */
  maxClientBufferedBytes?: number;
  /** 单连接排队中（未处理完）的命令上限，超限直接回 ack 过载，缺省 64 */
  maxPendingCmdsPerClient?: number;
  /**
   * 命令日志保留策略：配置后每 step 自动压缩，只保留最近 N 个 tick 的命令（0 = 只保留当前 tick 尚未压缩的 tail）。
   * 缺省不自动压缩（commandLog 保留完整历史）；快照仍带完整 state，压缩只减小内存与重连快照体积。
   */
  commandLogKeepTicks?: number;
}

/** 带 Sequencer 游标的快照：压缩 commandLog 后仍能靠 nextSeq 保持用户命令序号单调，不依赖已截断日志反推 */
export interface SequencerSnapshot extends ClusterSnapshot {
  /** 下一个待分配的用户命令 seq（可选；缺省按 commandLog 最大 seq + 1 推算） */
  nextSeq?: number;
}

/** 一个 tick 的广播帧：tick = 刚应用的 tick（= 其中命令的 tick 字段）；hashes.tick = 应用后的 cluster tick（tick+1） */
export interface SequencerFrame {
  tick: number;
  dt: number;
  commands: TickCommand[];
  hashes: ClusterHashes;
  hash: string;
}

type ClientMsg =
  | { t: 'cmd'; id: number; type: string; args?: Record<string, unknown>; target?: string }
  | { t: 'ping' };

type ServerMsg =
  | { t: 'snapshot'; dt: number; snapshot: SequencerSnapshot; hashes: ClusterHashes }
  | ({ t: 'frame' } & SequencerFrame)
  | { t: 'ack'; id: number; ok: true; tick: number; seq: number }
  | { t: 'ack'; id: number; ok: false; error: string };

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class Sequencer {
  readonly dt: number;
  private readonly authority: SequencerAuthority;
  private readonly http: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly allow: Set<string> | null;
  private readonly host: string;
  private readonly authToken: string | null;
  private readonly maxClientBufferedBytes: number;
  private readonly maxPendingCmdsPerClient: number;
  /** 自动压缩 commandLog 的保留 tick 数；null = 不自动压缩（保留完整历史） */
  private readonly commandLogKeepTicks: number | null;
  /** 每连接已入队尚未处理完的命令数（防单连接高频突发饿死 tick） */
  private readonly pendingCmds = new WeakMap<WebSocket, number>();
  private nextSeq = 1;
  private timer: ReturnType<typeof setInterval> | null = null;
  private _port = 0;
  private _lastError: Error | null = null;
  /** tick / snapshot 串行队列（分布式后端是异步的：必须互斥，快照不能取到半路状态） */
  private taskQueue: Promise<unknown> = Promise.resolve();
  /** autoTick 专用：上一自动 tick 是否还在算（与普通命令/快照排队解耦，避免高频命令把节拍饿死） */
  private stepping = false;
  /** 已随帧广播到的 commandLog 下标（handoff 会在 tick 之间立即记日志，下一帧也要带上它） */
  private broadcastCursor = 0;
  readonly lastFrame: { current: SequencerFrame | null } = { current: null };

  private constructor(authority: SequencerAuthority, opts: SequencerOptions) {
    this.authority = authority;
    this.dt = opts.dt ?? 0.1;
    this.allow = opts.allowCommands ? new Set(opts.allowCommands) : null;
    this.host = opts.host ?? '127.0.0.1';
    this.authToken = opts.authToken && opts.authToken.length > 0 ? opts.authToken : null;
    this.maxClientBufferedBytes = Math.max(1, opts.maxClientBufferedBytes ?? 4 * 1024 * 1024);
    this.maxPendingCmdsPerClient = Math.max(1, opts.maxPendingCmdsPerClient ?? 64);
    this.commandLogKeepTicks = opts.commandLogKeepTicks ?? null;
    this.http = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('infcanvas sequencer: websocket only\n');
    });
    this.wss = new WebSocketServer({
      server: this.http,
      maxPayload: Math.max(1, opts.maxPayloadBytes ?? 256 * 1024),
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
  }

  /**
   * 起一个权威 Sequencer（监听端口）；port=0 时取系统分配的空闲端口。
   * 权威后端按 shards（进程内）/ workerShards（线程）/ remoteShards（独立进程）三选一。
   */
  static async start(opts: SequencerOptions): Promise<Sequencer> {
    const modes = [opts.shards, opts.workerShards, opts.remoteShards].filter((x) => x !== undefined).length;
    if (modes !== 1) {
      throw new Error('Sequencer.start 需要且只能给 shards（进程内）/ workerShards（线程）/ remoteShards（独立进程）之一');
    }
    if (
      opts.commandLogKeepTicks !== undefined &&
      (!Number.isInteger(opts.commandLogKeepTicks) || opts.commandLogKeepTicks < 0)
    ) {
      throw new Error(`commandLogKeepTicks 必须是非负整数：${String(opts.commandLogKeepTicks)}`);
    }
    const host = opts.host ?? '127.0.0.1';
    const loop = isLoopbackHost(host);
    if (!loop && !(opts.authToken && opts.authToken.length > 0) && !opts.allowInsecureRemote) {
      throw new Error(`拒绝在非回环地址 ${host} 无 Token 启动 Sequencer（配置 authToken，或显式 allowInsecureRemote）`);
    }
    let authority: SequencerAuthority;
    if (opts.workerShards)
      authority = await WorkerCluster.create({
        seed: opts.seed,
        shards: opts.workerShards,
        timeoutMs: opts.timeoutMs,
        readyTimeoutMs: opts.readyTimeoutMs,
      });
    else if (opts.remoteShards)
      authority = await RemoteCluster.create({
        seed: opts.seed,
        shards: opts.remoteShards,
        timeoutMs: opts.timeoutMs,
        authToken: opts.authToken,
        allowInsecureRemote: opts.allowInsecureRemote,
      });
    else authority = Cluster.create({ seed: opts.seed, shards: opts.shards! });

    const seq = new Sequencer(authority, opts);
    try {
      await new Promise<void>((resolve, reject) => {
        seq.http.once('error', reject);
        seq.http.listen(opts.port ?? 0, seq.host, () => resolve());
      });
    } catch (err) {
      await authority.terminate?.();
      throw err;
    }
    seq._port = (seq.http.address() as AddressInfo).port;
    if (opts.autoTick !== false) {
      const tickMs = Math.max(1, opts.tickMs ?? 100);
      seq.timer = setInterval(() => {
        if (seq.stepping) return; // 上一 tick 还在算（分布式后端是异步的）→ 跳过本次
        seq.stepping = true;
        void seq
          .step()
          .catch((err) => {
            seq._lastError = err instanceof Error ? err : new Error(String(err));
          })
          .finally(() => {
            seq.stepping = false;
          });
      }, tickMs);
    }
    return seq;
  }

  get port(): number {
    return this._port;
  }

  get url(): string {
    const h = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    return `ws://${h}:${this._port}`;
  }

  /** 权威集群（测试可直接断言；线上应只经网络观测） */
  get authoritative(): SequencerAuthority {
    return this.authority;
  }

  get tick(): number {
    return this.authority.currentTick;
  }

  /** 自动循环里的最近一次异常（不抛给进程） */
  get lastError(): Error | null {
    return this._lastError;
  }

  /** 串行执行：tick / snapshot / 命令定序 / handoff / restore 互斥（保证快照永远是完整状态） */
  private enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.taskQueue.then(task, task);
    this.taskQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 当前权威状态快照（串行队列里取，保证不与 tick 并发撕裂）+ Sequencer 的 nextSeq 游标（压缩日志后恢复仍单调） */
  private async captureSnapshot(): Promise<SequencerSnapshot> {
    return { ...(await this.authority.snapshot()), nextSeq: this.nextSeq };
  }

  /** 取一份当前检查点快照（含完整 state/pending/commandLog 与 nextSeq），可直接交给 restore() 续跑 */
  snapshot(): Promise<SequencerSnapshot> {
    return this.enqueue(() => this.captureSnapshot());
  }

  /**
   * 手动压缩 commandLog（走串行队列）：只保留最近 keepLastTicks 个 tick 的命令（缺省用构造时的 commandLogKeepTicks）。
   * 截断后同步回退 broadcastCursor（避免下一帧重复广播或漏广播）；baseTick 进快照，恢复后 nextHandoffSeq/nextSeq 单调不降。
   */
  compactCommandLog(
    keepLastTicks?: number,
  ): Promise<{ removed: number; baseTick: number; remaining: number }> {
    return this.enqueue(() => {
      const compact = this.authority.compactCommandLog;
      if (!compact) throw new Error('当前权威后端不支持压缩命令日志');
      const keep = keepLastTicks ?? this.commandLogKeepTicks;
      if (keep === null || keep === undefined) {
        throw new Error('未指定 keepLastTicks，且启动时未配置 commandLogKeepTicks');
      }
      const res = compact.call(this.authority, keep);
      this.broadcastCursor = Math.max(0, this.broadcastCursor - res.removed);
      return { ...res, remaining: this.authority.appliedCommands().length };
    });
  }

  /** 应用一个 tick 并广播帧（autoTick=false 的测试 / 外部调度器用；分布式后端异步，需 await） */
  step(): Promise<SequencerFrame> {
    return this.enqueue(async () => {
      const tick = this.authority.currentTick;
      // 进程内 Cluster 也有异步系统 / parallelForEach（如 needs）→ 优先走 tickAsync；分布式后端 tick 本身返回 Promise
      if (this.authority.tickAsync) await this.authority.tickAsync(this.dt);
      else await this.authority.tick(this.dt);
      const all = this.authority.appliedCommands();
      const commands = clone(all.slice(this.broadcastCursor)) as TickCommand[];
      this.broadcastCursor = all.length;
      // hashes() 已经包含 tick + 各 shard 指纹 + pending 哈希；stateHash 就是 hashValue(hashes)，
      // 直接复用这一份结果，避免对进程内 Cluster 再算一遍全部 shard 的 stateHash（每 tick 双倍开销）
      const hashes = this.authority.hashes();
      const frame: SequencerFrame = {
        tick,
        dt: this.dt,
        commands,
        hashes,
        hash: hashValue(hashes),
      };
      this.lastFrame.current = frame;
      const msg: ServerMsg = { t: 'frame', ...frame };
      const raw = JSON.stringify(msg);
      for (const ws of this.clients) this.sendToClient(ws, raw);
      // 广播完本 tick 的 commands 后再压缩旧日志：本帧 commands 已 clone，不受截断影响
      if (this.commandLogKeepTicks !== null && this.authority.compactCommandLog) {
        const res = this.authority.compactCommandLog(this.commandLogKeepTicks);
        this.broadcastCursor = Math.max(0, this.broadcastCursor - res.removed);
      }
      return frame;
    });
  }

  /**
   * 实体跨 shard 迁移（与 tick / snapshot 串行，保证不会撞上正在计算的 tick）。
   * 权威侧立刻生效并记一条保留 handoff 命令进 commandLog，下一次 step() 的帧会广播给所有副本。
   */
  handoff(from: string, to: string, eid: number): Promise<void> {
    return this.enqueue(async () => {
      if (!this.authority.handoff) throw new Error('当前权威后端不支持 handoff');
      await this.authority.handoff(from, to, eid);
    });
  }

  /**
   * 从快照恢复权威（故障隔离后统一走这里，而不是外部直接改 authority）：
   *  - 经串行队列调用后端 restore（进程内 Cluster / WorkerCluster / RemoteCluster 均支持）；
   *  - 重置广播游标（否则回滚后 slice(旧游标) 为空、副本漏收命令）；
   *  - 重置上行命令 seq（从恢复日志里最大 seq + 1 起，避免与恢复后同 tick 已有命令撞号）；
   *  - 向所有在线客户端重推全量快照，让它们重建本地副本后继续追帧。
   */
  restore(snap: SequencerSnapshot): Promise<void> {
    return this.enqueue(async () => {
      if (!this.authority.restore) throw new Error('当前权威后端不支持 restore');
      await this.authority.restore(snap);
      const log = this.authority.appliedCommands();
      this.broadcastCursor = log.length;
      let maxSeq = 0;
      for (const c of log) if (Number.isInteger(c.seq) && c.seq > maxSeq) maxSeq = c.seq;
      // 有 Sequencer 快照游标（压缩日志后的检查点）就沿用它保持单调；旧快照无游标则维持按日志最大 seq 回退的语义
      const savedNext = Number.isInteger(snap.nextSeq) && (snap.nextSeq as number) > 0 ? (snap.nextSeq as number) : 1;
      this.nextSeq = Math.max(maxSeq + 1, savedNext);
      this.lastFrame.current = null;
      this._lastError = null;
      const msg: ServerMsg = {
        t: 'snapshot',
        dt: this.dt,
        snapshot: { ...clone(snap), nextSeq: this.nextSeq },
        hashes: this.authority.hashes(),
      };
      const raw = JSON.stringify(msg);
      for (const ws of this.clients) this.sendToClient(ws, raw);
    });
  }

  /**
   * 重置单个 shard（epoch +1）：走串行队列，成功后向在线副本重推全量快照（否则副本无法得知这次重置）。
   */
  resetShard(id: string, opts: { seed?: number; state?: KernelState } = {}): Promise<void> {
    return this.enqueue(async () => {
      if (!this.authority.resetShard) throw new Error('当前权威后端不支持 resetShard');
      await this.authority.resetShard(id, opts);
      this.lastFrame.current = null;
      const msg: ServerMsg = {
        t: 'snapshot',
        dt: this.dt,
        snapshot: clone(await this.captureSnapshot()),
        hashes: this.authority.hashes(),
      };
      const raw = JSON.stringify(msg);
      for (const ws of this.clients) this.sendToClient(ws, raw);
    });
  }

  /** 安全发送：慢客户端（发送缓冲超上限）直接移除并踢掉，避免拖垮权威循环；发送异常同样清理 */
  private sendToClient(ws: WebSocket, raw: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const buffered = ws.bufferedAmount;
    if (buffered > this.maxClientBufferedBytes) {
      this.clients.delete(ws);
      try {
        ws.close(1008, 'slow client');
      } catch {
        /* ignore */
      }
      if (buffered > this.maxClientBufferedBytes * 2) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
      return false;
    }
    try {
      ws.send(raw);
      return true;
    } catch {
      this.clients.delete(ws);
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      return false;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
    await this.taskQueue.catch(() => {}); // 等正在算的 tick / 快照收尾
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
    await this.authority.terminate?.();
  }

  // ================= 连接处理 =================

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    if (this.authToken) {
      const hdr = req.headers.authorization;
      let provided: string | null = null;
      if (typeof hdr === 'string' && /^Bearer\s+/i.test(hdr)) provided = hdr.replace(/^Bearer\s+/i, '').trim();
      if (provided === null) provided = extractToken(req.url ?? '');
      if (provided === null || !timingSafeEqualStr(this.authToken, provided)) {
        try {
          ws.close(1008, 'unauthorized');
        } catch {
          /* ignore */
        }
        return;
      }
    }
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
    ws.on('message', (data) => this.onClientMessage(ws, data.toString()));
    // 新连接（含重连）：立刻与 tick 互斥地取全量快照发送（含 pending 在途消息与 commandLog），
    // 发完快照后才加入广播集 —— 不会先收到半路帧、再收到后面的快照。
    void this.sendSnapshot(ws);
  }

  private async sendSnapshot(ws: WebSocket): Promise<void> {
    try {
      // 取快照 + 发送 + 加入广播集都在同一个串行任务里：保证快照永远先于其后任何一帧到达该连接，且取到的是完整状态
      await this.enqueue(async () => {
        const msg: ServerMsg = {
          t: 'snapshot',
          dt: this.dt,
          snapshot: await this.captureSnapshot(),
          hashes: this.authority.hashes(),
        };
        if (ws.readyState === WebSocket.OPEN) {
          if (this.sendToClient(ws, JSON.stringify(msg))) this.clients.add(ws);
        }
      });
    } catch (err) {
      this._lastError = err instanceof Error ? err : new Error(String(err));
      // 快照失败（如权威处于隔离态拒绝导出撕裂快照）：不加入广播集，直接断开该连接，客户端重连等待会立刻失败
      try {
        ws.close(1011, 'snapshot failed');
      } catch {
        /* ignore */
      }
    }
  }

  private onClientMessage(ws: WebSocket, raw: string): void {
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw) as ClientMsg;
    } catch {
      return;
    }
    if (msg.t !== 'cmd') return;
    const reply = (m: ServerMsg): void => {
      this.sendToClient(ws, JSON.stringify(m));
    };
    const pending = this.pendingCmds.get(ws) ?? 0;
    if (pending >= this.maxPendingCmdsPerClient) {
      reply({ t: 'ack', id: msg.id, ok: false, error: '命令队列过载' });
      return;
    }
    this.pendingCmds.set(ws, pending + 1);
    // 命令接收也进串行队列：如果此刻 step() 正在 await 远端分片，就等这一帧跑完、_tick 前进后再分配 tick，
    // 不会把命令贴到已经被抽空的旧 tick 上变成过期命令。
    void this.enqueue(() => {
      try {
        // 已断开的连接排队中的命令不再落进权威状态（避免幽灵命令）
        if (ws.readyState !== WebSocket.OPEN) return;
        if (typeof msg.type !== 'string' || msg.type === '') throw new Error('命令 type 必须是非空字符串');
        // 保留内部命令（handoff）只允许服务端代码经 Sequencer.handoff() 发起，客户端一律拒绝（不受白名单是否配置影响）
        if (msg.type === HANDOFF_COMMAND) throw new Error(`保留命令不允许客户端发送：${msg.type}`);
        if (this.allow && !this.allow.has(msg.type)) throw new Error(`命令不在白名单：${msg.type}`);
        const target = typeof msg.target === 'string' && msg.target !== '' ? msg.target : '*';
        if (target !== '*' && !this.authority.hasShard(target)) throw new Error(`未知 shard：${target}`);
        const tick = this.authority.currentTick;
        const seq = this.nextSeq++;
        const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
        this.authority.submit({ tick, seq, target, type: msg.type, args });
        reply({ t: 'ack', id: msg.id, ok: true, tick, seq });
      } catch (err) {
        reply({ t: 'ack', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      } finally {
        const cur = this.pendingCmds.get(ws) ?? 0;
        if (cur <= 1) this.pendingCmds.delete(ws);
        else this.pendingCmds.set(ws, cur - 1);
      }
    });
  }
}

// ================= 客户端（本地副本） =================

export interface SequencerClientOptions {
  /** 与服务器同构的 shard 规格（fromSnapshot 重放模块 setup 用） */
  specs: readonly ShardSpec[];
  /** 等快照 / 等 ack / 等帧的超时（毫秒），缺省 8000 */
  timeoutMs?: number;
  /** 与服务端 authToken 对应的共享 Token（放 Authorization: Bearer 请求头，避免出现在 URL/日志） */
  token?: string;
}

export interface ReplicaCheck {
  tick: number;
  ok: boolean;
  diffs: string[];
  local: ClusterHashes;
  remote: ClusterHashes;
}

/**
 * 客户端副本：连上 Sequencer → 收 snapshot 建本地 Cluster → 每收一帧把 frame.commands 喂给副本并 tick(dt)
 * → 用 compareHashes 与权威帧对账。send() 上行命令并等 ack（拿到权威分配的 (tick, seq)）。
 * 断线重连 = 重新 connect()：新连接收到的是最新全量快照 → 副本直接重建，再继续追帧。
 */
export class SequencerClient {
  private readonly ws: WebSocket;
  private readonly specs: readonly ShardSpec[];
  private readonly timeoutMs: number;
  private _replica: Cluster | null = null;
  private snapshotWaiter: (() => void) | null = null;
  private snapshotError: Error | null = null;
  private readonly acks = new Map<
    number,
    { resolve: (v: { tick: number; seq: number }) => void; reject: (e: Error) => void }
  >();
  private nextId = 1;
  private tickWaiters: { tick: number; resolve: () => void; reject: (e: Error) => void }[] = [];
  private frameWaiters: { resolve: (f: SequencerFrame) => void; reject: (e: Error) => void }[] = [];
  /** 帧的本地副本推进是异步的（await tickAsync）：必须串行排队，保证逐帧按序应用 */
  private frameChain: Promise<void> = Promise.resolve();
  /** 最近一次帧应用异常（正常为 null） */
  frameError: Error | null = null;
  /** 每帧对账结果（只保留一致的帧；不一致的进 checks） */
  readonly checks: ReplicaCheck[] = [];
  lastServerFrame: SequencerFrame | null = null;
  closed = false;
  /** 对端关闭握手时的 WS close code（如 1008=鉴权/策略拒绝；本地 close() 为 null） */
  closeCode: number | null = null;
  private closeReason = '';

  private constructor(ws: WebSocket, specs: readonly ShardSpec[], timeoutMs: number) {
    this.ws = ws;
    this.specs = specs;
    this.timeoutMs = timeoutMs;
    ws.on('message', (data) => this.onMessage(data.toString()));
    ws.on('close', (code, reason) => {
      this.closed = true;
      this.closeCode = code;
      this.closeReason = reason ? reason.toString() : '';
      this.rejectPendingWaiters();
    });
    ws.on('error', () => {});
  }

  static async connect(url: string, opts: SequencerClientOptions): Promise<SequencerClient> {
    const timeoutMs = opts.timeoutMs ?? 8000;
    const ws = new WebSocket(url, opts.token ? { headers: { authorization: `Bearer ${opts.token}` } } : undefined);
    const client = new SequencerClient(ws, opts.specs, timeoutMs);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 超时必须主动关闭底层连接，避免每次握手超时都泄漏一个悬挂 socket/服务端连接
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(new Error(`等待 Sequencer 快照超时（${timeoutMs}ms）`));
      }, timeoutMs);
      client.snapshotWaiter = () => {
        clearTimeout(timer);
        if (client.snapshotError) reject(client.snapshotError);
        else resolve();
      };
      ws.once('error', (err) => {
        clearTimeout(timer);
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
    return client;
  }

  /** 本地副本（收到快照后才存在） */
  get replica(): Cluster {
    if (!this._replica) throw new Error('客户端尚未收到快照');
    return this._replica;
  }

  /** 帧到达时的对账：本地副本 hashes 必须与帧里的权威 hashes 完全一致 */
  get inSync(): boolean {
    const f = this.lastServerFrame;
    return !!f && this.checks.length > 0 && this.checks[this.checks.length - 1].ok;
  }

  private onMessage(raw: string): void {
    let msg: ServerMsg;
    try {
      msg = JSON.parse(raw) as ServerMsg;
    } catch {
      return;
    }
    if (msg.t === 'snapshot') {
      // 快照也进 frameChain：如果此刻上一帧的异步 tickAsync 还没算完，先让它收尾，再整体替换副本，
      // 避免在途 applyFrame 把旧帧的 check / lastServerFrame 写回新快照之后（重连/恢复重推快照时的竞态）
      const snapMsg = msg;
      this.frameChain = this.frameChain.then(() => this.applySnapshot(snapMsg)).catch((err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        this.frameError = e;
        if (this.snapshotWaiter) {
          this.snapshotError = e;
          const w = this.snapshotWaiter;
          this.snapshotWaiter = null;
          w();
        }
      });
      return;
    }
    if (msg.t === 'ack') {
      const w = this.acks.get(msg.id);
      if (!w) return;
      this.acks.delete(msg.id);
      if (msg.ok) w.resolve({ tick: msg.tick, seq: msg.seq });
      else w.reject(new Error(msg.error));
      return;
    }
    if (msg.t === 'frame') {
      const frame: SequencerFrame = { tick: msg.tick, dt: msg.dt, commands: msg.commands, hashes: msg.hashes, hash: msg.hash };
      this.frameChain = this.frameChain
        .then(() => this.applyFrame(frame))
        .catch((err) => {
          this.frameError = err instanceof Error ? err : new Error(String(err));
        });
    }
  }

  private applySnapshot(msg: Extract<ServerMsg, { t: 'snapshot' }>): void {
    this._replica = Cluster.fromSnapshot(msg.snapshot, this.specs);
    this.lastServerFrame = null;
    this.checks.length = 0;
    this.frameError = null;
    this.snapshotError = null;
    const w = this.snapshotWaiter;
    this.snapshotWaiter = null;
    if (w) w();
  }

  private async applyFrame(frame: SequencerFrame): Promise<void> {
    const r = this._replica;
    if (r) {
      if (frame.tick === r.currentTick) {
        // 快照里已经带着“在 tick 之间立即生效的 handoff 命令”：这类命令已经在快照状态里生效过，不能再应用一次。
        // 只需要扫日志尾部当前 tick 的记录（日志按 tick 非降序），避免长会话每帧 O(历史) 全量建集合。
        const known = new Set<string>();
        const log = r.appliedCommands();
        for (let i = log.length - 1; i >= 0; i--) {
          const c = log[i];
          if (c.tick < frame.tick) break;
          if (c.tick === frame.tick) known.add(`${c.tick}:${c.seq}:${c.type}`);
        }
        let tickError: string | null = null;
        try {
          for (const cmd of frame.commands) {
            const key = `${cmd.tick}:${cmd.seq}:${cmd.type}`;
            if (known.has(key)) continue;
            known.add(key);
            r.submit(cmd);
          }
          // 真实玩法（needs 等）带异步 / parallel 系统：本地副本也必须 await tickAsync
          await r.tickAsync(frame.dt);
        } catch (err) {
          tickError = err instanceof Error ? err.message : String(err);
        }
        const local = r.hashes();
        if (tickError !== null) {
          this.checks.push({
            tick: frame.tick,
            ok: false,
            diffs: [`本地副本推进失败：${tickError}`],
            local,
            remote: frame.hashes,
          });
        } else {
          const recon = compareHashes(local, frame.hashes);
          this.checks.push({ tick: frame.tick, ok: recon.ok, diffs: recon.diffs, local, remote: frame.hashes });
        }
      } else if (frame.tick > r.currentTick) {
        // 缺口（理论上不该发生：连接即收快照，之后每 tick 一帧）→ 记账，inSync 变 false
        this.checks.push({
          tick: frame.tick,
          ok: false,
          diffs: [`帧缺口：frame.tick=${frame.tick} > replica.currentTick=${r.currentTick}`],
          local: r.hashes(),
          remote: frame.hashes,
        });
      }
      // frame.tick < replica.currentTick → 旧帧（重连前遗留），忽略
    }
    this.lastServerFrame = frame;
    for (const w of [...this.tickWaiters]) {
      if (frame.tick >= w.tick) {
        this.tickWaiters = this.tickWaiters.filter((x) => x !== w);
        w.resolve();
      }
    }
    for (const w of [...this.frameWaiters]) {
      this.frameWaiters = this.frameWaiters.filter((x) => x !== w);
      w.resolve(frame);
    }
  }

  /** 发一条上行命令并等权威 ack（返回权威分配的 (tick, seq)）；被拒绝 → reject(错误原因) */
  send(type: string, args?: Record<string, unknown>, target?: string): Promise<{ tick: number; seq: number }> {
    if (this.closed) return Promise.reject(new Error('连接已关闭'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.acks.delete(id);
        reject(new Error(`等待命令 ack 超时（${this.timeoutMs}ms）`));
      }, this.timeoutMs);
      this.acks.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.ws.send(JSON.stringify({ t: 'cmd', id, type, args, target }));
      } catch (err) {
        clearTimeout(timer);
        this.acks.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 立刻拒绝所有等待中的 ack / 帧 / 快照等待者（本端 close() 或对端断开都调用，不依赖对端回 close 帧） */
  private rejectPendingWaiters(): void {
    const closedErr =
      this.closeCode === 1008
        ? new Error(`连接被拒绝（1008：${this.closeReason || 'unauthorized'}）`)
        : new Error('连接已关闭');
    for (const a of this.acks.values()) a.reject(closedErr);
    this.acks.clear();
    for (const w of this.tickWaiters) w.reject(closedErr);
    this.tickWaiters = [];
    for (const w of this.frameWaiters) w.reject(closedErr);
    this.frameWaiters = [];
    if (this.snapshotWaiter) {
      this.snapshotError =
        this.closeCode === 1008
          ? new Error(`连接被拒绝（1008：${this.closeReason || 'unauthorized'}）`)
          : new Error('连接已关闭（未收到快照）');
      const w = this.snapshotWaiter;
      this.snapshotWaiter = null;
      w();
    }
  }

  /** 等权威帧追到 tick >= 目标（frame.tick 是已应用完的 tick 编号） */
  waitForFrame(tick: number): Promise<void> {
    if (this.lastServerFrame && this.lastServerFrame.tick >= tick) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error('连接已关闭'));
    return new Promise((resolve, reject) => {
      let timer!: ReturnType<typeof setTimeout>;
      const waiter = {
        tick,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      timer = setTimeout(() => {
        this.tickWaiters = this.tickWaiters.filter((x) => x !== waiter);
        reject(new Error(`等待帧 tick=${tick} 超时（${this.timeoutMs}ms）`));
      }, this.timeoutMs);
      this.tickWaiters.push(waiter);
    });
  }

  waitForNextFrame(): Promise<SequencerFrame> {
    if (this.closed) return Promise.reject(new Error('连接已关闭'));
    return new Promise((resolve, reject) => {
      let timer!: ReturnType<typeof setTimeout>;
      const waiter = {
        resolve: (f: SequencerFrame) => {
          clearTimeout(timer);
          resolve(f);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      timer = setTimeout(() => {
        this.frameWaiters = this.frameWaiters.filter((x) => x !== waiter);
        reject(new Error(`等待下一帧超时（${this.timeoutMs}ms）`));
      }, this.timeoutMs);
      this.frameWaiters.push(waiter);
    });
  }

  close(): void {
    this.closed = true;
    // 不依赖 ws.on('close')：半开连接/对端无响应时本端 close 也要立刻拒绝全部等待者
    this.rejectPendingWaiters();
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}