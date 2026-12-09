import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  PLUGIN_INSTRUCTIONS_MAX_BYTES,
  PluginCompletionMatch,
  PluginLinkPrefix,
  PluginPanel,
  acceptPluginInstruction,
  pluginCompletionTargets,
  pluginInstructionBlocks,
  pluginLinkScheme,
} from "./panelPlugins.ts";

describe("PluginLinkPrefix", () => {
  const valid = Schema.is(PluginLinkPrefix);

  it("accepts web prefixes with a path and schemes a plugin can own", () => {
    expect(valid("https://viewer.example/msg/")).toBe(true);
    expect(valid("bullseye://")).toBe(true);
    expect(valid("bullseye://github.com/acme/")).toBe(true);
  });

  it("refuses bare hosts, reserved schemes and whitespace", () => {
    expect(valid("https://viewer.example")).toBe(false);
    for (const scheme of [
      "javascript:",
      "data:",
      "file:",
      "t3:",
      "t3-thread:",
      "http:",
      "mailto:",
    ]) {
      expect(valid(scheme)).toBe(false);
    }
    expect(valid("bullseye:// T10")).toBe(false);
    expect(valid("bullseye:")).toBe(false);
    expect(valid("notes:draft.md")).toBe(false);
    expect(pluginLinkScheme("Bullseye://")).toBeUndefined();
  });
});

describe("PluginCompletionMatch", () => {
  const valid = Schema.is(PluginCompletionMatch);

  it("accepts anchored patterns that compile", () => {
    expect(valid("^[Tt]\\d[\\d.]*$")).toBe(true);
    expect(valid("^[a-z]{4}(\\.\\d{0,3})?$")).toBe(true);
  });

  it("refuses unanchored, invalid and catastrophic patterns", () => {
    expect(valid("T\\d+")).toBe(false);
    expect(valid("^(")).toBe(false);
    expect(valid("^(a+)+$")).toBe(false);
    expect(valid("^(\\d*)*")).toBe(false);
    expect(valid(`^${"a".repeat(128)}`)).toBe(false);
  });
});

describe("pluginCompletionTargets", () => {
  const source = (
    sourceId: string,
    extra: { prefix?: string; match?: string; trigger?: "@" | "#" },
  ) => ({
    pluginId: "p",
    sourceId,
    label: sourceId,
    trigger: extra.trigger ?? ("@" as const),
    ...(extra.prefix ? { prefix: extra.prefix } : {}),
    ...(extra.match ? { match: extra.match } : {}),
  });
  const sources = [
    source("target", { prefix: "target", match: "^[Tt]\\d[\\d.]*$" }),
    source("iso", { prefix: "iso", match: "^[a-z]{4}(\\.\\d{0,3})?$" }),
    source("ticket", { trigger: "#", match: "^[A-Z]+-\\d*$" }),
  ];
  const targetsFor = (trigger: "@" | "#", query: string) => {
    const result = pluginCompletionTargets(sources, trigger, query);
    return [
      result.narrowed,
      result.targets.map((target) => `${target.source.sourceId}:${target.query}`),
    ];
  };

  it("sends a bare query to every source whose pattern accepts it", () => {
    expect(targetsFor("@", "T10")).toEqual([false, ["target:T10"]]);
    expect(targetsFor("@", "pain.001")).toEqual([false, ["iso:pain.001"]]);
    expect(targetsFor("@", "readme")).toEqual([false, []]);
    expect(targetsFor("#", "ABC-1")).toEqual([false, ["ticket:ABC-1"]]);
    expect(targetsFor("@", "")).toEqual([false, []]);
  });

  it("narrows to a named source and strips its prefix", () => {
    expect(targetsFor("@", "target:10")).toEqual([true, ["target:10"]]);
    expect(targetsFor("@", "target:")).toEqual([true, ["target:"]]);
    expect(targetsFor("@", "other://10")).toEqual([false, []]);
  });
});

describe("acceptPluginInstruction", () => {
  it("keeps a short paragraph and strips control characters", () => {
    expect(acceptPluginInstruction("  hello \t\r\n world \u0007")).toBe("hello \t\n world");
    expect(acceptPluginInstruction("kept\u0000words")).toBe("keptwords");
  });

  it("rejects empty, over-long and angle-bracket text", () => {
    expect(acceptPluginInstruction("   \u0000\r")).toBeUndefined();
    expect(acceptPluginInstruction("x".repeat(PLUGIN_INSTRUCTIONS_MAX_BYTES))).toBe(
      "x".repeat(PLUGIN_INSTRUCTIONS_MAX_BYTES),
    );
    expect(acceptPluginInstruction("x".repeat(PLUGIN_INSTRUCTIONS_MAX_BYTES + 1))).toBeUndefined();
    expect(
      acceptPluginInstruction("\u0000".repeat(PLUGIN_INSTRUCTIONS_MAX_BYTES + 1)),
    ).toBeUndefined();
    expect(acceptPluginInstruction("has <tag>")).toBeUndefined();
    expect(acceptPluginInstruction("has >")).toBeUndefined();
  });
});

describe("pluginInstructionBlocks", () => {
  it("keeps one accepted block per plugin that has the scope, in id order", () => {
    expect(
      pluginInstructionBlocks([
        { id: "github.com/acme/b", scopes: ["instructions"], instructions: "from b" },
        { id: "github.com/acme/a", scopes: ["thread"], instructions: "from a" },
        {
          id: "github.com/acme/c",
          scopes: ["instructions"],
          instructions: "x".repeat(PLUGIN_INSTRUCTIONS_MAX_BYTES + 1),
        },
        { id: "github.com/acme/d", scopes: ["instructions", "thread"], instructions: "from d" },
      ]),
    ).toEqual([
      { id: "github.com/acme/b", text: "from b" },
      { id: "github.com/acme/d", text: "from d" },
    ]);
  });
});

describe("PluginPanel header actions", () => {
  const valid = Schema.is(PluginPanel);
  const list = { id: "docs", title: "Orthograph", rows: [], filters: [], filter: "all" };
  const create = { kind: "plugin", id: "new", label: "New drawing", icon: "pencil" } as const;

  it("accepts up to three plugin or surface buttons on either panel kind", () => {
    expect(valid(list)).toBe(true);
    expect(valid({ ...list, actions: [create] })).toBe(true);
    expect(
      valid({
        kind: "web",
        id: "canvas",
        title: "Orthograph",
        path: "/app",
        actions: [{ kind: "surface", id: "open", label: "Open", surfaceId: "picker" }],
      }),
    ).toBe(true);
    expect(valid({ ...list, actions: [create, create, create, create] })).toBe(false);
  });

  it("refuses kinds that need a row and icons the clients cannot draw", () => {
    expect(
      valid({ ...list, actions: [{ kind: "agent", id: "ask", label: "Ask", prompt: "Draw" }] }),
    ).toBe(false);
    expect(valid({ ...list, actions: [{ ...create, icon: "rocket" }] })).toBe(false);
  });
});
