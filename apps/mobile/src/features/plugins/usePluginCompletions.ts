import {
  pluginCompletionTargets,
  type EnvironmentId,
  type PluginCompletions,
  type PluginCompletionTrigger,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { pluginCompletions } from "./pluginAtoms";

const COMPLETION_DEBOUNCE_MS = 150;

/**
 * Plugin suggestions for the composer's `@` or `#` query, as on web. The composer watches the
 * sources while it is open, so plugins are connected before the user types; the last answer stays
 * while a newer query is pending.
 */
export function usePluginCompletions(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly trigger: PluginCompletionTrigger | null;
  readonly query: string;
}): { readonly completions: PluginCompletions | null; readonly isPending: boolean } {
  const { environmentId, threadId, trigger, query } = input;
  const sources = useEnvironmentQuery(
    environmentId === null || threadId === null
      ? null
      : pluginCompletions.sources({ environmentId, input: {} }),
  );
  const targets =
    trigger === null || sources.data === null
      ? null
      : pluginCompletionTargets(sources.data, trigger, query);
  const debouncedQuery = useDebouncedValue(query, COMPLETION_DEBOUNCE_MS);
  const result = useEnvironmentQuery(
    environmentId !== null &&
      threadId !== null &&
      trigger !== null &&
      targets !== null &&
      targets.targets.length > 0 &&
      debouncedQuery === query
      ? pluginCompletions.complete({
          environmentId,
          input: {
            threadId,
            ...(input.projectId === null ? {} : { projectId: input.projectId }),
            trigger,
            query,
          },
        })
      : null,
  );
  const [last, setLast] = useState<{
    trigger: PluginCompletionTrigger;
    answer: PluginCompletions;
  } | null>(null);
  if (result.data !== null && trigger !== null && last?.answer !== result.data) {
    setLast({ trigger, answer: result.data });
  }
  if (targets === null || targets.targets.length === 0 || trigger === null) {
    return {
      completions: targets?.narrowed ? { narrowed: true, groups: [] } : null,
      isPending: false,
    };
  }
  const shown = result.data ?? (last?.trigger === trigger ? last.answer : null);
  return {
    completions:
      shown === null
        ? targets.narrowed
          ? { narrowed: true, groups: [] }
          : null
        : { ...shown, narrowed: targets.narrowed },
    isPending: result.data === null,
  };
}
