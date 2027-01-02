import { describe, expect, test } from "bun:test";

import { completeHintArguments, parseArgumentHint } from "../../extensions/argument-hints/index.ts";

const HINT =
  "[backlog-source|remote-ref]... [--parallel N] [--delivery auto|merge|pr] [--reviewer login[,login...]]... [--wait|--watch] [-- notes]";
const hintFor = (command: string) => (command === "skill:run" ? HINT : undefined);
const labels = (text: string, tab = false) =>
  completeHintArguments(text, hintFor, tab)?.items.map(({ label }) => label) ?? null;

describe("argument hints", () => {
  test("reads switches, placeholders, choices, and repeatable options", () => {
    expect(parseArgumentHint(HINT)).toEqual([
      { flag: "--parallel", value: "N", choices: [], repeatable: false },
      { flag: "--delivery", value: "auto|merge|pr", choices: ["auto", "merge", "pr"], repeatable: false },
      { flag: "--reviewer", value: "login[,login...", choices: [], repeatable: true },
      { flag: "--wait", value: undefined, choices: [], repeatable: false },
      { flag: "--watch", value: undefined, choices: [], repeatable: false },
    ]);
  });

  test("completes unused options and choices, including in a nested command", () => {
    expect(labels("/skill:run BL-1 --parallel 2 --")).toEqual(["--delivery", "--reviewer", "--wait", "--watch"]);
    expect(labels("/loop 10 /skill:run --d")).toEqual(["--delivery"]);
    expect(labels("/skill:run --delivery ")).toEqual(["auto", "merge", "pr"]);
    expect(labels("/skill:run --delivery m")).toEqual(["merge"]);
    expect(labels("/skill:run --reviewer a --r")).toEqual(["--reviewer"]);
  });

  test("leaves Enter, free text, and other commands alone", () => {
    expect(labels("/skill:run ")).toBeNull();
    expect(labels("/skill:run ", true)).toHaveLength(5);
    expect(labels("/skill:run --delivery merge")).toBeNull();
    expect(labels("/skill:run --parallel ", true)).toBeNull();
    expect(labels("/skill:run -- fix the --w")).toBeNull();
    expect(labels("/other --")).toBeNull();
  });
});
