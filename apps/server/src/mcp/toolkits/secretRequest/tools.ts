import {
  OrchestrationV2SecretRequestStatus,
  OrchestratorMcpFailure,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const SECRET_REQUEST_TOOL_NAME = "t3_secret_request";

/** The field a card without `fields` is answered by, so every card is answered the same way. */
export const SINGLE_VALUE_FIELD = "value";

/**
 * Checked at MCP dispatch before decoding (`McpHttpServer.withSecretInputRedaction`), so a
 * malformed value is never quoted in an error. Redacted from then on.
 */
const SecretValues = Schema.RedactedFromValue(Schema.Record(Schema.String, Schema.String), {
  label: "secret values",
  disallowEncode: true,
});

const SecretField = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  placeholder: Schema.optional(Schema.String),
  secret: Schema.Boolean,
});

const SecretRequestTool = Tool.make(SECRET_REQUEST_TOOL_NAME, {
  description:
    "Agents' pending secret prompts in a thread, answered for the user. list: the pending ones. read: one by `turnItemId`, with its `fields`. respond: `answer` `{type: save, values}` with one value per field name, or `{type: decline}`; returns only the status. The agent receives a one-use reference, never the value. Values are never stored with the thread, logged or returned.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    threadId: ThreadId,
    turnItemId: Schema.optional(TurnItemId),
    answer: Schema.optional(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("save"), values: SecretValues }),
        Schema.Struct({ type: Schema.Literal("decline") }),
      ]),
    ),
  }),
  success: Schema.Union([
    Schema.Struct({
      requests: Schema.Array(Schema.Struct({ turnItemId: TurnItemId, label: Schema.String })),
    }),
    Schema.Struct({
      turnItemId: TurnItemId,
      label: Schema.String,
      reason: Schema.String,
      url: Schema.optional(Schema.String),
      delivery: Schema.Literals(["secretRef", "file"]),
      status: OrchestrationV2SecretRequestStatus,
      fields: Schema.Array(SecretField),
    }),
    Schema.Struct({ status: Schema.Literals(["saved", "declined"]) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecretRequests.SecretRequests,
  ],
})
  .annotate(Tool.Title, "Answer secret prompts")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessSecretsAnswer);

export const SecretRequestToolkit = Toolkit.make(SecretRequestTool);
