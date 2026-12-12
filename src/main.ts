// mopsy-indexer: sync MOPSY V2 events from Elysium into SQLite and serve them over HTTP.
//   node src/main.ts            sync, then keep following the chain and serve the API
//   node src/main.ts sync       sync once to the safe head and exit
// Environment: ELYSIUM_RPC_URL (default: the public RPC), MOPSY_DB (default ./mopsy.db), PORT (default 8787),
// HOST (default 127.0.0.1), CONFIRMATIONS (default 2), POLL_MS (default 4000).
import { createPublicClient, http } from "viem";
import { serve } from "./api.ts";
import { openDb } from "./db.ts";
import { Indexer, viemSource } from "./indexer.ts";

const env = process.env;
const client = createPublicClient({ transport: http(env.ELYSIUM_RPC_URL ?? "https://rpc.elysium.kinetiq.xyz", { retryCount: 5 }) });
const chainId = await client.getChainId();
if (chainId !== 99901) throw new Error(`expected Elysium (99901), the RPC is on chain ${chainId}`);

const db = openDb(env.MOPSY_DB ?? "mopsy.db");
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const indexer = new Indexer(db, viemSource(client), { confirmations: BigInt(env.CONFIRMATIONS ?? 2), log });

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
