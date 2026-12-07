/**
 * The game database's daily snapshot, inside its own data volume (no new service, nothing to run): once a UTC day the
 * server writes `snapshots/seal-race-YYYY-MM-DD.db` with SQLite's `VACUUM INTO` (a consistent copy while the server
 * keeps writing) and keeps the last `keep` of them. With Race on Kaspa on, the database holds every open deposit's
 * parameters (the 24 h refund sweep needs them), so a damaged file can be replaced by yesterday's.
 *
 * A copy off the server is still needed before every deploy: these snapshots share the volume.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const NAME = /^seal-race-(\d{4}-\d{2}-\d{2})\.db$/;

export class DailySnapshots {
  readonly #db: DatabaseSync;
  readonly #dir: string;
  readonly #keep: number;
  readonly #clock: () => number;

  constructor(db: DatabaseSync, dir: string, o: { keep?: number; clock?: () => number } = {}) {
    this.#db = db;
    this.#dir = dir;
    this.#keep = Math.max(1, o.keep ?? 7);
    this.#clock = o.clock ?? Date.now;
  }

  /** The snapshot file of a UTC day. */
  static nameOf(ms: number): string {
    return `seal-race-${new Date(ms).toISOString().slice(0, 10)}.db`;
  }

  /** The snapshots there are, oldest first. */
  list(): string[] {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir).filter((f) => NAME.test(f)).sort();
  }

  /** Today's snapshot if it is not there yet, then the old ones beyond `keep` removed. Returns the file made, or null. */
  runOnce(): string | null {
    mkdirSync(this.#dir, { recursive: true });
    const name = DailySnapshots.nameOf(this.#clock());
    const path = join(this.#dir, name);
    let made: string | null = null;
    if (!existsSync(path)) {
      const tmp = `${path}.tmp`;
      rmSync(tmp, { force: true }); // a half-written one from a crash (VACUUM INTO needs a new file)
      this.#db.prepare('VACUUM INTO ?').run(tmp);
      renameSync(tmp, path);
      made = path;
    }
    const all = this.list();
    for (const old of all.slice(0, Math.max(0, all.length - this.#keep))) rmSync(join(this.#dir, old), { force: true });
    return made;
  }
}
