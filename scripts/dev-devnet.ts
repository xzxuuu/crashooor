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
/** Rent for one GameRound account, which is what a round costs the relayer to open. */
const ROUND_ACCOUNT_RENT_LAMPORTS = 6_121_400;
/** How often the authority balance is re-checked while the stack runs. */
const AUTHORITY_CHECK_INTERVAL_MS = 120_000;

/**
 * How to fund the address, without promising a command that works.
 *
 * `solana airdrop` against the public devnet endpoint is rate limited and usually answers
 * "airdrop request failed", so printing it here would be an instruction that cannot be
 * followed, which is worse than no instruction at all. The address and the faucet options
 * are given instead.
 */
const topUpGuidance = (address: string): string[] => [
  `  Authority address: ${address}`,
  "  Fund it from a devnet faucet. The public endpoint's solana airdrop is rate limited, so",
  "  that command usually fails; a faucet web UI or a provider faucet is the usual route.",
];
const burnerPath = env("DEVNET_BROWSER_KEYPAIR", "runtime/browser-burner-keypair.json");

await ensureSeedBatch(seedDirectory);

/**
 * Children are supervised rather than merely started.
 *
 * A service that dies used to stay dead. The engine crashing left the web app
 * permanently read only with the stream frozen on its last round, and because the
 * launcher waited on every child before exiting, the shell showed a running stack
 * with nothing wrong on it. For a command whose entire purpose is to be the one
 * thing a new user has to run, a crash that quietly disables half of it is worse
 * than the crash.
 */
type Service = {
  label: string;
  cmd: string[];
  extra: Env;
  child: Bun.Subprocess | null;
  restarts: number;
  startedAtMs: number;
};

const services: Service[] = [];
let shuttingDown = false;

/** A service that stays up this long is treated as healthy, so its counter resets. */
const HEALTHY_UPTIME_MS = 30_000;
/** Past this many consecutive quick failures, stop restarting and say so. */
const MAX_RESTARTS = 5;

/**
 * Bun reports only an exit code, and a signal shows up as 128 plus the signal number,
 * so a kill is described the way the shell would describe it rather than as a mystery
 * nonzero code.
 */
function describeExit(code: number): string {
  if (code > 128 && code < 192) return `on signal ${code - 128}`;
  return `with code ${code}`;
}

function startService(label: string, cmd: string[], extra: Env): void {
  const service: Service = { label, cmd, extra, child: null, restarts: 0, startedAtMs: 0 };
  services.push(service);

  const launch = (): void => {
    console.log(`dev:devnet: starting ${label}`);
    const child = Bun.spawn(cmd, {
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, ...extra },
    });
    service.child = child;
    service.startedAtMs = Date.now();
    void child.exited.then((code: number) => {
      if (shuttingDown) return;
      if (service.child === child) service.child = null;
      if (Date.now() - service.startedAtMs > HEALTHY_UPTIME_MS) service.restarts = 0;
      service.restarts += 1;
      if (service.restarts > MAX_RESTARTS) {
        console.log("");
        console.log(
          `dev:devnet: ${label} exited ${describeExit(code)} and has already been restarted ${MAX_RESTARTS} times, so it will be left down.`,
        );
        console.log("  Fix the error above, then restart the stack. A crash on startup is a");
        console.log("  configuration problem, and restarting it again will not change that.");
        return;
      }
      console.log("");
      console.log(
        `dev:devnet: ${label} exited ${describeExit(code)}, restarting in 2s (restart ${service.restarts} of ${MAX_RESTARTS}).`,
      );
      setTimeout(() => {
        if (shuttingDown) return;
        launch();
      }, 2_000);
    });
  };

  launch();
}

startService("relayer", ["bun", "run", "dev:relayer"], {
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

startService("engine", ["bun", "run", "dev:engine"], {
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
startService("web", ["bun", "run", "--cwd", "apps/web", "dev", "--port", webPort], {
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
/** Last warned round count, so the message only repeats when it changes. */
let lastWarnedRounds: number | null = null;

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
    // Reported as rounds remaining rather than as a balance, because the balance is not
    // the thing anyone acts on. This warning used to print once at startup and then never
    // again, which is exactly how a stack ran for an hour, warned at the beginning, and
    // then sat with no active round and nothing blocked: every round creates an account
    // the relayer pays rent for, so the wallet drains at a rate nobody sees, and the first
    // sign of it is a chain error that says nothing about money.
    const roundsLeft = Math.floor(lamports / ROUND_ACCOUNT_RENT_LAMPORTS);
    if (lamports >= AUTHORITY_FLOOR_LAMPORTS) {
      lastWarnedRounds = null;
      return;
    }
    // Repeat only when the number of rounds left actually changes, so a warning that
    // matters is not buried under the same line every five minutes.
    if (lastWarnedRounds === roundsLeft) return;
    lastWarnedRounds = roundsLeft;
    console.log("");
    if (roundsLeft <= 0) {
      console.log(
        `dev:devnet: the relayer authority cannot fund another round (${(lamports / 1e9).toFixed(9)} SOL held, ${(ROUND_ACCOUNT_RENT_LAMPORTS / 1e9).toFixed(7)} needed).`,
      );
      console.log("  Rounds will NOT open until it is topped up. Existing rounds still settle.");
    } else {
      console.log(
        `dev:devnet: the relayer authority holds ${(lamports / 1e9).toFixed(6)} SOL, enough for about ${roundsLeft} more round${roundsLeft === 1 ? "" : "s"}.`,
      );
      console.log("  Top it up before it runs out:");
    }
    for (const line of topUpGuidance(String(publicKey))) console.log(line);
    console.log(`  Keypair: ${authorityPath}`);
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
// Then keep checking. One warning at startup is not a balance anyone can act on.
setInterval(() => void warnIfAuthorityIsBroke(), AUTHORITY_CHECK_INTERVAL_MS);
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
  shuttingDown = true;
  const running = services.map((service) => service.child).filter((child) => child !== null);
  for (const child of running) child.kill();
  await Promise.all(running.map((child) => child.exited));
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Stay up for as long as any service is running. This used to await one exit per
// child, which read as supervision while doing nothing: one child dying left the
// launcher running and the rest of the stack up, so the failure looked like a quiet
// service rather than a dead one.
while (true) {
  const running = services
    .map((service) => service.child)
    .filter((child): child is Bun.Subprocess => child !== null);
  if (running.length === 0) {
    console.log("");
    console.log("dev:devnet: every service has exited, so the stack is stopping.");
    process.exit(0);
  }
  await Promise.race(running.map((child) => child.exited));
}
