/**
 * Storage interface and bounded O(1) in-memory store for TapGrant.
 */

import { normalizeUserCode } from "./core.ts";
import {
  DeviceState,
  StoreFullError,
  type DeviceSession,
  type GrantToken,
  type SessionState,
} from "./models.ts";

export type MaybePromise<T> = T | Promise<T>;

/**
 * Storage backend for device authorization sessions.
 *
 * Methods may return values synchronously or as Promises, supporting both
 * in-memory stores and async databases (Postgres, Redis, Cloudflare D1, etc.).
 */
export interface DeviceStore {
  create(session: DeviceSession): MaybePromise<void>;
  getByDeviceHash(deviceHash: string): MaybePromise<DeviceSession | null>;
  getByLinkHash(linkHash: string): MaybePromise<DeviceSession | null>;
  getBySeatHash(seatHash: string): MaybePromise<DeviceSession | null>;
  getByUserCode?(userCode: string): MaybePromise<DeviceSession | null>;
  update(session: DeviceSession): MaybePromise<boolean | void>;
  delete(session: DeviceSession): MaybePromise<boolean | void>;
  expireOld(now: number): MaybePromise<void>;
  /** Optional event-aware sweep; returned sessions have already been removed. */
  expireOldWithSessions?(now: number): MaybePromise<DeviceSession[]>;

  /** Optional atomic link consumption (recommended for concurrent stores). */
  consumeLink?(
    linkHash: string,
    seatHash: string,
    now: number,
    singleUse: boolean,
  ): MaybePromise<boolean>;

  /** Optional atomic approval/denial transition. */
  decide?(
    deviceHash: string,
    state: Extract<SessionState, "approved" | "denied">,
    now: number,
    payload: GrantToken | null,
  ): MaybePromise<boolean>;

  /** Optional atomic failed user-code attempt counter with lockout. */
  incrementAttempts?(
    deviceHash: string,
    maxAttempts: number,
    now: number,
  ): MaybePromise<boolean>;
}

function cloneSession(session: DeviceSession): DeviceSession {
  return {
    ...session,
    approvedPayload:
      session.approvedPayload !== null ? structuredClone(session.approvedPayload) : null,
    meta: structuredClone(session.meta),
  };
}

export interface MemoryStoreOptions {
  maxSessions?: number | null;
  now?: () => number;
}

/**
 * Bounded, O(1)-indexed in-memory DeviceStore with atomic link, decision,
 * and brute-force attempt operations.
 */
export class MemoryStore implements DeviceStore {
  readonly maxSessions: number | null;
  private readonly nowFn: () => number;
  private readonly sessions = new Map<string, DeviceSession>();
  private readonly byLink = new Map<string, string>();
  private readonly bySeat = new Map<string, string>();
  private readonly byUserCode = new Map<string, string>();

  constructor(options: MemoryStoreOptions = {}) {
    const maxSessions = options.maxSessions === undefined ? 10_000 : options.maxSessions;
    if (maxSessions !== null && (!Number.isInteger(maxSessions) || maxSessions <= 0)) {
      throw new RangeError("maxSessions must be a positive integer or null");
    }
    this.maxSessions = maxSessions;
    this.nowFn = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private index(session: DeviceSession): void {
    const key = session.deviceHash;
    if (session.linkHash !== null) {
      this.byLink.set(session.linkHash, key);
    }
    if (session.seatHash !== null) {
      this.bySeat.set(session.seatHash, key);
    }
    if (session.userCode) {
      const norm = normalizeUserCode(session.userCode);
      if (norm) {
        this.byUserCode.set(norm, key);
      }
    }
  }

  private deindex(session: DeviceSession): void {
    const key = session.deviceHash;
    if (session.linkHash !== null && this.byLink.get(session.linkHash) === key) {
      this.byLink.delete(session.linkHash);
    }
    if (session.seatHash !== null && this.bySeat.get(session.seatHash) === key) {
      this.bySeat.delete(session.seatHash);
    }
    if (session.userCode) {
      const norm = normalizeUserCode(session.userCode);
      if (norm && this.byUserCode.get(norm) === key) {
        this.byUserCode.delete(norm);
      }
    }
  }

  create(session: DeviceSession): void {
    if (
      this.maxSessions !== null &&
      !this.sessions.has(session.deviceHash) &&
      this.sessions.size >= this.maxSessions
    ) {
      this.expireOld(this.nowFn());
      if (this.sessions.size >= this.maxSessions) {
        throw new StoreFullError(`MemoryStore capacity exceeded (${this.maxSessions})`);
      }
    }
    const existing = this.sessions.get(session.deviceHash);
    if (existing) {
      this.deindex(existing);
    }
    const stored = cloneSession(session);
    this.sessions.set(stored.deviceHash, stored);
    this.index(stored);
  }

  getByDeviceHash(deviceHash: string): DeviceSession | null {
    const session = this.sessions.get(deviceHash);
    return session ? cloneSession(session) : null;
  }

  getByLinkHash(linkHash: string): DeviceSession | null {
    const deviceHash = this.byLink.get(linkHash);
    if (!deviceHash) {
      return null;
    }
    const session = this.sessions.get(deviceHash);
    return session ? cloneSession(session) : null;
  }

  getBySeatHash(seatHash: string): DeviceSession | null {
    const deviceHash = this.bySeat.get(seatHash);
    if (!deviceHash) {
      return null;
    }
    const session = this.sessions.get(deviceHash);
    return session ? cloneSession(session) : null;
  }

  getByUserCode(userCode: string): DeviceSession | null {
    const norm = normalizeUserCode(userCode);
    if (!norm) {
      return null;
    }
    const deviceHash = this.byUserCode.get(norm);
    if (!deviceHash) {
      return null;
    }
    const session = this.sessions.get(deviceHash);
    return session ? cloneSession(session) : null;
  }

  consumeLink(linkHash: string, seatHash: string, now: number, singleUse: boolean): boolean {
    const deviceHash = this.byLink.get(linkHash);
    if (!deviceHash) {
      return false;
    }
    const session = this.sessions.get(deviceHash);
    if (!session || session.state !== DeviceState.WAITING || session.until <= now) {
      return false;
    }
    this.deindex(session);
    session.seatHash = seatHash;
    if (singleUse) {
      session.linkHash = null;
    }
    this.index(session);
    return true;
  }

  decide(
    deviceHash: string,
    state: Extract<SessionState, "approved" | "denied">,
    now: number,
    payload: GrantToken | null = null,
  ): boolean {
    const session = this.sessions.get(deviceHash);
    if (!session || session.state !== DeviceState.WAITING || session.until <= now) {
      return false;
    }
    this.deindex(session);
    session.state = state;
    session.answeredAt = now;
    session.seatHash = null;
    session.linkHash = null;
    session.approvedPayload = payload !== null ? structuredClone(payload) : null;
    this.index(session);
    return true;
  }

  incrementAttempts(deviceHash: string, maxAttempts: number, now: number): boolean {
    const session = this.sessions.get(deviceHash);
    if (!session || session.state !== DeviceState.WAITING || session.until <= now) {
      return true;
    }
    const prev = typeof session.meta["code_attempts"] === "number" ? session.meta["code_attempts"] : 0;
    const next = prev + 1;
    if (next >= maxAttempts) {
      this.deindex(session);
      session.state = DeviceState.DENIED;
      session.answeredAt = now;
      session.seatHash = null;
      session.linkHash = null;
      session.approvedPayload = null;
      session.meta["code_attempts"] = next;
      this.index(session);
      return true;
    }
    session.meta["code_attempts"] = next;
    return false;
  }

  update(session: DeviceSession): boolean {
    const existing = this.sessions.get(session.deviceHash);
    if (!existing) {
      return false;
    }
    this.deindex(existing);
    const stored = cloneSession(session);
    this.sessions.set(stored.deviceHash, stored);
    this.index(stored);
    return true;
  }

  delete(session: DeviceSession): boolean {
    const existing = this.sessions.get(session.deviceHash);
    if (!existing) {
      return false;
    }
    this.sessions.delete(session.deviceHash);
    this.deindex(existing);
    return true;
  }

  expireOld(now: number): void {
    this.expireOldWithSessions(now);
  }

  expireOldWithSessions(now: number): DeviceSession[] {
    const expired: DeviceSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.until <= now) {
        expired.push(cloneSession(session));
        this.sessions.delete(session.deviceHash);
        this.deindex(session);
      }
    }
    return expired;
  }

  count(): number {
    return this.sessions.size;
  }
}
