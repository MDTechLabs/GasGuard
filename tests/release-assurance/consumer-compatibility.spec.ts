/** What released CLI and API consumers rely on. Fails when a change would break them. */

import { readFileSync } from "fs";
import * as path from "path";
import { RuleMatch, toSarif } from "../../apps/cli/src/formatters/sarif-formatter";
import { CursorPayload, decodeCursor, encodeCursor } from "../../apps/api/src/findings/cursor";
import { FINDING_CSV_COLUMNS } from "../../apps/api/src/findings/findings.csv";

interface ConsumerContract {
  cli: { toolVersion: string; matches: RuleMatch[]; sarif: unknown };
  api: {
    csvColumns: string[];
    cursor: { encoded: string; decoded: CursorPayload };
    unsupportedCursor: string;
  };
}

const contract = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures", "consumer-contract.json"), "utf8"),
) as ConsumerContract;

/** Released columns must keep their names and positions; new ones go at the end. */
const keepsColumns = (current: string[], released: string[]) =>
  released.every((column, index) => current[index] === column);

const headers = FINDING_CSV_COLUMNS.map((column) => column.header);

describe("CLI consumers", () => {
  it("emit the released SARIF shape", () => {
    expect(toSarif(contract.cli.matches, contract.cli.toolVersion)).toEqual(contract.cli.sarif);
  });
});

describe("API consumers", () => {
  it("keep every released CSV column", () => {
    expect(keepsColumns(headers, contract.api.csvColumns)).toBe(true);
  });

  it("can detect a removed column", () => {
    const withoutSeverity = headers.filter((header) => header !== "severity");
    expect(keepsColumns(withoutSeverity, contract.api.csvColumns)).toBe(false);
  });

  it("can resume pagination from a released cursor", () => {
    const { encoded, decoded } = contract.api.cursor;
    expect(decodeCursor(encoded)).toEqual(decoded);
    expect(encodeCursor(decoded)).toBe(encoded);
  });

  it("rejects a cursor version it does not support", () => {
    expect(() => decodeCursor(contract.api.unsupportedCursor)).toThrow("Unsupported cursor version");
  });
});
