/**
 * NatSpec custom tags into rule metadata (issue #1515).
 *
 * Reads `@custom:<name> <value>` tags from a NatSpec comment block and returns
 * them as a plain metadata map, e.g. `@custom:gasguard-ignore G001` ->
 * `{ "gasguard-ignore": ["G001"] }`. Repeated tags keep every value in source
 * order. Tags with no name are ignored.
 */

export type NatSpecCustomTags = Record<string, string[]>;

export function parseNatSpecCustomTags(comment: string): NatSpecCustomTags {
  const tags: NatSpecCustomTags = {};
  const lines = comment
    .replace(/^\s*\/\*+|\*+\/\s*$/g, "")
    .split("\n")
    .map((l) => l.replace(/^\s*(?:\*|\/\/\/)\s?/, "").trim());

  for (const line of lines) {
    const match = /^@custom:([A-Za-z0-9_-]+)\s*(.*)$/.exec(line);
    if (!match) continue;
    (tags[match[1]] ??= []).push(match[2].trim());
  }
  return tags;
}

/** Rule ids named by `@custom:gasguard-ignore`, split on commas and spaces. */
export function ignoredRulesFromTags(tags: NatSpecCustomTags): string[] {
  return (tags["gasguard-ignore"] ?? []).flatMap((v) => v.split(/[\s,]+/).filter(Boolean));
}
