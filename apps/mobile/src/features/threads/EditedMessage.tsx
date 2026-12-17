import { messageEditView, revisionKeys, type RevisionSpan } from "@t3tools/shared/messageEdit";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { TextInput, View } from "react-native";

import { Button } from "../../components/ui/Button";
import { AppText } from "../../components/ui/AppText";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";

interface SentMessage {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
}

interface EditedMessageProps extends SentMessage {
  readonly originalText?: string;
  readonly marker: "edited" | "amended";
  readonly canEdit?: boolean;
  readonly children: ReactNode;
}

/** Keep the ordinary message tree as-is when there is no control to show. */
export function EditedMessage(props: EditedMessageProps) {
  if (
    props.canEdit !== true &&
    (props.originalText === undefined || props.originalText === props.text)
  ) {
    return props.children;
  }
  return <MessageEditControls {...props} />;
}

function MessageEditControls(props: EditedMessageProps) {
  const gt = useGT();
  const [diffOpen, setDiffOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  if (editing && props.canEdit === true) {
    return <MessageEditForm {...props} onClose={() => setEditing(false)} />;
  }
  const view = messageEditView({
    text: props.text,
    ...(props.originalText === undefined ? {} : { originalText: props.originalText }),
    diffOpen,
  });
  return (
    <>
      {view.spans === null ? props.children : <RevisionDiff spans={view.spans} />}
      <View className="mt-3 flex-row items-center gap-4">
        {view.marker !== null ? (
          <AppText
            accessibilityRole="button"
            onPress={() => setDiffOpen((open) => !open)}
            className="text-xs font-medium underline"
          >
            {props.marker === "amended" ? gt("amended") : gt("edited")}
          </AppText>
        ) : null}
        {props.canEdit === true ? (
          <AppText
            accessibilityRole="button"
            onPress={() => setEditing(true)}
            className="text-xs font-medium underline"
          >
            {gt("Edit")}
          </AppText>
        ) : null}
      </View>
    </>
  );
}

function MessageEditForm(props: SentMessage & { readonly onClose: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const editSentMessage = useAtomCommand(threadEnvironment.editSentMessage, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState(props.text);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
                props.onClose();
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
          onPress={props.onClose}
        />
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
