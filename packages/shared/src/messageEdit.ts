/**
 * Word-diff note, not a second copy of the request:
 * `📐✏️ <device>: «opening…» [old→new]`, or `«…» → <new text>` when the diff is no shorter.
 */

const EDIT_MARKER = "📐✏️ ";
const QUOTE_WORDS = 6;
const CONTEXT_WORDS = 3;
const DIFF_CELLS = 4_000_000;

export interface RevisionSpan {
  readonly kind: "same" | "added" | "removed";
  readonly text: string;
}

/** Stable keys from where each span sits in the sentence, so identical words stay distinct. */
export function revisionKeys(
  spans: ReadonlyArray<RevisionSpan>,
): ReadonlyArray<{ readonly key: string; readonly span: RevisionSpan }> {
  let at = 0;
  return spans.map((span) => {
    const key = `${span.kind}:${at}:${span.text}`;
    at += span.text.length;
    return { key, span };
  });
}

interface EditSpan {
  readonly equal?: ReadonlyArray<string>;
  readonly old?: ReadonlyArray<string>;
  readonly new?: ReadonlyArray<string>;
}

export function editNote(
  device: string,
  was: string,
  text: string,
  position: string,
  others: ReadonlyArray<ReadonlyArray<string>>,
  /** The agent may not hold the earlier text, so a diff could not be applied. */
  full = false,
): string {
  const oldWords = fields(was);
  const newWords = fields(text);
  const head = `${EDIT_MARKER}${device}: «${quote(oldWords, position, others)} `;
  if (full) return `${head}→ ${text}`;
  const diff = wordDiff(oldWords, newWords);
  if (diff !== null && diff.length < text.length) return head + diff;
  return `${head}→ ${text}`;
}

/** Opening words that name the earlier message, lengthened until they are unique. */
function quote(
  words: ReadonlyArray<string>,
  position: string,
  others: ReadonlyArray<ReadonlyArray<string>>,
): string {
  const limit = Math.min(QUOTE_WORDS, words.length);
  for (let n = limit; ; n += 1) {
    const count = Math.min(n, words.length);
    if (!opensWith(others, words.slice(0, count))) {
      return `${words.slice(0, count).join(" ")}…»`;
    }
    if (count === words.length) break;
  }
  return `${words.join(" ")}…» (#${position})`;
}

function opensWith(
  messages: ReadonlyArray<ReadonlyArray<string>>,
  prefix: ReadonlyArray<string>,
): boolean {
  const key = prefix.join("\u0000");
  return messages.some(
    (message) =>
      message.length >= prefix.length && message.slice(0, prefix.length).join("\u0000") === key,
  );
}

function fields(text: string): string[] {
  return text.split(/\s+/u).filter((word) => word.length > 0);
}

function wordDiff(a: ReadonlyArray<string>, b: ReadonlyArray<string>): string | null {
  const spans = diffSpans(a, b);
  if (spans === null) return null;
  let changedOld = 0;
  let changedNew = 0;
  for (const span of spans) {
    changedOld += span.old?.length ?? 0;
    changedNew += span.new?.length ?? 0;
  }
  if (
    changedOld + changedNew === 0 ||
    Math.max(changedOld, changedNew) * 2 > Math.max(a.length, b.length)
  ) {
    return null;
  }
  const out: string[] = [];
  spans.forEach((span, index) => {
    if (span.equal === undefined) {
      out.push(`[${(span.old ?? []).join(" ")}→${(span.new ?? []).join(" ")}]`);
      return;
    }
    let equal = span.equal;
    if (index === 0) {
      if (equal.length > CONTEXT_WORDS) {
        out.push("…");
        equal = equal.slice(equal.length - CONTEXT_WORDS);
      }
      out.push(...equal);
      return;
    }
    if (index === spans.length - 1) {
      out.push(...equal.slice(0, CONTEXT_WORDS));
      if (equal.length > CONTEXT_WORDS) out.push("…");
      return;
    }
    if (equal.length <= CONTEXT_WORDS * 2) {
      out.push(...equal);
      return;
    }
    out.push(...equal.slice(0, CONTEXT_WORDS), "…", ...equal.slice(equal.length - CONTEXT_WORDS));
  });
  return out.join(" ");
}

function diffSpans(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): ReadonlyArray<EditSpan> | null {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if ((midA.length + 1) * (midB.length + 1) > DIFF_CELLS) return null;

  const lcs: number[][] = Array.from({ length: midA.length + 1 }, () =>
    Array.from({ length: midB.length + 1 }, () => 0),
  );
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    const row = lcs[i]!;
    const next = lcs[i + 1]!;
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      row[j] = midA[i] === midB[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }

  const spans: EditSpan[] = [];
  if (prefix > 0) spans.push({ equal: a.slice(0, prefix) });
  let change: { old: string[]; new: string[] } | null = null;
  const flush = () => {
    if (change === null) return;
    spans.push(change);
    change = null;
  };
  const extend = () => {
    change ??= { old: [], new: [] };
    return change;
  };
  let i = 0;
  let j = 0;
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
      flush();
      const start = i;
      while (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        i += 1;
        j += 1;
      }
      spans.push({ equal: midA.slice(start, i) });
    } else if (i < midA.length && (j === midB.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      extend().old.push(midA[i]!);
      i += 1;
    } else {
      extend().new.push(midB[j]!);
      j += 1;
    }
  }
  flush();
  if (suffix > 0) spans.push({ equal: a.slice(a.length - suffix) });
  return spans;
}

/** Latest text by default. The diff is local view state: pass `diffOpen` from the control that toggles it. */
export function messageEditView(input: {
  readonly text: string;
  readonly originalText?: string;
  readonly diffOpen: boolean;
}): {
  readonly text: string;
  readonly marker: "edited" | null;
  readonly spans: ReadonlyArray<RevisionSpan> | null;
} {
  if (input.originalText === undefined || input.originalText === input.text) {
    return { text: input.text, marker: null, spans: null };
  }
  return {
    text: input.text,
    marker: "edited",
    spans: input.diffOpen ? revisionSpans(input.originalText, input.text) : null,
  };
}

/** Word diff that keeps the spaces between words, for the optional in-place view. */
function revisionSpans(before: string, after: string): ReadonlyArray<RevisionSpan> {
  const oldTokens = tokens(before);
  const newTokens = tokens(after);
  const spans = diffSpans(oldTokens, newTokens);
  if (spans === null) {
    return [
      { kind: "removed", text: before },
      { kind: "added", text: after },
    ];
  }
  const raw: RevisionSpan[] = [];
  for (const span of spans) {
    if (span.equal !== undefined) {
      raw.push({ kind: "same", text: span.equal.join("") });
      continue;
    }
    const removed = (span.old ?? []).join("");
    const added = (span.new ?? []).join("");
    if (removed.length > 0) raw.push({ kind: "removed", text: removed });
    if (added.length > 0) raw.push({ kind: "added", text: added });
  }
  const merged: RevisionSpan[] = [];
  for (const span of raw) {
    const previous = merged.at(-1);
    if (previous?.kind === span.kind) {
      merged[merged.length - 1] = { kind: span.kind, text: previous.text + span.text };
    } else if (span.text.length > 0) {
      merged.push(span);
    }
  }
  return merged;
}

function tokens(text: string): string[] {
  return text.match(/\s+|\S+/gu) ?? [];
}

const AMENDMENT = /^JEVONS-AMEND (\S+)\n([\s\S]*)$/;
const AMENDMENT_PREFIX = "JEVONS-AMEND ";

export interface RevisionItem {
  readonly type: string;
  readonly messageId?: string | undefined;
  readonly text?: string | undefined;
  readonly streaming?: boolean | undefined;
  readonly status?: string | undefined;
  readonly correctsMessageId?: string | undefined;
  readonly originalText?: string | undefined;
}

export function isMessageRevisionRow(item: RevisionItem): boolean {
  return (
    (item.type === "user_message" && item.correctsMessageId !== undefined) ||
    (item.type === "assistant_message" && item.text?.startsWith(AMENDMENT_PREFIX) === true)
  );
}

/**
 * One message on screen. A correction note is dropped. An assistant reply that
 * opens `JEVONS-AMEND <messageId>` replaces that reply and keeps the first text
 * for the optional diff. A note whose target is missing stays, so it is not lost.
 */
export function foldRevisionRows<Row extends { readonly item: RevisionItem }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  let changed = false;
  const byMessageId = new Map<string, number>();
  const next: Row[] = [];
  for (const row of rows) {
    const item = row.item;
    if (item.type === "user_message" && item.correctsMessageId !== undefined) {
      changed = true;
      continue;
    }
    if (item.type === "assistant_message") {
      const text = item.text ?? "";
      const amendment = item.streaming === true ? null : AMENDMENT.exec(text);
      if (item.streaming === true && text.startsWith(AMENDMENT_PREFIX)) {
        changed = true;
        continue;
      }
      if (amendment !== null && item.status === "completed") {
        const targetId = amendment[1]!;
        const body = amendment[2] ?? "";
        const index = byMessageId.get(targetId);
        const target = index === undefined ? undefined : next[index];
        if (
          target?.item.type === "assistant_message" &&
          body.trim().length > 0 &&
          target.item.messageId === targetId
        ) {
          next[index!] = {
            ...target,
            item: {
              ...target.item,
              text: body,
              originalText: target.item.originalText ?? target.item.text ?? "",
            },
          } as Row;
          changed = true;
          continue;
        }
      }
    }
    if (
      (item.type === "user_message" || item.type === "assistant_message") &&
      item.messageId !== undefined
    ) {
      byMessageId.set(item.messageId, next.length);
    }
    next.push(row);
  }
  return changed ? next : rows;
}
