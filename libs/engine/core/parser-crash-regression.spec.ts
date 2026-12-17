import * as fs from "fs";
import * as path from "path";
import {
  createLexicalOutlineStrategy,
  parseWithFallback,
  type ParserFallbackResult,
  type ParserSource,
  type ParserStrategy,
} from "./ast-parser-fallback";

// every crash a user reports gets its input added to this folder
const CORPUS = path.resolve(__dirname, "../../../tests/fixtures/parser-crashes");

const sources: ParserSource[] = [
  ...fs.readdirSync(CORPUS).map((name) => ({
    path: name,
    content: fs.readFileSync(path.join(CORPUS, name), "utf8"),
  })),
  { path: "nul-bytes.sol", content: "contract A {\u0000\u0000}" },
  { path: "deep.rs", content: "mod a {".repeat(5000) },
  { path: "empty.sol", content: "" },
];

const crashed = <T>(result: ParserFallbackResult<T>) =>
  result.files
    .filter(
      (file) =>
        file.status === "failed" ||
        file.attempts.some((a) => a.outcome === "error" || a.outcome === "timeout"),
    )
    .map((file) => file.path);

describe("parser crash regressions", () => {
  it("gets a tree for every reported input", async () => {
    const result = await parseWithFallback(sources, [createLexicalOutlineStrategy()]);

    expect(result.files).toHaveLength(sources.length);
    expect(crashed(result)).toEqual([]);
  });

  it("catches a parser that crashes (controlled failure)", async () => {
    const broken: ParserStrategy = {
      name: "broken",
      languages: "*",
      parse() {
        throw new RangeError("Maximum call stack size exceeded");
      },
    };
    const result = await parseWithFallback(sources, [broken]);

    expect(crashed(result)).toHaveLength(sources.length);
  });
});
