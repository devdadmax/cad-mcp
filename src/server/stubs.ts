import type { BoardObject } from './board-object';
import type { AppEnv } from './config';
import type { BoardQuota } from './quota';

export function boardStub(env: AppEnv, boardId: string): DurableObjectStub<BoardObject> {
  const namespace = env.BOARDS as DurableObjectNamespace<BoardObject>;
  return namespace.get(namespace.idFromName(boardId));
}

export function quotaStub(env: AppEnv): DurableObjectStub<BoardQuota> {
  const namespace = env.BOARD_QUOTA as DurableObjectNamespace<BoardQuota>;
  return namespace.get(namespace.idFromName('global'));
}
