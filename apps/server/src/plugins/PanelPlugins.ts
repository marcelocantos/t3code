// oxlint-disable effecttsgo/node-builtin-import -- Post ids are digests of the plugin's delivery id.
import * as NodeCrypto from "node:crypto";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  CommandId,
  MessageId,
  PanelPluginConfig,
  PluginPanelRequestError,
  type PluginActionResult,
  type PluginCompletionInput,
  type PluginCompletionResult,
  type PluginCompletions,
  type PluginCompletionSourceState,
  pluginCompletionTargets,
  type PluginLink,
  type PluginLinkActivateInput,
  type PluginLinkActivation,
  pluginLinkMatches,
  pluginLinkScheme,
  isPluginReferenceUrl,
  type PluginLinkCard,
  type PluginLinkCardInput,
  type PluginLinkResolution,
  type PluginPanelActionInput,
  type PluginPanelScope,
  type PluginPanelSnapshot,
  type PluginPanelSurfaceInput,
  type PluginPanelTarget,
  type PluginPostErrorCode,
  type PluginPostMessage,
  pluginPostNote,
  type PluginSurface,
  type PluginThreadPoster,
  PluginThreadPostingError,
  type PluginThreadPostingInput,
  type SubscribeEnvironmentPluginPanelsInput,
  type SubscribePluginPanelsInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PluginGateway from "./PluginGateway.ts";
import * as PluginDiscovery from "./PluginDiscovery.ts";
import * as PluginThreadGrants from "./PluginThreadGrants.ts";
import {
  PanelPluginConnection,
  type PluginFrameTarget,
  type PluginProject,
  type PluginRequestFrame,
  type PluginRequestResult,
} from "./PanelPluginConnection.ts";
import { PLUGIN_GATEWAY_PREFIX, pluginRelativePath } from "./PluginGatewaySessions.ts";

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(PanelPluginConfig));
const CONFIGURATION_ERROR: PluginPanelSnapshot = {
  pluginId: "configuration",
  panels: [],
  status: "error",
};
const REQUEST_TIMEOUT = Duration.seconds(10);
/** The user is waiting on a click; past this the client follows the link instead. */
const ACTIVATE_TIMEOUT = Duration.seconds(2);
/** Suggestions arriving later than this are for a query the user has typed past. */
const COMPLETE_TIMEOUT = Duration.seconds(3);

/** Names one delivery of one plugin into one thread; length prefixes keep the parts apart. */
const postDigest = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256")
    .update(parts.map((part) => `${part.length}:${part}`).join(""))
    .digest("hex")
    .slice(0, 32);

const servesScope = (plugin: PanelPluginConfig, scope: PluginPanelScope) =>
  (plugin.scopes ?? ["thread"]).includes(scope);

const notConnected = () => new PluginPanelRequestError({ reason: "not-connected" });
const rejected = (detail: string) => new PluginPanelRequestError({ reason: "rejected", detail });

/** Link patterns count only for plugins the user let serve link cards. */
const pluginLinksOf = (plugin: PanelPluginConfig): ReadonlyArray<PluginLink> =>
  servesScope(plugin, "links")
    ? (plugin.links ?? []).map(({ id, ...link }) => ({ pluginId: plugin.id, linkId: id, ...link }))
    : [];
const isRequestError = Schema.is(PluginPanelRequestError);

/**
 * Link patterns of connected plugins as clients see them. A scheme of a plugin's own references
 * belongs to the first plugin (by id) that claims it; a later claim is dropped, not shared.
 */
export function publishedPluginLinks(
  plugins: ReadonlyArray<PanelPluginConfig>,
): ReadonlyArray<PluginLink> {
  const owners = new Map<string, string>();
  return plugins
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .flatMap(pluginLinksOf)
    .filter((link) => {
      const scheme = "prefix" in link ? pluginLinkScheme(link.prefix) : undefined;
      if (scheme === undefined) return true;
      const owner = owners.get(scheme) ?? link.pluginId;
      owners.set(scheme, owner);
      return owner === link.pluginId;
    });
}

/** Completion sources count only for plugins the user let complete composer queries. */
const pluginCompletionsOf = (
  plugin: PanelPluginConfig,
): ReadonlyArray<PluginCompletionSourceState> =>
  servesScope(plugin, "completions")
    ? (plugin.completions ?? []).map(({ id, ...source }) => ({
        pluginId: plugin.id,
        sourceId: id,
        ...source,
      }))
    : [];

/**
 * Drops suggestions whose link the plugin could not have claimed: only http(s) URLs and its own
 * schemes, never `javascript:` or another plugin's references.
 */
function acceptedCompletions(
  result: PluginCompletionResult,
  ownLinks: ReadonlyArray<PluginLink>,
): PluginCompletionResult {
  const ownSchemes = new Set(
    ownLinks.flatMap((link) =>
      "prefix" in link ? [pluginLinkScheme(link.prefix)].filter((scheme) => !!scheme) : [],
    ),
  );
  const ids = new Set<string>();
  return {
    items: result.items.filter((item) => {
      if (ids.has(item.id)) return false;
      ids.add(item.id);
      if (!("link" in item.insert)) return true;
      const url = item.insert.link.url;
      if (/^https?:\/\/[^\s/?#]+/i.test(url) && !/\s/.test(url)) return true;
      const scheme = isPluginReferenceUrl(url) ? pluginLinkScheme(url) : undefined;
      return scheme !== undefined && ownSchemes.has(scheme);
    }),
  };
}

const sameProjects = (a: ReadonlyArray<PluginProject>, b: ReadonlyArray<PluginProject>) =>
  a.length === b.length &&
  a.every(
    (project, index) =>
      project.projectId === b[index]?.projectId &&
      project.title === b[index]?.title &&
      project.cwd === b[index]?.cwd,
  );

export class PanelPlugins extends Context.Service<
  PanelPlugins,
  {
    readonly subscribe: (
      input: SubscribePluginPanelsInput,
      options: { readonly allowWeb: boolean },
    ) => Stream.Stream<ReadonlyArray<PluginPanelSnapshot>>;
    /** Panels of plugins serving the environment scope, kept current as projects come and go. */
    readonly subscribeEnvironment: (
      input: SubscribeEnvironmentPluginPanelsInput,
      options: { readonly allowWeb: boolean },
    ) => Stream.Stream<ReadonlyArray<PluginPanelSnapshot>>;
    /** Asks the plugin's live connection; never opens one just to send the request. */
    readonly act: (
      input: PluginPanelActionInput,
    ) => Effect.Effect<PluginActionResult, PluginPanelRequestError>;
    readonly surface: (
      input: PluginPanelSurfaceInput,
    ) => Effect.Effect<PluginSurface, PluginPanelRequestError>;
    /** Link patterns of plugins serving link cards; keeps those plugins connected while open. */
    readonly subscribeLinks: () => Stream.Stream<ReadonlyArray<PluginLink>>;
    /** Asks the plugin that declared `linkId`, with `resolve`, for the link's href and text. */
    readonly linkResolve: (
      input: PluginLinkCardInput,
    ) => Effect.Effect<PluginLinkResolution, PluginPanelRequestError>;
    /**
     * Asks the plugin that declared `linkId` with `click: "activate"` to handle a click on `url`.
     * `local` holds only when the client claims it and the connection's peer is on this machine.
     */
    readonly linkActivate: (
      input: PluginLinkActivateInput,
      options: { readonly loopbackPeer: boolean },
    ) => Effect.Effect<PluginLinkActivation, PluginPanelRequestError>;
    /** Completion sources of plugins serving them; keeps those plugins connected while open. */
    readonly subscribeCompletions: () => Stream.Stream<ReadonlyArray<PluginCompletionSourceState>>;
    /**
     * Asks every connected source the query reaches for suggestions, together. A source that fails
     * or is slow is left out, so one plugin never hides another's suggestions.
     */
    readonly complete: (input: PluginCompletionInput) => Effect.Effect<PluginCompletions>;
    /** Asks the plugin that declared `linkId` for a card, if `url` matches its pattern. */
    readonly linkCard: (
      input: PluginLinkCardInput,
      options: { readonly allowWeb: boolean },
    ) => Effect.Effect<PluginLinkCard, PluginPanelRequestError>;
    /**
     * Plugins that post into threads, and whether this thread allows each. A plugin the thread
     * still allows after it stopped serving `post` stays listed, so the grant can be revoked.
     */
    readonly subscribeThreadPosters: (
      threadId: ThreadId,
    ) => Stream.Stream<ReadonlyArray<PluginThreadPoster>>;
    readonly setThreadPosting: (
      input: PluginThreadPostingInput,
    ) => Effect.Effect<void, PluginThreadPostingError>;
  }
>()("t3/plugins/PanelPlugins") {}

const make = Effect.gen(function* () {
  const gateway = yield* PluginGateway.PluginGateway;
  const discovery = yield* PluginDiscovery.PluginDiscovery;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
  const grants = yield* PluginThreadGrants.PluginThreadGrants;
  /** Posts wait here so they are handled one at a time, in the order plugins sent them. */
  const posts = yield* Queue.unbounded<{
    readonly plugin: PanelPluginConfig;
    readonly connection: PanelPluginConnection;
    readonly frame: PluginPostMessage;
  }>();
  const connections = new Map<
    string,
    { connection: PanelPluginConnection; plugin: PanelPluginConfig; refs: number }
  >();
  /** Gateway grants for link card pages, one per connection, revoked when it retires. */
  const linkGrants = new Map<string, { root: string; token: string; revoke: () => void }>();
  const retire = (key: string) => {
    connections.get(key)?.connection.stop();
    connections.delete(key);
    linkGrants.get(key)?.revoke();
    linkGrants.delete(key);
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const key of connections.keys()) retire(key);
    }),
  );
  /** Every watcher of configured plugins agrees on one connection per configuration. */
  const connectionFor = (plugin: PanelPluginConfig, key: string) => {
    let entry = connections.get(key);
    if (!entry) {
      const connection: PanelPluginConnection = new PanelPluginConnection(plugin, {
        onPost: (frame) => Queue.offerUnsafe(posts, { plugin, connection, frame }),
      });
      entry = { connection, plugin, refs: 0 };
      connections.set(key, entry);
    }
    return entry;
  };

  const resolveThread = Effect.fn("PanelPlugins.resolveThread")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId);
    if (!thread) return undefined;
    const project = yield* projects.getById(thread.projectId);
    const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    return cwd ? ({ scope: "thread", threadId, cwd } as const) : undefined;
  });

  /** A draft has no thread on the server yet; its project's workspace stands in. */
  const draftThread = Effect.fn("PanelPlugins.draftThread")(function* (
    threadId: ThreadId,
    projectId: ProjectId | undefined,
  ) {
    if (projectId === undefined) return undefined;
    const project = yield* projects.getById(projectId).pipe(Effect.orElseSucceed(Option.none));
    const cwd = Option.getOrUndefined(project)?.workspaceRoot;
    return cwd ? ({ scope: "thread", threadId, cwd } as const) : undefined;
  });

  const listProjects = Effect.fn("PanelPlugins.listProjects")(function* () {
    const shells = yield* projects.listShells();
    return shells
      .filter((shell) => !shell.archivedAt)
      .map((shell): PluginProject => ({
        projectId: shell.id,
        title: shell.title,
        cwd: shell.workspaceRoot,
      }));
  });

  /**
   * Shared by both scopes: attaches every effective plugin serving `scope` to its connection and
   * forwards later targets (a changed project set) to the plugin under the same subscription.
   */
  const watch = Effect.fn("PanelPlugins.watch")(function* (
    queue: Queue.Queue<ReadonlyArray<PluginPanelSnapshot>, Cause.Done>,
    options: {
      readonly scope: PluginPanelScope;
      readonly target: PluginFrameTarget;
      readonly filters: SubscribePluginPanelsInput["filters"];
      readonly allowWeb: boolean;
    },
  ) {
    const gatewayThread = options.target.scope === "thread" ? options.target.threadId : undefined;
    const gatewayCwd = options.target.scope === "thread" ? options.target.cwd : undefined;
    let target = options.target;
    const snapshots = new Map<string, PluginPanelSnapshot>();
    const attached = new Map<
      string,
      { release: () => void; retarget: (target: PluginFrameTarget) => void }
    >();
    let desiredKeys = new Set<string>();
    const publish = () => Queue.offerUnsafe(queue, [...snapshots.values()]);

    // A connection nobody uses and nobody configures has nothing to wait for.
    const releaseIfRetired = (key: string) => {
      const entry = connections.get(key);
      if (entry && entry.refs === 0 && !desiredKeys.has(key)) retire(key);
    };
    const attach = (plugin: PanelPluginConfig, key: string) => {
      const shared = connectionFor(plugin, key);
      shared.refs++;
      const webSession = gateway.session(gatewayThread, gatewayCwd, options.allowWeb);
      const subscription = shared.connection.subscribe({
        target,
        filters: options.filters,
        emit: (snapshot, endpoint) => {
          snapshots.set(plugin.id, webSession.rewrite(snapshot, endpoint));
          publish();
        },
      });
      return {
        retarget: subscription.retarget,
        release: () => {
          webSession.close();
          subscription.close();
          shared.refs--;
          snapshots.delete(plugin.id);
          releaseIfRetired(key);
        },
      };
    };

    // Enabling, disabling or changing a plugin reaches already-open panels here, so the panel
    // appears or disappears without reopening the sidebar.
    const reconcile = ({ configs, error }: PluginDiscovery.EffectivePluginConfigs) =>
      Effect.sync(() => {
        const desired = new Map(
          configs
            .filter((plugin) => servesScope(plugin, options.scope))
            .map((plugin) => [encodeConfig(plugin), plugin] as const),
        );
        desiredKeys = new Set(desired.keys());
        for (const [key, subscription] of attached) {
          if (desired.has(key)) continue;
          attached.delete(key);
          subscription.release();
        }
        for (const [key, plugin] of desired) {
          if (!attached.has(key)) attached.set(key, attach(plugin, key));
        }
        for (const key of connections.keys()) releaseIfRetired(key);
        if (error) snapshots.set(CONFIGURATION_ERROR.pluginId, CONFIGURATION_ERROR);
        else snapshots.delete(CONFIGURATION_ERROR.pluginId);
        publish();
      });

    yield* Queue.offer(queue, []);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const subscription of attached.values()) subscription.release();
        attached.clear();
      }),
    );
    yield* discovery.configs.pipe(
      Stream.runForEach(reconcile),
      Effect.catchCause(() =>
        Effect.sync(() => {
          snapshots.set(CONFIGURATION_ERROR.pluginId, CONFIGURATION_ERROR);
          publish();
        }),
      ),
      Effect.forkScoped,
    );
    return {
      retarget: (next: PluginFrameTarget) =>
        Effect.sync(() => {
          target = next;
          for (const subscription of attached.values()) subscription.retarget(next);
        }),
    };
  });

  const subscribe: PanelPlugins["Service"]["subscribe"] = (input, options) =>
    Stream.callback(
      (queue) =>
        Effect.gen(function* () {
          const target = yield* resolveThread(input.threadId);
          if (!target) {
            yield* Queue.offer(queue, []);
            return;
          }
          yield* watch(queue, {
            scope: "thread",
            target,
            filters: input.filters,
            allowWeb: options.allowWeb,
          });
        }).pipe(Effect.catch(() => Queue.offer(queue, [CONFIGURATION_ERROR]))),
      { bufferSize: 1, strategy: "sliding" },
    );

  const subscribeEnvironment: PanelPlugins["Service"]["subscribeEnvironment"] = (input, options) =>
    Stream.callback(
      (queue) =>
        Effect.gen(function* () {
          // Read the cursor before the list, so a project change between the two is replayed.
          const afterSequence = yield* applicationEvents.latestApplicationSequence;
          let current = yield* listProjects();
          const watching = yield* watch(queue, {
            scope: "environment",
            target: { scope: "environment", projects: current },
            filters: input.filters,
            allowWeb: options.allowWeb,
          });
          yield* applicationEvents
            .streamProjectedApplicationEvents({
              afterSequence,
              project: (event) => event,
              filter: (event) => "aggregateKind" in event && event.aggregateKind === "project",
            })
            .pipe(
              Stream.runForEach(() =>
                Effect.gen(function* () {
                  const next = yield* listProjects();
                  if (sameProjects(next, current)) return;
                  current = next;
                  yield* watching.retarget({ scope: "environment", projects: next });
                }),
              ),
              Effect.ignoreCause({ log: true }),
              Effect.forkScoped,
            );
        }).pipe(Effect.catch(() => Queue.offer(queue, [CONFIGURATION_ERROR]))),
      { bufferSize: 1, strategy: "sliding" },
    );

  const send = Effect.fn("PanelPlugins.send")(function* (
    connection: PanelPluginConnection,
    target: PluginFrameTarget | undefined,
    frame: PluginRequestFrame,
    timeout: Duration.Duration = REQUEST_TIMEOUT,
  ) {
    return yield* Effect.callback<PluginRequestResult, PluginPanelRequestError>((resume) => {
      const abandon = connection.request(target, frame, (outcome) =>
        resume(isRequestError(outcome) ? Effect.fail(outcome) : Effect.succeed(outcome)),
      );
      return Effect.sync(abandon);
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(new PluginPanelRequestError({ reason: "timeout" })),
      }),
    );
  });

  const request = Effect.fn("PanelPlugins.request")(function* (
    target: PluginPanelTarget,
    pluginId: string,
    frame: PluginRequestFrame,
  ) {
    const resolved: PluginFrameTarget | undefined =
      target.scope === "thread"
        ? yield* resolveThread(target.threadId).pipe(Effect.orElseSucceed(() => undefined))
        : yield* listProjects().pipe(
            Effect.map((projects) => ({ scope: "environment", projects }) as const),
            Effect.orElseSucceed(() => undefined),
          );
    if (!resolved) return yield* notConnected();
    const entry = [...connections.values()].find(
      ({ connection, plugin }) =>
        plugin.id === pluginId && servesScope(plugin, target.scope) && connection.connected,
    );
    if (!entry) return yield* notConnected();
    const { web: _linksOnly, ...result } = yield* send(entry.connection, resolved, frame);
    return result satisfies PluginActionResult;
  });

  const act: PanelPlugins["Service"]["act"] = (input) =>
    request(input.target, input.pluginId, {
      type: "action",
      panelId: input.panelId,
      rowId: input.rowId,
      actionId: input.actionId,
      surfaceId: input.surfaceId,
      value: input.value,
    });

  const surface: PanelPlugins["Service"]["surface"] = Effect.fn("PanelPlugins.surface")(
    function* (input) {
      const result = yield* request(input.target, input.pluginId, {
        type: "surface",
        panelId: input.panelId,
        rowId: input.rowId,
        surfaceId: input.surfaceId,
        itemId: input.itemId,
      });
      if (!result.surface)
        return yield* new PluginPanelRequestError({ reason: "invalid-response" });
      return result.surface;
    },
  );

  /**
   * Keeps every configured plugin that `declares` something connected while a client watches, and
   * publishes what the connected ones declare. Plugins not yet connected contribute nothing.
   */
  const retained = <A>(
    declares: (plugin: PanelPluginConfig) => boolean,
    project: (plugins: ReadonlyArray<PanelPluginConfig>) => ReadonlyArray<A>,
  ): Stream.Stream<ReadonlyArray<A>> =>
    Stream.callback(
      (queue) =>
        Effect.gen(function* () {
          const held = new Map<string, () => void>();
          const release = (key: string) => {
            held.get(key)?.();
            held.delete(key);
            const entry = connections.get(key);
            if (entry) entry.refs--;
            if (entry?.refs === 0) retire(key);
          };
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const key of held.keys()) release(key);
            }),
          );
          const connected = new Map<string, PanelPluginConfig>();
          const publish = () => Queue.offerUnsafe(queue, project([...connected.values()]));
          yield* discovery.configs.pipe(
            Stream.runForEach(({ configs }) =>
              Effect.sync(() => {
                const desired = new Map(
                  configs.filter(declares).map((plugin) => [encodeConfig(plugin), plugin] as const),
                );
                for (const key of held.keys()) {
                  if (desired.has(key)) continue;
                  connected.delete(key);
                  release(key);
                }
                for (const [key, plugin] of desired) {
                  if (held.has(key)) continue;
                  const entry = connectionFor(plugin, key);
                  entry.refs++;
                  held.set(
                    key,
                    entry.connection.retain((status) => {
                      const was = connected.has(key);
                      if (status === "connected") connected.set(key, plugin);
                      else connected.delete(key);
                      if (was !== connected.has(key)) publish();
                    }),
                  );
                }
                publish();
              }),
            ),
            Effect.catchCause(() => Queue.offer(queue, [])),
            Effect.forkScoped,
          );
        }),
      { bufferSize: 1, strategy: "sliding" },
    );

  // Only connected plugins' links get cards; the rest stay plain links until they are.
  const subscribeLinks: PanelPlugins["Service"]["subscribeLinks"] = () =>
    retained((plugin) => pluginLinksOf(plugin).length > 0, publishedPluginLinks);

  const subscribeCompletions: PanelPlugins["Service"]["subscribeCompletions"] = () =>
    retained(
      (plugin) => pluginCompletionsOf(plugin).length > 0,
      (plugins) => plugins.flatMap(pluginCompletionsOf),
    );

  const complete: PanelPlugins["Service"]["complete"] = Effect.fn("PanelPlugins.complete")(
    function* (input) {
      const live = [...connections.values()].filter(({ connection }) => connection.connected);
      const sources = live.flatMap(({ connection, plugin }) =>
        pluginCompletionsOf(plugin).map((source) => ({ ...source, connection, plugin })),
      );
      const { narrowed, targets } = pluginCompletionTargets(sources, input.trigger, input.query);
      if (targets.length === 0) return { narrowed, groups: [] };
      const thread =
        (yield* resolveThread(input.threadId).pipe(Effect.orElseSucceed(() => undefined))) ??
        (yield* draftThread(input.threadId, input.projectId));
      if (!thread) return { narrowed, groups: [] };
      const groups = yield* Effect.forEach(
        targets,
        ({ source, query }) =>
          send(
            source.connection,
            thread,
            { type: "complete", sourceId: source.sourceId, query },
            COMPLETE_TIMEOUT,
          ).pipe(
            Effect.map((result) =>
              result.completions
                ? [
                    {
                      pluginId: source.pluginId,
                      sourceId: source.sourceId,
                      label: source.label,
                      items: acceptedCompletions(
                        result.completions,
                        publishedPluginLinks([source.plugin]),
                      ).items,
                    },
                  ]
                : [],
            ),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: "unbounded" },
      );
      return { narrowed, groups: groups.flat() };
    },
  );

  /** The connected plugin that declared `linkId`; it only ever sees links it claimed. */
  const claimedLink = Effect.fn("PanelPlugins.claimedLink")(function* (input: PluginLinkCardInput) {
    const found = [...connections.entries()].flatMap(([key, { plugin, connection }]) => {
      if (plugin.id !== input.pluginId || !connection.connected) return [];
      const declared = pluginLinksOf(plugin).find((link) => link.linkId === input.linkId);
      return declared ? [{ key, connection, declared }] : [];
    })[0];
    if (!found) return yield* notConnected();
    if (!pluginLinkMatches(found.declared, input.url))
      return yield* rejected("The link does not match the plugin's pattern.");
    return found;
  });

  const linkResolve: PanelPlugins["Service"]["linkResolve"] = Effect.fn("PanelPlugins.linkResolve")(
    function* (input) {
      const { connection, declared } = yield* claimedLink(input);
      if (declared.resolve !== true) return yield* rejected("The plugin does not resolve links.");
      const result = yield* send(connection, undefined, {
        type: "resolve",
        scope: "link",
        linkId: input.linkId,
        url: input.url,
      });
      return result.link ?? {};
    },
  );

  const linkActivate: PanelPlugins["Service"]["linkActivate"] = Effect.fn(
    "PanelPlugins.linkActivate",
  )(function* (input, options) {
    const { connection, declared } = yield* claimedLink(input);
    if (declared.click !== "activate")
      return yield* rejected("The plugin does not take link clicks over.");
    const result = yield* send(
      connection,
      undefined,
      {
        type: "activate",
        scope: "link",
        linkId: input.linkId,
        url: input.url,
        client: { local: input.client.local && options.loopbackPeer },
      },
      ACTIVATE_TIMEOUT,
    );
    if (!result.activate) return yield* new PluginPanelRequestError({ reason: "invalid-response" });
    return result.activate;
  });

  const linkCard: PanelPlugins["Service"]["linkCard"] = Effect.fn("PanelPlugins.linkCard")(
    function* (input, options) {
      const { key, connection, declared } = yield* claimedLink(input);
      if (declared.card === false)
        return yield* rejected("The plugin serves no card for this link.");
      const result = yield* send(connection, undefined, {
        type: "surface",
        scope: "link",
        linkId: input.linkId,
        url: input.url,
      });
      if (result.surface) return { surface: result.surface };
      const web = result.web;
      const endpoint = connection.endpoint;
      if (!web || !endpoint || !pluginRelativePath(web.path))
        return yield* new PluginPanelRequestError({ reason: "invalid-response" });
      if (!options.allowWeb)
        return yield* rejected(
          "Interactive plugin cards require permission to operate this environment.",
        );
      const base = new URL(endpoint);
      base.protocol = base.protocol === "wss:" ? "https:" : "http:";
      const root = new URL("/", base).href;
      let grant = linkGrants.get(key);
      if (grant?.root !== root) {
        grant?.revoke();
        grant = { root, ...gateway.grant(root) };
        linkGrants.set(key, grant);
      }
      return {
        webUrl: `${PLUGIN_GATEWAY_PREFIX}${grant.token}/${web.path.slice(1)}`,
        ...(web.height === undefined ? {} : { height: web.height }),
      };
    },
  );

  /** Post-serving plugins configured now, and which of them are connected. */
  const posters = yield* SubscriptionRef.make<{
    readonly ids: ReadonlyArray<string>;
    readonly connected: ReadonlySet<string>;
  }>({ ids: [], connected: new Set() });
  /** One held connection per configured post-serving plugin, whether or not a client watches. */
  const postHolds = new Map<string, { readonly pluginId: string; readonly release: () => void }>();

  const grantsFrame = Effect.fn("PanelPlugins.grantsFrame")(function* (pluginId: string) {
    const all = yield* Stream.runHead(grants.changes).pipe(
      Effect.map((current) => Option.getOrElse(current, () => [])),
    );
    const listed = yield* Effect.forEach(
      all.filter((grant) => grant.pluginId === pluginId),
      (grant) =>
        Effect.gen(function* () {
          const shell = yield* threads.getThreadShell(grant.threadId);
          if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) return [];
          const target = yield* resolveThread(grant.threadId);
          return target ? [{ threadId: grant.threadId, cwd: target.cwd, title: shell.title }] : [];
        }).pipe(Effect.orElseSucceed(() => [])),
    );
    return { type: "grants", protocol: 1, grants: listed.flat() };
  });

  const sendGrants = Effect.fn("PanelPlugins.sendGrants")(function* (pluginId: string) {
    const frame = yield* grantsFrame(pluginId);
    for (const { connection, plugin } of connections.values()) {
      if (plugin.id === pluginId && servesScope(plugin, "post")) connection.sendFrame(frame);
    }
  });

  const setConnected = (pluginId: string, connected: boolean) =>
    SubscriptionRef.update(posters, (current) => {
      if (current.connected.has(pluginId) === connected) return current;
      const next = new Set(current.connected);
      if (connected) next.add(pluginId);
      else next.delete(pluginId);
      return { ...current, connected: next };
    });

  const postStatuses = yield* Queue.unbounded<{
    readonly pluginId: string;
    readonly connected: boolean;
  }>();
  // A plugin learns its threads each time it connects, reconnects included.
  yield* Stream.fromQueue(postStatuses).pipe(
    Stream.runForEach(({ pluginId, connected }) =>
      setConnected(pluginId, connected).pipe(
        Effect.andThen(connected ? sendGrants(pluginId) : Effect.void),
        Effect.ignoreCause({ log: true }),
      ),
    ),
    Effect.forkScoped,
  );

  const holdPosters = discovery.configs.pipe(
    Stream.runForEach(({ configs }) =>
      Effect.gen(function* () {
        const desired = new Map(
          configs
            .filter((plugin) => servesScope(plugin, "post"))
            .map((plugin) => [encodeConfig(plugin), plugin] as const),
        );
        for (const [key, hold] of postHolds) {
          if (desired.has(key)) continue;
          postHolds.delete(key);
          hold.release();
          yield* setConnected(hold.pluginId, false);
        }
        for (const [key, plugin] of desired) {
          if (postHolds.has(key)) continue;
          const entry = connectionFor(plugin, key);
          entry.refs++;
          const releaseHolder = entry.connection.retain((status) =>
            Queue.offerUnsafe(postStatuses, {
              pluginId: plugin.id,
              connected: status === "connected",
            }),
          );
          postHolds.set(key, {
            pluginId: plugin.id,
            release: () => {
              releaseHolder();
              const held = connections.get(key);
              if (held) held.refs--;
              if (held?.refs === 0) retire(key);
            },
          });
        }
        yield* SubscriptionRef.update(posters, (current) => ({
          ...current,
          ids: [...new Set([...desired.values()].map((plugin) => plugin.id))].sort(),
        }));
      }),
    ),
    Effect.ignoreCause({ log: true }),
  );
  yield* Effect.forkScoped(holdPosters);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const hold of postHolds.values()) hold.release();
      postHolds.clear();
    }),
  );

  // A changed grant reaches every post-serving plugin, so each learns its threads without polling.
  yield* grants.changes.pipe(
    Stream.runForEach(() =>
      Effect.forEach(
        [...new Set([...postHolds.values()].map((hold) => hold.pluginId))],
        (pluginId) => sendGrants(pluginId),
        { discard: true },
      ),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  const handlePost = Effect.fn("PanelPlugins.handlePost")(function* (
    plugin: PanelPluginConfig,
    connection: PanelPluginConnection,
    frame: PluginPostMessage,
  ) {
    const reply = (fields: object) =>
      connection.sendFrame({
        type: "post-result",
        requestId: frame.requestId,
        deliveryId: frame.deliveryId,
        ...fields,
      });
    const refuse = (code: PluginPostErrorCode, error: string) => reply({ ok: false, code, error });
    if (!servesScope(plugin, "post"))
      return refuse("not-allowed", "This plugin was not allowed the post scope.");
    const allowed = yield* grants.isAllowed({ pluginId: plugin.id, threadId: frame.threadId });
    if (!allowed)
      return refuse("not-allowed", `This thread does not allow ${plugin.id} to post into it.`);
    const shell = yield* threads.getThreadShell(frame.threadId);
    if (!shell || shell.deletedAt !== null)
      return refuse("thread-not-found", "That thread does not exist.");
    if (shell.archivedAt !== null) return refuse("thread-archived", "That thread is archived.");
    const digest = postDigest(plugin.id, frame.threadId, frame.deliveryId);
    const commandId = CommandId.make(`plugin-post:${digest}`);
    const messageId = MessageId.make(`plugin-post:${digest}`);
    if (yield* threads.hasReceipt(commandId))
      return reply({ ok: true, status: "duplicate", messageId });
    const sent = yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId,
      threadId: frame.threadId,
      messageId,
      text: `${pluginPostNote(plugin.id)}\n\n${frame.text}`,
      attachments: [],
      // Queued behind a running turn, never steered into it; an idle thread starts at once.
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    });
    return reply({ ok: true, status: "posted", messageId, delivery: sent.delivery });
  });

  yield* Stream.fromQueue(posts).pipe(
    Stream.runForEach(({ plugin, connection, frame }) =>
      handlePost(plugin, connection, frame).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("plugin post failed", { pluginId: plugin.id, cause }).pipe(
            Effect.andThen(
              Effect.sync(() =>
                connection.sendFrame({
                  type: "post-result",
                  requestId: frame.requestId,
                  deliveryId: frame.deliveryId,
                  ok: false,
                  code: "failed",
                  error: "T3 could not post the message.",
                }),
              ),
            ),
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  const subscribeThreadPosters: PanelPlugins["Service"]["subscribeThreadPosters"] = (threadId) =>
    Stream.zipLatest(SubscriptionRef.changes(posters), grants.changes).pipe(
      Stream.map(([current, all]) => {
        const allowedIds = new Set(
          all.filter((grant) => grant.threadId === threadId).map((grant) => grant.pluginId),
        );
        const ids = [...new Set([...current.ids, ...allowedIds])].sort();
        return ids.map((pluginId): PluginThreadPoster => ({
          pluginId,
          allowed: allowedIds.has(pluginId),
          connected: current.connected.has(pluginId),
        }));
      }),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    );

  const setThreadPosting: PanelPlugins["Service"]["setThreadPosting"] = Effect.fn(
    "PanelPlugins.setThreadPosting",
  )(function* (input) {
    const fail = (reason: PluginThreadPostingError["reason"]) =>
      new PluginThreadPostingError({ reason, pluginId: input.pluginId });
    if (input.allowed) {
      // Allowing needs a live thread and a plugin the user enabled with `post`; revoking never does.
      if (!(yield* SubscriptionRef.get(posters)).ids.includes(input.pluginId))
        return yield* fail("not-a-poster");
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!shell || shell.deletedAt !== null) return yield* fail("thread-not-found");
    }
    yield* grants
      .set({ pluginId: input.pluginId, threadId: input.threadId }, input.allowed)
      .pipe(Effect.mapError(() => fail("storage")));
  });

  return PanelPlugins.of({
    subscribeThreadPosters,
    setThreadPosting,
    subscribe,
    subscribeEnvironment,
    act,
    surface,
    subscribeLinks,
    subscribeCompletions,
    complete,
    linkCard,
    linkResolve,
    linkActivate,
  });
});

export const layer = Layer.effect(PanelPlugins, make);
