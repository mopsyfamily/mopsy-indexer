// Offline: a scripted chain drives the indexer through batches, a reorg, and the HTTP routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, toHex, type Hex } from "viem";
import { handle } from "../src/api.ts";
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
  at(n: bigint, ...logs: Omit<DecodedLog, "blockNumber" | "blockHash" | "transactionHash" | "logIndex" | "address">[]) {
    this.logs.set(n, logs.map((l, i) => ({ ...l, logIndex: i, address: "0x0000000000000000000000000000000000000001" })));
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
  assert.deepEqual(get("/health").body, { chainId: 99901, checkpoint: "110", tokenLocker: null });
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

test("token locker (pending deployment): locks, claims and forwards from its own locks only, by beneficiary and token", async () => {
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
