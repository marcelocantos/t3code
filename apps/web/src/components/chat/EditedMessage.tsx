import { messageEditView, revisionKeys, type RevisionSpan } from "@t3tools/shared/messageEdit";
import { T, useGT } from "gt-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { Button } from "../ui/button";
import { cn } from "~/lib/utils";

interface EditedMessageBodyProps {
  readonly text: string;
  readonly originalText?: string;
  readonly marker: "edited" | "amended";
  readonly children: ReactNode;
}

/** Latest text, with the diff behind a marker. */
export function EditedMessageBody(props: EditedMessageBodyProps) {
  if (props.originalText === undefined || props.originalText === props.text) return props.children;
  return <MessageRevision {...props} originalText={props.originalText} />;
}

function MessageRevision(props: EditedMessageBodyProps & { readonly originalText: string }) {
  const gt = useGT();
  const [diffOpen, setDiffOpen] = useState(false);
  const { spans } = messageEditView({
    text: props.text,
    originalText: props.originalText,
    diffOpen,
  });
  const label = props.marker === "amended" ? gt("amended") : gt("edited");
  return (
    <div className="flex flex-col items-start gap-2">
      {spans === null ? props.children : <RevisionDiff spans={spans} />}
      <button
        type="button"
        aria-expanded={diffOpen}
        aria-label={diffOpen ? gt("Hide what changed") : gt("Show what changed")}
        onClick={() => setDiffOpen((open) => !open)}
        className="text-xs font-medium underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        {label}
      </button>
    </div>
  );
}

function RevisionDiff(props: { readonly spans: ReadonlyArray<RevisionSpan> }) {
  return (
    <p data-message-revision="">
      {revisionKeys(props.spans).map(({ span, key }) => (
        <span
          key={key}
          className={cn(
            span.kind === "removed" && "line-through opacity-60",
            span.kind === "added" && "font-semibold",
          )}
        >
          {span.text}
        </span>
      ))}
    </p>
  );
}

/** Save and Cancel sit apart so a tap cannot land on the wrong one. */
export function MessageEditForm(props: {
  readonly text: string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onSubmit: (text: string) => void;
}) {
  const gt = useGT();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = data.get("message");
    if (typeof text === "string") props.onSubmit(text);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <textarea
        name="message"
        defaultValue={props.text}
        aria-label={gt("Edited message")}
        rows={4}
        className="w-full resize-y rounded-md bg-background px-2 py-1.5 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      />
      {props.error !== null ? (
        <p className="text-xs text-destructive-foreground">{props.error}</p>
      ) : null}
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" disabled={props.pending}>
          <T>Save</T>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={props.pending}
          onClick={props.onCancel}
        >
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}
