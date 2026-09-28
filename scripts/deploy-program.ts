import { readFile, stat } from "node:fs/promises";
import {
  address,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  fetchEncodedAccount,
  getAddressDecoder,
} from "@solana/kit";

type Run = (
  command: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

const DEFAULT_RUN: Run = async (command, args) => {
  const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
};

export type DeployVerification = {
  authority: string;
  dataLength: number;
  bufferClosed: boolean;
};

export type DeployOptions = {
  url: string;
  keypairPath: string;
  programPath: string;
  programId: string;
  feePayerPath?: string;
  computeUnitPriceMicroLamports?: number;
  run?: Run;
  verify?: (
    url: string,
    programId: string,
    expectedDataLength: number,
  ) => Promise<DeployVerification>;
  commitment?: "confirmed" | "finalized";
};

export class DeployError extends Error {
  readonly code = "deploy_failed";

  constructor(step: string, detail: string) {
    super(`deployment failed at ${step}: ${detail}`);
    this.name = "DeployError";
  }
}

export async function readProgramKeypair(path: string): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new DeployError("keypair", `${path} could not be read as JSON`);
  }
  if (!Array.isArray(parsed) || parsed.length !== 64) {
    throw new DeployError("keypair", `${path} is not a 64 byte solana keypair`);
  }
  const bytes = Uint8Array.from(parsed as number[]);
  const signer = await createKeyPairSignerFromBytes(bytes).catch(() => null);
  if (!signer) {
    throw new DeployError("keypair", `${path} is not a valid solana keypair`);
  }
  const address = String(signer.address);
  const stored = String(getAddressDecoder().decode(bytes.slice(32, 64)));
  if (address !== stored) {
    throw new DeployError("keypair", `${path} does not match its stored public key`);
  }
  return address;
}

export type DeployRent = {
  programDataLamports: number;
  bufferLamports: number;
  peakLamports: number;
};

const RENT_EXEMPTION_LAMPORTS_PER_BYTE = 3480 * 2;
const ACCOUNT_OVERHEAD_BYTES = 128;
const PROGRAM_DATA_OVERHEAD_BYTES = 45;
const BUFFER_LENGTH_PREFIX_BYTES = 4;

/**
 * A deploy holds the upload buffer and the program data account rent at the
 * same time, so the peak requirement is roughly double the program size.
 * Underestimating this is what makes a funded deploy fail halfway through.
 */
export async function estimateDeployRent(programPath: string): Promise<DeployRent> {
  const bytes = await readFile(programPath);
  const rent = (dataBytes: number) =>
    (ACCOUNT_OVERHEAD_BYTES + dataBytes) * RENT_EXEMPTION_LAMPORTS_PER_BYTE;
  const programDataLamports = rent(bytes.byteLength + PROGRAM_DATA_OVERHEAD_BYTES);
  const bufferLamports = rent(bytes.byteLength + BUFFER_LENGTH_PREFIX_BYTES);
  return {
    programDataLamports,
    bufferLamports,
    peakLamports: programDataLamports + bufferLamports,
  };
}

const CLUSTER_URLS: Record<string, string> = {
  devnet: "https://api.devnet.solana.com",
  testnet: "https://api.testnet.solana.com",
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
  localhost: "http://127.0.0.1:8899",
};

/** The solana CLI accepts cluster monikers, but an RPC client needs a URL. */
export function resolveClusterUrl(url: string): string {
  if (url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }
  const resolved = CLUSTER_URLS[url];
  if (resolved === undefined) {
    throw new DeployError("url", `unknown cluster ${url}`);
  }
  return resolved;
}

export async function deployProgram(options: DeployOptions): Promise<{
  programId: string;
  signature: string;
  authority: string;
  dataLength: number;
  bufferClosed: boolean;
}> {
  const run = options.run ?? DEFAULT_RUN;
  const verify = options.verify ?? verifyDeployedProgram;
  const keypairAddress = await readProgramKeypair(options.keypairPath);
  if (keypairAddress !== options.programId) {
    throw new DeployError(
      "identity",
      `the keypair controls ${keypairAddress} but the program id is ${options.programId}`,
    );
  }

  const feePayer = options.feePayerPath
    ? await readProgramKeypair(options.feePayerPath)
    : options.programId;
  const balance = await run("solana", ["--url", options.url, "balance", feePayer]);
  if (balance.code !== 0) {
    throw new DeployError("balance", balance.stderr.trim() || "could not read the balance");
  }
  const available = Number.parseFloat(balance.stdout.trim().split(" ")[0] ?? "0");
  const rent = await estimateDeployRent(options.programPath);
  if (!Number.isFinite(available) || available <= 0) {
    throw new DeployError("balance", "the deploy account holds no sol");
  }
  if (available < rent.peakLamports / 1e9) {
    throw new DeployError(
      "balance",
      `the deploy account holds ${available} SOL but a deploy peaks at ${(rent.peakLamports / 1e9).toFixed(3)} SOL of rent (${(rent.bufferLamports / 1e9).toFixed(3)} for the upload buffer plus ${(rent.programDataLamports / 1e9).toFixed(3)} for the program data account)`,
    );
  }

  const occupied = await run("solana", ["account", options.programId, "--url", options.url]);
  if (occupied.code === 0) {
    const executable = /^Executable:\s*true/m.test(occupied.stdout);
    if (!executable) {
      const owner = occupied.stdout.match(/Owner: (\S+)/)?.[1] ?? "unknown";
      throw new DeployError(
        "program account",
        `${options.programId} already holds a non program account owned by ${owner}. A program address that has ever held lamports can never be drained below the rent floor, so the upgradeable loader will refuse it. Move the balance to a fee wallet and deploy with --fee-payer.`,
      );
    }
  }

  const expectedDataLength = (await stat(options.programPath)).size;

  // Do NOT pass --use-rpc here. That flag sends every program write transaction
  // to the configured RPC endpoint instead of straight to validator TPUs. A
  // 546 KB artifact is ~500 write transactions, and pushing them through the
  // rate limited public devnet RPC exhausts the client's confirmation retry
  // budget and reports "Data writes to account failed: Max retries exceeded".
  // That error is client side, from send_and_confirm_transactions_in_parallel,
  // not an on chain size limit: a padded 547,440 byte no-op deploys fine on the
  // default TPU/QUIC path at the same size that fails with --use-rpc.
  const priority =
    options.computeUnitPriceMicroLamports === undefined
      ? []
      : ["--with-compute-unit-price", String(options.computeUnitPriceMicroLamports)];
  const upload = await run("solana", [
    "program",
    "deploy",
    "--url",
    options.url,
    ...priority,
    "--keypair",
    options.keypairPath,
    ...(options.feePayerPath ? ["--fee-payer", options.feePayerPath] : []),
    options.programPath,
  ]);
  if (upload.code !== 0) {
    throw new DeployError("upload", upload.stderr.trim() || upload.stdout.trim());
  }
  const signature = upload.stdout.trim().split("\n").pop() ?? "";

  const live = await verify(options.url, options.programId, expectedDataLength, {
    run,
    keypairPath: options.keypairPath,
  });
  void expectedDataLength;
  return {
    programId: options.programId,
    signature,
    authority: live.authority,
    dataLength: live.dataLength,
    bufferClosed: live.bufferClosed,
  };
}

export async function verifyDeployedProgram(
  url: string,
  programId: string,
  expectedDataLength: number,
  options: { run?: typeof DEFAULT_RUN; keypairPath?: string } = {},
): Promise<DeployVerification> {
  const endpoint = resolveClusterUrl(url);
  const rpc = createSolanaRpc(endpoint as `http://${string}`);
  const account = await fetchEncodedAccount(rpc, address(programId), { commitment: "confirmed" });
  if (!account.exists) {
    throw new DeployError("verify", `${programId} does not exist on ${endpoint} yet`);
  }
  if (!account.executable) {
    throw new DeployError(
      "verify",
      `${programId} exists but is not executable (owner ${String(account.programAddress)}), so it cannot be the deployed program`,
    );
  }
  if (account.data.byteLength < 36) {
    throw new DeployError(
      "verify",
      "the program account is too small to hold a program data address",
    );
  }
  const dataAddress = getAddressDecoder().decode(account.data.slice(4, 36));
  const dataAccount = await fetchEncodedAccount(rpc, dataAddress, { commitment: "confirmed" });
  if (!dataAccount.exists) {
    throw new DeployError("verify", `the program data account ${dataAddress} is not visible yet`);
  }
  if (dataAccount.data.byteLength < expectedDataLength) {
    throw new DeployError(
      "verify",
      `the program data account holds ${dataAccount.data.byteLength} bytes, less than the ${expectedDataLength} byte artifact`,
    );
  }
  // The upgrade authority lives in the loader's ProgramData header. Its exact
  // offset is not something to infer from a hex dump: an earlier version read
  // bytes 12..44, which is inside the ELF, and cheerfully reported a random
  // pubkey as the authority. Ask the CLI, which owns this format, and fall back
  // to "unknown" rather than inventing a value.
  let authority = "unknown";
  if (options.keypairPath !== undefined) {
    try {
      const configPath = `${Bun.env.TMPDIR ?? "/tmp"}/crashooor-verify-${process.pid}.yml`;
      await Bun.write(
        configPath,
        `json_rpc_url: "${endpoint}"\nwebsocket_url: ""\nkeypair_path: ${options.keypairPath}\ncommitment: confirmed\n`,
      );
      const shown = options.run ?? DEFAULT_RUN;
      const result = await shown("solana", [
        "program",
        "show",
        programId,
        "-C",
        configPath,
        "--url",
        endpoint,
      ]);
      authority = result.stdout.match(/^Authority:\s*(\S+)/m)?.[1] ?? "unknown";
    } catch {
      authority = "unknown";
    }
  }
  const balance = await rpc.getBalance(address(programId)).send();
  return {
    authority,
    dataLength: dataAccount.data.byteLength,
    bufferClosed: Number(balance.value) === 0,
  };
}

if (import.meta.main) {
  const url = Bun.env.DEPLOY_URL ?? "devnet";
  const keypairPath = Bun.env.DEPLOY_KEYPAIR ?? "target/deploy/crash_bankroll-keypair.json";
  const feePayerPath = Bun.env.DEPLOY_FEE_PAYER;
  const programPath = Bun.env.DEPLOY_PROGRAM ?? "target/deploy/crash_bankroll.so";
  const programId =
    Bun.env.PROGRAM_ID ??
    (await readFile("packages/protocol/src/constants.ts", "utf8")).match(
      /export const PROGRAM_ID = "([1-9A-HJ-NP-Za-km-z]{32,44})"/,
    )?.[1];
  if (!programId) {
    throw new DeployError("identity", "PROGRAM_ID could not be resolved");
  }
  const rent = await estimateDeployRent(programPath);
  console.log(
    `deploy:program ${programId} on ${url} peaks at ${(rent.peakLamports / 1e9).toFixed(3)} SOL of rent (${(rent.bufferLamports / 1e9).toFixed(3)} buffer + ${(rent.programDataLamports / 1e9).toFixed(3)} program data)`,
  );
  const computeUnitPriceMicroLamports = Bun.env.DEPLOY_COMPUTE_UNIT_PRICE
    ? Number(Bun.env.DEPLOY_COMPUTE_UNIT_PRICE)
    : undefined;
  if (computeUnitPriceMicroLamports !== undefined) {
    console.log(
      `deploy:program priority ${computeUnitPriceMicroLamports} micro lamports per compute unit`,
    );
  }
  const result = await deployProgram({
    url,
    keypairPath,
    programPath,
    programId,
    feePayerPath,
    computeUnitPriceMicroLamports,
  });
  console.log(`deploy:program uploaded ${result.programId} signature ${result.signature}`);
  console.log(
    `deploy:program verified ${result.dataLength} bytes of live program data, upgrade authority ${result.authority}`,
  );
  if (feePayerPath) {
    const rpc = createSolanaRpc(url as `http://${string}`);
    const feePayerAddress = await readProgramKeypair(feePayerPath);
    const remaining = await rpc.getBalance(address(feePayerAddress)).send();
    console.log(
      `deploy:program fee wallet now holds ${(Number(remaining.value) / 1e9).toFixed(4)} SOL`,
    );
  }
}
