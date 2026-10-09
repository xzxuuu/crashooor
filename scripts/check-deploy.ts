type Finding = { level: "error" | "warning" | "info"; message: string };

const root = `${import.meta.dir}/..`;
const findings: Finding[] = [];

function record(level: Finding["level"], message: string) {
  findings.push({ level, message });
}

async function readText(relative: string): Promise<string | null> {
  const file = Bun.file(`${root}/${relative}`);
  if (!(await file.exists())) return null;
  return file.text();
}

function sha256(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function parseTomlString(source: string, pattern: RegExp): string | null {
  const match = source.match(pattern);
  return match?.[1] ?? null;
}

const declaredId = parseTomlString(
  (await readText("Anchor.toml")) ?? "",
  /crash_bankroll\s*=\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"/,
);
const libSource = (await readText("programs/crash-bankroll/src/lib.rs")) ?? "";
const sourceId = parseTomlString(libSource, /declare_id!\("([1-9A-HJ-NP-Za-km-z]{32,44})"\)/);
const protocolSource = (await readText("packages/protocol/src/constants.ts")) ?? "";
const protocolId = parseTomlString(
  protocolSource,
  /export const PROGRAM_ID = "([1-9A-HJ-NP-Za-km-z]{32,44})"/,
);
const packagedIdl = (await readText("packages/chain/idl/crash_bankroll.json")) ?? null;
const targetIdl = (await readText("target/idl/crash_bankroll.json")) ?? null;

const canonical = declaredId;
if (canonical === null) {
  record("error", "Anchor.toml does not declare a crash_bankroll program id");
} else {
  const idlAddress = packagedIdl
    ? ((JSON.parse(packagedIdl) as { address?: string }).address ?? null)
    : null;
  const identities: Array<[string, string | null]> = [
    ["Anchor.toml", declaredId],
    ["programs/crash-bankroll/src/lib.rs", sourceId],
    ["packages/protocol/src/constants.ts", protocolId],
    ["packages/chain/idl/crash_bankroll.json", idlAddress],
  ];
  for (const [label, value] of identities) {
    if (value === null) {
      record("error", `${label} does not declare the canonical program id`);
    } else if (value !== canonical) {
      record("error", `${label} declares ${value} but the canonical id is ${canonical}`);
    }
  }
  if (idlAddress === null && packagedIdl !== null) {
    record("error", "the packaged IDL has no address field");
  }
  record("info", `canonical program id ${canonical}`);
}

if (packagedIdl === null) {
  record("error", "packages/chain/idl/crash_bankroll.json is missing");
} else if (targetIdl === null) {
  record(
    "warning",
    "target/idl/crash_bankroll.json is missing; run the idl-build test to refresh it",
  );
} else if (packagedIdl !== targetIdl) {
  record(
    "error",
    "the packaged IDL and target/idl/crash_bankroll.json differ; resync before deploying",
  );
} else {
  record(
    "info",
    `packaged IDL sha256 ${sha256(new TextEncoder().encode(packagedIdl)).slice(0, 16)}`,
  );
}

const artifact = Bun.file(`${root}/target/deploy/crash_bankroll.so`);
if (!(await artifact.exists())) {
  record("warning", "target/deploy/crash_bankroll.so is missing; build it before deploying");
} else {
  const bytes = new Uint8Array(await artifact.arrayBuffer());
  const digest = sha256(bytes);
  const builtAt = artifact.lastModified;
  const sources = [...new Bun.Glob("programs/crash-bankroll/src/**/*.rs").scanSync({ cwd: root })];
  const newest = sources.reduce(
    (latest, relative) => {
      const modified = Bun.file(`${root}/${relative}`).lastModified;
      return modified > latest.modified ? { relative, modified } : latest;
    },
    { relative: "", modified: 0 },
  );
  if (newest.modified > builtAt) {
    record(
      "error",
      `crash_bankroll.so is older than ${newest.relative}; rebuild the SBF artifact before deploying`,
    );
  } else {
    record("info", `crash_bankroll.so sha256 ${digest.slice(0, 16)} built after the newest source`);
  }
}

// Defaults to the same path deploy:program uses rather than to nothing. Without a
// signer `solana program show` exits "No default signer found", which reads as a
// deployment of 0 bytes and warns that the client cannot drive a program that is
// deployed and matching.
const keypairPath =
  Bun.env.RELAYER_AUTHORITY_KEYPAIR ??
  Bun.env.DEPLOY_KEYPAIR ??
  `${root}/target/deploy/crash_bankroll-keypair.json`;
if (keypairPath === null) {
  record(
    "warning",
    "no deploy keypair configured; set DEPLOY_KEYPAIR to verify the upgrade authority for this id",
  );
} else {
  const keypairFile = Bun.file(keypairPath);
  if (!(await keypairFile.exists())) {
    record("error", `the configured deploy keypair ${keypairPath} does not exist`);
  } else {
    const parsed = (await keypairFile.json()) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 64) {
      record("error", "the configured deploy keypair is not a 64 byte solana keypair");
    } else {
      const { createKeyPairSignerFromBytes, getAddressDecoder } = await import("@solana/kit");
      const signer = await createKeyPairSignerFromBytes(Uint8Array.from(parsed as number[])).catch(
        () => null,
      );
      if (!signer) {
        record("error", "the configured deploy keypair is not a valid solana keypair");
      } else {
        const address = String(signer.address);
        const stored = String(
          getAddressDecoder().decode(Uint8Array.from(parsed as number[]).slice(32, 64)),
        );
        if (address !== stored) {
          record("error", "the configured deploy keypair does not match its stored public key");
        } else if (canonical !== null && address !== canonical) {
          record(
            "error",
            `the configured deploy keypair controls ${address}, not the canonical program id ${canonical}; a different key must be provided to upgrade`,
          );
        } else {
          record("info", `deploy keypair controls the canonical program id ${address}`);
        }
      }
    }
  }
}

const anchorToml = (await readText("Anchor.toml")) ?? "";
const anchorVersion = parseTomlString(anchorToml, /anchor_version\s*=\s*"([^"]+)"/);
const solanaVersion = parseTomlString(anchorToml, /solana_version\s*=\s*"([^"]+)"/);
const buildSbf = Bun.which("cargo-build-sbf");
if (buildSbf) {
  const version = Bun.spawnSync([buildSbf, "--version"]).stdout.toString().trim();
  record("info", `installed sbf toolchain ${version || "unknown"}`);
  if (solanaVersion !== null && !version.includes(solanaVersion)) {
    record(
      "warning",
      `Anchor.toml pins solana ${solanaVersion} but the installed toolchain reports ${version}`,
    );
  }
} else {
  record("warning", "cargo-build-sbf is not on PATH; the SBF artifact cannot be rebuilt here");
}
if (anchorVersion !== null) {
  record("info", `pinned anchor version ${anchorVersion}`);
}

/**
 * Reports when the deployed program is still the older build, so the README's
 * "the client is ahead of the deployed program" note stays true rather than
 * quietly becoming a lie after the upgrade lands. Advisory only: the network call
 * is skipped when there is no answer, because a deploy check that fails because
 * devnet was rate limiting would be worse than useless.
 */
const README_NOTE = "The client is ahead of the deployed program";
{
  const readme = await readText("README.md");
  if (readme !== null) {
    const programId = parseTomlString(
      (await readText("packages/protocol/src/constants.ts")) ?? "",
      /export const PROGRAM_ID = "([1-9A-HJ-NP-Za-km-z]{32,44})"/,
    );
    if (programId !== null) {
      try {
        // The keypair is required: `solana program show` resolves the program data
        // account through the configured signer and exits with "No default signer
        // found" without one, which is how this check silently produced nothing on
        // any machine without an ambient solana config.
        const shown = Bun.spawnSync(
          ["solana", "--url", "devnet", "--keypair", keypairPath, "program", "show", programId],
          { stdout: "pipe", stderr: "pipe" },
        );
        const out = new TextDecoder().decode(shown.stdout);
        const live = out.match(/^Data Length:\s*(\d+)/m)?.[1];
        // The artifact is read as bytes, not just counted, because the comparison
        // below is byte for byte. A count cannot distinguish a deployed smaller
        // program from a stale larger one.
        const artifactBytes = await Bun.file(`${root}/target/deploy/crash_bankroll.so`)
          .arrayBuffer()
          .then((b) => new Uint8Array(b))
          .catch(() => null);
        const artifact = artifactBytes?.byteLength ?? null;
        const deployedLength = live === undefined ? null : Number.parseInt(live, 10);
        // `solana program show` reports Data Length as the code length, already
        // excluding the 45 byte program data header: devnet reads 546000 for an
        // account `solana account` reports as 546045 bytes. Subtracting the header
        // again here reported the program as 545955, which is 45 bytes off the build
        // it actually came from and reads like a real mismatch. The deploy script
        // does subtract, because it reads raw RPC bytes rather than this field.
        // Size cannot answer this question, and a version of this check that
        // tried to reported a healthy deployment as broken forever. ProgramData is
        // never reallocated, so a shrinking upgrade leaves the account at the old
        // program's size, which makes the numbers before and after an upgrade
        // identical: 546000 against a 465400 artifact in both cases. There is no
        // comparison of those two values that can tell "not deployed yet" from
        // "deployed and smaller than the artifact".
        //
        // The only sound test is the bytes. Dumping the program is a read only
        // operation and costs nothing but a round trip, and comparing the
        // artifact's leading bytes is exactly what verifyDeployedProgram does
        // after a deploy, so the same question gets the same answer either way.
        const liveCodeLength = deployedLength;
        let inStep = false;
        if (artifact !== null && liveCodeLength !== null) {
          // Dumped to a real file rather than to /dev/stdout. Piping the dump
          // returns 29 bytes more than the artifact on the same program, which is
          // enough to fail the prefix comparison below and report a healthy
          // deployment as a stale one.
          const dumpPath = `${root}/target/tmp/deployed-dump.so`;
          const dumped = Bun.spawnSync(
            [
              "solana",
              "--url",
              "devnet",
              "--keypair",
              keypairPath,
              "program",
              "dump",
              programId,
              dumpPath,
            ],
            { stdout: "pipe", stderr: "pipe" },
          );
          if (dumped.exitCode === 0 && artifactBytes !== null) {
            const dumpedBytes = await Bun.file(dumpPath)
              .arrayBuffer()
              .catch(() => null);
            const live = dumpedBytes === null ? null : new Uint8Array(dumpedBytes);
            inStep =
              live !== null &&
              live.byteLength >= artifactBytes.byteLength &&
              live
                .subarray(0, artifactBytes.byteLength)
                .every((byte, index) => byte === artifactBytes[index]);
          }
        }
        const matches = !inStep;
        if (readme.includes(README_NOTE) !== matches) {
          // Two distinct cases, and the earlier version of this branch swapped
          // them: the note is absent while the programs are out of step, which
          // needs the note added, not removed.
          const liveCode = liveCodeLength ?? 0;
          record(
            "warning",
            matches
              ? `README is missing the "${README_NOTE}" note. Devnet is running ${liveCode} bytes of code against a ${
                  artifact ?? "unknown"
                } byte artifact, so the client cannot drive the deployed program and that needs recording.`
              : `README still carries a "${README_NOTE}" note, but devnet is already running ${liveCode} bytes of code, matching the ${
                  artifact ?? "unknown"
                } byte artifact. Remove the note.`,
          );
        }
      } catch {
        record(
          "info",
          "could not read the deployed program length; skipping the client/chain drift note",
        );
      }
    }
  }
}

for (const finding of findings) {
  const line = `check:deploy ${finding.level}: ${finding.message}`;
  if (finding.level === "error") console.error(line);
  else if (finding.level === "warning") console.warn(line);
  else console.log(line);
}

const errors = findings.filter((finding) => finding.level === "error").length;
if (errors > 0) {
  console.error(`check:deploy failed: ${errors} blocking deployment problem(s)`);
  process.exit(1);
}
console.log("check:deploy passed: the deployment inputs are internally consistent");
