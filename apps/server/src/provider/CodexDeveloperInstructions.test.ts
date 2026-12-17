import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex plugin instructions", () => {
  it("keeps each plugin block in its own entry, after runtime and within the cap", () => {
    const text = "Write ledger entries as Markdown links.";
    const context = buildCodexAdditionalContext(
      {
        model: "gpt-6.1-sol",
        pluginInstructions: [{ id: "github.com/acme/ledger", text }],
      },
      { browser: true, device: false },
    );

    NodeAssert.ok(!context.t3_code_runtime?.value.includes(text));
    NodeAssert.ok(context.t3_code_runtime_plugins_01?.value.includes(text));
    NodeAssert.match(
      context.t3_code_runtime_plugins_01?.value ?? "",
      /<plugin_instructions id="github\.com\/acme\/ledger">/,
    );
    const keys = Object.keys(context);
    const runtime = keys.indexOf("t3_code_runtime");
    const plugins = keys.indexOf("t3_code_runtime_plugins_01");
    const tools = keys.indexOf("t3_code_tools");
    NodeAssert.ok(runtime >= 0 && plugins > runtime && tools > plugins);
    for (const [key, entry] of Object.entries(context)) {
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        key,
      );
    }
  });
});
