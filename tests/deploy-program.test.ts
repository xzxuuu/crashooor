import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeployError,
  deployProgram,
  estimateDeployRent,
  readDeployedProgramLength,
  readProgramKeypair,
  verifyDeployedProgram,
} from "../scripts/deploy-program";

const PROGRAM_ID = "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd";

async function keypairFile(): Promise<{ path: string; address: string }> {
  const directory = await mkdtemp(join(tmpdir(), "deploy-keypair-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const bytes = [...pkcs8.subarray(pkcs8.length - 32), ...spki.subarray(spki.length - 32)];
  const path = join(directory, "program.json");
  await writeFile(path, JSON.stringify(Array.from(bytes)));
  const { getAddressDecoder } = await import("@solana/kit");
  const address = String(getAddressDecoder().decode(Uint8Array.from(bytes).slice(32, 64)));
  return { path, address };
}

describe("program deployment", () => {
  test("reads the address a keypair controls", async () => {
    const { path, address } = await keypairFile();
    expect(await readProgramKeypair(path)).toBe(address);
  });

  test("rejects a file that is not a solana keypair", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deploy-keypair-"));
    const path = join(directory, "broken.json");
    await writeFile(path, JSON.stringify([1, 2, 3]));
    await expect(readProgramKeypair(path)).rejects.toBeInstanceOf(DeployError);
  });

  test("peaks at the buffer plus program data rent", async () => {
    const size = (await readFile("target/deploy/crash_bankroll.so")).byteLength;
    const rent = await estimateDeployRent("target/deploy/crash_bankroll.so");
    // Pinned to what the cluster charges, not to the constant: devnet's
    // getMinimumBalanceForRentExemption is 650240 at n = 0 and 2774558840 at
    // n = 546045, which is 650240 + n * 5080.
    const rentFor = (dataBytes: number) => 650_240 + dataBytes * 5080;
    expect(rent.programDataLamports).toBe(rentFor(size + 45));
    expect(rent.bufferLamports).toBe(rentFor(size + 4));
    // A 546,004 byte buffer is what a shrinking upgrade of the live program needs,
    // and the cluster charges 2.7744 SOL for it, not the 3.8011 an earlier
    // constant implied.
    expect(rentFor(546_004)).toBe(2_774_350_560);
  });

  test("separates upgrade peak rent from a fresh deploy", async () => {
    // An upgrade does not reallocate the program data account, so its peak is
    // the upload buffer alone. The buffer is sized by --max-len, which defaults
    // to the originally deployed length, so a shrinking upgrade still needs a
    // buffer for the old, larger size.
    const artifact = "target/deploy/crash_bankroll.so";
    const size = (await readFile(artifact)).byteLength;
    const fresh = await estimateDeployRent(artifact);
    const upgrade = await estimateDeployRent(artifact, {
      isUpgrade: true,
      deployedLength: 546_000,
    });

    expect(fresh.newProgramDataLamports).toBeGreaterThan(0);
    expect(fresh.peakLamports).toBe(fresh.newProgramDataLamports + fresh.newBufferLamports);

    expect(upgrade.newProgramDataLamports).toBe(0);
    expect(upgrade.peakLamports).toBe(upgrade.bufferLamports);
    // The upgrade buffer is sized for the deployed 546,000, not the new artifact.
    expect(upgrade.bufferLamports).toBeGreaterThan(fresh.bufferLamports);
    expect(upgrade.peakLamports).toBeLessThan(fresh.peakLamports);
    // The account still ends up needing exemption for the new code size, and the
    // cluster charges 650240 + n * 5080 for that.
    expect(upgrade.programDataExemptLamports).toBe(650_240 + (size + 45) * 5080);
  });

  test("sizes the upgrade buffer to the deployed program, not the artifact", async () => {
    // The rent estimate prices a buffer of the deployed length. If the upload is
    // sized any other way, the preflight and the transaction disagree, so the
    // flag is passed explicitly instead of relying on the CLI's default.
    const { path, address } = await keypairFile();
    let deployArgs: string[] = [];
    await deployProgram({
      url: "devnet",
      keypairPath: path,
      programPath: "target/deploy/crash_bankroll.so",
      programId: address,
      isUpgrade: true,
      deployedLength: 546_000,
      run: async (_command, args) => {
        if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
        if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
        if (args.includes("deploy")) {
          deployArgs = args;
          return { code: 0, stdout: "Program loaded\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      verify: async () => ({ programId: address, dataLength: 546_000, upgradeAuthority: address }),
    });
    expect(deployArgs).toContain("--max-len");
    expect(deployArgs[deployArgs.indexOf("--max-len") + 1]).toBe("546000");
  });

  test("does not pass --max-len on a fresh deploy", async () => {
    const { path, address } = await keypairFile();
    let deployArgs: string[] = [];
    await deployProgram({
      url: "devnet",
      keypairPath: path,
      programPath: "target/deploy/crash_bankroll.so",
      programId: address,
      run: async (_command, args) => {
        if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
        if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
        if (args.includes("deploy")) {
          deployArgs = args;
          return { code: 0, stdout: "Program loaded\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      verify: async () => ({ programId: address, dataLength: 458_088, upgradeAuthority: address }),
    });
    // A fresh deploy has no old program to fit inside, so constraining the buffer
    // to a stale deployed length would be wrong.
    expect(deployArgs).not.toContain("--max-len");
  });

  test("accepts a shrinking upgrade by comparing bytes, not account length", async () => {
    // The real upgrade to the 458,088 byte artifact: the ProgramData account stays
    // 546,045 bytes because it never shrinks, so a length check reports a
    // successful deploy as a mismatch. The loader writes the new ELF over the
    // start of the code region, so comparing the artifact's leading bytes is what
    // identifies the running program.
    const originalFetch = globalThis.fetch;
    const artifact = new Uint8Array(4096);
    artifact.set([0x7f, 0x45, 0x4c, 0x46]); // a plausible ELF magic
    // Mirror the account layout: 45 byte header, then the code region.
    const accountBytes = new Uint8Array(45 + 546_000);
    accountBytes.set(artifact, 45);
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      const size = call === 1 ? 36 : accountBytes.byteLength;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: {
              executable: true,
              data: [
                call === 1
                  ? Buffer.alloc(size).toString("base64")
                  : Buffer.from(accountBytes).toString("base64"),
                "base64",
              ],
            },
          },
        }),
      );
    }) as unknown as typeof globalThis.fetch;
    try {
      const verified = await verifyDeployedProgram(
        "https://api.devnet.solana.com",
        PROGRAM_ID,
        artifact.byteLength,
        { artifact },
      );
      // The account is far larger than the artifact, which used to be the failure.
      expect(verified.dataLength).toBe(546_045);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects a deploy where the live code is not the uploaded artifact", async () => {
    // A ProgramData account never shrinks, so after a shrinking upgrade it is
    // larger than the new artifact. A "did it fit" check passes in that case even
    // if the loader silently kept the old build, which is what happened locally:
    // the upgrade reported success and Data Length never changed.
    const originalFetch = globalThis.fetch;
    // The ProgramData account still holds the old, larger build, 45 header
    // bytes plus 546,000 of stale code. Serve by call order: the program
    // account first, then the ProgramData account.
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      const size = call === 1 ? 36 : 546_045;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: { executable: true, data: [Buffer.alloc(size).toString("base64"), "base64"] },
          },
        }),
      ) as unknown as typeof globalThis.fetch;
    }) as unknown as typeof globalThis.fetch;
    try {
      await expect(
        verifyDeployedProgram("https://api.devnet.solana.com", PROGRAM_ID, 458_088),
      ).rejects.toThrow("the live code is 546000 bytes but the artifact is 458088");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a failed upload tells the operator how to reclaim the buffer", async () => {
    // A failed upload leaves rent locked in a buffer. Earlier in this project four
    // such buffers were abandoned, and finding the reclaim command came later.
    const buffer = "7RHzzL2Af7d8BHkZCGuDeQwHVd2UBGcjo3Ngc8xNrHG4";
    const await1 = deployProgram({
      url: "https://api.devnet.solana.com",
      keypairPath: "target/deploy/crash_bankroll-keypair.json",
      programPath: "target/deploy/crash_bankroll.so",
      programId: "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd",
      run: async (_cmd, args) => {
        if (args.includes("balance")) {
          return { code: 0, stdout: "999.000000000 SOL\n", stderr: "" };
        }
        if (args.includes("account")) return { code: 1, stdout: "", stderr: "not found" };
        if (args.includes("deploy")) {
          return {
            code: 1,
            stdout: "",
            stderr: `Error: Data writes to account failed\nsolana program close ${buffer}\n`,
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(await1).rejects.toThrow(buffer);
    await expect(await1).rejects.toThrow("holding rent");
  });

  test("the balance preflight names the path it actually took", async () => {
    const thin = async (_cmd: string, args: string[]) => {
      if (args.includes("balance")) return { code: 0, stdout: "0.100000000 SOL\n", stderr: "" };
      if (args.includes("account")) return { code: 1, stdout: "", stderr: "not found" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const shared = {
      url: "https://api.devnet.solana.com",
      keypairPath: "target/deploy/crash_bankroll-keypair.json",
      programPath: "target/deploy/crash_bankroll.so",
      programId: "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd",
      run: thin,
    };
    // An upgrade must not tell the operator it needs a new program data account.
    await expect(
      deployProgram({ ...shared, isUpgrade: true, deployedLength: 546_000 }),
    ).rejects.toThrow("already exists");
    await expect(deployProgram({ ...shared })).rejects.toThrow("new program data account");
  });

  test("passes the keypair to program show, which needs a signer", async () => {
    // `solana program show` exits with "No default signer found" when no config
    // exists, so on CI or in a container the length lookup would fail and the
    // deploy would fall back to charging for a fresh one.
    let seen: string[] = [];
    await readDeployedProgramLength(
      "devnet",
      "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd",
      "target/deploy/crash_bankroll-keypair.json",
      async (_command, args) => {
        seen = args;
        return {
          code: 0,
          stdout: "Program Id: x\nData Length: 546000 bytes\n",
          stderr: "",
        };
      },
    );
    expect(seen).toContain("--keypair");
    expect(seen[seen.indexOf("--keypair") + 1]).toBe("target/deploy/crash_bankroll-keypair.json");
    expect(seen).toContain("--url");
  });

  test("detects an already deployed program so the upgrade path is used", async () => {
    // The CLI entry point derives isUpgrade from the cluster rather than a flag,
    // because assuming a fresh deploy when the program already exists demands
    // rent the wallet may not have. That is the failure we actually hit.
    const deployed = await readDeployedProgramLength(
      "devnet",
      "addr",
      "target/deploy/crash_bankroll-keypair.json",
      async () => ({
        code: 0,
        stdout: "Program Id: addr\nData Length: 546000 (0x854d0) bytes\n",
        stderr: "",
      }),
    );
    expect(deployed).toBe(546_000);

    const absent = await readDeployedProgramLength(
      "devnet",
      "addr",
      "target/deploy/crash_bankroll-keypair.json",
      async () => ({
        code: 1,
        stdout: "",
        stderr: "Error: AccountNotFound",
      }),
    );
    expect(absent).toBeNull();
  });

  test("a fresh deploy is unaffected by the upgrade options", async () => {
    const artifact = "target/deploy/crash_bankroll.so";
    const plain = await estimateDeployRent(artifact);
    const explicit = await estimateDeployRent(artifact, { isUpgrade: false });
    expect(explicit.peakLamports).toBe(plain.peakLamports);
  });

  test("refuses to deploy with a keypair for another program", async () => {
    const { path } = await keypairFile();
    await expect(
      deployProgram({
        url: "devnet",
        keypairPath: path,
        programPath: "target/deploy/crash_bankroll.so",
        programId: "11111111111111111111111111111111",
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).rejects.toBeInstanceOf(DeployError);
  });

  test("refuses to deploy from an unfunded account", async () => {
    const { path, address } = await keypairFile();
    await expect(
      deployProgram({
        url: "devnet",
        keypairPath: path,
        programPath: "target/deploy/crash_bankroll.so",
        programId: address,
        run: async () => ({ code: 0, stdout: "0 SOL\n", stderr: "" }),
      }),
    ).rejects.toThrow(/holds no sol/);
  });

  test("refuses to deploy below the rent the program needs", async () => {
    const { path, address } = await keypairFile();
    await expect(
      deployProgram({
        url: "devnet",
        keypairPath: path,
        programPath: "target/deploy/crash_bankroll.so",
        programId: address,
        run: async () => ({ code: 0, stdout: "1 SOL\n", stderr: "" }),
      }),
    ).rejects.toThrow(/peaks at .* SOL of rent \(.* upload buffer plus .* program data account\)/);
  });

  test("uploads and verifies when the account can pay the rent", async () => {
    const { path, address } = await keypairFile();
    const calls: string[][] = [];
    const verified: [string, number][] = [];
    const result = await deployProgram({
      url: "devnet",
      keypairPath: path,
      programPath: "target/deploy/crash_bankroll.so",
      programId: address,
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
        if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
        if (args.includes("deploy")) {
          return { code: 0, stdout: "Program 1111 loaded\nsig: 5x\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      verify: async (_url, programId, expectedDataLength) => {
        verified.push([programId, expectedDataLength]);
        return { authority: address, dataLength: expectedDataLength, bufferClosed: true };
      },
    });
    expect(result.programId).toBe(address);
    expect(result.signature).toBe("sig: 5x");
    // The artifact size changes whenever the program changes, so read it rather
    // than pinning a number that only ever breaks.
    const artifactSize = (await readFile("target/deploy/crash_bankroll.so")).byteLength;
    expect(result.dataLength).toBe(artifactSize);
    expect(result.authority).toBe(address);
    expect(result.bufferClosed).toBe(true);
    const deployCall = calls.find((call) => call.includes("deploy"));
    expect(deployCall).toBeDefined();
    // Regression guard. --use-rpc routes every program write transaction through
    // the rate limited public RPC, which exhausts the client retry budget on a
    // 546 KB artifact and reports "Max retries exceeded".
    expect(deployCall).not.toContain("--use-rpc");
    expect(verified).toEqual([
      [address, (await readFile("target/deploy/crash_bankroll.so")).byteLength],
    ]);
  });

  test("fails when the live program is a different build", async () => {
    const { path, address } = await keypairFile();
    await expect(
      deployProgram({
        url: "devnet",
        keypairPath: path,
        programPath: "target/deploy/crash_bankroll.so",
        programId: address,
        run: async (_command, args) => {
          if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
          if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
          return { code: 0, stdout: "Program 1111 loaded\nsig: 5x\n", stderr: "" };
        },
        verify: async () => {
          throw new DeployError(
            "verify",
            "the deployed program holds 672312 bytes of code but the artifact is 546000 bytes; the cluster is running a different build",
          );
        },
      }),
    ).rejects.toThrow(/running a different build/);
  });

  test("refuses a program address that already holds a non program account", async () => {
    const { path, address } = await keypairFile();
    await expect(
      deployProgram({
        url: "devnet",
        keypairPath: path,
        programPath: "target/deploy/crash_bankroll.so",
        programId: address,
        run: async (_command, args) => {
          if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
          if (args[0] === "account") {
            return { code: 0, stdout: "Owner: 11111111111111111111111111111111\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/never be drained below the rent floor/);
  });

  test("passes the fee payer through to the upload", async () => {
    const { path, address } = await keypairFile();
    const fee = await keypairFile();
    const calls: string[][] = [];
    await deployProgram({
      url: "devnet",
      keypairPath: path,
      programPath: "target/deploy/crash_bankroll.so",
      programId: address,
      feePayerPath: fee.path,
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
        if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
        if (args.includes("deploy")) return { code: 0, stdout: "sig: 7g\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      verify: async (_url, _programId, expectedDataLength) => ({
        authority: address,
        dataLength: expectedDataLength,
        bufferClosed: true,
      }),
    });
    const upload = calls.find((call) => call.includes("deploy"));
    expect(upload).toContain("--fee-payer");
    expect(upload).toContain(fee.path);
    const balance = calls.find((call) => call.includes("balance"));
    expect(balance).toContain(fee.address);
  });

  test("passes a priority fee through to the upload when configured", async () => {
    const { path, address } = await keypairFile();
    const calls: string[][] = [];
    await deployProgram({
      url: "devnet",
      keypairPath: path,
      programPath: "target/deploy/crash_bankroll.so",
      programId: address,
      computeUnitPriceMicroLamports: 5_000,
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
        if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
        return { code: 0, stdout: "sig: 9k\n", stderr: "" };
      },
      verify: async (_url, _programId, expectedDataLength) => ({
        authority: address,
        dataLength: expectedDataLength,
        bufferClosed: true,
      }),
    });
    const upload = calls.find((call) => call.includes("deploy"));
    expect(upload).toContain("--with-compute-unit-price");
    expect(upload).toContain("5000");
  });

  test("surfaces an upload failure", async () => {
    const { path, address } = await keypairFile();
    await expect(
      deployProgram({
        url: "devnet",
        keypairPath: path,
        programPath: "target/deploy/crash_bankroll.so",
        programId: address,
        run: async (_command, args) => {
          if (args.includes("balance")) return { code: 0, stdout: "20 SOL\n", stderr: "" };
          if (args[0] === "account") return { code: 1, stdout: "", stderr: "AccountNotFound" };
          return { code: 1, stdout: "", stderr: "insufficient funds for rent" };
        },
      }),
    ).rejects.toThrow(/insufficient funds for rent/);
  });
});
