import {
  CommandId,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2InternalCommand,
  type RunAttemptId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";

type DeliveryRecord = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "message.delivery.record" }
>;

/** The `sending` write found a newer revision; the call must carry this message instead. */
export class MessageRevisionChanged {
  readonly _tag = "MessageRevisionChanged";
  readonly message: OrchestrationV2ConversationMessage;
  constructor(message: OrchestrationV2ConversationMessage) {
    this.message = message;
  }
}

const revisionChanged = (error: unknown): MessageRevisionChanged | undefined =>
  Predicate.hasProperty(error, "cause") && error.cause instanceof MessageRevisionChanged
    ? error.cause
    : undefined;

/** Overrides how long an adapter call may hold a message's delivery open. Unset: per call. */
export const MessageDeliveryDeadline = Context.Reference<Duration.Duration | undefined>(
  "t3/orchestration-v2/MessageDelivery/MessageDeliveryDeadline",
  { defaultValue: () => undefined },
);

// Calls running in this process. A crash empties it, which is what makes a surviving
// `sending` record mean "unknown" rather than "in flight".
const inFlight = new Map<
  string,
  { readonly key: string; readonly settled: Deferred.Deferred<void> }
>();
const slot = (threadId: ThreadId, messageId: MessageId) => `${threadId}\u0000${messageId}`;

/** True while the call that wrote this `sending` record can still settle it. */
export const isDeliveryInFlight = (threadId: ThreadId, messageId: MessageId, key: string) =>
  inFlight.get(slot(threadId, messageId))?.key === key;

/** Waits until no call carrying the message is running in this process. */
export const awaitDeliverySettled = (threadId: ThreadId, messageId: MessageId) =>
  Effect.suspend(() => {
    const call = inFlight.get(slot(threadId, messageId));
    return call === undefined ? Effect.void : Deferred.await(call.settled);
  });

/**
 * Wraps an adapter call that carries an editable message. The call sends exactly the
 * revision its `sending` record names: that write fails if the message has moved on, and
 * the call then renders the newer revision. A return records `accepted`, a proven refusal
 * `refused`; any other end, or a lost settle, leaves `sending` for reconciliation.
 */
export type MessageDeliveryGuard = <A, E>(input: {
  readonly message: OrchestrationV2ConversationMessage;
  readonly send: (message: OrchestrationV2ConversationMessage) => Effect.Effect<A, E>;
  /** True only when the error proves the provider received no part of the message. */
  readonly refused: (error: E) => boolean;
  /** The error to fail with when the record cannot be written before the call. */
  readonly unrecorded: (cause: unknown) => E;
}) => Effect.Effect<A, E>;

let calls = 0;
const MAX_REVISION_RETRIES = 10;

export const makeMessageDeliveryGuard =
  <DispatchError>(options: {
    readonly dispatch: (command: DeliveryRecord) => Effect.Effect<unknown, DispatchError>;
    readonly threadId: ThreadId;
    /** One adapter call: a run attempt, or a steer. */
    readonly key: string;
    readonly attemptId?: RunAttemptId;
  }): MessageDeliveryGuard =>
  ({ message, send, refused, unrecorded }) =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
      // A retried call writes its own records rather than replaying an earlier call's.
      const call = `${startedAt}-${(calls += 1)}`;
      const record = (
        phase: DeliveryRecord["phase"],
        carried: OrchestrationV2ConversationMessage,
        attempt = 0,
      ) =>
        options
          .dispatch({
            type: "message.delivery.record",
            commandId: CommandId.make(
              `command:message-delivery:${options.key}:${call}:${phase}:${attempt}`,
            ),
            threadId: options.threadId,
            messageId: carried.id,
            revisionId: carried.editRevision?.id ?? null,
            text: carried.text,
            key: options.key,
            ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
            phase,
          })
          .pipe(
            Effect.retry({
              schedule: Schedule.exponential("50 millis"),
              times: 5,
              while: (error) => revisionChanged(error) === undefined,
            }),
          );
      const reserve = (
        carried: OrchestrationV2ConversationMessage,
        attempt: number,
      ): Effect.Effect<OrchestrationV2ConversationMessage, DispatchError> =>
        record("sending", carried, attempt).pipe(
          Effect.as(carried),
          Effect.catch((error) => {
            const changed = revisionChanged(error);
            return changed === undefined || attempt >= MAX_REVISION_RETRIES
              ? Effect.fail(error)
              : reserve(changed.message, attempt + 1);
          }),
        );
      const id = slot(options.threadId, message.id);
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const settled = yield* Deferred.make<void>();
          inFlight.set(id, { key: options.key, settled });
          return yield* Effect.gen(function* () {
            const carried = yield* reserve(message, 0).pipe(Effect.mapError(unrecorded));
            const exit = yield* Effect.exit(restore(send(carried)));
            const failure = Exit.isFailure(exit)
              ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
              : undefined;
            const phase = Exit.isSuccess(exit)
              ? "accepted"
              : failure !== undefined && refused(failure)
                ? "refused"
                : undefined;
            if (phase !== undefined) {
              yield* record(phase, carried).pipe(
                Effect.catch((cause) =>
                  Effect.logError("Could not settle a message delivery record", {
                    threadId: options.threadId,
                    messageId: message.id,
                    key: options.key,
                    phase,
                    cause,
                  }),
                ),
              );
            }
            return yield* exit;
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                if (inFlight.get(id)?.settled === settled) inFlight.delete(id);
                return Deferred.succeed(settled, undefined);
              }),
            ),
          );
        }),
      );
    });
