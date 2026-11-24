import { EventEmitter } from 'node:events';
/** Local process invalidation; persisted tombstones also reject every later JWT verification. */
export const accountSessionEvents = new EventEmitter();
