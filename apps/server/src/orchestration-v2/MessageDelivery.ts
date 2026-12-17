import {
  CommandId,
  type OrchestrationV2AcceptedMessage,
  type OrchestrationV2InternalCommand,
  type RunAttemptId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

type DeliveryRecord = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "message.delivery.record" }
>;

/**
 * Wraps an adapter call that carries an editable message. `sending` commits before the call,
 * or no call is made. A return records `accepted`, a proven refusal `refused`; any other end,
 * or a lost settle, leaves `sending`, which a later edit answers with the full text.
 */
export type MessageDeliveryGuard = <A, E>(input: {
  readonly message: OrchestrationV2AcceptedMessage;
  readonly send: Effect.Effect<A, E>;
  /** True only when the error proves the provider received no part of the message. */
  readonly refused: (error: E) => boolean;
  /** The error to fail with when the record cannot be written before the call. */
  readonly unrecorded: (cause: unknown) => E;
}) => Effect.Effect<A, E>;

let calls = 0;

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
      const record = (phase: DeliveryRecord["phase"]) =>
        options
          .dispatch({
            type: "message.delivery.record",
            commandId: CommandId.make(`command:message-delivery:${options.key}:${call}:${phase}`),
            threadId: options.threadId,
            messageId: message.messageId,
            revisionId: message.revisionId,
            text: message.text,
            key: options.key,
            ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
            phase,
          })
          .pipe(Effect.retry({ schedule: Schedule.exponential("50 millis"), times: 5 }));
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* record("sending").pipe(Effect.mapError(unrecorded));
          const exit = yield* Effect.exit(restore(send));
          const failure = Exit.isFailure(exit)
            ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
            : undefined;
          const phase = Exit.isSuccess(exit)
            ? "accepted"
            : failure !== undefined && refused(failure)
              ? "refused"
              : undefined;
          if (phase !== undefined) {
            yield* record(phase).pipe(
              Effect.catch((cause) =>
                Effect.logError("Could not settle a message delivery record", {
                  threadId: options.threadId,
                  messageId: message.messageId,
                  key: options.key,
                  phase,
                  cause,
                }),
              ),
            );
          }
          return yield* exit;
        }),
      );
    });
