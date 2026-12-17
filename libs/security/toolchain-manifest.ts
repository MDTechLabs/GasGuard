/**
 * Signed SHA-256 manifest for downloadable compiler toolchains. Sign at publish
 * time; verify a download before running it.
 *
 *   ts-node libs/security/toolchain-manifest.ts sign <dir> <toolchains.json> <private.pem>
 *   ts-node libs/security/toolchain-manifest.ts verify <dir> <manifest.json> <manifest.sig> <public.pem>
 */
import { createHash, KeyLike, sign, verify } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import * as path from "path";

export interface Toolchain {
  name: string;
  version: string;
  /** File name inside the download directory, never a path. */
  file: string;
}

export interface ToolchainManifest {
  schemaVersion: 1;
  toolchains: Array<Toolchain & { sha256: string }>;
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function createManifest(directory: string, toolchains: Toolchain[]): string {
  const manifest: ToolchainManifest = {
    schemaVersion: 1,
    toolchains: [...toolchains]
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
      .map(({ name, version, file }) => ({
        name,
        version,
        file,
        sha256: sha256(path.join(directory, file)),
      })),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Ed25519 signature over the exact manifest bytes, as base64. */
export function signManifest(manifest: string, privateKey: KeyLike): string {
  return sign(null, Buffer.from(manifest), privateKey).toString("base64");
}

/** Problems found; an empty list means every toolchain may be used. */
export function verifyToolchains(
  directory: string,
  manifest: string,
  signature: string,
  publicKey: KeyLike,
): string[] {
  // Nothing in an unsigned manifest is trusted, not even its file names.
  if (!verify(null, Buffer.from(manifest), publicKey, Buffer.from(signature, "base64"))) {
    return ["manifest signature is invalid"];
  }

  const { toolchains } = JSON.parse(manifest) as ToolchainManifest;
  if (toolchains.length === 0) return ["manifest lists no toolchains"];

  return toolchains.flatMap(({ file, sha256: expected }) => {
    if (path.basename(file) !== file) return [`${file}: not a plain file name`];
    const target = path.join(directory, file);
    if (!existsSync(target)) return [`${file}: missing`];
    return sha256(target) === expected ? [] : [`${file}: checksum mismatch`];
  });
}

if (require.main === module) {
  const [command, directory, ...files] = process.argv.slice(2);
  const read = (file: string) => readFileSync(file, "utf8");

  if (command === "sign" && files.length === 2) {
    const manifest = createManifest(directory, JSON.parse(read(files[0])) as Toolchain[]);
    writeFileSync("toolchain-manifest.json", manifest);
    writeFileSync("toolchain-manifest.sig", signManifest(manifest, read(files[1])));
  } else if (command === "verify" && files.length === 3) {
    const problems = verifyToolchains(directory, read(files[0]), read(files[1]), read(files[2]));
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
  } else {
    console.error("usage: toolchain-manifest.ts sign|verify <dir> <files...>");
    process.exit(2);
  }
}
