import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as MessageDelivery from "./MessageDelivery.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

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
const redToBlueInFull = `📐✏️ Web: «please move the red square to…» → ${blue}`;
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
      if (moment === "during acceptance") yield* worker.drain();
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
        // The edit waits for the call, then reaches the agent as one diff from red.
        yield* edit(blue, "first", steerId);
        yield* Deferred.succeed(finishAcceptance, undefined);
        yield* Fiber.join(steer);
        yield* worker.drain();
        assert.deepEqual(deliveries, ["keep the session open", red, redToBlue]);
        const steered = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
          (message) => message.id === steerId,
        );
        assert.deepEqual(steered?.providerDelivery, {
          key: steered?.providerDelivery?.key ?? "",
          revisionId: steered?.editRevision?.id ?? null,
          text: blue,
        });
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
      const run = projection.runs.find((candidate) => candidate.userMessageId === messageId);
      // The record always names the current revision, and the call has settled.
      assert.deepEqual(edited?.providerDelivery, {
        key: run?.activeAttemptId ?? "",
        attemptId: run?.activeAttemptId ?? undefined,
        revisionId: edited?.editRevision?.id ?? null,
        text: edited?.text ?? "",
      });
      if (moment === "before the read" || moment === "during open") {
        assert.deepEqual(deliveries, [blue]);
        assert.isFalse(
          projection.messages.some((message) => message.correctsMessageId === messageId),
        );
      } else {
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

// Delivery is a fact rebuilt from durable records. Each case loses the in-memory
// acknowledgement a different way; a later edit must still reach the agent.

it.live.each([
  "a crash after acceptance and before the receipt",
  "a failure while dispatching the receipt",
  "a stop before the provider records the prompt",
  "a receipt from an attempt that is no longer active",
  "a steer whose receipt is lost",
] as const)("keeps an edit after %s", (loss) =>
  Effect.gen(function* () {
    const delivered = yield* Deferred.make<void>();
    const steerId = MessageId.make(`message:loss:${loss}:steer`);
    const steering = loss === "a steer whose receipt is lost";
    const deliveries: string[] = [];
    const failReceiptsAtFirst = loss === "a failure while dispatching the receipt" || steering;
    let staleAttempt = false;
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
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
                const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                const dropped = loss === "a stop before the provider records the prompt";
                yield* Queue.offer(queue, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: String(turn.attemptId),
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: dropped ? "interrupted" : "running",
                    startedAt,
                    completedAt: dropped ? startedAt : null,
                    ...(dropped ? { promptDropped: true as const } : {}),
                  },
                });
                if (dropped) {
                  // Codex acknowledged turn/start, then a stop landed before it recorded the prompt.
                  yield* Queue.offer(queue, {
                    type: "turn.terminal",
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId,
                    runOrdinal: turn.runOrdinal,
                    status: "interrupted",
                    failure: null,
                    threadDisposition: "reusable",
                    promptDropped: true,
                  });
                }
                if (loss === "a receipt from an attempt that is no longer active") {
                  staleAttempt = true;
                }
                if (loss === "a crash after acceptance and before the receipt") {
                  yield* Deferred.succeed(delivered, undefined);
                  // The process dies here: nothing after the provider's acceptance runs.
                  return yield* Effect.never;
                }
              }),
            steerTurn: (turn) =>
              Effect.sync(() => {
                deliveries.push(turn.message.text);
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
            rollbackThread: () => Effect.die("unused rollbackThread"),
            forkThread: () => Effect.die("unused forkThread"),
          } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
        }),
    });
    const slug = loss.replaceAll(" ", "-");
    // One database for the harness and the test, so the test can refuse receipt writes.
    const lossDatabase = SqlitePersistence.layerMemory;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      // The harness runs the real effect worker, so a lost receipt is a refused write: every
      // delivery record except `sending` fails while the flag is set.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TABLE fail_receipts (enabled INTEGER NOT NULL)`;
      yield* sql`INSERT INTO fail_receipts (enabled) VALUES (${failReceiptsAtFirst ? 1 : 0})`;
      yield* sql`
        CREATE TEMP TRIGGER fail_receipt_writes BEFORE INSERT ON orchestration_events
        WHEN NEW.event_type = 'message.delivery-updated'
          AND json_extract(NEW.payload_json, '$.delivery.sending') IS NOT 1
          AND (SELECT enabled FROM fail_receipts) = 1
        BEGIN SELECT RAISE(ABORT, 'Simulated receipt failure'); END
      `;
      const threadId = ThreadId.make(`thread:loss:${slug}`);
      const messageId = MessageId.make(`message:loss:${slug}`);
      const target = steering ? steerId : messageId;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:loss:create:${slug}`),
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
        commandId: CommandId.make(`command:loss:send:${slug}`),
        threadId,
        messageId,
        text: steering ? "keep the session open" : red,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" &&
              event.payload.status ===
                (loss === "a stop before the provider records the prompt"
                  ? "interrupted"
                  : "running"),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      if (loss === "a crash after acceptance and before the receipt") {
        const start = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(delivered);
        yield* Fiber.interrupt(start);
        // A restart ends the rows the dead process held.
        yield* (yield* EffectOutbox.EffectOutboxV2).reconcileAfterProcessLoss;
      } else {
        yield* worker.drain();
      }
      staleAttempt = false;
      yield* Fiber.join(running);
      if (steering) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:loss:steer:${slug}`),
          threadId,
          messageId: steerId,
          text: red,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          ...authored,
        });
        yield* worker.drain();
      }
      assert.deepEqual(deliveries, steering ? ["keep the session open", red] : [red]);
      yield* sql`UPDATE fail_receipts SET enabled = 0`;

      yield* orchestrator.dispatch({
        type: "message.edit",
        commandId: CommandId.make(`command:loss:edit:${slug}`),
        threadId,
        messageId: target,
        text: blue,
        device: "Web",
        ...authored,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const notes = projection.messages.filter((message) => message.correctsMessageId === target);
      if (loss === "a stop before the provider records the prompt") {
        // The agent never had the request, so a word diff of it would mean nothing.
        assert.deepEqual(
          notes.map((note) => note.text),
          [],
        );
        assert.isNull(
          projection.messages.find((message) => message.id === target)?.providerDelivery ?? null,
        );
        return;
      }
      assert.equal(notes.length, 1, "the edit must reach the agent");
      if (loss === "a crash after acceptance and before the receipt") {
        // The stored provider turn proves the agent had red, so the note is a diff.
        assert.equal(notes[0]?.text, redToBlue);
        return;
      }
      yield* worker.drain();
      assert.deepEqual(
        deliveries,
        steering ? ["keep the session open", red, redToBlueInFull] : [red, redToBlue],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          ProviderReplayHarness.layerWithRegistry({ name: `message-edit-loss-${slug}` }, registry, {
            runEffectWorker: false,
            databaseLayer: lossDatabase,
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (threadId, fields, filter) =>
                store.getThreadRecords(threadId, fields, filter).pipe(
                  Effect.map((records) =>
                    staleAttempt && "runs" in records && "messages" in records
                      ? {
                          ...records,
                          runs: (records.runs as ReadonlyArray<OrchestrationV2Run>).map((run) => ({
                            ...run,
                            activeAttemptId: RunAttemptId.make("attempt:superseded"),
                          })),
                        }
                      : records,
                  ),
                ),
            }),
          }),
          lossDatabase,
        ),
      ),
    );
  }),
);

// The provider holds exactly the revision the delivery record names. An edit can commit at
// any await between the first read of the message and the receipt; each must reach the agent
// exactly once, and a later edit must be a diff from the text the agent really has.
const gaps = [
  "after the read and before the record",
  "after the record and before the call",
  "during the call",
  "after the call and before the receipt",
  "during the call, before a crash",
  "during the call, when the receipt is lost",
] as const;

it.live.each(
  gaps.flatMap((gap) => [
    { gap, path: "prompt" as const },
    { gap, path: "steer" as const },
  ]),
)("keeps one text for an edit $gap of a $path", ({ gap, path }) =>
  Effect.gen(function* () {
    const callEntered = yield* Deferred.make<void>();
    const finishCall = yield* Deferred.make<void>();
    const steering = path === "steer";
    const slug = `${path}-${gap}`.replace(/[^a-z]+/g, "-");
    const threadId = ThreadId.make(`thread:gap:${slug}`);
    const messageId = MessageId.make(`message:gap:${slug}`);
    const steerId = MessageId.make(`message:gap:${slug}:steer`);
    const target = steering ? steerId : messageId;
    const deliveries: string[] = [];
    let armed = false;
    let edited = false;
    const crash = gap === "during the call, before a crash";
    const loseReceipt = gap === "during the call, when the receipt is lost";
    const blocking = gap === "during the call" || crash || loseReceipt;
    const editCommand = (text: string, suffix: string) => ({
      type: "message.edit" as const,
      commandId: CommandId.make(`command:gap:${slug}:${suffix}`),
      threadId,
      messageId: target,
      text,
      device: "Web",
      ...authored,
    });
    const carry = (text: string, messageIdOfCall: MessageId) =>
      Effect.gen(function* () {
        deliveries.push(text);
        if (armed && blocking && messageIdOfCall === target) {
          yield* Deferred.succeed(callEntered, undefined);
          yield* Deferred.await(finishCall);
          if (crash) return yield* Effect.never;
        }
      });
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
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
            ensureThread: ({ threadId: appThreadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: String(appThreadId), strength: "strong" },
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
                const startedAt = yield* DateTime.now;
                yield* Queue.offer(queue, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: { driver, nativeId: String(turn.attemptId), strength: "strong" },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt,
                    completedAt: null,
                  },
                });
                yield* carry(turn.message.text, turn.message.messageId);
              }),
            steerTurn: (turn) => carry(turn.message.text, turn.message.messageId),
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
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:gap:create:${slug}`),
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
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:gap:send:${slug}`),
        threadId,
        messageId,
        text: steering ? "keep the session open" : red,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      if (steering) {
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:gap:steer:${slug}`),
          threadId,
          messageId: steerId,
          text: red,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          ...authored,
        });
      }
      armed = true;
      const call = yield* worker.drain().pipe(Effect.forkScoped);
      if (blocking) {
        yield* Deferred.await(callEntered);
        yield* orchestrator.dispatch(editCommand(blue, "first"));
        edited = true;
        yield* Deferred.succeed(finishCall, undefined);
      }
      if (crash) {
        // The process dies after the provider took the text: only durable state survives.
        yield* Fiber.interrupt(call);
        yield* outbox.reconcileAfterProcessLoss;
      } else {
        yield* Fiber.join(call);
      }
      armed = false;
      if (!steering) yield* Fiber.join(running);
      assert.isTrue(edited, "the edit must have landed in the gap");
      // Durable follow-ups, such as a deferred reconciliation, run here.
      yield* worker.drain();
      yield* orchestrator.dispatch(editCommand(green, "second"));
      yield* worker.drain();
      const lead = steering ? ["keep the session open"] : [];
      // A steer leaves no provider evidence, so after a lost settle the note is whole.
      const unknown = steering && (crash || loseReceipt);
      assert.deepEqual(
        deliveries,
        gap === "after the read and before the record"
          ? [...lead, blue, blueToGreen]
          : [...lead, red, unknown ? redToBlueInFull : redToBlue, blueToGreen],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: `message-edit-gap-${slug}` }, registry, {
          runEffectWorker: false,
          wrapWorkerDispatch: (dispatch) => (command) => {
            if (command.type !== "message.delivery.record" || command.messageId !== target) {
              return dispatch(command);
            }
            const phase = (command as { readonly phase?: string }).phase;
            const editHere =
              !edited &&
              ((gap === "after the read and before the record" && phase === "sending") ||
                (gap === "after the call and before the receipt" && phase === "accepted"));
            if (editHere) {
              edited = true;
              return dispatch(editCommand(blue, "first")).pipe(Effect.andThen(dispatch(command)));
            }
            if (gap === "after the record and before the call" && phase === "sending" && !edited) {
              return dispatch(command).pipe(
                Effect.tap(() =>
                  Effect.suspend(() => {
                    edited = true;
                    return dispatch(editCommand(blue, "first"));
                  }),
                ),
              );
            }
            if (loseReceipt && phase !== "sending") {
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Simulated receipt failure",
                }),
              );
            }
            return dispatch(command);
          },
        }),
      ),
    );
  }),
);

// An edit is owed to the agent whatever became of the call that was to carry the message.
// Each case ends that call a way that once left the edit waiting on a path that never ran.
const owed = [
  "a steer the installed build sent without a record",
  "a steer the provider refused",
  "an edit to a command while the prompt starts",
  "an edit no note could carry",
  "a prompt call that never returns",
  "a steer call that never returns",
  "a crash while the edit is being reconciled",
] as const;

it.live.each(owed)("delivers an edit after %s", (ending) =>
  Effect.gen(function* () {
    const callEntered = yield* Deferred.make<void>();
    const finishCall = yield* Deferred.make<void>();
    const reconcileEntered = yield* Deferred.make<void>();
    const steering = ending.startsWith("a steer");
    const slug = ending.replace(/[^a-z]+/g, "-");
    const threadId = ThreadId.make(`thread:owed:${slug}`);
    const messageId = MessageId.make(`message:owed:${slug}`);
    const steerId = MessageId.make(`message:owed:${slug}:steer`);
    const target = steering ? steerId : messageId;
    const unrecorded = ending === "a steer the installed build sent without a record";
    const refused = ending === "a steer the provider refused";
    const slash = ending === "an edit to a command while the prompt starts";
    const oversized = ending === "an edit no note could carry";
    const hangs = ending.endsWith("that never returns");
    const crash = ending === "a crash while the edit is being reconciled";
    const first = slash ? "/status of the red square" : oversized ? "blue ".repeat(30_000) : blue;
    const deliveries: string[] = [];
    let armed = false;
    let edited = false;
    let blockReconcile = crash;
    const editCommand = (text: string, suffix: string) => ({
      type: "message.edit" as const,
      commandId: CommandId.make(`command:owed:${slug}:${suffix}`),
      threadId,
      messageId: target,
      text,
      device: "Web",
      ...authored,
    });
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const now = yield* DateTime.now;
          // A call that never answers also ignores being told to stop.
          const hang = Effect.gen(function* () {
            yield* Deferred.succeed(callEntered, undefined);
            yield* Effect.uninterruptible(Deferred.await(finishCall));
          });
          const held = (id: MessageId) => armed && id === target && (hangs || crash);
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
            ensureThread: ({ threadId: appThreadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: String(appThreadId), strength: "strong" },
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
                // A provider that never answers reports no turn either.
                if (held(turn.message.messageId) && hangs) return yield* hang;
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
                if (held(turn.message.messageId)) {
                  yield* Deferred.succeed(callEntered, undefined);
                  yield* Deferred.await(finishCall);
                }
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                if (refused && turn.message.messageId === target) {
                  return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                  });
                }
                deliveries.push(turn.message.text);
                if (held(turn.message.messageId)) yield* hang;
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
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:owed:create:${slug}`),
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
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:owed:send:${slug}`),
        threadId,
        messageId,
        text: steering ? "keep the session open" : red,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      if (steering) {
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:owed:steer:${slug}`),
          threadId,
          messageId: steerId,
          text: red,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          ...authored,
        });
      }
      armed = true;
      const lead = steering ? ["keep the session open"] : [];
      const record = () =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map(
              (projection) =>
                projection.messages.find((message) => message.id === target)?.providerDelivery,
            ),
          );
      if (hangs) {
        const call = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(callEntered);
        yield* orchestrator.dispatch(editCommand(blue, "first"));
        // The deadline ends the call; nothing here answers it.
        yield* Fiber.join(call);
        armed = false;
        yield* worker.drain();
        // A prompt that failed leaves no turn to steer, so its note opens the next turn,
        // after that turn's context.
        const sent = () => deliveries.map((text) => text.slice(Math.max(0, text.indexOf("📐✏️"))));
        assert.deepEqual(sent(), [...lead, red, redToBlueInFull]);
        // The answer arrives after the deadline and must change nothing.
        yield* Deferred.succeed(finishCall, undefined);
        yield* Effect.yieldNow;
        yield* worker.drain();
        assert.equal((yield* record())?.text, blue);
        assert.isUndefined((yield* record())?.sending);
        yield* orchestrator.dispatch(editCommand(green, "second"));
        // The second note may wait for the first note's turn to be running.
        const count = deliveries.length;
        yield* worker
          .drain()
          .pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.repeat({ until: () => deliveries.length > count }),
          );
        assert.deepEqual(sent(), [...lead, red, redToBlueInFull, blueToGreen]);
        return;
      }
      if (crash) {
        const call = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(callEntered);
        yield* orchestrator.dispatch(editCommand(blue, "first"));
        yield* Deferred.succeed(finishCall, undefined);
        // The receipt is lost, so only the reconcile row can carry the edit; the process
        // dies while that row runs.
        yield* Deferred.await(reconcileEntered);
        yield* Fiber.interrupt(call);
        armed = false;
        blockReconcile = false;
        yield* outbox.reconcileAfterProcessLoss;
        yield* worker.drain();
        assert.deepEqual(deliveries, [red, redToBlue]);
        return;
      }
      if (refused) {
        const daemon = yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        const steerRows = yield* outbox.listByCommandId(
          CommandId.make(`command:owed:steer:${slug}`),
        );
        yield* Effect.forEach(
          steerRows.filter((row) => row.request.type === "provider-turn.steer"),
          (row) => outbox.awaitSettled(row.id),
          { discard: true },
        );
        yield* Fiber.interrupt(daemon);
      } else {
        yield* worker.drain();
      }
      armed = false;
      if (unrecorded || refused) {
        assert.deepEqual(deliveries, unrecorded ? [...lead, red] : lead);
        assert.isNull((yield* record()) ?? null);
        yield* orchestrator.dispatch(editCommand(blue, "first"));
        yield* worker.drain();
        yield* orchestrator.dispatch(editCommand(green, "second"));
        yield* worker.drain();
        // Nothing shows which text the agent has, so the first note carries all of it.
        assert.deepEqual(deliveries, [
          ...(unrecorded ? [...lead, red] : lead),
          redToBlueInFull,
          blueToGreen,
        ]);
        return;
      }
      yield* Fiber.join(running);
      if (oversized) {
        // No note could carry it, so the edit is refused while the owner can still shorten it.
        const refusal = yield* Effect.exit(orchestrator.dispatch(editCommand(first, "first")));
        assert.isTrue(Exit.isFailure(refusal), "an edit no note can carry must be refused");
        const kept = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(kept.messages.find((message) => message.id === target)?.text, red);
        assert.deepEqual(deliveries, [red]);
        return;
      }
      // The start cannot render the edited text, so it sends what it read and a note follows
      // once the turn it waits for is running.
      yield* worker
        .drain()
        .pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.repeat({ until: () => deliveries.length > 1 }),
        );
      assert.isTrue(edited, "the edit must have landed before the record");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === messageId)?.status,
        "running",
        "the turn must start",
      );
      assert.equal(deliveries[0], red);
      const notes = projection.messages.filter((message) => message.correctsMessageId === target);
      assert.equal(notes.length, 1, "the edit must reach the agent");
      assert.equal((yield* record())?.text, first);
      assert.deepEqual(deliveries, [red, notes[0]!.text]);
    }).pipe(
      // Lets a call that was never answered end with the test.
      Effect.ensuring(Deferred.succeed(finishCall, undefined)),
      Effect.provideService(
        MessageDelivery.MessageDeliveryDeadline,
        hangs ? Duration.millis(200) : undefined,
      ),
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: `message-edit-owed-${slug}` }, registry, {
          runEffectWorker: false,
          wrapWorkerDispatch: (dispatch) => (command) => {
            if (command.type === "message.delivery.reconcile" && blockReconcile) {
              return Deferred.succeed(reconcileEntered, undefined).pipe(
                Effect.andThen(Effect.never),
              );
            }
            if (command.type !== "message.delivery.record" || command.messageId !== target) {
              return dispatch(command);
            }
            const phase = (command as { readonly phase?: string }).phase;
            // The installed build wrote no record around a steer.
            if (unrecorded) return Effect.succeed({ sequence: 0, storedEvents: [] });
            if (slash && phase === "sending" && !edited) {
              edited = true;
              return dispatch(editCommand(first, "first")).pipe(Effect.andThen(dispatch(command)));
            }
            if (crash && phase !== "sending") {
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Simulated receipt failure",
                }),
              );
            }
            return dispatch(command);
          },
        }),
      ),
    );
  }),
);

// Reviewer probes: a never-edited steer that fails once must still arrive, and an
// edit that lands before the steer runs must still reach the agent after one failure.
it.live.each([
  "an ordinary steer that fails once then works",
  "an edit before the steer runs, then one failure",
] as const)("%s still reaches the agent once", (probe) =>
  Effect.gen(function* () {
    const editedBeforeRun = probe === "an edit before the steer runs, then one failure";
    const slug = probe.replace(/[^a-z]+/g, "-");
    const threadId = ThreadId.make(`thread:probe:${slug}`);
    const messageId = MessageId.make(`message:probe:${slug}`);
    const steerId = MessageId.make(`message:probe:${slug}:steer`);
    const deliveries: string[] = [];
    let steerAttempts = 0;
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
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
            ensureThread: ({ threadId: appThreadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: String(appThreadId), strength: "strong" },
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
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                if (turn.message.messageId === steerId) {
                  steerAttempts += 1;
                  if (steerAttempts === 1) {
                    return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: turn.providerTurnId,
                      cause: "transient steer failure",
                    });
                  }
                }
                deliveries.push(turn.message.text);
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
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:probe:create:${slug}`),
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
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:probe:send:${slug}`),
        threadId,
        messageId,
        text: "keep the session open",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:probe:steer:${slug}`),
        threadId,
        messageId: steerId,
        text: red,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
        ...authored,
      });
      if (editedBeforeRun) {
        yield* orchestrator.dispatch({
          type: "message.edit",
          commandId: CommandId.make(`command:probe:edit:${slug}`),
          threadId,
          messageId: steerId,
          text: blue,
          device: "Web",
          ...authored,
        });
      }
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const daemon = yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
      const steerRows = yield* outbox.listByCommandId(
        CommandId.make(`command:probe:steer:${slug}`),
      );
      yield* Effect.forEach(
        steerRows.filter((row) => row.request.type === "provider-turn.steer"),
        (row) => outbox.awaitSettled(row.id),
        { discard: true },
      );
      if (editedBeforeRun) {
        const editRows = yield* outbox.listByCommandId(
          CommandId.make(`command:probe:edit:${slug}`),
        );
        yield* Effect.forEach(
          editRows.filter((row) => row.request.type === "message.delivery.reconcile"),
          (row) => outbox.awaitSettled(row.id),
          { discard: true },
        );
      }
      yield* worker.drain();
      yield* Fiber.interrupt(daemon);
      const carried = deliveries.filter((text) =>
        editedBeforeRun ? text.includes("blue") : text === red,
      );
      assert.equal(carried.length, 1, `${probe}: the intended text must arrive once`);
      if (editedBeforeRun) {
        assert.isFalse(
          deliveries.includes(red),
          "the superseded text must not reach the agent after the edit",
        );
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: `message-edit-probe-${slug}` }, registry, {
          runEffectWorker: false,
        }),
      ),
    );
  }),
);

it.live(
  "steer fails for good (production maxAttempts), message shows Not delivered, owner edits → agent receives the full new text once",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:steer-undelivered-edit");
      const messageId = MessageId.make("message:steer-undelivered-edit");
      const steerId = MessageId.make("message:steer-undelivered-edit:steer");
      const deliveries: string[] = [];
      let steerAttempts = 0;
      const registry = ProviderAdapterRegistry.layerSingle({
        ...adapter,
        openSession: (input) =>
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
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
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(queue),
              ensureThread: ({ threadId: appThreadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: String(appThreadId), strength: "strong" },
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
                }),
              steerTurn: (turn) =>
                Effect.gen(function* () {
                  if (turn.message.messageId === steerId) {
                    steerAttempts += 1;
                    return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: turn.providerTurnId,
                      cause: "steer failed for good",
                    });
                  }
                  deliveries.push(turn.message.text);
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
              rollbackThread: () => Effect.die("unused rollbackThread"),
              forkThread: () => Effect.die("unused forkThread"),
            } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:steer-undelivered-edit:create"),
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
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:steer-undelivered-edit:send"),
          threadId,
          messageId,
          text: "keep the session open",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...authored,
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:steer-undelivered-edit:steer"),
          threadId,
          messageId: steerId,
          text: red,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          ...authored,
        });
        const daemon = yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        const steerRows = yield* outbox.listByCommandId(
          CommandId.make("command:steer-undelivered-edit:steer"),
        );
        yield* Effect.forEach(
          steerRows.filter((row) => row.request.type === "provider-turn.steer"),
          (row) => outbox.awaitSettled(row.id),
          { discard: true },
        );
        const undelivered = () =>
          orchestrator
            .getThreadProjection(threadId)
            .pipe(
              Effect.map((projection) =>
                projection.turnItems.find(
                  (item) => item.type === "user_message" && item.messageId === steerId,
                ),
              ),
            );
        yield* undelivered().pipe(Effect.repeat({ until: (item) => item?.status === "failed" }));
        yield* worker.drain();
        yield* Fiber.interrupt(daemon);
        assert.equal(steerAttempts, 5, "production maxAttempts must exhaust before giving up");
        assert.equal((yield* undelivered())?.status, "failed", "the owner must see Not delivered");
        assert.isFalse(
          deliveries.includes(red),
          "the failed steer must not have reached the agent",
        );
        yield* orchestrator.dispatch({
          type: "message.edit",
          commandId: CommandId.make("command:steer-undelivered-edit:edit"),
          threadId,
          messageId: steerId,
          text: blue,
          device: "Web",
          ...authored,
        });
        yield* worker.drain();
        const carried = deliveries.filter((text) => text.includes("blue"));
        assert.equal(carried.length, 1, "the agent must receive the edited text once");
        assert.equal(
          carried[0],
          redToBlueInFull,
          "an edit after Not delivered must carry the full new text, not a word diff",
        );
        assert.isFalse(
          deliveries.includes(redToBlue),
          "a cut-off word diff would mean the failed steer was treated as received",
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "message-edit-steer-undelivered-edit" },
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

  it.effect("keeps the delivery record when a message update carries a stale copy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stale-delivery");
      const messageId = MessageId.make("message:stale-delivery");
      const attemptId = RunAttemptId.make("attempt:stale-delivery");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stale-delivery"),
        threadId,
        projectId: ProjectId.make("project:message-edit"),
        title: "Stale",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...authored,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:stale-delivery"),
        threadId,
        messageId,
        text: red,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...authored,
      });
      const read = projections
        .getThreadRecords(threadId, ["messages"], { messageIds: [messageId] })
        .pipe(Effect.map(({ messages }) => messages.find((message) => message.id === messageId)));
      const sent = yield* read;
      assert.notOk(sent?.providerDelivery);
      yield* orchestrator.dispatch({
        type: "message.delivery.record",
        commandId: CommandId.make("record:stale-delivery"),
        threadId,
        messageId,
        revisionId: null,
        text: red,
        key: attemptId,
        attemptId,
        phase: "sending",
      });
      const recorded = {
        key: attemptId,
        revisionId: null,
        text: red,
        attemptId,
        sending: true as const,
      };
      assert.deepEqual((yield* read)?.providerDelivery, recorded);
      yield* projections.apply({
        id: EventId.make("event:stale-delivery"),
        type: "message.updated",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: { ...sent!, providerDelivery: null },
      });
      assert.deepEqual((yield* read)?.providerDelivery, recorded);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).messages.find(
          (message) => message.id === messageId,
        )?.providerDelivery,
        recorded,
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
