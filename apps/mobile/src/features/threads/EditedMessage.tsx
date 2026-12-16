import { messageEditView, revisionKeys, type RevisionSpan } from "@t3tools/shared/messageEdit";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { TextInput, View } from "react-native";

import { Button } from "../../components/ui/Button";
import { AppText } from "../../components/ui/AppText";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";

/** Latest text, with the diff behind a marker. Open or closed stays in this control. */
export function EditedMessage(props: {
  readonly text: string;
  readonly originalText?: string;
  readonly marker: "edited" | "amended";
  readonly canEdit?: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const editSentMessage = useAtomCommand(threadEnvironment.editSentMessage, {
    reportFailure: false,
  });
  const [diffOpen, setDiffOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(props.text);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = messageEditView({
    text: props.text,
    ...(props.originalText === undefined ? {} : { originalText: props.originalText }),
    diffOpen,
  });
  if (view.marker === null && props.canEdit !== true && !editing) return props.children;

  if (editing) {
    return (
      <View className="gap-3">
        <TextInput
          value={draft}
          onChangeText={setDraft}
          multiline
          accessibilityLabel={gt("Edited message")}
          className="min-h-24 rounded-xl bg-background px-3 py-2 text-base text-foreground"
        />
        {error !== null ? <AppText className="text-sm text-danger">{error}</AppText> : null}
        <View className="flex-row gap-4">
          <Button
            label={gt("Save")}
            tone="primary"
            size="compact"
            loading={pending}
            onPress={() => {
              if (pending) return;
              setPending(true);
              setError(null);
              void editSentMessage({
                environmentId: props.environmentId,
                input: {
                  threadId: props.threadId,
                  messageId: props.messageId,
                  text: draft,
                  device: "Mobile",
                  creationSource: "mobile",
                },
              })
                .then((result) => {
                  if (result._tag === "Failure") {
                    setError(messages(msg("Could not save this edit.")));
                    return;
                  }
                  setEditing(false);
                })
                .catch(() => setError(messages(msg("Could not save this edit."))))
                .finally(() => setPending(false));
            }}
          />
          <Button
            label={gt("Cancel")}
            tone="secondary"
            size="compact"
            disabled={pending}
            onPress={() => {
              setDraft(props.text);
              setError(null);
              setEditing(false);
            }}
          />
        </View>
      </View>
    );
  }

  const label = props.marker === "amended" ? gt("amended") : gt("edited");
  return (
    <View className="gap-3">
      {view.spans === null ? props.children : <RevisionDiff spans={view.spans} />}
      <View className="flex-row items-center gap-4">
        {view.marker !== null ? (
          <AppText
            accessibilityRole="button"
            onPress={() => setDiffOpen((open) => !open)}
            className="text-xs font-medium underline"
          >
            {label}
          </AppText>
        ) : null}
        {props.canEdit === true ? (
          <AppText
            accessibilityRole="button"
            onPress={() => {
              setDraft(props.text);
              setEditing(true);
            }}
            className="text-xs font-medium underline"
          >
            {gt("Edit")}
          </AppText>
        ) : null}
      </View>
    </View>
  );
}

function RevisionDiff(props: { readonly spans: ReadonlyArray<RevisionSpan> }) {
  return (
    <AppText>
      {revisionKeys(props.spans).map(({ span, key }) => (
        <AppText
          key={key}
          className={
            span.kind === "removed"
              ? "line-through opacity-60"
              : span.kind === "added"
                ? "font-semibold"
                : undefined
          }
        >
          {span.text}
        </AppText>
      ))}
    </AppText>
  );
}
