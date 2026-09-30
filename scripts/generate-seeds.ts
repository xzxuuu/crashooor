import {
  buildNextLevel,
  countArgument,
  outputArgument,
  prepareOutput,
  resolveMasterSeed,
  rootFromOutput,
  startIndexArgument,
  treeDimensions,
  writeLeavesAndFirstLevel,
  writeManifest,
} from "./seed-utils";

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    const output = outputArgument(args);
    const leafCount = countArgument(args, args.includes("--dev"));
    const startIndex = startIndexArgument(args);
    const masterSeed = await resolveMasterSeed(args);
    const { depth, treeSize } = treeDimensions(leafCount);
    await prepareOutput(output);
    await writeLeavesAndFirstLevel(output, masterSeed, leafCount, treeSize);
    for (let level = 0; level < depth; level += 1) {
      await buildNextLevel(output, level);
    }
    const root = await rootFromOutput(output, depth);
    const manifest = await writeManifest(output, leafCount, depth, treeSize, root, startIndex);
    console.log(
      JSON.stringify({
        output,
        leaf_count: manifest.leaf_count,
        depth: manifest.depth,
        root: manifest.root,
        start_index: manifest.start_index,
        end_index: manifest.end_index,
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "seed generation failed");
    process.exitCode = 1;
  }
}
