// Offline: a scripted chain drives the indexer through batches, a reorg, and the HTTP routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, toHex, type Hex } from "viem";
import { handle } from "../src/api.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { Indexer, type DecodedLog, type Source } from "../src/indexer.ts";

const TOKEN = "0x1111111111111111111111111111111111111111";
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81"; // token < WHYPE, so the token is currency0
const CREATOR = "0x2222222222222222222222222222222222222222";
const ROUTER = "0x1B341FDD55d56F8E08409A2C25DDFad93Eb03C1a";
const POOL: Hex = keccak256(toHex("pool"));

/** A chain whose block contents (and so hashes) can be replaced, like a reorg does. */
class FakeChain implements Source {
  tip = 0n;
  fork = new Map<bigint, string>(); // block -> fork label, mixed into its hash
  logs = new Map<bigint, Omit<DecodedLog, "blockNumber" | "blockHash" | "transactionHash">[]>();
  calls = 0;

  hashOf(n: bigint): Hex {
    return keccak256(toHex(`${n}:${this.fork.get(n) ?? "a"}`));
  }
  at(n: bigint, ...logs: (Omit<DecodedLog, "blockNumber" | "blockHash" | "transactionHash" | "logIndex" | "address"> & { address?: Hex })[]) {
    this.logs.set(n, logs.map((l, i) => ({ address: "0x0000000000000000000000000000000000000001", ...l, logIndex: i })));
  }
  private collect(from: bigint, to: bigint, swaps: boolean, pools: Hex[] = []): DecodedLog[] {
    const out: DecodedLog[] = [];
    for (let n = from; n <= to && n <= this.tip; n++)
      for (const l of this.logs.get(n) ?? [])
        if ((l.eventName === "Swap") === swaps && (!swaps || pools.includes(l.args.id as Hex)))
          out.push({ ...l, blockNumber: n, blockHash: this.hashOf(n), transactionHash: keccak256(toHex(`tx${n}${l.logIndex}`)) });
    return out;
  }
  head = async () => this.tip;
  blockHash = async (n: bigint) => (this.calls++, this.hashOf(n));
  coreLogs = async (from: bigint, to: bigint) => this.collect(from, to, false);
  swapLogs = async (from: bigint, to: bigint, pools: Hex[]) => this.collect(from, to, true, pools);
  lockerLogs?: Source["lockerLogs"];
}

const launched = {
  eventName: "Launched",
  args: { id: 0n, token: TOKEN, creator: CREATOR, quote: WHYPE, poolId: POOL, positionId: 7n, totalSupply: 10n ** 27n, liquidityTokens: 10n ** 27n, startTick: 0, pureFair: true },
};
const scheduled = { eventName: "ScheduleCreated", args: { id: 3n, token: TOKEN, beneficiary: CREATOR, total: 5n * 10n ** 24n, cliff: 1_900_000_000n, end: 1_900_000_000n } };
// The swapper pays 2 WHYPE (amount1 < 0) and gets 1,000 tokens (amount0 > 0): a buy, from the swapper's side.
const swap = (amount1: bigint) => ({
  eventName: "Swap",
  args: { id: POOL, sender: ROUTER, amount0: 1000n * 10n ** 18n, amount1, sqrtPriceX96: 2n ** 96n, liquidity: 1n, tick: 0, fee: 10000 },
});

function setup() {
  const chain = new FakeChain();
  const db = openDb(":memory:");
  const indexer = new Indexer(db, chain, { startBlock: 100n, batchSize: 10n, confirmations: 0n });
  return { chain, db, indexer };
}

test("syncs in batches, matches pool swaps to launches, and keeps a checkpoint", async () => {
  const { chain, db, indexer } = setup();
  chain.at(103n, launched, { eventName: "InitialBuy", args: { launchId: 0n, creator: CREATOR, quoteIn: 10n ** 18n, tokensOut: 5n * 10n ** 24n, locked: 5n * 10n ** 24n, scheduleId: 3n, lockUntil: 1_900_000_000n } }, scheduled);
  chain.at(104n, swap(-2n * 10n ** 18n)); // same batch as the launch
  chain.at(115n, swap(2n * 10n ** 18n)); // a later batch, now from the stored pool id
  chain.at(116n, { eventName: "Swap", args: { ...swap(1n).args, id: keccak256(toHex("other pool")) } }); // not MOPSY
  chain.tip = 125n;

  assert.equal(await indexer.sync(), 125n);
  assert.equal(indexer.checkpoint(), 125n);
  const trades = db.prepare("SELECT block, side, account, quote_amount, token_amount, price FROM trades ORDER BY block").all();
  assert.deepEqual(trades.map((t) => ({ ...t })), [
    { block: 104, side: "buy", account: ROUTER, quote_amount: "2000000000000000000", token_amount: "1000000000000000000000", price: 1 },
    { block: 115, side: "sell", account: ROUTER, quote_amount: "2000000000000000000", token_amount: "1000000000000000000000", price: 1 },
  ]);
  assert.equal(await indexer.sync(), 125n, "nothing new: no work");
});

test("a reorg rolls back to the common ancestor and re-indexes the new branch", async () => {
  const { chain, db, indexer } = setup();
  chain.at(103n, launched);
  chain.at(108n, swap(-1n));
  chain.at(112n, scheduled);
  chain.tip = 120n;
  await indexer.sync();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM locks").get() as { n: number }).n, 1);

  // Blocks 110+ are replaced: the lock disappears, a different trade appears at 111.
  for (let n = 110n; n <= 125n; n++) chain.fork.set(n, "b");
  chain.logs.delete(112n);
  chain.at(111n, swap(5n));
  chain.tip = 125n;
  await indexer.sync();

  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM locks").get() as { n: number }).n, 0, "the reorganised lock is gone");
  assert.deepEqual(db.prepare("SELECT block, side FROM trades ORDER BY block").all().map((r) => ({ ...r })), [
    { block: 108, side: "buy" },
    { block: 111, side: "sell" },
  ]);
  const stored = db.prepare("SELECT hash FROM blocks WHERE number = 125").get() as { hash: string };
  assert.equal(stored.hash, chain.hashOf(125n));
  assert.equal(indexer.checkpoint(), 125n);
});

test("a reorg deeper than every stored hash starts over from the start block", async () => {
  const { chain, db, indexer } = setup();
  chain.at(101n, launched);
  chain.tip = 105n;
  await indexer.sync();
  for (let n = 100n; n <= 110n; n++) chain.fork.set(n, "b");
  chain.logs.clear();
  chain.tip = 110n;
  await indexer.sync();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM launches").get() as { n: number }).n, 0);
  assert.equal(indexer.checkpoint(), 110n);
});

test("HTTP routes: launches, a launch by token, trades, locks, validation", async () => {
  const { chain, db, indexer } = setup();
  chain.at(103n, launched, scheduled);
  chain.at(104n, swap(-2n * 10n ** 18n));
  chain.at(105n, { eventName: "Released", args: { id: 3n, beneficiary: CREATOR, amount: 5n * 10n ** 24n } });
  chain.tip = 110n;
  await indexer.sync();

  const get = (url: string) => handle(db, "GET", url);
  assert.deepEqual(get("/health").body, { chainId: 99901, checkpoint: "110", tokenLocker: null, v3Factory: null });
  const list = get("/launches?mode=direct").body as { token: string; trade_count: number }[];
  assert.equal(list.length, 1);
  assert.equal(list[0].trade_count, 1);
  assert.equal((get("/launches?mode=bonding").body as unknown[]).length, 0);

  const one = get(`/launches/${TOKEN.toUpperCase().replace("0X", "0x")}`); // any address casing
  assert.equal(one.status, 200);
  assert.equal((one.body as { mode: string; initialBuy: unknown }).mode, "direct");
  assert.equal(get(`/launches/${TOKEN}/trades`).body instanceof Array, true);
  assert.equal(get(`/launches/0x${"3".repeat(40)}`).status, 404);

  const locks = get(`/locks?beneficiary=${CREATOR}`).body as { schedule_id: number; release_count: number; released: string }[];
  assert.deepEqual(locks.map((l) => [l.schedule_id, l.release_count, l.released]), [[3, 1, (5n * 10n ** 24n).toString()]]);
  assert.equal((get(`/releases?beneficiary=${CREATOR}`).body as unknown[]).length, 1);

  assert.equal(get("/locks?beneficiary=nope").status, 400);
  assert.equal(get("/launches?mode=x").status, 400);
  assert.equal(get("/nowhere").status, 404);
  assert.equal(handle(db, "POST", "/launches").status, 405);
  assert.equal((get("/trades?limit=1000").body as unknown[]).length, 1, "limit is capped, not an error");
});

test("token locker: locks, claims and forwards from its own locks only, by beneficiary and token", async () => {
  const LOCKER = "0x4444444444444444444444444444444444444444";
  const LOCK = "0x5555555555555555555555555555555555555555";
  const OTHER = "0x6666666666666666666666666666666666666666";
  const at = (n: bigint, logIndex: number, address: string, eventName: string, args: Record<string, unknown>): DecodedLog => ({
    eventName, args, address: address as Hex, blockNumber: n, blockHash: chain.hashOf(n), logIndex, transactionHash: keccak256(toHex(`l${n}${logIndex}`)),
  });
  const { chain, db } = setup();
  const seen: string[][] = [];
  chain.lockerLogs = async (from, to, locker, known) => {
    assert.equal(locker, LOCKER);
    seen.push(known);
    const all = [
      at(102n, 0, LOCKER, "LockCreated", { id: 0n, token: TOKEN, beneficiary: CREATOR, lock: LOCK, creator: CREATOR, amount: 100n, start: 1n, cliff: 5n, end: 10n }),
      at(102n, 1, LOCK, "Claimed", { beneficiary: CREATOR, amount: 30n }), // same batch as its creation
      at(112n, 0, LOCK, "Forwarded", { asset: WHYPE, beneficiary: CREATOR, amount: 7n }),
      at(113n, 0, LOCK, "Claimed", { beneficiary: CREATOR, amount: 20n }),
      at(113n, 1, OTHER, "Claimed", { beneficiary: CREATOR, amount: 999n }), // not a lock of this locker
      at(114n, 0, OTHER, "LockCreated", { id: 9n, token: TOKEN, beneficiary: CREATOR, lock: OTHER, creator: CREATOR, amount: 1n, start: 1n, cliff: 1n, end: 2n }),
    ];
    return all.filter((l) => l.blockNumber >= from && l.blockNumber <= to);
  };
  chain.tip = 120n;
  const indexer = new Indexer(db, chain, { startBlock: 100n, batchSize: 10n, confirmations: 0n, tokenLocker: { address: LOCKER, startBlock: 101n } });
  await indexer.sync();
  assert.deepEqual(seen.map((k) => k.length), [0, 1, 1], "later batches ask for the stored lock");

  const get = (url: string) => handle(db, "GET", url).body;
  const locks = get(`/token-locks?beneficiary=${CREATOR}&token=${TOKEN}`) as { id: number; lock: string; claimed: string; claim_count: number }[];
  assert.deepEqual(locks.map((l) => [l.id, l.lock, l.claimed, l.claim_count]), [[0, LOCK, "50", 2]]);
  const events = get(`/token-locks/${LOCK}/events`) as { kind: string; asset: string; amount: string }[];
  assert.deepEqual(events.map((e) => [e.kind, e.asset, e.amount]), [["claim", TOKEN, "20"], ["forward", WHYPE, "7"], ["claim", TOKEN, "30"]]);
  assert.equal((get("/health") as { tokenLocker: string }).tokenLocker, LOCKER);
  assert.equal(handle(db, "GET", "/token-locks?token=nope").status, 400);

  // Configuring a locker on a database already past its deployment would miss locks: refused.
  const late = openDb(":memory:");
  await new Indexer(late, chain, { startBlock: 100n, batchSize: 10n, confirmations: 0n }).sync();
  assert.throws(() => new Indexer(late, chain, { startBlock: 100n, tokenLocker: { address: LOCKER, startBlock: 101n } }), /past the locker/);
});

test("V3: a second factory, curve and vault; ids that restart at 0 do not collide with V2's", async () => {
  const V3 = { factory: "0x7777777777777777777777777777777777777777", bondingCurve: "0x8888888888888888888888888888888888888888", vestingVault: "0x9999999999999999999999999999999999999999", startBlock: 100n } as const;
  const TOKEN3 = "0x1212121212121212121212121212121212121212";
  const MOPSY = "0xaFe6A9a6a55Bc0E8712d77414892422cB16DAC0F";
  const { chain, db } = setup();
  const indexer = new Indexer(db, chain, { startBlock: 100n, batchSize: 10n, confirmations: 0n, v3: V3 });
  const buy = (quoteIn: bigint) => ({ eventName: "InitialBuy", args: { launchId: 0n, creator: CREATOR, quoteIn, tokensOut: 1n, locked: 1n, scheduleId: 3n, lockUntil: 1n } });
  chain.at(103n, launched, buy(1n), scheduled);
  chain.at(104n,
    { address: V3.factory, eventName: "Launched", args: { ...launched.args, token: TOKEN3, quote: MOPSY, poolId: keccak256(toHex("pool3")) } },
    { address: V3.factory, ...buy(2n) },
    { address: V3.vestingVault, ...scheduled },
  );
  chain.at(105n, { address: V3.vestingVault, eventName: "Released", args: { id: 3n, beneficiary: CREATOR, amount: 9n } });
  chain.at(106n, { address: V3.factory, eventName: "BondingGraduated", args: { id: 0n, positionId: 8n, liquidity: 1n, tokens: 1n, quote: 1n } });
  chain.tip = 110n;
  await indexer.sync();

  const get = (url: string) => handle(db, "GET", url).body;
  const list = get("/launches") as { token: string; id: number; version: number; quote: string }[];
  assert.deepEqual(list.map((l) => [l.token, l.id, l.version, l.quote]), [[TOKEN3, 0, 3, MOPSY], [TOKEN, 0, 2, WHYPE]]);
  assert.equal((get(`/launches/${TOKEN3}`) as { initialBuy: { quote_in: string } }).initialBuy.quote_in, "2");
  assert.equal((get(`/launches/${TOKEN}`) as { initialBuy: { quote_in: string } }).initialBuy.quote_in, "1");
  assert.equal((get(`/launches/${TOKEN3}`) as { graduation: { position_id: string } }).graduation.position_id, "8", "graduated by V3 id 0, not V2's");
  assert.equal((get(`/launches/${TOKEN}`) as { graduation: unknown }).graduation, null);
  const locks = get("/locks") as { version: number; release_count: number }[];
  assert.deepEqual(locks.map((l) => [l.version, l.release_count]), [[3, 1], [2, 0]]);
  assert.equal((get("/health") as { v3Factory: string }).v3Factory, V3.factory);

  // Like the locker, configuring V3 on a database already past its deployment is refused.
  const late = openDb(":memory:");
  await new Indexer(late, chain, { startBlock: 100n, batchSize: 10n, confirmations: 0n }).sync();
  assert.throws(() => new Indexer(late, chain, { startBlock: 100n, v3: V3 }), /past the V3 factory/);
});

test("a database from before V3 is upgraded in place: every row kept, as V2", () => {
  const path = join(mkdtempSync(join(tmpdir(), "mopsy-")), "old.db");
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE launches (id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, creator TEXT NOT NULL, quote TEXT NOT NULL,
      pool_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL, total_supply TEXT NOT NULL, liquidity_tokens TEXT NOT NULL,
      start_tick INTEGER NOT NULL, position_id TEXT NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL);
    CREATE TABLE initial_buys (launch_id INTEGER PRIMARY KEY, creator TEXT NOT NULL, quote_in TEXT NOT NULL, tokens_out TEXT NOT NULL,
      locked TEXT NOT NULL, schedule_id TEXT NOT NULL, lock_until INTEGER NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL);
    CREATE TABLE locks (schedule_id INTEGER PRIMARY KEY, token TEXT NOT NULL, beneficiary TEXT NOT NULL, total TEXT NOT NULL,
      cliff INTEGER NOT NULL, end_time INTEGER NOT NULL, block INTEGER NOT NULL, tx TEXT NOT NULL);
    CREATE INDEX locks_beneficiary ON locks (beneficiary);
    CREATE TABLE releases (block INTEGER NOT NULL, log_index INTEGER NOT NULL, schedule_id INTEGER NOT NULL, beneficiary TEXT NOT NULL,
      amount TEXT NOT NULL, tx TEXT NOT NULL, PRIMARY KEY (block, log_index));
    INSERT INTO launches VALUES (0, '${TOKEN}', '${CREATOR}', '${WHYPE}', '${POOL}', 'direct', '1', '1', 0, '7', 103, '0x');
    INSERT INTO initial_buys VALUES (0, '${CREATOR}', '5', '1', '1', '3', 1, 103, '0x');
    INSERT INTO locks VALUES (3, '${TOKEN}', '${CREATOR}', '1', 1, 1, 103, '0x');
    INSERT INTO releases VALUES (105, 0, 3, '${CREATOR}', '1', '0x');`);
  old.close();

  const db = openDb(path);
  const get = (url: string) => handle(db, "GET", url).body;
  const launch = get(`/launches/${TOKEN}`) as { id: number; version: number; quote: string; initialBuy: { quote_in: string; version: number } };
  assert.deepEqual([launch.id, launch.version, launch.quote, launch.initialBuy.quote_in, launch.initialBuy.version], [0, 2, WHYPE, "5", 2]);
  assert.deepEqual((get(`/locks?beneficiary=${CREATOR}`) as { version: number; release_count: number }[]).map((l) => [l.version, l.release_count]), [[2, 1]]);
  db.prepare("INSERT INTO locks (schedule_id, token, beneficiary, total, cliff, end_time, block, tx, version) VALUES (3, ?, ?, '1', 1, 1, 104, '0x', 3)").run(TOKEN, CREATOR);
  db.close();
  openDb(path).close(); // and opens again as it is
});
