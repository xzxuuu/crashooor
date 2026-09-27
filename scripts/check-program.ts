const toolchain = await Bun.which("cargo-build-sbf");
if (!toolchain) {
  console.warn(
    "check:program skipped: cargo-build-sbf not found (install the Solana/Agave toolchain to enforce the SBPF stack limit)",
  );
  process.exit(0);
}

const build = Bun.spawn([toolchain, "--manifest-path", "programs/crash-bankroll/Cargo.toml"], {
  cwd: `${import.meta.dir}/..`,
  stdout: "pipe",
  stderr: "pipe",
});
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(build.stdout).text(),
  new Response(build.stderr).text(),
  build.exited,
]);
const output = `${stdout}${stderr}`;
for (const line of output.split("\n")) {
  if (line.trim().length > 0) console.log(line);
}
if (exitCode !== 0) {
  console.error(`check:program failed: cargo-build-sbf exited with ${exitCode}`);
  process.exit(exitCode);
}
const violations = output
  .split("\n")
  .filter((line) => line.includes("exceeded max offset") || line.includes("Stack offset of"));
if (violations.length > 0) {
  console.error(
    `check:program failed: ${violations.length} SBPF stack frame(s) exceed the 4096 byte limit; convert heavy accounts to LazyAccount`,
  );
  process.exit(1);
}
console.log("check:program passed: no SBPF stack frame violations");
