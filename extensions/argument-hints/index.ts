import { readFileSync } from "node:fs";

import { parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";

interface HintOption {
  readonly flag: string;
  /** What follows the flag in the hint, such as `N` or `auto|merge`; undefined for a switch. */
  readonly value?: string;
  readonly choices: readonly string[];
  readonly repeatable: boolean;
}

/** Reads the `--flag`, `--flag VALUE` and `--flag a|b|c` options out of an `argument-hint`. */
export function parseArgumentHint(hint: string): HintOption[] {
  return [...hint.matchAll(/(--[a-z][\w-]*)(?:[ =]([^\s\]]+))?/gi)].map((match) => {
    const value = match[2];
    return {
      flag: match[1]!,
      value,
      choices: value && /^[\w.-]+(?:\|[\w.-]+)+$/.test(value) ? value.split("|") : [],
      repeatable: /^\]+\.\.\./.test(hint.slice(match.index + match[0].length)),
    };
  });
}

/**
 * Completes the last word of `text` from the hint of the last command in it, so a command
 * nested in another (`/loop 10 /skill:name --`) completes too. An empty word lists the
 * options only on Tab, so typing a space never opens a menu that would capture Enter.
 */
export function completeHintArguments(
  text: string,
  hintFor: (command: string) => string | undefined,
  tab: boolean
): { prefix: string; items: AutocompleteItem[] } | null {
  const words = text.trimStart().split(/\s+/);
  const word = words.pop() ?? "";
  const previous = words.at(-1) ?? "";
  if (!word.startsWith("-") && !previous.startsWith("--") && !(tab && word === "")) return null;

  let options: HintOption[] = [];
  let args: string[] = [];
  for (let index = words.length - 1; index >= 0; index -= 1) {
    const hint = words[index]!.startsWith("/") ? hintFor(words[index]!.slice(1)) : undefined;
    if (hint === undefined) continue;
    options = parseArgumentHint(hint);
    args = words.slice(index + 1);
    break;
  }
  // Everything after a bare `--` is free text.
  if (options.length === 0 || args.includes("--")) return null;

  const pending = options.find(({ flag, value }) => flag === previous && value !== undefined);
  const items: AutocompleteItem[] = pending
    ? pending.choices.map((choice) => ({ value: `${choice} `, label: choice }))
    : word === "" || word.startsWith("-")
      ? options
          .filter(({ flag, repeatable }) => repeatable || !args.includes(flag))
          .map(({ flag, value }) => ({ value: `${flag} `, label: flag, ...(value && { description: value }) }))
      : [];
  const matches = items.filter(({ label }) => label.startsWith(word));
  // A finished word needs no menu: Enter should submit.
  if (matches.length === 0 || (matches.length === 1 && matches[0]!.label === word)) return null;
  return { prefix: word, items: matches };
}

export default function argumentHintsExtension(pi: ExtensionAPI): void {
  const hintFor = (name: string): string | undefined => {
    const command = pi.getCommands().find((entry) => entry.name === name && entry.source !== "extension");
    if (!command) return undefined;
    try {
      const hint = parseFrontmatter(readFileSync(command.sourceInfo.path, "utf8")).frontmatter["argument-hint"];
      return typeof hint === "string" ? hint : undefined;
    } catch {
      return undefined;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    ctx.ui.addAutocompleteProvider((current): AutocompleteProvider => ({
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
        return completeHintArguments(text, hintFor, options.force ?? false)
          ?? current.getSuggestions(lines, cursorLine, cursorCol, options);
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      },
      shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
        return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
      },
    }));
  });
}
