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
  /**
   * Set when the program is already deployed at programId. The peak rent then
   * excludes a program data account that already exists, and the upload buffer is
   * sized for `deployedLength` because the CLI's --max-len defaults to the
   * originally deployed program rather than the new artifact.
   */
  isUpgrade?: boolean;
  deployedLength?: number;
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
  /**
   * New program data rent actually required by this deploy. Zero for an upgrade,
   * because the account already exists and is not reallocated.
   */
  newProgramDataLamports: number;
  /**
   * Upload buffer rent, which is always new and always required.
   */
  newBufferLamports: number;
  /**
   * Total the fee payer must be able to cover at the moment both are held. For a
   * fresh deploy that is the buffer plus the new program data account; for an
   * upgrade it is the buffer alone, since the data account already exists.
   */
  peakLamports: number;
  /** Total rent exemption the program data account will hold once deployed. */
  programDataExemptLamports: number;
};

/**
 * Rent exemption for `n` data bytes, as reported by devnet/mainnet clusters:
 * `(n + 128) * 5080`, which is `650240` at n = 0.
 *
 * This was previously written as `3480 * 2`, a plausible-looking constant that no
 * cluster actually uses. Asking `getMinimumBalanceForRentExemption` on devnet at
 * n = 0, 128, 1000 and 546045 gives 650240, 1300480, 5730240 and 2774558840,
 * all of which fit `(n + 128) * 5080` exactly and none of which fit the old
 * constant. The old figure overstated a 546,004 byte buffer as 3.801 SOL when the
 * cluster charges 2.774, a 37% over-estimate that would have had an operator
 * over-funding every deploy.
 */
const RENT_EXEMPTION_LAMPORTS_PER_BYTE = 5080;
const RENT_EXEMPTION_OVERHEAD_LAMPORTS = 650_240;
const _ACCOUNT_OVERHEAD_BYTES = 128;
const PROGRAM_DATA_OVERHEAD_BYTES = 45;
const BUFFER_LENGTH_PREFIX_BYTES = 4;

/**
 * Peak rent a deploy needs from the fee payer.
 *
 * A fresh deploy holds the upload buffer and a brand new program data account at
 * the same time, so the peak is roughly double the program size, and
 * underestimating it is what makes a funded deploy fail halfway through.
 *
 * An upgrade differs: the program data account already exists, so it needs no new
 * rent and the peak is the buffer alone. Telling the two apart matters because
 * getting it wrong is not conservative in the safe direction; it either demands
 * ~1 SOL the wallet does not have, or hides rent an upgrade really does need.
 *
 * The buffer is sized by the CLI's `--max-len`, which defaults to the length of
 * the *originally deployed* program rather than the new artifact. A shrinking
 * upgrade therefore still needs a buffer for the old, larger length, which is
 * what `deployedLength` is for.
 */
export async function estimateDeployRent(
  programPath: string,
  options: { isUpgrade?: boolean; deployedLength?: number } = {},
): Promise<DeployRent> {
  const bytes = await readFile(programPath);
  const rent = (dataBytes: number) =>
    RENT_EXEMPTION_OVERHEAD_LAMPORTS + dataBytes * RENT_EXEMPTION_LAMPORTS_PER_BYTE;
  const programDataExemptLamports = rent(bytes.byteLength + PROGRAM_DATA_OVERHEAD_BYTES);
  const bufferBytes = options.deployedLength ?? bytes.byteLength;
  const bufferLamports = rent(bufferBytes + BUFFER_LENGTH_PREFIX_BYTES);
  const newProgramDataLamports = options.isUpgrade === true ? 0 : programDataExemptLamports;
  return {
    programDataLamports: programDataExemptLamports,
    bufferLamports,
    newProgramDataLamports,
    newBufferLamports: bufferLamports,
    peakLamports: newProgramDataLamports + bufferLamports,
    programDataExemptLamports,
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
  const rent = await estimateDeployRent(options.programPath, {
    isUpgrade: options.isUpgrade,
    deployedLength: options.deployedLength,
  });
  if (!Number.isFinite(available) || available <= 0) {
    throw new DeployError("balance", "the deploy account holds no sol");
  }
  if (available < rent.peakLamports / 1e9) {
    const breakdown =
      options.isUpgrade === true
        ? `${(rent.bufferLamports / 1e9).toFixed(3)} for the upload buffer; the program data account already exists and needs no rent`
        : `${(rent.bufferLamports / 1e9).toFixed(3)} for the upload buffer plus ${(rent.programDataExemptLamports / 1e9).toFixed(3)} for the new program data account`;
    throw new DeployError(
      "balance",
      `the deploy account holds ${available} SOL but a deploy peaks at ${(rent.peakLamports / 1e9).toFixed(3)} SOL of rent (${breakdown})`,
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
  // Size the upload buffer explicitly rather than leaning on the CLI's default,
  // which is "the length of the original deployed program". The rent estimate
  // above is computed from `deployedLength`, and if the buffer were sized any
  // other way the preflight would be pricing a different transaction from the one
  // that runs. Passing it also means the two cannot silently disagree if the
  // default ever changes.
  const maxLen =
    options.isUpgrade === true && options.deployedLength !== undefined
      ? ["--max-len", String(options.deployedLength)]
      : [];
  const upload = await run("solana", [
    "program",
    "deploy",
    "--url",
    options.url,
    // Stated outright rather than left to the CLI's own derivation. Left implicit, the
    // CLI rejected a correct deploy with "Program's authority Some(<other id>) does not
    // match authority provided <our id>": it resolved the address to the program that
    // had been deployed from an earlier keypair and compared that account's authority
    // against the keypair it was handed. Passing the id the rest of this run already
    // verified removes the inference, so a re-key deploys without having to work out
    // which of several ids in the tree the CLI preferred.
    "--program-id",
    options.programId,
    ...priority,
    ...maxLen,
    "--keypair",
    options.keypairPath,
    ...(options.feePayerPath ? ["--fee-payer", options.feePayerPath] : []),
    options.programPath,
  ]);
  if (upload.code !== 0) {
    const detail = upload.stderr.trim() || upload.stdout.trim();
    // A failed upload leaves a rent funded buffer behind. It is reclaimable, and
    // the exact command matters: the buffer's authority is the program keypair,
    // not the fee payer, because the loader signs the buffer with the program's
    // key. Getting that wrong makes the CLI refuse with an authority mismatch, and
    // a recipient-only close fails differently again because the program keypair
    // account holds no lamports to pay the transaction fee.
    const abandoned = upload.stderr.match(
      /solana program close ([1-9A-HJ-NP-Za-km-z]{32,44})/,
    )?.[1];
    throw new DeployError(
      "upload",
      abandoned === undefined
        ? detail
        : `${detail}\n\nThe upload buffer ${abandoned} is holding rent. Reclaim it with:\n  solana program close ${abandoned} \\\n    --recipient <FEE_PAYER> \\\n    --authority ${options.keypairPath} \\\n    --keypair ${options.feePayerPath ?? options.keypairPath} \\\n    --url ${options.url}\nThe buffer's authority is the program keypair, not the fee payer. --keypair only pays the transaction fee, so it can be a different account.`,
    );
  }
  const signature = upload.stdout.trim().split("\n").pop() ?? "";

  // The artifact bytes are handed to the verifier so it can compare the live code
  // rather than the account length. A shrinking upgrade leaves the account at the
  // old size, so a length comparison reports a correct deploy as a mismatch.
  const live = await verify(options.url, options.programId, expectedDataLength, {
    run,
    keypairPath: options.keypairPath,
    artifact: new Uint8Array(await readFile(options.programPath)),
  });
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
  options: { run?: typeof DEFAULT_RUN; keypairPath?: string; artifact?: Uint8Array } = {},
): Promise<DeployVerification> {
  const endpoint = resolveClusterUrl(url);
  const expectedArtifact = options.artifact;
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
  // A ProgramData account is a 45 byte header followed by the code: enum u32,
  // last deployed slot u64, an Option tag for the authority, then the ELF. The
  // account is allocated once and never shrinks, so after a shrinking upgrade it
  // is still larger than the new artifact and a "did it fit" check passes even
  // if the loader never replaced the code. Compare the live code length and
  // reject a mismatch in either direction.
  // The account is allocated once and never shrinks, so after a shrinking upgrade
  // its length still reflects the old, larger build and cannot be compared to the
  // artifact. What identifies the code is its bytes: the loader writes the new ELF
  // over the start of the code region and leaves the tail of the old one behind.
  // Comparing the artifact's own length of leading bytes is therefore the check
  // that works for both a growing and a shrinking deploy.
  if (expectedArtifact !== undefined) {
    const liveCode = dataAccount.data.subarray(PROGRAM_DATA_OVERHEAD_BYTES);
    const candidate = liveCode.subarray(0, expectedArtifact.byteLength);
    let mismatch = -1;
    for (let i = 0; i < expectedArtifact.byteLength; i += 1) {
      if (candidate[i] !== expectedArtifact[i]) {
        mismatch = i;
        break;
      }
    }
    if (mismatch !== -1) {
      throw new DeployError(
        "verify",
        `the live code differs from the artifact at byte ${mismatch} of ${expectedArtifact.byteLength}. The account is ${dataAccount.data.byteLength} bytes, which a shrinking upgrade does not shrink, so the old build may still be running.`,
      );
    }
  } else if (dataAccount.data.byteLength - PROGRAM_DATA_OVERHEAD_BYTES !== expectedDataLength) {
    throw new DeployError(
      "verify",
      `the live code is ${dataAccount.data.byteLength - PROGRAM_DATA_OVERHEAD_BYTES} bytes but the artifact is ${expectedDataLength}`,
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

/**
 * The live code length of an already deployed program, or null if nothing is
 * deployed there. `solana program show` is authoritative about the ProgramData
 * layout; the account data is the code plus a 77 byte header.
 */
export async function readDeployedProgramLength(
  url: string,
  programId: string,
  keypairPath: string | undefined,
  run: Run = DEFAULT_RUN,
): Promise<number | null> {
  // The keypair has to be passed explicitly. `solana program show` resolves the
  // program data account through the configured signer, so without one it exits
  // with "No default signer found" on any machine that has no ambient config,
  // which is most CI and container images.
  const shown = await run("solana", [
    ...(keypairPath === undefined ? [] : ["--url", url, "--keypair", keypairPath]),
    "program",
    "show",
    programId,
    ...(keypairPath === undefined ? ["--url", url] : []),
  ]);
  if (shown.code !== 0) return null;
  const length = shown.stdout.match(/^Data Length:\s*(\d+)/m)?.[1];
  return length === undefined ? null : Number.parseInt(length, 10);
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
  // An upgrade reuses the existing program data account, so it needs no new
  // program data rent, and the upload buffer is sized by the CLI's --max-len
  // which defaults to the originally deployed length rather than the new
  // artifact. Detect both from the cluster instead of trusting a flag, since
  // assuming "fresh" when the program already exists demands rent the wallet may
  // not have, which is the failure we actually hit.
  const deployed = await readDeployedProgramLength(url, programId, keypairPath);
  if (deployed === null) {
    // Distinguish "not deployed" from "could not tell". Falling through to a fresh
    // deploy on an unreadable answer silently asks for the higher rent and, worse,
    // would then take the fresh path for a program that already exists. A program
    // that genuinely is not deployed makes the CLI exit non-zero, so check whether
    // the account exists at all before allowing that reading.
    const probe = await DEFAULT_RUN("solana", ["account", programId, "--url", url]);
    if (probe.code === 0) {
      throw new DeployError(
        "verify",
        `${programId} exists on ${url} but its deployed length could not be read, so the upgrade path cannot be chosen safely. Refusing to guess, because treating it as a fresh deploy would ask for rent the upgrade does not need.\n${probe.stdout.trim()}`,
      );
    }
  }
  const isUpgrade = deployed !== null;
  const rent = await estimateDeployRent(programPath, {
    isUpgrade,
    deployedLength: deployed ?? undefined,
  });
  const parts = [`${(rent.bufferLamports / 1e9).toFixed(3)} buffer`];
  parts.push(
    isUpgrade
      ? "0 new program data (existing account)"
      : `${(rent.programDataExemptLamports / 1e9).toFixed(3)} program data`,
  );
  if (isUpgrade) {
    parts.push(`deployed length ${deployed}`);
  }
  console.log(
    `deploy:program ${programId} on ${url} peaks at ${(rent.peakLamports / 1e9).toFixed(3)} SOL of rent (${parts.join(" + ")})`,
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
    isUpgrade,
    deployedLength: deployed ?? undefined,
  });
  console.log(`deploy:program uploaded ${result.programId} signature ${result.signature}`);
  console.log(
    `deploy:program verified ${result.dataLength} bytes of live program data, upgrade authority ${result.authority}`,
  );
  if (feePayerPath) {
    // resolveClusterUrl, not url: the CLI entry point passes the cluster alias
    // through verbatim, and createSolanaRpc needs a real URL. The verification
    // above already resolved it, so this line threw ERR_INVALID_URL only after a
    // deploy that had already landed and been verified.
    const rpc = createSolanaRpc(resolveClusterUrl(url) as `http://${string}`);
    const feePayerAddress = await readProgramKeypair(feePayerPath);
    const remaining = await rpc.getBalance(address(feePayerAddress)).send();
    console.log(
      `deploy:program fee wallet now holds ${(Number(remaining.value) / 1e9).toFixed(4)} SOL`,
    );
  }
}
