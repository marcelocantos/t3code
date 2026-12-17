import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const adapter = {
  instanceId,
  driver,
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
const red = "please move the red square to the left side now";
const blue = "please move the blue square to the left side now";
const green = "please move the green square to the left side now";
const redToBlue =
  "📐✏️ Web: «please move the red square to…» please move the [red→blue] square to the …";
const blueToGreen =
  "📐✏️ Web: «please move the blue square to…» please move the [blue→green] square to the …";

it.live.each([
  "before the read",
  "during open",
  "during acceptance",
  "after start",
  "two edits",
  "during steering acceptance",
] as const)("delivers exactly the intended text for %s", (moment) =>
  Effect.gen(function* () {
    const openEntered = yield* Deferred.make<void>();
    const finishOpen = yield* Deferred.make<void>();
    const finishAcceptance = yield* Deferred.make<void>();
    const steerEntered = yield* Deferred.make<void>();
    const steerId = MessageId.make(`message:edit:${moment}:steer`);
    const deliveries: string[] = [];
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(openEntered, undefined);
          yield* Deferred.await(finishOpen);
          const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: input.runtimePolicy.cwd ?? "/fallback",
              model: input.modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(queue),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: String(threadId), strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                deliveries.push(turn.message.text);
                const startedAt = yield* DateTime.now;
                yield* Queue.offer(queue, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: String(turn.attemptId),
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt,
                    completedAt: null,
                  },
                });
                if (moment === "during acceptance") yield* Deferred.await(finishAcceptance);
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                deliveries.push(turn.message.text);
                if (turn.message.messageId === steerId) {
                  yield* Deferred.succeed(steerEntered, undefined);
                  yield* Deferred.await(finishAcceptance);
                }
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
            rollbackThread: () => Effect.die("unused rollbackThread"),
            forkThread: () => Effect.die("unused forkThread"),
          } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
        }),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`thread:edit:${moment}`);
      const messageId = MessageId.make(`message:edit:${moment}`);
      const edit = (text: string, suffix: string, target = messageId) =>
        orchestrator.dispatch({
          type: "message.edit",
          commandId: CommandId.make(`command:edit:${moment}:${suffix}`),
          threadId,
          messageId: target,
          text,
          device: "Web",
          ...authored,
        });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:edit:create:${moment}`),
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
        commandId: CommandId.make(`command:edit:send:${moment}`),
        threadId,
        messageId,
        text: moment === "during steering acceptance" ? "keep the session open" : red,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      if (moment === "before the read") yield* edit(blue, "first");

      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const start = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(openEntered);
      if (moment === "during open") yield* edit(blue, "first");
      yield* Deferred.succeed(finishOpen, undefined);
      yield* Fiber.join(running);
      if (moment === "during acceptance") {
        yield* edit(blue, "first");
        assert.deepEqual(deliveries, [red]);
        yield* Deferred.succeed(finishAcceptance, undefined);
      }
      yield* Fiber.join(start);
      if (moment === "during steering acceptance") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:edit:steer"),
          threadId,
          messageId: steerId,
          text: red,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          ...authored,
        });
        const steer = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(steerEntered);
        yield* edit(blue, "first", steerId);
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(before.messages.some((message) => message.correctsMessageId === steerId));
        yield* Deferred.succeed(finishAcceptance, undefined);
        yield* Fiber.join(steer);
        assert.deepEqual(deliveries, ["keep the session open", red, redToBlue]);
        return;
      }
      if (moment === "after start" || moment === "two edits") {
        yield* edit(blue, "first");
        if (moment === "two edits") {
          yield* edit(green, "second");
          yield* edit(green, "second");
        }
        yield* worker.drain();
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const edited = projection.messages.find((message) => message.id === messageId);
      assert.equal(edited?.originalText, red);
      const prompt = projection.runs.find((run) => run.userMessageId === messageId)?.promptDelivery;
      assert.equal(prompt?.revision.messageId, messageId);
      if (moment === "before the read" || moment === "during open") {
        assert.equal(prompt?.revision.revisionId, edited?.editRevision?.id);
        assert.deepEqual(deliveries, [blue]);
        assert.isFalse(
          projection.messages.some((message) => message.correctsMessageId === messageId),
        );
      } else {
        assert.isNull(prompt?.revision.revisionId);
        assert.deepEqual(
          deliveries,
          moment === "two edits" ? [red, redToBlue, blueToGreen] : [red, redToBlue],
        );
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `message-edit-${moment.replaceAll(" ", "-")}` },
          registry,
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.layer(layerTest)("message.edit", (it) => {
  it.effect("keeps the original and saves the new text before any provider delivery", () =>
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
      assert.isUndefined(note);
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
