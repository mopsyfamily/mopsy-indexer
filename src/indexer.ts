import type { DatabaseSync } from "node:sqlite";
import { BlockNotFoundError, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { EVENT_TABLES, getMeta, inTransaction, setMeta } from "./db.ts";
import { ADDRESSES, START_BLOCK, coreEvents, lockEvents, lockerEvents, swapEvent } from "./events.ts";

/** A decoded log, as viem returns it. */
export type DecodedLog = {
  eventName: string;
  args: Record<string, unknown>;
  address: Address;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  transactionHash: Hex;
};

/** What the indexer needs from a node. `viemSource` implements it; tests use their own. */
export type Source = {
  head(): Promise<bigint>;
  /** The block's hash, or undefined if the node has no such block (for example, after a reorg to a shorter chain). */
  blockHash(n: bigint): Promise<Hex | undefined>;
  /** MOPSY V2 events, and the same events from `extra` (the V3 contracts, when configured). */
  coreLogs(from: bigint, to: bigint, extra?: Address[]): Promise<DecodedLog[]>;
  swapLogs(from: bigint, to: bigint, poolIds: Hex[]): Promise<DecodedLog[]>;
  /** The locker's LockCreated, then Claimed/Forwarded from the known locks and those created in this range. Only
   *  called when a token locker is configured. */
  lockerLogs?(from: bigint, to: bigint, locker: Address, knownLocks: Address[]): Promise<DecodedLog[]>;
};

/** getLogs, halving the range whenever the node refuses it (result caps, range limits). */
async function logsIn<T>(get: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, to: bigint, depth = 0): Promise<T[]> {
  try {
    return await get(from, to);
  } catch (e) {
    if (depth > 14 || to - from < 2n) throw e;
    const mid = (from + to) / 2n;
    return [...(await logsIn(get, from, mid, depth + 1)), ...(await logsIn(get, mid + 1n, to, depth + 1))];
  }
}

export function viemSource(client: PublicClient): Source {
  return {
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    blockHash: async (n) => {
      try {
        return (await client.getBlock({ blockNumber: n })).hash;
      } catch (e) {
        if (e instanceof BlockNotFoundError) return undefined;
        throw e;
      }
    },
    coreLogs: (from, to, extra = []) =>
      logsIn(
        (fromBlock, toBlock) =>
          client.getLogs({ address: [ADDRESSES.factory, ADDRESSES.bondingCurve, ADDRESSES.vestingVault, ...extra], events: coreEvents, fromBlock, toBlock, strict: true }),
        from,
        to,
      ) as Promise<DecodedLog[]>,
    swapLogs: (from, to, poolIds) =>
      poolIds.length === 0
        ? Promise.resolve([])
        : (logsIn(
            (fromBlock, toBlock) => client.getLogs({ address: ADDRESSES.poolManager, event: swapEvent[0], args: { id: poolIds }, fromBlock, toBlock, strict: true }),
            from,
            to,
          ) as Promise<DecodedLog[]>),
    lockerLogs: async (from, to, locker, known) => {
      const created = (await logsIn(
        (fromBlock, toBlock) => client.getLogs({ address: locker, event: lockerEvents[0], fromBlock, toBlock, strict: true }),
        from,
        to,
      )) as DecodedLog[];
      // shortcut: one address list for every lock ever made; split it into chunks if the node caps the filter size.
      const locks = [...known, ...created.map((l) => l.args.lock as Address)];
      if (locks.length === 0) return created;
      const moved = (await logsIn(
        (fromBlock, toBlock) => client.getLogs({ address: locks, events: lockEvents, fromBlock, toBlock, strict: true }),
        from,
        to,
      )) as DecodedLog[];
      return [...created, ...moved];
    },
  };
}

export type SyncOptions = {
  /** Blocks behind the head to stay (default 2). Reorgs within the indexed range are detected and rolled back anyway. */
  confirmations?: bigint;
  /** Blocks per batch (default 50,000; ranges the node refuses are split). */
  batchSize?: bigint;
  /** Where to start on an empty database (default: the MOPSY deployment block). */
  startBlock?: bigint;
  /** Block hashes kept for reorg detection (default 2,000). */
  keepHashes?: number;
  /** The standalone TokenLocker and its deployment block (mainnet: TOKEN_LOCKER_MAINNET). Unset: not indexed. */
  tokenLocker?: { address: Address; startBlock: bigint };
  /** The MOPSY V3 factory, its bonding curve and vesting vault, and the factory's deployment block. Unset: V2 only. */
  v3?: { factory: Address; bondingCurve: Address; vestingVault: Address; startBlock: bigint };
  log?: (msg: string) => void;
};

const s = (v: unknown) => String(v);
const addr = (a: unknown) => getAddress(a as string);

/**
 * Incremental sync with checkpoints and reorg handling. Each batch is one transaction: its events and the new
 * checkpoint are stored together. Before every batch the checkpoint's block hash is compared with the node's; on a
 * mismatch the indexer walks back through the hashes it kept to the last block both agree on, deletes everything
 * after it, and continues from there.
 */
export class Indexer {
  readonly db: DatabaseSync;
  readonly source: Source;
  readonly opts: Required<Omit<SyncOptions, "log" | "tokenLocker" | "v3">> & Pick<SyncOptions, "log" | "tokenLocker" | "v3">;

  constructor(db: DatabaseSync, source: Source, opts: SyncOptions = {}) {
    this.db = db;
    this.source = source;
    this.opts = { confirmations: 2n, batchSize: 50_000n, startBlock: START_BLOCK, keepHashes: 2_000, ...opts };
    const locker = opts.tokenLocker;
    if (locker) {
      // Added to a database already past the locker's deployment, its earlier locks would be missing: refuse.
      const known = getMeta(db, "tokenLocker");
      const cp = this.checkpoint();
      if (known !== locker.address && cp !== undefined && cp >= locker.startBlock)
        throw new Error(`the database is indexed past the locker's deployment block ${locker.startBlock}: start from an empty database`);
      setMeta(db, "tokenLocker", locker.address);
    }
    const v3 = opts.v3;
    if (v3) {
      // Same rule as the locker: V3 launches before the checkpoint would be missing.
      const cp = this.checkpoint();
      if (getMeta(db, "v3Factory") !== v3.factory && cp !== undefined && cp >= v3.startBlock)
        throw new Error(`the database is indexed past the V3 factory's deployment block ${v3.startBlock}: start from an empty database`);
      setMeta(db, "v3Factory", v3.factory);
    }
  }

  /** Last block fully indexed, or undefined before the first batch. */
  checkpoint(): bigint | undefined {
    const v = getMeta(this.db, "checkpoint");
    return v === undefined ? undefined : BigInt(v);
  }

  /** Indexes up to the safe head (or `until`). Returns the new checkpoint. */
  async sync(until?: bigint): Promise<bigint> {
    const head = await this.source.head();
    const target = until ?? head - this.opts.confirmations;
    for (;;) {
      await this.handleReorg();
      const cp = this.checkpoint();
      const from = cp === undefined ? this.opts.startBlock : cp + 1n;
      if (from > target) return cp ?? from - 1n;
      const to = from + this.opts.batchSize - 1n < target ? from + this.opts.batchSize - 1n : target;
      await this.indexRange(from, to);
    }
  }

  /** Runs `sync` every `intervalMs` until the signal aborts. */
  async follow(intervalMs: number, signal?: AbortSignal) {
    while (!signal?.aborted) {
      try {
        await this.sync();
      } catch (e) {
        this.opts.log?.(`sync failed, retrying: ${(e as Error).message.split("\n")[0]}`);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  private async handleReorg() {
    const cp = this.checkpoint();
    if (cp === undefined) return;
    const stored = this.db.prepare("SELECT hash FROM blocks WHERE number = ?").get(Number(cp)) as { hash: string } | undefined;
    if (!stored || (await this.source.blockHash(cp)) === stored.hash) return;
    const kept = this.db.prepare("SELECT number, hash FROM blocks WHERE number < ? ORDER BY number DESC").all(Number(cp)) as { number: number; hash: string }[];
    let ancestor: bigint | undefined;
    for (const b of kept) {
      if ((await this.source.blockHash(BigInt(b.number))) === b.hash) {
        ancestor = BigInt(b.number);
        break;
      }
    }
    const keep = ancestor ?? this.opts.startBlock - 1n;
    inTransaction(this.db, () => {
      for (const t of EVENT_TABLES) this.db.prepare(`DELETE FROM ${t} WHERE ${t === "blocks" ? "number" : "block"} > ?`).run(Number(keep));
      if (ancestor === undefined) this.db.prepare("DELETE FROM meta WHERE key = 'checkpoint'").run();
      else setMeta(this.db, "checkpoint", keep.toString());
    });
    this.opts.log?.(`reorg at block ${cp}: rolled back to ${keep}`);
  }

  private async indexRange(from: bigint, to: bigint) {
    const v3 = this.opts.v3;
    const core = await this.source.coreLogs(from, to, v3 && to >= v3.startBlock ? [v3.factory, v3.bondingCurve, v3.vestingVault] : []);
    // Pools of launches known so far, plus those launched in this range: their swaps may be in this range too.
    const known = (this.db.prepare("SELECT pool_id FROM launches").all() as { pool_id: Hex }[]).map((r) => r.pool_id);
    const fresh = core.filter((l) => l.eventName === "Launched").map((l) => l.args.poolId as Hex);
    const swaps = await this.source.swapLogs(from, to, [...known, ...fresh]);
    const locker = this.opts.tokenLocker;
    const lockerLogs =
      locker && to >= locker.startBlock && this.source.lockerLogs
        ? await this.source.lockerLogs(from, to, locker.address, (this.db.prepare("SELECT lock FROM locker_locks").all() as { lock: Address }[]).map((r) => r.lock))
        : [];
    const toHash = await this.source.blockHash(to);
    if (!toHash) throw new Error(`block ${to} not found`);
    const logs = [...core, ...swaps, ...lockerLogs].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));

    inTransaction(this.db, () => {
      for (const l of logs) this.store(l);
      const hashes = new Map<bigint, Hex>(logs.map((l) => [l.blockNumber, l.blockHash]));
      hashes.set(to, toHash);
      const put = this.db.prepare("INSERT OR REPLACE INTO blocks (number, hash) VALUES (?, ?)");
      for (const [n, h] of hashes) put.run(Number(n), h);
      this.db.prepare("DELETE FROM blocks WHERE number < (SELECT MIN(number) FROM (SELECT number FROM blocks ORDER BY number DESC LIMIT ?))").run(this.opts.keepHashes);
      setMeta(this.db, "checkpoint", to.toString());
    });
    this.opts.log?.(`indexed ${from}–${to}: ${core.length} MOPSY events, ${swaps.length} pool swaps, ${lockerLogs.length} locker events`);
  }

  private store(l: DecodedLog) {
    const a = l.args;
    const block = Number(l.blockNumber);
    const tx = l.transactionHash;
    const v3 = this.opts.v3;
    const version = v3 && [v3.factory, v3.bondingCurve, v3.vestingVault].includes(getAddress(l.address)) ? 3 : 2;
    const run = (sql: string, ...v: (string | number | null)[]) => this.db.prepare(sql).run(...v);
    switch (l.eventName) {
      case "Launched":
        return run(
          "INSERT OR REPLACE INTO launches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          Number(a.id), addr(a.token), addr(a.creator), addr(a.quote), a.poolId as string, a.pureFair ? "direct" : "bonding",
          s(a.totalSupply), s(a.liquidityTokens), Number(a.startTick), s(a.positionId), block, tx, version,
        );
      case "Opened": {
        const c = a.curve as { q0: bigint; t0: bigint; tGrad: bigint };
        return run("INSERT OR REPLACE INTO curves VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", addr(a.token), Number(a.launchId), s(a.supply), s(a.startMcap), s(c.q0), s(c.t0), s(c.tGrad), block, tx);
      }
      case "InitialBuy":
        return run(
          "INSERT OR REPLACE INTO initial_buys VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          Number(a.launchId), addr(a.creator), s(a.quoteIn), s(a.tokensOut), s(a.locked), s(a.scheduleId), Number(a.lockUntil), block, tx, version,
        );
      case "Trade": {
        const price = Number(a.q as bigint) / Number(a.t as bigint);
        return run(
          "INSERT OR REPLACE INTO trades VALUES (?, ?, ?, ?, 'curve', ?, ?, ?, ?, ?, ?)",
          block, l.logIndex, tx, addr(a.token), a.isBuy ? "buy" : "sell", addr(a.trader), s(a.quote), s(a.tokens), s(a.fee), price,
        );
      }
      case "Swap": {
        const launch = this.db.prepare("SELECT token, quote FROM launches WHERE pool_id = ?").get(a.id as string) as { token: string; quote: string } | undefined;
        if (!launch) return;
        const tokenIs0 = launch.token.toLowerCase() < launch.quote.toLowerCase();
        const [tokenDelta, quoteDelta] = tokenIs0 ? [a.amount0 as bigint, a.amount1 as bigint] : [a.amount1 as bigint, a.amount0 as bigint];
        const ratio = (Number(a.sqrtPriceX96 as bigint) / 2 ** 96) ** 2; // currency1 per currency0
        const abs = (v: bigint) => (v < 0n ? -v : v);
        // Deltas are from the swapper's side: paying quote in (negative) is a buy.
        return run(
          "INSERT OR REPLACE INTO trades VALUES (?, ?, ?, ?, 'pool', ?, ?, ?, ?, NULL, ?)",
          block, l.logIndex, tx, launch.token, quoteDelta < 0n ? "buy" : "sell", addr(a.sender), s(abs(quoteDelta)), s(abs(tokenDelta)), tokenIs0 ? ratio : 1 / ratio,
        );
      }
      case "Graduated":
        return run(
          "INSERT INTO graduations (token, launch_id, tokens, quote, block, tx) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET tokens = excluded.tokens, quote = excluded.quote",
          addr(a.token), Number(a.launchId), s(a.tokens), s(a.quote), block, tx,
        );
      case "BondingGraduated": {
        const launch = this.db.prepare("SELECT token FROM launches WHERE id = ? AND version = ?").get(Number(a.id), version) as { token: string } | undefined;
        if (!launch) return;
        return run(
          "INSERT INTO graduations (token, launch_id, tokens, quote, position_id, liquidity, block, tx) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET position_id = excluded.position_id, liquidity = excluded.liquidity",
          launch.token, Number(a.id), s(a.tokens), s(a.quote), s(a.positionId), s(a.liquidity), block, tx,
        );
      }
      case "GraduationPending":
        return run("INSERT OR REPLACE INTO graduation_pending VALUES (?, ?, ?, ?, ?)", block, l.logIndex, addr(a.token), a.reason as string, tx);
      case "ScheduleCreated":
        return run(
          "INSERT OR REPLACE INTO locks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          Number(a.id), addr(a.token), addr(a.beneficiary), s(a.total), Number(a.cliff), Number(a.end), block, tx, version,
        );
      case "Released":
        return run("INSERT OR REPLACE INTO releases VALUES (?, ?, ?, ?, ?, ?, ?)", block, l.logIndex, Number(a.id), addr(a.beneficiary), s(a.amount), tx, version);
      case "LockCreated":
        if (getAddress(l.address) !== this.opts.tokenLocker?.address) return;
        return run(
          "INSERT OR REPLACE INTO locker_locks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          Number(a.id), addr(a.lock), addr(a.token), addr(a.beneficiary), addr(a.creator), s(a.amount), Number(a.start), Number(a.cliff), Number(a.end), block, tx,
        );
      case "Claimed":
      case "Forwarded": {
        // Only from locks this locker created: another contract emitting the same event is ignored.
        const lock = this.db.prepare("SELECT token FROM locker_locks WHERE lock = ?").get(addr(l.address)) as { token: string } | undefined;
        if (!lock) return;
        const claimed = l.eventName === "Claimed";
        return run(
          "INSERT OR REPLACE INTO locker_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          block, l.logIndex, addr(l.address), claimed ? "claim" : "forward", claimed ? lock.token : addr(a.asset), addr(a.beneficiary), s(a.amount), tx,
        );
      }
    }
  }
}
