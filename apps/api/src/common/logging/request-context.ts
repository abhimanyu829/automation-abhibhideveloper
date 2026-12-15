import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  readonly requestId: string;
}

/**
 * Carries per-request state (currently only the correlation id) without
 * threading it through every function signature.
 *
 * AsyncLocalStorage propagates across promises, timers, and database/redis
 * callbacks, so a log line emitted deep inside a driver still carries the
 * originating request id.
 */
const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, callback: () => T): T {
  return storage.run(context, callback);
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
