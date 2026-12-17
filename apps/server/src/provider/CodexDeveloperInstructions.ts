import type { AgentFeedbackMode, PluginInstructionBlock } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import {
  buildRuntimeInstructions,
  formatPluginInstructionBlocks,
} from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** Enabled plugins' prompt blocks. Their own entries, so the runtime entry stays under the cap. */
  readonly pluginInstructions?: ReadonlyArray<PluginInstructionBlock> | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      // Plugin text is a separate entry. Spreading it into this one would share Codex's cap.
      value: buildRuntimeInstructions({
        harness: "Codex",
        ...runtime,
        pluginInstructions: undefined,
      }),
    },
    ...pluginInstructionEntries(runtime.pluginInstructions),
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}

/**
 * Plugin text rides beside the runtime entry. Putting it inside that entry would push a long
 * block past Codex's per-entry cap and truncate the runtime notes with it.
 */
function pluginInstructionEntries(
  blocks: ReadonlyArray<PluginInstructionBlock> | undefined,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const formatted = formatPluginInstructionBlocks(blocks);
  const values: Array<string> = [];
  let current = "";
  for (const block of formatted) {
    const next = current === "" ? block : `${current}\n\n${block}`;
    if (Buffer.byteLength(next, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      current = next;
      continue;
    }
    if (current !== "") values.push(current);
    current = block;
  }
  if (current !== "") values.push(current);
  return Object.fromEntries(
    values.map((value, index) => [
      `t3_code_runtime_plugins_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
}
