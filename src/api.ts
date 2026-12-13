import { createServer, type Server } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { getAddress, isAddress } from "viem";
import { getMeta } from "./db.ts";
import { CHAIN_ID } from "./events.ts";

type Query = URLSearchParams;
type Handler = (db: DatabaseSync, q: Query, params: string[]) => unknown;

const limitOf = (q: Query) => Math.min(Math.max(Number.parseInt(q.get("limit") ?? "50", 10) || 50, 1), 500);
const offsetOf = (q: Query) => Math.max(Number.parseInt(q.get("offset") ?? "0", 10) || 0, 0);

class BadRequest extends Error {}
const address = (v: string | null | undefined, name: string) => {
  if (!v || !isAddress(v)) throw new BadRequest(`${name} must be an address`);
  return getAddress(v);
};

const LAUNCH = `
SELECT l.*, c.start_mcap, c.q0, c.t0, c.t_grad,
  g.block AS graduated_block, g.tx AS graduated_tx, g.position_id AS graduated_position_id,
  (SELECT COUNT(*) FROM trades t WHERE t.token = l.token) AS trade_count,
  (SELECT block FROM trades t WHERE t.token = l.token ORDER BY block DESC, log_index DESC LIMIT 1) AS last_trade_block
FROM launches l LEFT JOIN curves c ON c.token = l.token LEFT JOIN graduations g ON g.token = l.token`;

/** Routes: GET only, JSON out. Amounts are decimal strings in wei. */
const routes: [RegExp, Handler][] = [
  [/^\/health$/, (db) => ({ chainId: CHAIN_ID, checkpoint: getMeta(db, "checkpoint") ?? null, tokenLocker: getMeta(db, "tokenLocker") ?? null, v3Factory: getMeta(db, "v3Factory") ?? null })],
  [
    /^\/launches$/,
    (db, q) => {
      const mode = q.get("mode");
      if (mode && mode !== "direct" && mode !== "bonding") throw new BadRequest("mode must be direct or bonding");
      const where = mode ? "WHERE l.mode = ?" : "";
      const args = mode ? [mode] : [];
      return db.prepare(`${LAUNCH} ${where} ORDER BY l.block DESC, l.id DESC LIMIT ? OFFSET ?`).all(...args, limitOf(q), offsetOf(q));
    },
  ],
  [
    /^\/launches\/(0x[0-9a-fA-F]{40})$/,
    (db, _q, [token]) => {
      const t = address(token, "token");
      const launch = db.prepare(`${LAUNCH} WHERE l.token = ?`).get(t);
      if (!launch) return undefined;
      const { id, version } = launch as { id: number; version: number };
      const initialBuy = db.prepare("SELECT * FROM initial_buys WHERE launch_id = ? AND version = ?").get(id, version) ?? null;
      const graduation = db.prepare("SELECT * FROM graduations WHERE token = ?").get(t) ?? null;
      const pending = db.prepare("SELECT * FROM graduation_pending WHERE token = ? ORDER BY block").all(t);
      return { ...launch, initialBuy, graduation, graduationPending: pending };
    },
  ],
  [
    /^\/launches\/(0x[0-9a-fA-F]{40})\/trades$/,
    (db, q, [token]) =>
      db.prepare("SELECT * FROM trades WHERE token = ? ORDER BY block DESC, log_index DESC LIMIT ? OFFSET ?").all(address(token, "token"), limitOf(q), offsetOf(q)),
  ],
  [/^\/trades$/, (db, q) => db.prepare("SELECT * FROM trades ORDER BY block DESC, log_index DESC LIMIT ? OFFSET ?").all(limitOf(q), offsetOf(q))],
  [/^\/graduations$/, (db, q) => db.prepare("SELECT * FROM graduations ORDER BY block DESC LIMIT ? OFFSET ?").all(limitOf(q), offsetOf(q))],
  [
    /^\/locks$/,
    (db, q) => {
      const filters: string[] = [];
      const args: string[] = [];
      if (q.get("beneficiary")) (filters.push("l.beneficiary = ?"), args.push(address(q.get("beneficiary"), "beneficiary")));
      if (q.get("token")) (filters.push("l.token = ?"), args.push(address(q.get("token"), "token")));
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const locks = db.prepare(`SELECT l.* FROM locks l ${where} ORDER BY l.block DESC, l.schedule_id DESC LIMIT ? OFFSET ?`).all(...args, limitOf(q), offsetOf(q));
      const releases = db.prepare("SELECT amount FROM releases WHERE schedule_id = ? AND version = ?");
      return locks.map((l) => {
        const amounts = (releases.all(l.schedule_id as number, l.version as number) as { amount: string }[]).map((r) => BigInt(r.amount));
        return { ...l, released: amounts.reduce((a, b) => a + b, 0n).toString(), release_count: amounts.length };
      });
    },
  ],
  [
    /^\/token-locks$/,
    (db, q) => {
      const filters: string[] = [];
      const args: string[] = [];
      if (q.get("beneficiary")) (filters.push("beneficiary = ?"), args.push(address(q.get("beneficiary"), "beneficiary")));
      if (q.get("token")) (filters.push("token = ?"), args.push(address(q.get("token"), "token")));
      if (q.get("creator")) (filters.push("creator = ?"), args.push(address(q.get("creator"), "creator")));
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const locks = db.prepare(`SELECT * FROM locker_locks ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limitOf(q), offsetOf(q));
      const claims = db.prepare("SELECT amount FROM locker_events WHERE lock = ? AND kind = 'claim'");
      return locks.map((l) => {
        const amounts = (claims.all(l.lock as string) as { amount: string }[]).map((r) => BigInt(r.amount));
        return { ...l, claimed: amounts.reduce((a, b) => a + b, 0n).toString(), claim_count: amounts.length };
      });
    },
  ],
  [
    /^\/token-locks\/(0x[0-9a-fA-F]{40})\/events$/,
    (db, q, [lock]) =>
      db.prepare("SELECT * FROM locker_events WHERE lock = ? ORDER BY block DESC, log_index DESC LIMIT ? OFFSET ?").all(address(lock, "lock"), limitOf(q), offsetOf(q)),
  ],
  [
    /^\/releases$/,
    (db, q) => {
      const b = q.get("beneficiary");
      return b
        ? db.prepare("SELECT * FROM releases WHERE beneficiary = ? ORDER BY block DESC, log_index DESC LIMIT ? OFFSET ?").all(address(b, "beneficiary"), limitOf(q), offsetOf(q))
        : db.prepare("SELECT * FROM releases ORDER BY block DESC, log_index DESC LIMIT ? OFFSET ?").all(limitOf(q), offsetOf(q));
    },
  ],
];

export function handle(db: DatabaseSync, method: string, url: string): { status: number; body: unknown } {
  if (method !== "GET") return { status: 405, body: { error: "GET only" } };
  const u = new URL(url, "http://localhost");
  for (const [re, h] of routes) {
    const m = re.exec(u.pathname);
    if (!m) continue;
    try {
      const body = h(db, u.searchParams, m.slice(1));
      return body === undefined ? { status: 404, body: { error: "not found" } } : { status: 200, body };
    } catch (e) {
      if (e instanceof BadRequest) return { status: 400, body: { error: e.message } };
      throw e;
    }
  }
  return { status: 404, body: { error: "not found" } };
}

export function serve(db: DatabaseSync, port: number, host = "127.0.0.1"): Server {
  const server = createServer((req, res) => {
    let status = 500;
    let body: unknown = { error: "internal error" };
    try {
      ({ status, body } = handle(db, req.method ?? "GET", req.url ?? "/"));
    } catch {
      // Logged by the caller's process; never leak internals in the response.
    }
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  });
  server.listen(port, host);
  return server;
}
