import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SolanaRpcPort } from "../src";
import { createRelayerRuntime, RelayerConfigurationError } from "../src/runtime";

function stubRpc(): SolanaRpcPort {
  return {
    getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
    getBlockHeight: async () => 5n,
    getSlot: async () => 5n,
    getSignatureStatuses: async () => [],
    sendTransaction: async () => "sig",
    getTransaction: async () => null,
    getRecentPrioritizationFees: async () => [],
    getSignaturesForAddress: async () => [],
    getAccountInfo: async () => null,
  } as unknown as SolanaRpcPort;
}

function solanaKeypairBytes(): number[] {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return [...pkcs8.subarray(pkcs8.length - 32), ...spki.subarray(spki.length - 32)];
}

async function keypairFile(): Promise<{ path: string; address: string | null }> {
  const directory = await mkdtemp(join(tmpdir(), "relayer-keypair-"));
  const path = join(directory, "authority.json");
  await writeFile(path, JSON.stringify(solanaKeypairBytes()));
  return { path, address: null };
}

describe("relayer runtime configuration", () => {
  test("requires an rpc url", async () => {
    await expect(createRelayerRuntime({})).rejects.toBeInstanceOf(RelayerConfigurationError);
  });

  test("stays without a resolver when no authority keypair is configured", async () => {
    const runtime = await createRelayerRuntime(
      { RELAYER_RPC_URL: "http://127.0.0.1:8899", RELAYER_DB: ":memory:" },
      { rpc: stubRpc() },
    );
    expect(runtime.authorityAddress).toBeNull();
    expect(runtime.relayer.hasInstructionResolver).toBe(false);
    runtime.close();
  });

  test("enables the chain resolver from a keypair file", async () => {
    const { path } = await keypairFile();
    const runtime = await createRelayerRuntime(
      {
        RELAYER_RPC_URL: "http://127.0.0.1:8899",
        RELAYER_DB: ":memory:",
        RELAYER_AUTHORITY_KEYPAIR: path,
        RELAYER_PRIORITY_FEE_MICROLAMPORTS: "1000",
        RELAYER_PRIORITY_FEE_CAP_MICROLAMPORTS: "5000",
      },
      { rpc: stubRpc() },
    );
    expect(runtime.authorityAddress).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(runtime.relayer.hasInstructionResolver).toBe(true);
    runtime.close();
  });

  test("rejects an unreadable or malformed keypair", async () => {
    const directory = await mkdtemp(join(tmpdir(), "relayer-keypair-"));
    const broken = join(directory, "broken.json");
    await writeFile(broken, JSON.stringify([1, 2, 3]));
    const swapped = join(directory, "swapped.json");
    const halves = solanaKeypairBytes();
    await writeFile(swapped, JSON.stringify([...halves.slice(32), ...halves.slice(0, 32)]));
    await expect(
      createRelayerRuntime(
        {
          RELAYER_RPC_URL: "http://127.0.0.1:8899",
          RELAYER_DB: ":memory:",
          RELAYER_AUTHORITY_KEYPAIR: broken,
        },
        { rpc: stubRpc() },
      ),
    ).rejects.toBeInstanceOf(RelayerConfigurationError);
    await expect(
      createRelayerRuntime(
        {
          RELAYER_RPC_URL: "http://127.0.0.1:8899",
          RELAYER_DB: ":memory:",
          RELAYER_AUTHORITY_KEYPAIR: swapped,
        },
        { rpc: stubRpc() },
      ),
    ).rejects.toBeInstanceOf(RelayerConfigurationError);
    await expect(
      createRelayerRuntime(
        {
          RELAYER_RPC_URL: "http://127.0.0.1:8899",
          RELAYER_DB: ":memory:",
          RELAYER_AUTHORITY_KEYPAIR: join(directory, "missing.json"),
        },
        { rpc: stubRpc() },
      ),
    ).rejects.toBeInstanceOf(RelayerConfigurationError);
  });

  test("rejects a fee configuration above the cap", async () => {
    const { path } = await keypairFile();
    await expect(
      createRelayerRuntime(
        {
          RELAYER_RPC_URL: "http://127.0.0.1:8899",
          RELAYER_DB: ":memory:",
          RELAYER_AUTHORITY_KEYPAIR: path,
          RELAYER_PRIORITY_FEE_MICROLAMPORTS: "9000",
          RELAYER_PRIORITY_FEE_CAP_MICROLAMPORTS: "1000",
        },
        { rpc: stubRpc() },
      ),
    ).rejects.toBeInstanceOf(RelayerConfigurationError);
  });

  test("rejects a malformed priority fee", async () => {
    await expect(
      createRelayerRuntime(
        {
          RELAYER_RPC_URL: "http://127.0.0.1:8899",
          RELAYER_DB: ":memory:",
          RELAYER_PRIORITY_FEE_MICROLAMPORTS: "1.5",
        },
        { rpc: stubRpc() },
      ),
    ).rejects.toBeInstanceOf(RelayerConfigurationError);
  });
});
