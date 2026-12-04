import { describe, expect, it } from "vite-plus/test";

import { pluginCompletionInsertText, withPluginCompletions } from "./composerPluginCompletions.ts";

const group = (label: string, ids: ReadonlyArray<string>, exact: ReadonlyArray<string> = []) => ({
  pluginId: "p",
  sourceId: label,
  label,
  items: ids.map((id) => ({
    id,
    label: id,
    ...(exact.includes(id) ? { exact: true } : {}),
    insert: { text: id },
  })),
});

describe("withPluginCompletions", () => {
  const label = ({ item }: { item: { id: string } }) => item.id;

  it("puts exact suggestions first and caps other plugin suggestions after built-ins", () => {
    const items = withPluginCompletions(
      ["file-a", "file-b"],
      {
        narrowed: false,
        groups: [group("targets", ["T1", "T10", "T11", "T12", "T13", "T14"], ["T1"])],
      },
      label,
    );
    expect(items).toEqual(["T1", "file-a", "file-b", "T10", "T11", "T12", "T13"]);
  });

  it("shows only plugin suggestions, uncapped, for a narrowed query", () => {
    const ids = ["T1", "T2", "T3", "T4", "T5", "T6"];
    expect(
      withPluginCompletions(["file-a"], { narrowed: true, groups: [group("targets", ids)] }, label),
    ).toEqual(ids);
    expect(withPluginCompletions(["file-a"], null, label)).toEqual(["file-a"]);
  });
});

describe("pluginCompletionInsertText", () => {
  it("writes text as is and references as Markdown links", () => {
    expect(pluginCompletionInsertText({ text: "pain.001" })).toBe("pain.001");
    expect(
      pluginCompletionInsertText({
        link: { url: "bullseye:github.com/acme/repo#T10", text: "🎯T10" },
      }),
    ).toBe("[🎯T10](bullseye:github.com/acme/repo#T10)");
    expect(
      pluginCompletionInsertText({ link: { url: "https://x.example/a(b)", text: "a [b]" } }),
    ).toBe("[a \\[b\\]](https://x.example/a%28b%29)");
  });
});
