import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { pluginThreadPosters } from "../plugins/pluginState";
import { Switch } from "../ui/switch";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

/**
 * Plugins that can post messages into this thread, each with its own switch. Shown only when an
 * enabled plugin posts, or this thread still allows one that stopped.
 */
export function ThreadPluginPosting(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    pluginThreadPosters.state({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const set = useAtomCommand(pluginThreadPosters.set);
  const canChange = useAtomValue(pluginThreadPosters.set.permissionAtom(props.environmentId));
  const [busy, setBusy] = useState<string | null>(null);
  const posters = query.data ?? [];
  if (posters.length === 0) return null;
  return (
    <ThreadDetailsSection headingId="thread-plugin-posting" title={gt("Plugin messages")}>
      <div>
        <p className="px-2.5 pb-1.5 text-xs text-muted-foreground">
          <T>Plugins switched on here can post messages that start or queue a turn.</T>
        </p>
        <ul className="flex flex-col">
          {posters.map((poster) => (
            <li
              key={poster.pluginId}
              className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1"
            >
              <span className="min-w-0 truncate text-xs">
                {poster.connected
                  ? poster.pluginId
                  : gt("{plugin} · not running", { plugin: poster.pluginId })}
              </span>
              <Switch
                checked={poster.allowed}
                disabled={!canChange || busy !== null}
                aria-label={gt("Let {plugin} post into this thread", { plugin: poster.pluginId })}
                onCheckedChange={async (checked) => {
                  setBusy(poster.pluginId);
                  // A failure is reported by the command itself and settles as a result.
                  await set({
                    environmentId: props.environmentId,
                    input: {
                      threadId: props.threadId,
                      pluginId: poster.pluginId,
                      allowed: Boolean(checked),
                    },
                  });
                  setBusy(null);
                }}
              />
            </li>
          ))}
        </ul>
      </div>
    </ThreadDetailsSection>
  );
}
