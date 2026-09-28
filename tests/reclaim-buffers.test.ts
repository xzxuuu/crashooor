import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { closeBufferInstruction, ReclaimError, reclaimBuffers } from "../scripts/reclaim-buffers";

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const BUFFER = "7RHzzL2Af7d8BHkZCGuDeQwHVd2UBGcjo3Ngc8xNrHG4";
const RECIPIENT = "3ZJc3MjLugwn1wd9EX6mBcp5pmStkndgdr4fR75qnoK5";
const AUTHORITY = "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd";

describe("buffer reclaim", () => {
  test("describes what a close would send to the upgradeable loader", () => {
    const instruction = closeBufferInstruction(
      address(BUFFER),
      address(RECIPIENT),
      address(AUTHORITY),
      {} as never,
    );
    expect(String(instruction.programAddress)).toBe(LOADER);
    expect(Array.from(instruction.data ?? [])).toEqual([3, 0, 0, 0]);
    const accounts = instruction.accounts ?? [];
    expect(accounts.length).toBeGreaterThanOrEqual(3);
    expect(String(accounts[0].address)).toBe(BUFFER);
    expect(String(accounts[1].address)).toBe(RECIPIENT);
  });

  test("rejects a keypair that is not a 64 byte solana keypair", async () => {
    await expect(
      reclaimBuffers({
        url: "http://127.0.0.1:1",
        programKeypairPath: "package.json",
        feePayerPath: "package.json",
        buffers: [],
      }),
    ).rejects.toBeInstanceOf(ReclaimError);
  });
});
