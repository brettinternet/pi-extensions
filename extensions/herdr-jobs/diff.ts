export type HerdrOutputMatch =
  | { readonly type: "substring"; readonly value: string }
  | { readonly type: "regex"; readonly value: string };

export interface CompiledOutputMatcher {
  readonly description: string;
  readonly wireMatch: HerdrOutputMatch;
  matches(line: string): boolean;
}

export function compileOutputMatcher(options: {
  readonly match?: string;
  readonly regex?: string;
}): CompiledOutputMatcher | undefined {
  const hasMatch = options.match !== undefined && options.match.length > 0;
  const hasRegex = options.regex !== undefined && options.regex.length > 0;
  if (hasMatch && hasRegex) {
    throw new Error("Specify either match or regex, not both");
  }
  if (hasMatch) {
    const needle = options.match!;
    return {
      description: `match=${JSON.stringify(needle)}`,
      matches: (line) => line.includes(needle),
      wireMatch: { type: "substring", value: needle },
    };
  }
  if (hasRegex) {
    const pattern = options.regex!;
    let compiled: RegExp;
    try {
      compiled = new RegExp(pattern);
    } catch (error) {
      throw new Error(
        `Invalid regex ${JSON.stringify(pattern)}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    return {
      description: `regex=/${pattern}/`,
      matches: (line) => compiled.test(line),
      wireMatch: { type: "regex", value: pattern },
    };
  }
  return undefined;
}

export function normalizeSnapshotLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Compute newly appended lines between two rolling terminal scrollback snapshots.
 *
 * Terminal snapshots are sliding windows: old top lines drop off as new bottom
 * lines arrive. Finding the longest suffix of `previous` that equals a prefix
 * of `current` returns strictly the newly appended lines, even when scrollback
 * has evicted top rows or when identical lines repeat later.
 */
export function diffNewLines(
  previous: readonly string[],
  current: readonly string[]
): string[] {
  if (current.length === 0) return [];
  if (previous.length === 0) return [...current];

  const maxOverlap = Math.min(previous.length, current.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    const prevStart = previous.length - overlap;
    let equal = true;
    for (let i = 0; i < overlap; i += 1) {
      if (previous[prevStart + i] !== current[i]) {
        equal = false;
        break;
      }
    }
    if (equal) {
      return current.slice(overlap);
    }
  }

  return [...current];
}

export function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(text.length - maxChars);
  const firstNewline = sliced.indexOf("\n");
  const trimmed = firstNewline !== -1 ? sliced.slice(firstNewline + 1) : sliced;
  return `...[truncated]\n${trimmed}`;
}
