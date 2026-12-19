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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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

/** The provider did not answer in time, so whether it took the message is unknown. */
class MessageDeliveryDeadlineExceeded {
  readonly _tag = "MessageDeliveryDeadlineExceeded";
  readonly message: string;
  constructor(message: string) {
    this.message = message;
  }
}

const mentionsDeadline = (value: unknown): boolean => {
  if (value instanceof MessageDeliveryDeadlineExceeded) return true;
  if (typeof value === "string") return value.includes("The provider did not answer within");
  if (typeof value !== "object" || value === null) return false;
  if (Predicate.hasProperty(value, "message") && mentionsDeadline(value.message)) return true;
  if (Predicate.hasProperty(value, "cause") && mentionsDeadline(value.cause)) return true;
  return false;
};

/** True when the provider never answered, so a retry could duplicate a delivery it already took. */
export const isUnknownDeliveryOutcome = (cause: unknown): boolean =>
  mentionsDeadline(cause) ||
  (Predicate.hasProperty(cause, "error") && mentionsDeadline(cause.error)) ||
  (Predicate.hasProperty(cause, "cause") && mentionsDeadline(cause.cause));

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
 * revision its `sending` record names. A return records `accepted`, a proven refusal
 * `refused`; any other end, a missed deadline or a lost settle leaves `sending` for the
 * reconcile effect, which runs after this call's outbox row has settled.
 */
export type MessageDeliveryGuard = <A, E>(input: {
  readonly message: OrchestrationV2ConversationMessage;
  /** The call carrying this revision, or undefined when only the revision first read fits. */
  readonly send: (message: OrchestrationV2ConversationMessage) => Effect.Effect<A, E> | undefined;
  /** True only when the error proves the provider received no part of the message. */
  readonly refused: (error: E) => boolean;
  /** The error to fail with when the record cannot be written before the call. */
  readonly unrecorded: (cause: unknown) => E;
  /** The error to fail with when the provider misses the deadline; it must not read as refused. */
  readonly unanswered: (cause: MessageDeliveryDeadlineExceeded) => E;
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
    /** How long the provider may take to answer before the call is given up as unknown. */
    readonly deadline: Duration.Duration;
  }): MessageDeliveryGuard =>
  ({ message, send, refused, unrecorded, unanswered }) =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
      // A retried call writes its own records rather than replaying an earlier call's.
      const call = `${startedAt}-${(calls += 1)}`;
      const record = (
        phase: DeliveryRecord["phase"],
        carried: OrchestrationV2ConversationMessage,
        attempt = 0,
        stale = false,
      ) =>
        options
          .dispatch({
            type: "message.delivery.record",
            commandId: CommandId.make(
              `command:message-delivery:${options.key}:${call}:${phase}:${attempt}${stale ? ":stale" : ""}`,
            ),
            threadId: options.threadId,
            messageId: carried.id,
            revisionId: carried.editRevision?.id ?? null,
            text: carried.text,
            key: options.key,
            ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
            phase,
            ...(stale ? { stale: true as const } : {}),
          })
          .pipe(
            Effect.retry({
              schedule: Schedule.exponential("50 millis"),
              times: 5,
              while: (error) => revisionChanged(error) === undefined,
            }),
          );
      type Reserved<A, E> = {
        readonly carried: OrchestrationV2ConversationMessage;
        readonly call: Effect.Effect<A, E>;
      };
      // Writes the record for the newest revision the call can carry. When it can carry only
      // the revision it first read, the record says so and the reconcile effect sends the rest.
      const reserve = <A, E>(
        render: (message: OrchestrationV2ConversationMessage) => Effect.Effect<A, E> | undefined,
        first: Effect.Effect<A, E>,
        carried: OrchestrationV2ConversationMessage,
        attempt: number,
      ): Effect.Effect<Reserved<A, E>, DispatchError> => {
        const rendered = carried === message ? first : render(carried);
        if (rendered === undefined || attempt > MAX_REVISION_RETRIES) {
          return record("sending", message, attempt, true).pipe(
            Effect.as({ carried: message, call: first }),
          );
        }
        return record("sending", carried, attempt).pipe(
          Effect.as({ carried, call: rendered }),
          Effect.catch((error) => {
            const changed = revisionChanged(error);
            return changed === undefined
              ? Effect.fail(error)
              : reserve(render, first, changed.message, attempt + 1);
          }),
        );
      };
      const id = slot(options.threadId, message.id);
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const first = send(message);
          if (first === undefined) {
            return yield* Effect.fail(unrecorded("The call cannot carry the message it read."));
          }
          const deadline = (yield* MessageDeliveryDeadline) ?? options.deadline;
          const settled = yield* Deferred.make<void>();
          inFlight.set(id, { key: options.key, settled });
          return yield* Effect.gen(function* () {
            const reserved = yield* reserve(send, first, message, 0).pipe(
              Effect.mapError(unrecorded),
            );
            // Detached, so a provider that ignores interruption cannot outlast the deadline.
            const fiber = yield* Effect.forkDetach(restore(reserved.call));
            const answered = yield* restore(
              Fiber.await(fiber).pipe(
                Effect.map((exit) => ({ exit })),
                Effect.timeoutOrElse({
                  duration: deadline,
                  orElse: () => Effect.undefined,
                }),
              ),
            ).pipe(Effect.onInterrupt(() => Effect.forkDetach(Fiber.interrupt(fiber))));
            if (answered === undefined) {
              // An answer after this is never recorded: the record stays `sending`.
              yield* Effect.forkDetach(Fiber.interrupt(fiber));
              yield* Effect.logWarning("A provider call carrying a message missed its deadline", {
                threadId: options.threadId,
                messageId: message.id,
                key: options.key,
                deadline: Duration.format(deadline),
              });
              return yield* Effect.fail(
                unanswered(
                  new MessageDeliveryDeadlineExceeded(
                    `The provider did not answer within ${Duration.format(deadline)}.`,
                  ),
                ),
              );
            }
            const { exit } = answered;
            const failure = Exit.isFailure(exit)
              ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
              : undefined;
            const phase = Exit.isSuccess(exit)
              ? "accepted"
              : failure !== undefined && refused(failure)
                ? "refused"
                : undefined;
            if (phase !== undefined) {
              yield* record(phase, reserved.carried).pipe(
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
