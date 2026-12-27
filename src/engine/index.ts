/**
 * engine/index.ts —— 统一逻辑引擎的公开面。
 *
 * 玩法模块（src/gameplays/**）只允许从 '../../engine' import，不许摸 '../sim' / '../mods'。
 */
export { Kernel } from './kernel';
export type { SystemDef, GameplayModule, CommandHandler, KernelOptions } from './kernel';
export { createKernelState } from './state';
export type { Entity, KernelState, LogEvent } from './state';