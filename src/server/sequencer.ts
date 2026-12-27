/**
 * server/sequencer.ts —— 网络 Sequencer 原型（权威服务器 + 副本客户端）。给分布式逻辑引擎接上网络：
 *
 * 职责（对应 docs/REWRITE_ENGINE.md §6 的「真分布式落点」）：
 *  - 定序：客户端上行 `{t:'cmd', type, args, target?}` → 服务器分配 (tick = 当前待跑 tick, seq = 单调递增) →
 *    submit 进 Cluster 的命令队列 → 下一个 step() 按 (tick, seq) 全序应用，append-only 进 commandLog；
 *  - 广播：每个 tick 结束广播 `{t:'frame', tick, dt, commands, hashes, hash}`（commands = 该 tick 应用的全部命令）；
 *  - 重连 / 迟加入：新连接（含重连）立即收 `{t:'snapshot', dt, snapshot: ClusterSnapshot, hashes}`（全量 state + pending +
 *    commandLog），然后接着收后续 frame —— 客户端从快照起跑本地副本 Cluster，把 frame.commands 逐 tick 喂进去，
 *    用 compareHashes(本地副本 hashes, 帧里的 hashes) 对账：同 seed + 同命令 ⇒ 副本与权威逐位一致。
 *
 * 测试模式：autoTick:false 时不起定时器，由测试显式调 seq.step()（无时序抖动，确定性可断言）。
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  Cluster,
  compareHashes,
  type ClusterHashes,
  type ClusterSnapshot,
  type ShardSpec,
  type TickCommand,
} from '../engine';

export interface SequencerOptions {
  seed: number;
  shards: readonly ShardSpec[];
  /** 每 tick 的 dt（秒），缺省 0.1 */
  dt?: number;
  /** 实时循环间隔（毫秒），缺省 100（仅 autoTick=true 用） */
  tickMs?: number;
  /** 是否自动按 tickMs 跑 tick（缺省 true；测试设 false 手动 step()） */
  autoTick?: boolean;
  /** 监听端口，缺省 0（随机空闲端口） */
  port?: number;
  /** 允许的命令 type 白名单（不给 = 不限制，原型用） */
  allowCommands?: readonly string[];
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
  | { t: 'snapshot'; dt: number; snapshot: ClusterSnapshot; hashes: ClusterHashes }
  | ({ t: 'frame' } & SequencerFrame)
  | { t: 'ack'; id: number; ok: true; tick: number; seq: number }
  | { t: 'ack'; id: number; ok: false; error: string };

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class Sequencer {
  readonly dt: number;
  private readonly cluster: Cluster;
  private readonly http: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly allow: Set<string> | null;
  private nextSeq = 1;
  private timer: ReturnType<typeof setInterval> | null = null;
  private _port = 0;
  private _lastError: Error | null = null;
  readonly lastFrame: { current: SequencerFrame | null } = { current: null };

  private constructor(cluster: Cluster, opts: SequencerOptions) {
    this.cluster = cluster;
    this.dt = opts.dt ?? 0.1;
    this.allow = opts.allowCommands ? new Set(opts.allowCommands) : null;
    this.http = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('infcanvas sequencer: websocket only\n');
    });
    this.wss = new WebSocketServer({ server: this.http });
    this.wss.on('connection', (ws) => this.onConnection(ws));
  }

  /** 起一个权威 Sequencer（监听端口）；port=0 时取系统分配的空闲端口 */
  static async start(opts: SequencerOptions): Promise<Sequencer> {
    const cluster = Cluster.create({ seed: opts.seed, shards: opts.shards });
    const seq = new Sequencer(cluster, opts);
    await new Promise<void>((resolve, reject) => {
      seq.http.once('error', reject);
      seq.http.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    seq._port = (seq.http.address() as AddressInfo).port;
    if (opts.autoTick !== false) {
      const tickMs = Math.max(1, opts.tickMs ?? 100);
      seq.timer = setInterval(() => {
        try {
          seq.step();
        } catch (err) {
          seq._lastError = err instanceof Error ? err : new Error(String(err));
        }
      }, tickMs);
    }
    return seq;
  }

  get port(): number {
    return this._port;
  }

  get url(): string {
    return `ws://127.0.0.1:${this._port}`;
  }

  /** 权威集群（测试可直接断言；线上应只经网络观测） */
  get authoritative(): Cluster {
    return this.cluster;
  }

  get tick(): number {
    return this.cluster.currentTick;
  }

  /** 自动循环里的最近一次异常（不抛给进程） */
  get lastError(): Error | null {
    return this._lastError;
  }

  /** 应用一个 tick 并广播帧（autoTick=false 的测试 / 外部调度器用） */
  step(): SequencerFrame {
    const tick = this.cluster.currentTick;
    const before = this.cluster.appliedCommands().length;
    this.cluster.tick(this.dt);
    const commands = clone(this.cluster.appliedCommands().slice(before)) as TickCommand[];
    const frame: SequencerFrame = {
      tick,
      dt: this.dt,
      commands,
      hashes: this.cluster.hashes(),
      hash: this.cluster.stateHash(),
    };
    this.lastFrame.current = frame;
    const msg: ServerMsg = { t: 'frame', ...frame };
    const raw = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(raw);
    }
    return frame;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  // ================= 连接处理 =================

  private onConnection(ws: WebSocket): void {
    this.clients.add(ws);
    // 新连接（含重连）：立刻发全量快照（含 pending 在途消息与 commandLog），之后按帧追平
    const snap: ServerMsg = {
      t: 'snapshot',
      dt: this.dt,
      snapshot: this.cluster.snapshot(),
      hashes: this.cluster.hashes(),
    };
    ws.send(JSON.stringify(snap));
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
    ws.on('message', (data) => this.onClientMessage(ws, data.toString()));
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
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    try {
      if (typeof msg.type !== 'string' || msg.type === '') throw new Error('命令 type 必须是非空字符串');
      if (this.allow && !this.allow.has(msg.type)) throw new Error(`命令不在白名单：${msg.type}`);
      const target = typeof msg.target === 'string' && msg.target !== '' ? msg.target : '*';
      if (target !== '*') this.cluster.kernel(target); // 未知 target 立即报错
      const tick = this.cluster.currentTick;
      const seq = this.nextSeq++;
      const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
      this.cluster.submit({ tick, seq, target, type: msg.type, args });
      reply({ t: 'ack', id: msg.id, ok: true, tick, seq });
    } catch (err) {
      reply({ t: 'ack', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// ================= 客户端（本地副本） =================

export interface SequencerClientOptions {
  /** 与服务器同构的 shard 规格（fromSnapshot 重放模块 setup 用） */
  specs: readonly ShardSpec[];
  /** 等快照 / 等 ack / 等帧的超时（毫秒），缺省 8000 */
  timeoutMs?: number;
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
  private tickWaiters: { tick: number; resolve: () => void }[] = [];
  private frameWaiters: ((frame: SequencerFrame) => void)[] = [];
  /** 每帧对账结果（只保留一致的帧；不一致的进 checks） */
  readonly checks: ReplicaCheck[] = [];
  lastServerFrame: SequencerFrame | null = null;
  closed = false;

  private constructor(ws: WebSocket, specs: readonly ShardSpec[], timeoutMs: number) {
    this.ws = ws;
    this.specs = specs;
    this.timeoutMs = timeoutMs;
    ws.on('message', (data) => this.onMessage(data.toString()));
    ws.on('close', () => {
      this.closed = true;
      for (const a of this.acks.values()) a.reject(new Error('连接已关闭'));
      this.acks.clear();
      if (this.snapshotWaiter && !this._replica) {
        this.snapshotError = new Error('连接已关闭（未收到快照）');
        this.snapshotWaiter();
      }
    });
    ws.on('error', () => {});
  }

  static async connect(url: string, opts: SequencerClientOptions): Promise<SequencerClient> {
    const timeoutMs = opts.timeoutMs ?? 8000;
    const ws = new WebSocket(url);
    const client = new SequencerClient(ws, opts.specs, timeoutMs);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 Sequencer 快照超时（${timeoutMs}ms）`)), timeoutMs);
      client.snapshotWaiter = () => {
        clearTimeout(timer);
        if (client.snapshotError) reject(client.snapshotError);
        else resolve();
      };
      ws.once('error', (err) => {
        clearTimeout(timer);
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
      this._replica = Cluster.fromSnapshot(msg.snapshot, this.specs);
      this.lastServerFrame = null;
      this.checks.length = 0;
      const w = this.snapshotWaiter;
      this.snapshotWaiter = null;
      if (w) w();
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
      this.applyFrame(frame);
    }
  }

  private applyFrame(frame: SequencerFrame): void {
    const r = this._replica;
    if (r) {
      if (frame.tick === r.currentTick) {
        for (const cmd of frame.commands) r.submit(cmd);
        r.tick(frame.dt);
        const local = r.hashes();
        const recon = compareHashes(local, frame.hashes);
        this.checks.push({ tick: frame.tick, ok: recon.ok, diffs: recon.diffs, local, remote: frame.hashes });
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
    for (const w of [...this.frameWaiters]) w(frame);
  }

  /** 发一条上行命令并等权威 ack（返回权威分配的 (tick, seq)）；被拒绝 → reject(错误原因) */
  send(type: string, args?: Record<string, unknown>, target?: string): Promise<{ tick: number; seq: number }> {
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
      this.ws.send(JSON.stringify({ t: 'cmd', id, type, args, target }));
    });
  }

  /** 等权威帧追到 tick >= 目标（frame.tick 是已应用完的 tick 编号） */
  waitForFrame(tick: number): Promise<void> {
    if (this.lastServerFrame && this.lastServerFrame.tick >= tick) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待帧 tick=${tick} 超时（${this.timeoutMs}ms）`)), this.timeoutMs);
      this.tickWaiters.push({
        tick,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  waitForNextFrame(): Promise<SequencerFrame> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待下一帧超时（${this.timeoutMs}ms）`)), this.timeoutMs);
      const once = (f: SequencerFrame): void => {
        clearTimeout(timer);
        this.frameWaiters = this.frameWaiters.filter((x) => x !== once);
        resolve(f);
      };
      this.frameWaiters.push(once);
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}