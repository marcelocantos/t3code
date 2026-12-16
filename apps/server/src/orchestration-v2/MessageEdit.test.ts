import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("The edit test does not start a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "message-edit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const authored = { createdBy: "user" as const, creationSource: "web" as const };

it.layer(layerTest)("message.edit", (it) => {
  it.effect("stores the original and the new text, and tells the agent with a word-diff note", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:message-edit");
      const messageId = MessageId.make("message:sent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:message-edit"),
        threadId,
        projectId: ProjectId.make("project:message-edit"),
        title: "Edit",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...authored,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:message-edit"),
        threadId,
        messageId,
        text: "please move the red square to the left side now",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      yield* orchestrator.dispatch({
        type: "message.edit",
        commandId: CommandId.make("edit:message-edit"),
        threadId,
        messageId,
        text: "please move the blue square to the left side now",
        device: "Web",
        ...authored,
      });

      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
      const edited = messages.find((message) => message.id === messageId);
      const note = messages.find((message) => message.correctsMessageId === messageId);
      assert.equal(edited?.text, "please move the blue square to the left side now");
      assert.equal(edited?.originalText, "please move the red square to the left side now");
      assert.isNotNull(edited?.editedAt ?? null);
      assert.equal(note?.role, "user");
      assert.equal(
        note?.text,
        "📐✏️ Web: «please move the red square to…» please move the [red→blue] square to the …",
      );
      assert.equal(
        messages.filter(
          (message) => message.correctsMessageId === undefined && message.role === "user",
        ).length,
        1,
      );
    }),
  );

  it.effect("replaces a queued message without sending the request a second time", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:queued-edit");
      const messageId = MessageId.make("message:queued");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:queued-edit"),
        threadId,
        projectId: ProjectId.make("project:queued-edit"),
        title: "Queue",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...authored,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start:queued-edit"),
        threadId,
        messageId: MessageId.make("message:active"),
        text: "hold the turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue:queued-edit"),
        threadId,
        messageId,
        text: "please move the red square",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...authored,
      });
      const before = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
      const queued = before.runs.find((run) => run.userMessageId === messageId);
      assert.equal(queued?.status, "queued");

      yield* orchestrator.dispatch({
        type: "message.edit",
        commandId: CommandId.make("edit:queued-edit"),
        threadId,
        messageId,
        text: "please move the blue square",
        device: "Web",
        ...authored,
      });

      const after = yield* projections.getThreadRecords(threadId, ["messages"]);
      const edited = after.messages.find((message) => message.id === messageId);
      assert.equal(edited?.text, "please move the blue square");
      assert.equal(edited?.originalText, "please move the red square");
      assert.isUndefined(after.messages.find((message) => message.correctsMessageId === messageId));
    }),
  );
});
