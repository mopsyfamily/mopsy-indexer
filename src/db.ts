import { DatabaseSync } from "node:sqlite";

// One SQLite file. Amounts are decimal strings (they exceed 2^53); prices are floats for convenience only.
// Every event row carries its block, so a reorg rolls back with one DELETE per table.
// `version` is the MOPSY factory a row comes from (2 or 3): V3's own factory and vault number
// their launches and schedules from 0 again.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS blocks (number INTEGER PRIMARY KEY, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS launches (
  id INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, creator TEXT NOT NULL, quote TEXT NOT NULL,
  pool_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL, total_supply TEXT NOT NULL, liquidity_tokens TEXT NOT NULL,
  start_tick INTEGER NOT NULL, position_id TEXT NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 2, PRIMARY KEY (version, id)
);
CREATE TABLE IF NOT EXISTS curves (
  token TEXT PRIMARY KEY, launch_id INTEGER NOT NULL, supply TEXT NOT NULL, start_mcap TEXT NOT NULL, q0 TEXT NOT NULL,
  t0 TEXT NOT NULL, t_grad TEXT NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS initial_buys (
  launch_id INTEGER NOT NULL, creator TEXT NOT NULL, quote_in TEXT NOT NULL, tokens_out TEXT NOT NULL,
  locked TEXT NOT NULL, schedule_id TEXT NOT NULL, lock_until INTEGER NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 2, PRIMARY KEY (version, launch_id)
);
CREATE TABLE IF NOT EXISTS trades (
  block INTEGER NOT NULL, log_index INTEGER NOT NULL, tx TEXT NOT NULL, token TEXT NOT NULL, venue TEXT NOT NULL,
  side TEXT NOT NULL, account TEXT NOT NULL, quote_amount TEXT NOT NULL, token_amount TEXT NOT NULL, fee TEXT,
  price REAL NOT NULL, PRIMARY KEY (block, log_index)
);
CREATE INDEX IF NOT EXISTS trades_token ON trades (token, block DESC, log_index DESC);
CREATE TABLE IF NOT EXISTS graduations (
  token TEXT PRIMARY KEY, launch_id INTEGER NOT NULL, tokens TEXT NOT NULL, quote TEXT NOT NULL,
  position_id TEXT, liquidity TEXT, block INTEGER NOT NULL, tx TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS graduation_pending (
  block INTEGER NOT NULL, log_index INTEGER NOT NULL, token TEXT NOT NULL, reason TEXT NOT NULL, tx TEXT NOT NULL,
  PRIMARY KEY (block, log_index)
);
CREATE TABLE IF NOT EXISTS locks (
  schedule_id INTEGER NOT NULL, token TEXT NOT NULL, beneficiary TEXT NOT NULL, total TEXT NOT NULL,
  cliff INTEGER NOT NULL, end_time INTEGER NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 2, PRIMARY KEY (version, schedule_id)
);
CREATE INDEX IF NOT EXISTS locks_beneficiary ON locks (beneficiary);
CREATE TABLE IF NOT EXISTS releases (
  block INTEGER NOT NULL, log_index INTEGER NOT NULL, schedule_id INTEGER NOT NULL, beneficiary TEXT NOT NULL,
  amount TEXT NOT NULL, tx TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 2, PRIMARY KEY (block, log_index)
);
CREATE TABLE IF NOT EXISTS locker_locks (
  id INTEGER PRIMARY KEY, lock TEXT NOT NULL UNIQUE, token TEXT NOT NULL, beneficiary TEXT NOT NULL, creator TEXT NOT NULL,
  amount TEXT NOT NULL, start INTEGER NOT NULL, cliff INTEGER NOT NULL, end_time INTEGER NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS locker_locks_beneficiary ON locker_locks (beneficiary);
CREATE INDEX IF NOT EXISTS locker_locks_token ON locker_locks (token);
CREATE TABLE IF NOT EXISTS locker_events (
  block INTEGER NOT NULL, log_index INTEGER NOT NULL, lock TEXT NOT NULL, kind TEXT NOT NULL, asset TEXT NOT NULL,
  beneficiary TEXT NOT NULL, amount TEXT NOT NULL, tx TEXT NOT NULL, PRIMARY KEY (block, log_index)
);
CREATE INDEX IF NOT EXISTS locker_events_lock ON locker_events (lock);
`;

/** Tables whose rows are dropped when their block is reorganised away. */
export const EVENT_TABLES = ["launches", "curves", "initial_buys", "trades", "graduations", "graduation_pending", "locks", "releases", "locker_locks", "locker_events", "blocks"] as const;

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  // A database from before V3 has no `version`: its tables are rebuilt in place, every existing row being V2.
  const cols = (db.prepare("PRAGMA table_info(launches)").all() as { name: string }[]).map((c) => c.name);
  const legacy = cols.length > 0 && !cols.includes("version");
  if (!legacy) db.exec(SCHEMA);
  else
    inTransaction(db, () => {
      const rekeyed = ["launches", "initial_buys", "locks"];
      for (const t of rekeyed) db.exec(`ALTER TABLE ${t} RENAME TO ${t}_v2`);
      db.exec("DROP INDEX IF EXISTS locks_beneficiary; ALTER TABLE releases ADD COLUMN version INTEGER NOT NULL DEFAULT 2");
      db.exec(SCHEMA);
      for (const t of rekeyed) db.exec(`INSERT INTO ${t} SELECT *, 2 FROM ${t}_v2; DROP TABLE ${t}_v2`);
    });
  return db;
}

export function getMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setMeta(db: DatabaseSync, key: string, value: string) {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Runs `fn` in one transaction: a batch is stored completely or not at all. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
