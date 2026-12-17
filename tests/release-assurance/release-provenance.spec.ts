/** What the release installs must be traceable to the registry. */

import { readFileSync } from "fs";
import * as path from "path";
import { checkPnpmLockProvenance } from "../../libs/security/provenance/pnpm-lock-provenance";

const read = (...parts: string[]) => readFileSync(path.join(__dirname, ...parts), "utf8");

describe("release install provenance", () => {
  it("accepts the committed lockfile", () => {
    expect(checkPnpmLockProvenance(read("..", "..", "pnpm-lock.yaml"))).toEqual([]);
  });

  it("blocks tarball, git and weakly hashed packages", () => {
    expect(checkPnpmLockProvenance(read("fixtures", "untrusted-pnpm-lock.yaml"))).toEqual([
      "from-tarball@1.0.0: installed from a tarball URL",
      "weak-hash@1.0.0: no sha512 integrity",
      "from-git@1.0.0: no sha512 integrity",
    ]);
  });

  it("does not pass an empty lockfile", () => {
    expect(checkPnpmLockProvenance("lockfileVersion: '9.0'")).toEqual(["lockfile lists no packages"]);
  });
});
