import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  PluginCompletionMatch,
  PluginLinkPrefix,
  pluginCompletionTargets,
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
