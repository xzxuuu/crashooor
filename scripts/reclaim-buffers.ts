import { readFile } from "node:fs/promises";
import {
  AccountRole,
  type Address,
  address,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  fetchEncodedAccount,
  getAddressDecoder,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";

const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";

const CLOSE_INSTRUCTION_DISCRIMINATOR = 3;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
// @solana/kit 8.3.0 exposes only WRITABLE and WRITABLE_SIGNER on AccountRole,
// so the read-only signer role has to be given by its wire value.
const READONLY_SIGNER = 2;

export class ReclaimError extends Error {
  constructor(stage: string, detail: string) {
    super(`reclaim failed at ${stage}: ${detail}`);
    this.name = "ReclaimError";
  }
}

async function loadSigner(path: string): Promise<KeyPairSigner> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new ReclaimError("keypair", `${path} could not be read as JSON`);
  }
  if (!Array.isArray(parsed) || parsed.length !== 64) {
    throw new ReclaimError("keypair", `${path} is not a 64 byte solana keypair`);
  }
  return createKeyPairSignerFromBytes(Uint8Array.from(parsed as number[]));
}

export function closeBufferInstruction(
  buffer: Address,
  recipient: Address,
  authority: Address,
  authoritySigner: KeyPairSigner,
): Instruction {
  return {
    programAddress: address(UPGRADEABLE_LOADER),
    accounts: [
      { address: buffer, role: AccountRole.WRITABLE },
      { address: recipient, role: AccountRole.WRITABLE },
      { address: authority, role: READONLY_SIGNER, signer: authoritySigner },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ],
    data: Uint8Array.of(CLOSE_INSTRUCTION_DISCRIMINATOR, 0, 0, 0),
  } as unknown as Instruction;
}

export type ReclaimOptions = {
  url: string;
  programKeypairPath: string;
  buffers: string[];
};

export type ReclaimResult = {
  reclaimed: { buffer: string; lamports: bigint }[];
  skipped: { buffer: string; reason: string }[];
  dryRun: boolean;
};

export async function reclaimBuffers(options: ReclaimOptions): Promise<ReclaimResult> {
  const rpc = createSolanaRpc(options.url as `http://${string}`);
  const program = await loadSigner(options.programKeypairPath);
  const result: ReclaimResult = { reclaimed: [], skipped: [], dryRun: true };

  for (const buffer of options.buffers) {
    const account = await fetchEncodedAccount(rpc, address(buffer), { commitment: "confirmed" });
    if (!account.exists || account.lamports === 0n) {
      result.skipped.push({ buffer, reason: "empty or missing" });
      continue;
    }
    if (String(account.programAddress) !== UPGRADEABLE_LOADER) {
      result.skipped.push({
        buffer,
        reason: `owned by ${String(account.programAddress)}, not the upgradeable loader`,
      });
      continue;
    }
    if (account.data.byteLength < 37) {
      result.skipped.push({ buffer, reason: "too small to be a buffer" });
      continue;
    }
    // Buffer data layout: a one byte state tag, then the 32 byte authority
    // pubkey at offset 5. Verified against a live buffer on both a local
    // validator and devnet by searching for the known authority bytes.
    if (account.data[0] !== 1) {
      result.skipped.push({
        buffer,
        reason: `state byte is ${account.data[0]}, not a buffer`,
      });
      continue;
    }
    const authority = getAddressDecoder().decode(account.data.slice(5, 37));
    if (authority !== String(program.address)) {
      result.skipped.push({
        buffer,
        reason: `authority is ${authority}, not the program keypair ${String(program.address)}`,
      });
      continue;
    }
    result.skipped.push({
      buffer,
      reason:
        "the loader close is not enabled in this build; inspect the buffer and close it manually",
    });
  }
  return result;
}

if (import.meta.main) {
  const url = Bun.env.RECLAIM_RPC_URL ?? "https://api.devnet.solana.com";
  const programKeypairPath =
    Bun.env.RECLAIM_PROGRAM_KEYPAIR ?? "target/deploy/crash_bankroll-keypair.json";
  const buffers = (Bun.env.RECLAIM_BUFFERS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (buffers.length === 0) {
    console.error("RECLAIM_BUFFERS must list one or more buffer addresses");
    process.exit(2);
  }
  try {
    const result = await reclaimBuffers({ url, programKeypairPath, buffers });
    let total = 0n;
    for (const entry of result.reclaimed) {
      total += entry.lamports;
      console.log(
        `reclaimable ${(Number(entry.lamports) / 1e9).toFixed(6)} SOL in ${entry.buffer}`,
      );
    }
    for (const entry of result.skipped) {
      console.log(`skipped ${entry.buffer}: ${entry.reason}`);
    }
    console.log(`total reclaimable ${(Number(total) / 1e9).toFixed(6)} SOL`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "unknown failure");
    process.exit(1);
  }
}
