/**
 * Minimal ambient types for Cloudflare Workers & Durable Objects Hibernation API.
 * Keeps @zdb/signaling type-safe under strict TypeScript without requiring external
 * Cloudflare type packages to be installed in the monorepo root.
 */

export interface CfWebSocket {
  readonly readyState: number;
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  accept?(): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface CfWebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

export interface CfWebSocketPairConstructor {
  new (): CfWebSocketPair;
}

export interface CfResponseInit extends ResponseInit {
  webSocket?: CfWebSocket;
}

export interface CfDurableObjectId {
  toString(): string;
  equals(other: CfDurableObjectId): boolean;
  readonly name?: string;
}

export interface CfDurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface CfDurableObjectState {
  readonly id: CfDurableObjectId;
  readonly storage: CfDurableObjectStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  acceptWebSocket(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
}

export interface CfDurableObjectStub {
  readonly id: CfDurableObjectId;
  readonly name?: string;
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  idFromString(id: string): CfDurableObjectId;
  newUniqueId(): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
  getByName?(name: string): CfDurableObjectStub;
}

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface CfD1ResultMeta {
  changes?: number;
  last_row_id?: number;
}

export interface CfD1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: CfD1ResultMeta;
}

export interface CfD1PreparedStatement {
  bind(...values: unknown[]): CfD1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<CfD1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<CfD1Result<T>>;
}

export interface CfD1Database {
  prepare(query: string): CfD1PreparedStatement;
}

export interface SignalingEnv {
  SIGNALING_ROOM: CfDurableObjectNamespace;
  SOCIAL_DB?: CfD1Database;
  ALLOWED_ORIGINS?: string;
}
