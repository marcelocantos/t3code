import { describe, expect, it } from "vite-plus/test";

import type { PluginPanelSnapshot } from "@t3tools/contracts";

import {
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  applyReplacedThreadDetailsItems,
  replacedThreadDetailsItems,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

describe("thread details items", () => {
  it.each([
    {
      legacy: true,
      items: { usage: false },
      usage: false,
      context: true,
      repositories: true,
    },
    {
      legacy: false,
      items: { usage: true, retired: false, gitActions: false },
      usage: true,
      context: false,
      repositories: false,
    },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility.servers).toBe(true);
    expect(visibility.gitActions).toBe(false);
    expect(visibility.branch).toBe(true);
    expect(visibility.changes).toBe(true);
    expect(visibility.repositories).toBe(row.repositories);
  });

  it.each([{}, { gitActions: false }, { gitActions: true, repositories: false }])(
    "keeps Repositories where it was when Git actions changes: %o",
    (items) => {
      const settings = { threadDetailsItems: items, threadDetailsUsageEnabled: false };
      const before = resolveThreadDetailsVisibility(settings);
      const gitActions = THREAD_DETAILS_ITEMS.find((item) => item.id === "gitActions")!;
      const after = resolveThreadDetailsVisibility({
        ...settings,
        threadDetailsItems: setThreadDetailsItem(settings, gitActions, !before.gitActions),
      });
      expect(after.gitActions).toBe(!before.gitActions);
      expect(after.repositories).toBe(before.repositories);
    },
  );

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "relationships",
      "tasks",
      "usage",
      "context",
      "machineLoad",
      "environment",
      "workspace",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
    ]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] });
    const moved = moveThreadDetailsBlock(order, "usage", "environment");
    expect(moved[0]).toBe("usage");
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "usage",
        "tasks",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "workspace").slice(0, 2)).toEqual([
      "workspace",
      "environment",
    ]);
  });

  it.each([
    { status: "connected", supersedes: ["usage", "unknown"], usage: false, kept: true },
    { status: "error", supersedes: ["usage"], usage: true, kept: true },
    { status: "connected", supersedes: undefined, usage: true, kept: true },
  ] as const)("a plugin panel replaces built-in items only while connected: %o", (row) => {
    const snapshot: PluginPanelSnapshot = {
      pluginId: "jevons",
      status: row.status,
      panels: [
        {
          kind: "web",
          id: "usage",
          title: "Jevons usage",
          path: "/usage",
          ...(row.supersedes ? { supersedes: row.supersedes } : {}),
        },
      ],
    };
    const replaced = replacedThreadDetailsItems([snapshot]);
    expect([...replaced.keys()]).toEqual(row.usage ? [] : ["usage"]);

    const chosen = resolveThreadDetailsVisibility({
      threadDetailsItems: { usage: true },
      threadDetailsUsageEnabled: false,
    });
    expect(applyReplacedThreadDetailsItems(chosen, replaced, []).usage).toBe(row.usage);
    expect(applyReplacedThreadDetailsItems(chosen, replaced, ["usage"]).usage).toBe(row.kept);
    expect(applyReplacedThreadDetailsItems(chosen, replaced, []).servers).toBe(true);
  });
});
