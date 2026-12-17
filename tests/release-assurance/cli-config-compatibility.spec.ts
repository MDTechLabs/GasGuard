/** Configuration files written for earlier CLI releases keep working. */

import * as path from "path";
import { loadCliConfig } from "../../packages/cli/src/config/config-loader";

const fixtures = path.join(__dirname, "fixtures");
const load = (file: string) => loadCliConfig(file, fixtures);

const include = ["contracts/**/*.sol"];
const exclude = ["node_modules/**"];

describe("prior CLI configuration files", () => {
  it("stage 1: migrates a file written before configVersion", async () => {
    await expect(load("cli-config-unversioned.json")).resolves.toEqual({
      scan: { maxFiles: 10, include, exclude },
      output: { format: "json" },
    });
  });

  it("stage 2: migrates a version 1 file to version 2", async () => {
    await expect(load("cli-config-v1.json")).resolves.toEqual({
      configVersion: 2,
      scan: { include },
      output: { format: "json" },
    });
  });

  it("stage 3: lets a current file extend an old one", async () => {
    await expect(load("cli-config-v2-extends-old.json")).resolves.toEqual({
      configVersion: 2,
      scan: { maxFiles: 10, include, exclude },
      output: { format: "sarif" },
    });
  });

  it("refuses a version newer than this CLI supports", async () => {
    await expect(load("cli-config-v3.json")).rejects.toThrow("Unsupported configVersion 3");
  });
});
