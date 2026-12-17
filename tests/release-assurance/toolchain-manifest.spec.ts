/** A toolchain is only usable when a signed manifest matches its bytes. */

import { generateKeyPairSync } from "crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import {
  createManifest,
  signManifest,
  verifyToolchains,
} from "../../libs/security/toolchain-manifest";

const fixtures = path.join(__dirname, "fixtures");
const recorded = readFileSync(path.join(fixtures, "toolchain-manifest.json"), "utf8");
const solc = { name: "solc", version: "0.8.24", file: "solc-fixture.bin" };

// Keys are generated per run, so no private key is ever committed.
const release = generateKeyPairSync("ed25519");
const attacker = generateKeyPairSync("ed25519");

describe("signed toolchain manifest", () => {
  let downloads: string;
  const signature = signManifest(recorded, release.privateKey);

  beforeEach(() => {
    downloads = mkdtempSync(path.join(os.tmpdir(), "gasguard-toolchain-"));
    copyFileSync(path.join(fixtures, solc.file), path.join(downloads, solc.file));
  });

  afterEach(() => rmSync(downloads, { recursive: true, force: true }));

  const check = (manifest = recorded) =>
    verifyToolchains(downloads, manifest, signature, release.publicKey);

  it("is reproducible from the downloaded files", () => {
    expect(createManifest(downloads, [solc])).toBe(recorded);
    expect(check()).toEqual([]);
  });

  it("blocks a tampered or missing toolchain", () => {
    writeFileSync(path.join(downloads, solc.file), "tampered");
    expect(check()).toEqual(["solc-fixture.bin: checksum mismatch"]);

    rmSync(path.join(downloads, solc.file));
    expect(check()).toEqual(["solc-fixture.bin: missing"]);
  });

  it("blocks an edited manifest and a signature from another key", () => {
    expect(check(recorded.replace("0.8.24", "0.8.25"))).toEqual(["manifest signature is invalid"]);
    expect(
      verifyToolchains(downloads, recorded, signature, attacker.publicKey),
    ).toEqual(["manifest signature is invalid"]);
  });
});
