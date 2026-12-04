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
import { pluginCompletions } from "./pluginState";

const COMPLETION_DEBOUNCE_MS = 150;

/**
 * Plugin suggestions for the composer's `@` or `#` query. The thread's composer watches the
 * sources while it is open, so plugins are connected before the user types. While a newer query
 * is pending, the last answer stays, so suggestions do not flicker away on every keystroke.
 */
export function usePluginCompletions(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly trigger: PluginCompletionTrigger | null;
  readonly query: string;
}): { readonly completions: PluginCompletions | null; readonly isPending: boolean } {
  const sources = useEnvironmentQuery(
    input.threadId === null
      ? null
      : pluginCompletions.sources({ environmentId: input.environmentId, input: {} }),
  );
  const targets =
    input.trigger === null || sources.data === null
      ? null
      : pluginCompletionTargets(sources.data, input.trigger, input.query);
  const debouncedQuery = useDebouncedValue(input.query, COMPLETION_DEBOUNCE_MS);
  const settled =
    targets !== null &&
    targets.targets.length > 0 &&
    input.threadId !== null &&
    input.trigger !== null &&
    debouncedQuery === input.query;
  const result = useEnvironmentQuery(
    settled && input.threadId !== null && input.trigger !== null
      ? pluginCompletions.complete({
          environmentId: input.environmentId,
          input: {
            threadId: input.threadId,
            ...(input.projectId === null ? {} : { projectId: input.projectId }),
            trigger: input.trigger,
            query: input.query,
          },
        })
      : null,
  );
  const [last, setLast] = useState<{
    trigger: PluginCompletionTrigger;
    answer: PluginCompletions;
  } | null>(null);
  if (result.data !== null && input.trigger !== null && last?.answer !== result.data) {
    setLast({ trigger: input.trigger, answer: result.data });
  }
  if (targets === null || targets.targets.length === 0 || input.trigger === null) {
    return {
      completions: targets?.narrowed ? { narrowed: true, groups: [] } : null,
      isPending: false,
    };
  }
  const shown = result.data ?? (last?.trigger === input.trigger ? last.answer : null);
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
