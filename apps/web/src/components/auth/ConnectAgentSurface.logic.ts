import {
  type AuthMcpApprovalDecision,
  type AuthMcpApprovalDetails,
  type AuthMcpClientAccess,
  isRuntimeModeAbove,
  parseMcpApprovalCode,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

/**
 * The picker's access, lowered to a managed ceiling: the user's choice, else Auto for a typed
 * code, else Read only, since approving without a code says nothing about what the user wants.
 */
export function resolveMcpAccess(
  requested: AuthMcpClientAccess | null,
  ceiling: AuthMcpApprovalDetails["runtimeModeCeiling"],
  hasCode: boolean,
): AuthMcpClientAccess {
  const access = requested ?? (hasCode ? "auto" : "read-only");
  return access !== "read-only" &&
    ceiling !== undefined &&
    isRuntimeModeAbove(access, ceiling.maxRuntimeMode)
    ? ceiling.maxRuntimeMode
    : access;
}

/** Whether the owner can grant answering secret prompts here: never with a code or read only. */
export function canGrantSecretsAnswer(input: {
  readonly code: string;
  readonly access: AuthMcpClientAccess | null;
  readonly details: AuthMcpApprovalDetails;
}): boolean {
  return (
    input.details.secretsAnswerRequested === true &&
    input.code.trim().length === 0 &&
    input.access !== null &&
    input.access !== "read-only"
  );
}

/**
 * What Approve sends. A typed code is always checked as a code, even when the browser's
 * session could approve, and a level-bound code sends its own level. Null: nothing to send.
 * `secretsAnswer` is sent only where `canGrantSecretsAnswer` allows it.
 */
export function resolveApprovalDecision(input: {
  readonly code: string;
  readonly access: AuthMcpClientAccess;
  readonly details: AuthMcpApprovalDetails;
  readonly secretsAnswer?: boolean;
}): Exclude<AuthMcpApprovalDecision, { readonly _tag: "deny" }> | null {
  const code = input.code.trim();
  if (code.length > 0) {
    return {
      _tag: "pairing-code",
      access: parseMcpApprovalCode(code)?.access ?? input.access,
      code,
    };
  }
  const { csrfToken, oneClickAccess } = input.details;
  if (csrfToken === undefined || !(oneClickAccess ?? []).includes(input.access)) return null;
  return input.secretsAnswer === true && canGrantSecretsAnswer(input)
    ? { _tag: "browser-session", access: input.access, csrfToken, secretsAnswer: true }
    : { _tag: "browser-session", access: input.access, csrfToken };
}

/**
 * The address to send the window to after a decision, or null. Only https, or http on this
 * computer, can carry a sign-in to an agent; anything else, such as `javascript:`, is refused.
 */
export function agentRedirectUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
    ? parsed.toString()
    : null;
}
