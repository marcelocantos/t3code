import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as PanelPlugins from "../../../plugins/PanelPlugins.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { PluginsToolkit } from "./tools.ts";

type Params = {
  readonly action: "list" | "allow" | "revoke";
  readonly pluginId?: string;
  readonly threadId?: ThreadId;
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const run = Effect.fn("t3_thread_plugins")(function* (params: Params) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = params.threadId ?? scope.thread?.threadId;
  if (threadId === undefined) return yield* invalid("Give `threadId`: this caller has no thread.");
  const plugins = yield* PanelPlugins.PanelPlugins;
  if (params.action !== "list") {
    if (params.pluginId === undefined)
      return yield* invalid("`allow` and `revoke` need `pluginId`.");
    yield* plugins
      .setThreadPosting({ threadId, pluginId: params.pluginId, allowed: params.action === "allow" })
      .pipe(Effect.mapError((error) => invalid(error.message)));
  }
  const listed = yield* Stream.runHead(plugins.subscribeThreadPosters(threadId));
  return { threadId, plugins: Option.getOrElse(listed, () => []) };
});

export const layer = McpToolAccess.toLayer(PluginsToolkit, {
  t3_thread_plugins: McpToolAccess.either(
    (params: Params) => params.action === "list",
    McpToolAccess.reads(run),
    McpToolAccess.writesThreads((params: Params) => [params.threadId], run),
  ),
});
