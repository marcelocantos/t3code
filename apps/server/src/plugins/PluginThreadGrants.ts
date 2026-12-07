import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { DiscoveredPluginId, ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { ServerConfig } from "../config.ts";

/** Room for every thread a user keeps subscribed, without letting the file grow unbounded. */
const MAX_GRANTS = 2_000;

const Grant = Schema.Struct({ pluginId: DiscoveredPluginId, threadId: ThreadId });
export type PluginThreadGrant = typeof Grant.Type;
const GrantFile = Schema.Struct({
  version: Schema.Literal(1),
  grants: Schema.Array(Grant).check(Schema.isMaxLength(MAX_GRANTS)),
});
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(GrantFile));
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(GrantFile));

export class PluginThreadGrantsStorageError extends Schema.TaggedError<PluginThreadGrantsStorageError>()(
  "PluginThreadGrantsStorageError",
  {},
) {}

const same = (a: PluginThreadGrant, b: PluginThreadGrant) =>
  a.pluginId === b.pluginId && a.threadId === b.threadId;

/**
 * Which threads let which plugin post into them. A thread grants each plugin on its own; the grant
 * outlives restarts and the plugin being disabled, so re-enabling a plugin restores its threads.
 */
export class PluginThreadGrants extends Context.Service<
  PluginThreadGrants,
  {
    /** Every grant now and whenever one changes. */
    readonly changes: Stream.Stream<ReadonlyArray<PluginThreadGrant>>;
    readonly isAllowed: (grant: PluginThreadGrant) => Effect.Effect<boolean>;
    readonly set: (
      grant: PluginThreadGrant,
      allowed: boolean,
    ) => Effect.Effect<void, PluginThreadGrantsStorageError>;
  }
>()("t3/plugins/PluginThreadGrants") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const filePath = path.join(config.stateDir, "plugin-thread-grants.json");

  const initial = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(filePath))) return [] as ReadonlyArray<PluginThreadGrant>;
    const file = yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeFile));
    return file.grants.filter(
      (grant, index) => file.grants.findIndex((other) => same(other, grant)) === index,
    );
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("ignoring unreadable plugin thread grants", { cause }).pipe(
        Effect.as([] as ReadonlyArray<PluginThreadGrant>),
      ),
    ),
  );
  const state = yield* SubscriptionRef.make(initial);
  const lock = yield* Semaphore.make(1);

  const set: PluginThreadGrants["Service"]["set"] = (grant, allowed) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        const has = current.some((other) => same(other, grant));
        if (has === allowed) return;
        const next = allowed ? [...current, grant] : current.filter((other) => !same(other, grant));
        if (next.length > MAX_GRANTS) return yield* new PluginThreadGrantsStorageError();
        yield* encodeFile({ version: 1, grants: next }).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.tapError((cause) =>
            Effect.logWarning("saving plugin thread grants failed", { cause }),
          ),
          Effect.mapError(() => new PluginThreadGrantsStorageError()),
        );
        yield* SubscriptionRef.set(state, next);
      }),
    );

  return PluginThreadGrants.of({
    changes: SubscriptionRef.changes(state),
    isAllowed: Effect.fn("PluginThreadGrants.isAllowed")(function* (grant) {
      return (yield* SubscriptionRef.get(state)).some((other) => same(other, grant));
    }),
    set,
  });
});

export const layer = Layer.effect(PluginThreadGrants, make);
