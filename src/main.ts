// mopsy-indexer: sync MOPSY V2 events from Elysium into SQLite and serve them over HTTP.
//   node src/main.ts            sync, then keep following the chain and serve the API
//   node src/main.ts sync       sync once to the safe head and exit
// Environment: ELYSIUM_RPC_URL (default: the public RPC), MOPSY_DB (default ./mopsy.db), PORT (default 8787),
// HOST (default 127.0.0.1), CONFIRMATIONS (default 2), POLL_MS (default 4000). TOKEN_LOCKER and TOKEN_LOCKER_BLOCK:
// the standalone TokenLocker and its deployment block (mainnet: 0x4189914ddb43e4C8377742aBF400ff7F2818C321, 23535503).
// V3_FACTORY and V3_BLOCK: the MOPSY V3 factory and its deployment block (not deployed yet: leave unset).
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { serve } from "./api.ts";
import { openDb } from "./db.ts";
import { factoryV3Getters } from "./events.ts";
import { Indexer, viemSource } from "./indexer.ts";

const env = process.env;
const client = createPublicClient({ transport: http(env.ELYSIUM_RPC_URL ?? "https://rpc.elysium.kinetiq.xyz", { retryCount: 5 }) });
const chainId = await client.getChainId();
if (chainId !== 99901) throw new Error(`expected Elysium (99901), the RPC is on chain ${chainId}`);

const db = openDb(env.MOPSY_DB ?? "mopsy.db");
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
if (env.TOKEN_LOCKER && (!isAddress(env.TOKEN_LOCKER) || !env.TOKEN_LOCKER_BLOCK)) throw new Error("TOKEN_LOCKER needs an address and TOKEN_LOCKER_BLOCK");
const tokenLocker = env.TOKEN_LOCKER ? { address: getAddress(env.TOKEN_LOCKER), startBlock: BigInt(env.TOKEN_LOCKER_BLOCK!) } : undefined;
if (env.V3_FACTORY && (!isAddress(env.V3_FACTORY) || !env.V3_BLOCK)) throw new Error("V3_FACTORY needs an address and V3_BLOCK");
let v3;
if (env.V3_FACTORY) {
  const factory = getAddress(env.V3_FACTORY);
  const read = (functionName: "bonding" | "vault") => client.readContract({ address: factory, abi: factoryV3Getters, functionName });
  v3 = { factory, bondingCurve: await read("bonding"), vestingVault: await read("vault"), startBlock: BigInt(env.V3_BLOCK!) };
} else log("V3 not deployed yet (V3_FACTORY unset): indexing V2 only");
const indexer = new Indexer(db, viemSource(client), { confirmations: BigInt(env.CONFIRMATIONS ?? 2), log, tokenLocker, v3 });

if (process.argv[2] === "sync") {
  log(`synced to block ${await indexer.sync()}`);
} else {
  await indexer.sync();
  const port = Number(env.PORT ?? 8787);
  const host = env.HOST ?? "127.0.0.1";
  serve(db, port, host);
  log(`API on http://${host}:${port}`);
  const stop = new AbortController();
  process.on("SIGINT", () => stop.abort());
  process.on("SIGTERM", () => stop.abort());
  await indexer.follow(Number(env.POLL_MS ?? 4000), stop.signal);
  process.exit(0);
}
