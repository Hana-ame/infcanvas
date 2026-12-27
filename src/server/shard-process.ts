/**
 * server/shard-process.ts —— 起「独立进程 shard」的小工具（本地 / 测试 / 演示用）。
 *
 * 每个 shard = 一个 child_process 子进程跑 shard-server.ts（独立 PID、独立内存、独立事件循环），
 * 主进程通过 TCP 连它（RemoteCluster）。跨机部署时不需要本文件：在那台机器直接跑 shard-server.ts，
 * 用 host:port 交给 RemoteCluster 即可。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deriveShardSeed, ID_STRIDE } from '../engine';
import { RemoteCluster } from './remote-cluster';

/** 子进程的 tsx loader 参数：优先解析到本仓库 node_modules/tsx/dist/loader.mjs 的 file URL（vitest 下也能用） */
function tsxImportSpecifier(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req.resolve('tsx/package.json');
    const loader = join(dirname(pkg), 'dist', 'loader.mjs');
    if (existsSync(loader)) return pathToFileURL(loader).href;
  } catch {
    /* 回退到裸包名（Node 从 cwd 解析） */
  }
  return 'tsx';
}

export interface LocalShardSpec {
  id: string;
  /** shard 子种子；缺省 = deriveShardSeed(cluster seed, id) */
  seed?: number;
  modulesEntry: string;
  modulesConfig?: unknown;
}

export interface SpawnShardProcessOptions {
  shardId: string;
  seed: number;
  nextIdBase?: number;
  modulesEntry: string;
  modulesConfig?: unknown;
  /** 监听地址，缺省 127.0.0.1 */
  host?: string;
  /** 监听端口，缺省 0（系统分配空闲端口；进程重启恢复测试可指定原端口） */
  port?: number;
  /** Shard 共享 Token（经环境变量 SHARD_AUTH_TOKEN 传子进程，不走 argv JSON） */
  authToken?: string;
  /** 显式允许非回环无 Token 明文监听（测试/隔离内网） */
  allowInsecureRemote?: boolean;
  /** 等子进程报 ready 的超时（毫秒，缺省 10000）；与 RPC 超时分开 */
  readyTimeoutMs?: number;
  /** 兼容旧调用：未给 readyTimeoutMs 时作为启动 ready 超时 */
  timeoutMs?: number;
  /** 未鉴权连接空闲超时（毫秒，透传给 shard-server；缺省 5000） */
  authTimeoutMs?: number;
}

export interface ShardProcessHandle {
  id: string;
  host: string;
  port: number;
  pid: number;
  stop(): Promise<void>;
}

/** 起一个独立进程 shard（shard-server.ts），等它报 ready 后返回端口与 PID */
export async function spawnShardProcess(opts: SpawnShardProcessOptions): Promise<ShardProcessHandle> {
  const host = opts.host ?? '127.0.0.1';
  const cfg = {
    shardId: opts.shardId,
    seed: opts.seed,
    nextIdBase: opts.nextIdBase,
    modulesEntry: opts.modulesEntry,
    modulesConfig: opts.modulesConfig ?? null,
    host,
    port: opts.port ?? 0,
    ...(opts.allowInsecureRemote ? { allowInsecureRemote: true } : {}),
    ...(opts.authTimeoutMs !== undefined ? { authTimeoutMs: opts.authTimeoutMs } : {}),
  };
  const entry = fileURLToPath(new URL('./shard-server.ts', import.meta.url));
  const env = { ...process.env };
  if (opts.authToken && opts.authToken.length > 0) env.SHARD_AUTH_TOKEN = opts.authToken;
  else delete env.SHARD_AUTH_TOKEN; // 不隐式继承父进程 Token，避免子进程配置与客户端不一致
  const child = spawn(process.execPath, ['--import', tsxImportSpecifier(), entry, JSON.stringify(cfg)], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (s: string) => {
    stderr += s;
  });

  const ready = await new Promise<{ port: number; pid: number }>((resolve, reject) => {
    let out = '';
    let settled = false;
    const rawReadyTimeout = opts.readyTimeoutMs ?? opts.timeoutMs;
    const readyTimeoutMs =
      rawReadyTimeout !== undefined && Number.isFinite(rawReadyTimeout) && rawReadyTimeout > 0 ? rawReadyTimeout : 10000;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    const fail = (e: Error): void => {
      if (settled) return;
      settled = true;
      if (readyTimer) clearTimeout(readyTimer);
      reject(e);
    };
    readyTimer = setTimeout(() => {
      fail(new Error(`shard 进程启动超时（${readyTimeoutMs}ms）`));
    }, readyTimeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (s: string) => {
      out += s;
      let nl: number;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { ready?: boolean; port?: number; pid?: number; error?: string };
          if (msg.ready === true && typeof msg.port === 'number') {
            if (settled) return;
            settled = true;
            if (readyTimer) clearTimeout(readyTimer);
            resolve({ port: msg.port, pid: msg.pid ?? child.pid ?? 0 });
            return;
          }
          if (msg.ready === false) fail(new Error(`shard 进程启动失败：${msg.error ?? '未知错误'}`));
        } catch {
          /* 非 JSON 行忽略 */
        }
      }
    });
    child.once('exit', (code) => fail(new Error(`shard 进程提前退出（code=${String(code)}）：${stderr.slice(-500)}`)));
    child.once('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  }).catch((err) => {
    child.kill('SIGKILL');
    throw err;
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  };

  return { id: opts.shardId, host, port: ready.port, pid: ready.pid, stop };
}

export interface SpawnShardProcessesOptions {
  seed: number;
  shards: readonly LocalShardSpec[];
  host?: string;
  /** 一路传到各 shard 子进程环境变量与 RemoteCluster 客户端（首条 auth 自动握手） */
  authToken?: string;
  allowInsecureRemote?: boolean;
  /** 子进程启动 ready 超时（毫秒，缺省 10000）；与 RemoteCluster RPC 超时分开 */
  readyTimeoutMs?: number;
  /** RemoteCluster RPC 超时（毫秒，缺省 10000） */
  timeoutMs?: number;
  /** 未鉴权连接空闲超时（毫秒，透传给各 shard-server；缺省 5000） */
  authTimeoutMs?: number;
}

export interface SpawnedShardProcesses {
  cluster: RemoteCluster;
  handles: ShardProcessHandle[];
  /** 断开 TCP 并停掉全部 shard 子进程 */
  stop(): Promise<void>;
}

/** 一把起多个独立进程 shard + 连成 RemoteCluster（id 段规则与 Cluster/WorkerCluster 相同） */
export async function spawnShardProcesses(opts: SpawnShardProcessesOptions): Promise<SpawnedShardProcesses> {
  const seed = opts.seed >>> 0;
  const ids = opts.shards.map((s) => s.id);
  if (new Set(ids).size !== ids.length) throw new Error(`shard id 重复：${ids.join(', ')}`);
  const sorted = [...ids].sort();
  const handles: ShardProcessHandle[] = [];
  const stopHandles = async (): Promise<void> => {
    await Promise.all(handles.map((h) => h.stop()));
  };
  let cluster: RemoteCluster | null = null;
  try {
    for (const spec of opts.shards) {
      handles.push(
        await spawnShardProcess({
          shardId: spec.id,
          seed: spec.seed ?? deriveShardSeed(seed, spec.id),
          nextIdBase: 1 + sorted.indexOf(spec.id) * ID_STRIDE,
          modulesEntry: spec.modulesEntry,
          modulesConfig: spec.modulesConfig,
          host: opts.host,
          authToken: opts.authToken,
          allowInsecureRemote: opts.allowInsecureRemote,
          readyTimeoutMs: opts.readyTimeoutMs ?? 10000,
          authTimeoutMs: opts.authTimeoutMs,
        }),
      );
    }
    cluster = await RemoteCluster.create({
      seed,
      shards: handles.map((h) => ({ id: h.id, host: h.host, port: h.port })),
      timeoutMs: opts.timeoutMs,
      authToken: opts.authToken,
      allowInsecureRemote: opts.allowInsecureRemote,
    });
    const readyCluster = cluster;
    return {
      cluster: readyCluster,
      handles,
      stop: async () => {
        await readyCluster.terminate().catch(() => {});
        await stopHandles();
      },
    };
  } catch (err) {
    if (cluster) await cluster.terminate().catch(() => {});
    await stopHandles();
    throw err;
  }
}