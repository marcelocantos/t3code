import {
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  type SecretRequestAnswerInput,
  type SecretRequestError,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readThread } from "../../threadAccess.ts";
import { SecretRequestToolkit, SINGLE_VALUE_FIELD } from "./tools.ts";

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const readCards = (threadId: ThreadId) =>
  readThread(threadId, ["turnItems"], { turnItemTypes: ["secret_request"], messageRoles: [] }).pipe(
    Effect.map(({ projection }) =>
      projection.turnItems.filter(
        (item): item is SecretRequestItem => item.type === "secret_request",
      ),
    ),
  );

const readCard = Effect.fn("mcp.secretRequest.readCard")(function* (
  threadId: ThreadId,
  turnItemId: TurnItemId | undefined,
) {
  if (turnItemId === undefined) return yield* invalid("Pass turnItemId, from action list.");
  const card = (yield* readCards(threadId)).find((item) => item.id === turnItemId);
  if (card === undefined)
    return yield* invalid("No secret request has that turnItemId in this thread.");
  return card;
});

/** Fixed text per reason: an answer's failure never carries what was sent. */
const answerFailure = (error: SecretRequestError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "agent_stopped"
        ? "parent_not_active"
        : error.reason === "not_found" ||
            error.reason === "already_answered" ||
            error.reason === "fields_mismatch"
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

/**
 * The card's values by field. A card without `fields` takes one value, named `value`. Values are
 * trimmed as the app's own answers are; what was sent is never named in a refusal.
 */
const answerFor = Effect.fnUntraced(function* (
  card: SecretRequestItem,
  values: Readonly<Record<string, string>>,
): Effect.fn.Return<SecretRequestAnswerInput["answer"], OrchestratorMcpFailure> {
  const expected = card.fields?.map((field) => field.name) ?? [SINGLE_VALUE_FIELD];
  const names = Object.keys(values);
  if (names.length !== expected.length || !expected.every((name) => Object.hasOwn(values, name))) {
    return yield* invalid(`Answer with exactly these values: ${expected.join(", ")}.`);
  }
  const trimmed: Record<string, string> = {};
  for (const name of expected) {
    const value = values[name]!.trim();
    if (value.length === 0) return yield* invalid(`The value for ${name} is empty.`);
    trimmed[name] = value;
  }
  return card.fields === undefined
    ? { type: "save", secret: trimmed[SINGLE_VALUE_FIELD]! }
    : { type: "save", values: trimmed };
});

export const layer = McpToolAccess.toLayer(SecretRequestToolkit, {
  t3_secret_request: McpToolAccess.answersSecrets(
    (input) => input.threadId,
    (input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const cards = yield* readCards(input.threadId);
          return {
            requests: cards
              .filter((card) => card.secretStatus === "pending")
              .map((card) => ({ turnItemId: card.id, label: card.label })),
          };
        }
        const card = yield* readCard(input.threadId, input.turnItemId);
        if (input.action === "read") {
          return {
            turnItemId: card.id,
            label: card.label,
            reason: card.reason,
            ...(card.url === undefined ? {} : { url: card.url }),
            delivery: card.delivery ?? ("secretRef" as const),
            status: card.secretStatus,
            fields: card.fields?.map((field) => ({
              name: field.name,
              label: field.label,
              ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
              secret: field.secret !== false,
            })) ?? [
              {
                name: SINGLE_VALUE_FIELD,
                label: card.label,
                ...(card.placeholder === undefined ? {} : { placeholder: card.placeholder }),
                secret: true,
              },
            ],
          };
        }
        if (input.answer === undefined) {
          return yield* invalid("Pass answer: {type: save, values} or {type: decline}.");
        }
        // A steering restart or the agent's end closes a card as cancelled; say so, not "answered".
        if (card.secretStatus !== "pending") {
          return yield* invalid(`This secret request is no longer pending: ${card.secretStatus}.`);
        }
        const answer: SecretRequestAnswerInput["answer"] =
          input.answer.type === "decline"
            ? { type: "decline" }
            : yield* answerFor(card, Redacted.value(input.answer.values));
        const secretRequests = yield* SecretRequests.SecretRequests;
        yield* secretRequests
          .answer({ threadId: input.threadId, turnItemId: card.id, answer })
          .pipe(Effect.mapError(answerFailure));
        return { status: answer.type === "decline" ? ("declined" as const) : ("saved" as const) };
      }),
  ),
});
