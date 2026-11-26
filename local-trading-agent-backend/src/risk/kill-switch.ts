import type { Database } from '../db/client.js';
import { killSwitch } from '../db/schema.js';
import type { Order } from '../execution/exchange-adapter.js';
import type { KillSwitchState } from './checks.js';

// The kill switch (S7b): a database flag that latches. `kill` engages it and
// only `resume` clears it; nothing else writes it, and a second `kill` keeps
// the first reason. Engaged blocks entries (risk check `kill_switch`). It
// never blocks an exit: `flatten` engages it and then closes every position
// through the broker. The `trader kill | resume` CLI comes with S11.

export interface KillSwitchStore {
  read(): Promise<KillSwitchState>;
  write(engaged: boolean, reason: string, atMs: number): Promise<void>;
}

/** The latch: kill engages (keeping an earlier reason), resume clears. */
export function nextKillSwitch(
  current: KillSwitchState,
  action: 'kill' | 'resume',
  reason: string,
): { engaged: boolean; reason: string } {
  if (action === 'resume') return { engaged: false, reason };
  if (current.status === 'ENGAGED') {
    return { engaged: true, reason: current.reason };
  }
  return { engaged: true, reason };
}

export async function kill(
  store: KillSwitchStore,
  reason: string,
  atMs: number,
): Promise<KillSwitchState> {
  const next = nextKillSwitch(await store.read(), 'kill', reason);
  await store.write(next.engaged, next.reason, atMs);
  return { status: 'ENGAGED', reason: next.reason };
}

export async function resume(
  store: KillSwitchStore,
  reason: string,
  atMs: number,
): Promise<KillSwitchState> {
  await store.write(false, reason, atMs);
  return { status: 'OFF' };
}

/** What flatten needs from a broker. */
export interface Flattenable {
  flatten(atMs: number): Promise<readonly (Order | undefined)[]>;
}

export interface FlattenReport {
  /** One close result per position that was open. */
  readonly closed: readonly (Order | undefined)[];
  /** Whether the latch was written. */
  readonly killEngaged: boolean;
  /** Why it was not, when it was not. */
  readonly killError?: unknown;
}

/**
 * Kill with flatten. The latch is tried first, but the positions close
 * whatever happened to it: a database outage, when the write fails, is when
 * flatten matters most, and exits are never blocked. With the database down
 * every entry approval is already refused. A failed kill is reported, never
 * swallowed.
 */
export async function flatten(
  store: KillSwitchStore,
  broker: Flattenable,
  reason: string,
  atMs: number,
): Promise<FlattenReport> {
  let killError: unknown;
  let killEngaged = false;
  try {
    await kill(store, reason, atMs);
    killEngaged = true;
  } catch (error) {
    killError = error;
  }
  const closed = await broker.flatten(atMs);
  return killEngaged
    ? { closed, killEngaged }
    : { closed, killEngaged, killError };
}

/** The stored state. No row is OFF; see the schema comment. */
export async function readKillSwitch(
  db: Pick<Database, 'select'>,
): Promise<KillSwitchState> {
  const rows = await db
    .select({ engaged: killSwitch.engaged, reason: killSwitch.reason })
    .from(killSwitch);
  const [row, ...more] = rows;
  if (row === undefined) return { status: 'OFF' };
  if (more.length > 0) return { status: 'UNKNOWN' };
  return row.engaged
    ? { status: 'ENGAGED', reason: row.reason }
    : { status: 'OFF' };
}

export class DrizzleKillSwitchStore implements KillSwitchStore {
  /** The error behind the last UNKNOWN read, for the caller to log. */
  lastReadError: unknown;

  constructor(private readonly db: Database) {}

  /** A failed read is UNKNOWN, which blocks entries. */
  async read(): Promise<KillSwitchState> {
    try {
      const state = await readKillSwitch(this.db);
      this.lastReadError = undefined;
      return state;
    } catch (error) {
      this.lastReadError = error;
      return { status: 'UNKNOWN' };
    }
  }

  async write(engaged: boolean, reason: string, atMs: number): Promise<void> {
    await this.db
      .insert(killSwitch)
      .values({ singleton: true, engaged, reason, changedAtMs: atMs })
      .onConflictDoUpdate({
        target: killSwitch.singleton,
        set: { engaged, reason, changedAtMs: atMs },
      });
  }
}
