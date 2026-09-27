import { writeFile } from "node:fs/promises";
import { toHex } from "@crashooor/protocol";
import { SeedFileReader } from "../services/engine/src/seed-reader";
import { argument, outputArgument } from "./seed-utils";

if (import.meta.main) {
  let reader: SeedFileReader | null = null;
  try {
    const args = Bun.argv.slice(2);
    const output = outputArgument(args);
    const rawIndex = argument(args, "index");
    if (rawIndex === undefined) throw new Error("--index is required");
    const leafIndex = Number(rawIndex);
    if (!Number.isSafeInteger(leafIndex) || leafIndex < 0)
      throw new Error("index must be a non-negative safe integer");
    reader = await SeedFileReader.open(output);
    const manifest = reader.manifest;
    if (leafIndex >= manifest.leaf_count) throw new Error("index is outside the seed batch");
    const seed = await reader.readSeed(leafIndex);
    const commitment = await reader.readCommitment(leafIndex);
    const proof = await reader.readProof(leafIndex);
    const result: Record<string, unknown> = {
      program_id: manifest.program_id,
      leaf_index: leafIndex,
      leaf_count: manifest.leaf_count,
      merkle_depth: manifest.depth,
      merkle_tree_size: manifest.tree_size,
      seed_commitment: toHex(commitment),
      merkle_siblings: proof.map(toHex),
      merkle_root: manifest.root,
    };
    if (args.includes("--include-seed")) result.seed = toHex(seed);
    const serialized = `${JSON.stringify(result, null, 2)}\n`;
    const destination = argument(args, "output-file");
    if (destination) {
      await writeFile(destination, serialized, "utf8");
    } else {
      process.stdout.write(serialized);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "proof generation failed");
    process.exitCode = 1;
  } finally {
    await reader?.close();
  }
}
