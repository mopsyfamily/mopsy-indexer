// Read-only, against Elysium mainnet: index a fixed block range and check the result against contract state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, getAddress, http, parseAbi } from "viem";
import { openDb } from "../src/db.ts";
import { ADDRESSES, TOKEN_LOCKER_MAINNET } from "../src/events.ts";
import { Indexer, viemSource } from "../src/indexer.ts";

const client = createPublicClient({ transport: http(process.env.ELYSIUM_RPC_URL ?? "https://rpc.elysium.kinetiq.xyz", { retryCount: 5 }) });
const UNTIL = 19_300_000n; // after the first launches and trades; fixed so the expected state is fixed
const abi = parseAbi([
  "function launchCount() view returns (uint256)",
  "function launchIdOf(address) view returns (uint256)",
  "function saleOf(address) view returns (((uint256 q0, uint256 t0, uint256 tGrad) curve, uint256 q, uint256 t, uint256 supply, uint256 launchId, bytes32 poolId, uint16 buyFeeBps, uint16 sellFeeBps, uint8 state))",
]);

test("indexes mainnet up to a fixed block and agrees with the contracts at that block", { timeout: 600_000 }, async () => {
  const db = openDb(":memory:");
  const indexer = new Indexer(db, viemSource(client));
  assert.equal(await indexer.sync(UNTIL), UNTIL);
  const at = { blockNumber: UNTIL };

  const launches = db.prepare("SELECT id, token, mode, pool_id FROM launches ORDER BY id").all() as { id: number; token: `0x${string}`; mode: string; pool_id: string }[];
  assert.equal(BigInt(launches.length), await client.readContract({ address: ADDRESSES.factory, abi, functionName: "launchCount", ...at }));
  for (const l of launches) {
    assert.equal(await client.readContract({ address: ADDRESSES.factory, abi, functionName: "launchIdOf", args: [l.token], ...at }), BigInt(l.id) + 1n);
    if (l.mode !== "bonding") continue;
    // The curve's own state must equal what the indexed trades add up to.
    const sale = await client.readContract({ address: ADDRESSES.bondingCurve, abi, functionName: "saleOf", args: [l.token], ...at });
    const curve = db.prepare("SELECT t0, q0 FROM curves WHERE token = ?").get(l.token) as { t0: string; q0: string };
    assert.equal(BigInt(curve.t0), sale.curve.t0);
    assert.equal(BigInt(curve.q0), sale.curve.q0);
    let sold = 0n;
    for (const t of db.prepare("SELECT side, token_amount FROM trades WHERE token = ? AND venue = 'curve'").all(l.token) as { side: string; token_amount: string }[])
      sold += t.side === "buy" ? BigInt(t.token_amount) : -BigInt(t.token_amount);
    assert.equal(sold, sale.curve.t0 - sale.t, `${l.token}: indexed curve trades match the curve's reserves`);
    assert.equal(l.pool_id, sale.poolId);
  }

  // A Direct launch's creator buy is a pool swap in the launch transaction: both records must agree.
  const direct = db.prepare(
    "SELECT b.tokens_out, t.token_amount, t.side FROM initial_buys b JOIN launches l ON l.id = b.launch_id JOIN trades t ON t.tx = b.tx AND t.token = l.token WHERE l.mode = 'direct'",
  ).all() as { tokens_out: string; token_amount: string; side: string }[];
  assert.ok(direct.length > 0);
  for (const d of direct) assert.deepEqual([d.side, d.token_amount], ["buy", d.tokens_out]);

  for (const t of db.prepare("SELECT token, account FROM trades").all() as { token: string; account: string }[]) {
    assert.equal(t.token, getAddress(t.token));
    assert.equal(t.account, getAddress(t.account));
  }
});

test("the mainnet TokenLocker has code from its recorded deployment block on", async () => {
  const { address, startBlock } = TOKEN_LOCKER_MAINNET;
  assert.notEqual(await client.getCode({ address }), undefined);
  assert.equal(await client.getCode({ address, blockNumber: startBlock - 1n }), undefined);
  assert.notEqual(await client.getCode({ address, blockNumber: startBlock }), undefined);
});
