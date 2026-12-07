import { OrchestratorMcpFailure, PluginThreadPoster, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PanelPlugins from "../../../plugins/PanelPlugins.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const ThreadPluginsTool = Tool.make("t3_thread_plugins", {
  description:
    "List or change which plugins may post messages into a thread (default: this one), such as Bullseye reporting target changes. `allow` and `revoke` need `pluginId`; only enabled plugins that post can be allowed. Posts arrive as messages that start or queue a turn here.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "allow", "revoke"]),
    pluginId: Schema.optionalKey(
      Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)).annotate({
        description: "As `list` shows it, e.g. `github.com/marcelocantos/bullseye`.",
      }),
    ),
    threadId: Schema.optionalKey(ThreadId),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    plugins: Schema.Array(PluginThreadPoster),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PanelPlugins.PanelPlugins,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const PluginsToolkit = Toolkit.make(ThreadPluginsTool);
