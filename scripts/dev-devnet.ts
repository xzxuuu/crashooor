#!/usr/bin/env bun
/**
 * Starts the whole devnet stack with one command.
 *
 * The pieces were each runnable on their own and none of them runnable together,
 * which meant the browser could not reach a live stream and every signed control
 * stayed disabled. The wiring lived in someone's shell history rather than in the
 * repo, so this puts it in one place: `.env` for configuration, this for order.
 *
 *   bun run dev:devnet
 *
 * It reads `.env` because nothing else does. The services read `process.env`
 * directly, and Bun loads `.env` for scripts but not for the child processes this
 * spawns, so the file is parsed here and passed down explicitly. Values already in
 * the environment win, so a one-off override does not need the file edited.
 *
 * It generates a seed batch if one is missing, because the engine refuses to start
 * without a manifest and asking for that by hand is the least interesting part of
 * getting a devnet running.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKeyPairSignerFromBytes } from "@solana/kit";

const root = join(import.meta.dir, "..");
const DEVNET = "https://api.devnet.solana.com";

type Env = Record<string, string>;

async function readDotEnv(): Promise<Env> {
  const path = join(root, ".env");
  if (!existsSync(path)) return {};
  const out: Env = {};
  for (const raw of (await readFile(path, "utf8")).split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const fileEnv = await readDotEnv();
// A value already in the environment wins, so a single run can be pointed elsewhere
// without editing the file, which matters because the file holds an API key that
// should not need editing every time a provider rotates it.
const env = (key: string, fallback: string): string => Bun.env[key] ?? fileEnv[key] ?? fallback;

/**
 * Writes a seed batch if the engine would not find one.
 *
 * The engine is the strict consumer here: no manifest, no start, and the error is
 * a missing environment variable rather than anything that points at the seeds.
 */
async function ensureSeedBatch(directory: string): Promise<void> {
  if (existsSync(join(root, directory, "manifest.json"))) return;
  console.log(`dev:devnet: no seed batch at ${directory}, generating one`);
  const run = async (args: string[]) => {
    const child = Bun.spawn(["bun", "run", ...args], {
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await child.exited) !== 0) throw new Error(`seed step failed: ${args.join(" ")}`);
  };
  await run([
    "scripts/generate-seeds.ts",
    "--out",
    directory,
    "--count",
    "2",
    "--dev",
    "--random-master-seed",
  ]);
  for (const index of [0, 1]) {
    await run(["scripts/generate-proof.ts", "--index", String(index)]);
  }
  await run(["scripts/generate-manifest.ts"]);
}

const rpcUrl = env("ENGINE_RPC_URL", DEVNET);
const relayerRpc = env("RELAYER_RPC_URL", rpcUrl);
const seedDirectory = env("ENGINE_SEED_DIRECTORY", "seed-data/batch-0");
const authorityPath = env("RELAYER_AUTHORITY_KEYPAIR", "runtime/ops-fee-keypair.json");
/** Roughly a hundred rounds' worth of rent and fees, so the warning lands early. */
const AUTHORITY_FLOOR_LAMPORTS = 200_000_000;
const burnerPath = env("DEVNET_BROWSER_KEYPAIR", "runtime/browser-burner-keypair.json");

await ensureSeedBatch(seedDirectory);

const children: Bun.Subprocess[] = [];
const spawn = (label: string, cmd: string[], extra: Env) => {
  console.log(`dev:devnet: starting ${label}`);
  const child = Bun.spawn(cmd, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, ...extra },
  });
  children.push(child);
  return child;
};

spawn("relayer", ["bun", "run", "dev:relayer"], {
  RELAYER_RPC_URL: relayerRpc,
  RELAYER_AUTHORITY_KEYPAIR: authorityPath,
  RELAYER_INSECURE_DEVELOPMENT: "1",
  RELAYER_PORT: env("RELAYER_PORT", "8788"),
});

// Give the relayer a moment to bind before the engine tries to reach it, or the
// engine's first poll fails and the first thing a new user sees is a connect error.
await Bun.sleep(2_500);

/**
 * The public devnet endpoint rate limits hard enough to break a one second poll,
 * and a throttled read looks exactly like a chain that is not moving: the observer
 * publishes nothing, the stream freezes on its last good round, and no round ever
 * opens. With a provider URL the fast poll is fine, so the slow one is only used
 * when the endpoint is the public one.
 */
const usesPublicEndpoint = new URL(rpcUrl).hostname === "api.devnet.solana.com";
const observerPollMs = env("ENGINE_OBSERVER_POLL_MS", usesPublicEndpoint ? "5000" : "1000");

spawn("engine", ["bun", "run", "dev:engine"], {
  ENGINE_RPC_URL: rpcUrl,
  ENGINE_OBSERVER_POLL_MS: observerPollMs,
  RELAYER_URL: `http://127.0.0.1:${env("RELAYER_PORT", "8788")}`,
  ENGINE_SEED_DIRECTORY: join(root, seedDirectory),
  ENGINE_BETTING_DURATION_SECONDS: env("ENGINE_BETTING_DURATION_SECONDS", "120"),
  // The engine labels every realtime event with a cluster, and the web app refuses
  // any event whose cluster is not the one it is configured for. The engine
  // defaults to localnet, so against a devnet app it labelled everything localnet
  // and every snapshot was rejected on identity, with the app correctly refusing to
  // trust it and staying read only. Setting it here is what lets the two agree.
  ENGINE_CLUSTER: "devnet",
});

await Bun.sleep(2_500);

const webPort = env("WEB_PORT", "3000");
spawn("web", ["bun", "run", "--cwd", "apps/web", "dev", "--port", webPort], {
  DEVNET_BROWSER_KEYPAIR: join(root, burnerPath),
  NEXT_PUBLIC_ENABLE_LOCAL_DEVNET_WALLET: "1",
  NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
  // Deliberately not the server side provider URL. NEXT_PUBLIC_ values are inlined
  // into the browser bundle, so defaulting this to ENGINE_RPC_URL or RELAYER_RPC_URL
  // would publish a keyed provider endpoint to anyone who opens devtools. The browser
  // gets the public devnet endpoint unless a public one is named explicitly.
  NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET: env(
    "NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET",
    "https://api.devnet.solana.com",
  ),
  NEXT_PUBLIC_GAME_WS_URL: `ws://127.0.0.1:${env("ENGINE_PORT", "8787")}`,
});

/**
 * Warn when the relayer's fee payer cannot afford the accounts it has to create.
 *
 * Every round creates a GameRound account, paid for by the relayer authority. When it
 * runs dry, commit_game_round fails with InsufficientFundsForRent, the chain stops
 * advancing, and nothing at a glance says why: the engine is healthy, the stream is
 * live, and the rounds just stop. A few seconds of checking here is cheaper than
 * finding that out later.
 */
async function warnIfAuthorityIsBroke(): Promise<void> {
  try {
    // Derive the address from the keypair rather than encoding the keypair bytes.
    // Base58 over the whole 64 byte file produces a string that is not an address, and
    // getBalance then answers for nothing, which read as a balance of zero and turned a
    // 0.006 SOL wallet into a warning about an empty one.
    const key = (await Bun.file(join(root, authorityPath)).json()) as number[];
    const signer = await createKeyPairSignerFromBytes(Uint8Array.from(key));
    const publicKey = String(signer.address);
    const res = await fetch(relayerRpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getBalance",
        params: [publicKey, { commitment: "confirmed" }],
      }),
    });
    const body = (await res.json()) as { result?: { value?: number } };
    const lamports = body.result?.value ?? 0;
    if (lamports >= AUTHORITY_FLOOR_LAMPORTS) return;
    console.log("");
    console.log(
      `dev:devnet: WARNING the relayer authority holds ${(lamports / 1e9).toFixed(6)} SOL.`,
    );
    console.log("  Each round creates an account the relayer pays rent for, so rounds will stop");
    console.log(
      `  opening with InsufficientFundsForRent once it is spent. Top ${authorityPath} up.`,
    );
  } catch {
    // A preflight that cannot check is not a reason to refuse to start.
  }
}

console.log("");
console.log(`dev:devnet: web        http://localhost:${webPort}`);
console.log(`dev:devnet: engine    ws://127.0.0.1:${env("ENGINE_PORT", "8787")}`);
console.log(`dev:devnet: relayer   http://127.0.0.1:${env("RELAYER_PORT", "8788")}`);
console.log(`dev:devnet: rpc       ${new URL(rpcUrl).host}`);
await warnIfAuthorityIsBroke();
console.log("");
console.log("If the UI says read only, the engine is not reaching a live stream. Check");
console.log("  curl -s http://127.0.0.1:8787/health   (blocked and last reconcile)");
console.log("  curl -s http://127.0.0.1:8787/snapshot | head -c 200");
// Keep this out of the way of the services: a missing file must not look like a
// configured one, and writing a placeholder is worse than saying it is absent.
if (!existsSync(join(root, burnerPath))) {
  console.log("");
  console.log("dev:devnet: no browser burner keypair yet; the app will offer Phantom only");
  await writeFile(join(root, ".env.local-note"), "created by dev:devnet\n").catch(() => undefined);
}

const shutdown = async () => {
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
await Promise.all(children.map((child) => child.exited));
