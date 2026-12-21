// oxlint-disable t3code/no-mock-soup-in-tests -- fork tests from before upstream banned Layer.mock; they stub only the secret store and approval
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  type SecretRequestAnswerInput,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpInvocationContextModule from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-secret-request-unit");
const threadId = ThreadId.make("thread-secret-request-unit");
const turnItemId = TurnItemId.make("turn-item:secret-request:token");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "secret-request-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "secret-request-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const client = (
  overrides: Partial<NonNullable<McpInvocationContext.McpInvocationScope["client"]>> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "client:jevons",
  thread: undefined,
  client: {
    sessionId: "jevons",
    label: "Jevons",
    access: "full-access",
    secretsAnswer: true,
    ...overrides,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

/** A card without `fields`, in a thread whose modes are `runtimeMode`; answers are recorded. */
const setup = (options: { readonly runtimeMode?: "full-access" | "approval-required" } = {}) => {
  const answers: Array<SecretRequestAnswerInput> = [];
  const card = {
    id: turnItemId,
    threadId,
    runId: "run-1",
    nodeId: "node-root",
    type: "secret_request",
    label: "GitHub token",
    reason: "Used as GH_TOKEN.",
    placeholder: "ghp_…",
    secretStatus: "pending",
  };
  const layer = McpHttpServer.layerSecretRequestToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(
            liveThreadShell(id, { runtimeMode: options.runtimeMode ?? "full-access" }),
          ),
        getProjectThreadRecords: () => Effect.succeed({ turnItems: [card] } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(SecretRequests.SecretRequests)({
        answer: (input) => Effect.sync(() => void answers.push(input)),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
  );
  return { answers, layer };
};

const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "t3_secret_request", arguments: args })),
    Effect.provideService(McpInvocationContextModule.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const textOf = (result: McpSchema.CallToolResult) => {
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  return text.startsWith("{") ? (JSON.parse(text) as { message: string }).message : text;
};

it.effect("a card without fields is read as one secret field and answered by it", () => {
  const { answers, layer } = setup();
  return Effect.gen(function* () {
    const read = yield* call(client(), { action: "read", threadId, turnItemId });
    expect(read.structuredContent).toMatchObject({
      delivery: "secretRef",
      fields: [{ name: "value", label: "GitHub token", placeholder: "ghp_…", secret: true }],
    });
    const saved = yield* call(client(), {
      action: "respond",
      threadId,
      turnItemId,
      answer: { type: "save", values: { value: "  ghp_secret  " } },
    });
    expect(saved.structuredContent).toEqual({ status: "saved" });
    const declined = yield* call(client(), {
      action: "respond",
      threadId,
      turnItemId,
      answer: { type: "decline" },
    });
    expect(declined.structuredContent).toEqual({ status: "declined" });
    // Trimmed as the app's own answers are.
    expect(answers.map((answer) => answer.answer)).toEqual([
      { type: "save", secret: "ghp_secret" },
      { type: "decline" },
    ]);
    const blank = yield* call(client(), {
      action: "respond",
      threadId,
      turnItemId,
      answer: { type: "save", values: { value: "   " } },
    });
    expect(textOf(blank)).toBe("The value for value is empty.");
    expect(answers).toHaveLength(2);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  {
    name: "an agent in a thread",
    scope: {
      ...client(),
      requestNamespace: "provider-session",
      thread: {
        threadId: ThreadId.make("thread-agent"),
        providerSessionId: "provider-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
    },
    refusal: "Tool 't3_secret_request' not found",
  },
  {
    name: "a client without the scope",
    scope: client({ secretsAnswer: false }),
    refusal: "Tool 't3_secret_request' not found",
  },
  {
    name: "a peer link",
    scope: client({ linked: true }),
    refusal: expect.stringContaining("secrets:answer scope"),
  },
  {
    name: "a read-only client",
    scope: client({ access: "read-only" }),
    refusal: expect.stringContaining("read-only access"),
  },
] as const)("$name cannot answer a secret card", ({ scope, refusal }) => {
  const { answers, layer } = setup();
  return Effect.gen(function* () {
    const result = yield* call(scope as McpInvocationContext.McpInvocationScope, {
      action: "respond",
      threadId,
      turnItemId,
      answer: { type: "save", values: { value: "ghp_secret" } },
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            isError: true,
            content: [{ type: "text", text: error.message }],
          }),
        ),
      ),
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toEqual(refusal);
    expect(textOf(result)).not.toContain("ghp_secret");
    expect(answers).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("a client below the thread's modes cannot answer its cards", () => {
  const { answers, layer } = setup({ runtimeMode: "full-access" });
  return Effect.gen(function* () {
    const result = yield* call(client({ access: "approval-required" }), {
      action: "respond",
      threadId,
      turnItemId,
      answer: { type: "save", values: { value: "ghp_secret" } },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("above this caller's");
    expect(answers).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("is hidden from every caller but an approved outside client", () =>
  Effect.gen(function* () {
    const visibleTo = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.sync(McpInvocationContextModule.hiddenUnlessSecretsAnswer).pipe(
        Effect.provideService(McpInvocationContextModule.McpInvocationContext, scope),
      );
    expect(yield* visibleTo(client())).toBe(true);
    expect(yield* visibleTo(client({ secretsAnswer: false }))).toBe(false);
    expect(
      yield* visibleTo({
        ...client(),
        thread: {
          threadId,
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      }),
    ).toBe(false);
  }),
);
