import type {
  PluginCompletionGroup,
  PluginCompletionInsert,
  PluginCompletionItem,
  PluginCompletions,
} from "@t3tools/contracts";

/** Suggestions one source shows beside built-in ones; a `prefix:` query shows all it sent. */
const MIXED_GROUP_LIMIT = 5;

export interface PluginCompletionChoice {
  readonly group: PluginCompletionGroup;
  readonly item: PluginCompletionItem;
}

/**
 * The menu for a query plugins also answered. A plugin only sees a query its pattern accepts, so
 * its suggestions lead: those it marks `exact` first, then up to a few more per source, then the
 * built-in ones. A query that named a source with `prefix:` shows only that source's suggestions.
 */
export function withPluginCompletions<T>(
  builtIns: ReadonlyArray<T>,
  completions: PluginCompletions | null,
  toItem: (choice: PluginCompletionChoice) => T,
): T[] {
  if (completions === null) return [...builtIns];
  const choices = completions.groups.flatMap((group) =>
    group.items
      .slice(0, completions.narrowed ? undefined : MIXED_GROUP_LIMIT)
      .map((item) => ({ group, item })),
  );
  if (completions.narrowed) return choices.map(toItem);
  return [
    ...choices.filter((choice) => choice.item.exact === true).map(toItem),
    ...choices.filter((choice) => choice.item.exact !== true).map(toItem),
    ...builtIns,
  ];
}

/** A stable menu id for one plugin suggestion. */
export const pluginCompletionItemId = ({ group, item }: PluginCompletionChoice) =>
  `plugin:${group.pluginId}:${group.sourceId}:${item.id}`;

function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, (char) => `\\${char}`);
}

/** What a suggestion writes into the prompt: its text, or a Markdown link for a reference. */
export function pluginCompletionInsertText(insert: PluginCompletionInsert): string {
  if ("text" in insert) return insert.text;
  const destination = insert.link.url.replaceAll("(", "%28").replaceAll(")", "%29");
  return `[${escapeLinkText(insert.link.text)}](${destination})`;
}
