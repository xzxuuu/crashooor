import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  argument,
  countArgument,
  outputArgument,
  rootFromOutput,
  type SeedManifest,
  treeDimensions,
  writeManifest,
} from "./seed-utils";

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    const output = outputArgument(args);
    const manifestPath = join(output, "manifest.json");
    const existing = JSON.parse(await readFile(manifestPath, "utf8")) as SeedManifest;
    const rawCount = argument(args, "count");
    const leafCount = rawCount === undefined ? existing.leaf_count : countArgument(args, true);
    if (!Number.isSafeInteger(leafCount) || leafCount <= 0)
      throw new Error("manifest leaf count is invalid");
    const { depth, treeSize } = treeDimensions(leafCount);
    const leafStat = await stat(join(output, "leaves.bin"));
    if (leafStat.size !== leafCount * 32)
      throw new Error("leaves.bin size does not match the requested count");
    for (let level = 0; level <= depth; level += 1) {
      const path = join(output, "levels", `${level.toString().padStart(2, "0")}.bin`);
      const levelStat = await stat(path);
      const expected = level === depth ? 32 : (treeSize >> level) * 32;
      if (levelStat.size !== expected)
        throw new Error(`level ${level} size does not match the requested tree`);
    }
    const root = await rootFromOutput(output, depth);
    const manifest = await writeManifest(output, leafCount, depth, treeSize, root);
    console.log(
      JSON.stringify({
        output,
        leaf_count: manifest.leaf_count,
        depth: manifest.depth,
        root: manifest.root,
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "manifest generation failed");
    process.exitCode = 1;
  }
}
