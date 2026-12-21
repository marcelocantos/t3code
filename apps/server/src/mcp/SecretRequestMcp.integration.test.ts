// oxlint-disable t3code/no-mock-soup-in-tests -- fork tests from before upstream banned Layer.mock; they stub only the secret store and approval
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import { Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const environmentId = EnvironmentId.make("environment-secret-request-test");
const threadId = ThreadId.make("thread-secret-request-test");
const projectId = ProjectId.make("project:mcp-test");
const turnItemId = TurnItemId.make("turn-item:secret-request:wifi");

// Distinct values for every way a secret could be sent, so a leak names its route.
const SECRET = "Wi-Fi-pass-7f3a9c";
const NETWORK = "HomeNet-91b2";
const MALFORMED = 948_271_633;
const MISNAMED = "misnamed-4d7e1b";
const REFUSED = "refused-a8c3f0";
const DECLINED = "declined-5c0e9d";
const STRAY = "stray-2b6f18";
const SENTINELS = [SECRET, NETWORK, String(MALFORMED), MISNAMED, REFUSED, DECLINED, STRAY];

/** One agent's pending Wi-Fi card, with the commands that recorded what became of it. */
const makeThreads = () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let secretStatus: "pending" | "saved" | "declined" | "cancelled" = "pending";
  const card = () => ({
    id: turnItemId,
    threadId,
    runId: RunId.make("run-1"),
    nodeId: "node-root",
    type: "secret_request" as const,
    label: "Solar inverter Wi-Fi network",
    reason: "The inverter joins this network.",
    delivery: "file" as const,
    fields: [
      { name: "ssid", label: "Network name", secret: false },
      { name: "password", label: "Password", placeholder: "At least 8 characters" },
    ],
    secretStatus,
  });
  const records = () => ({
    thread: { projectId },
    runs: [{ id: RunId.make("run-1"), status: "running" }],
    turnItems: [card()],
  });
  const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
    getProjectThreadRecords: () => Effect.succeed(records() as never),
    getThreadRecords: () => Effect.succeed(records() as never),
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command);
        if (command.type === "secret_request.record" && secretStatus === "pending") {
          secretStatus = command.secretStatus;
        }
        return { sequence: dispatched.length } as never;
      }),
  });
  return { dispatched, layer };
};

const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { tracer, spans };
};

/** Everything a span carries out: its name, attributes, events and how it ended. */
const spanText = (span: Tracer.NativeSpan) =>
  JSON.stringify({
    name: span.name,
    attributes: Object.fromEntries(span.attributes),
    events: span.events,
    exit:
      span.status._tag === "Ended" && span.status.exit._tag === "Failure"
        ? Cause.pretty(span.status.exit.cause)
        : null,
  });

const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
  Layer.provideMerge(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-request-mcp-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "answers a secret card through t3_secret_request, and the values reach only the agent's file",
  () => {
    const logs: Array<string> = [];
    const logger = Logger.make(({ message, cause }) =>
      logs.push(JSON.stringify(message) + Cause.pretty(cause)),
    );
    const threads = makeThreads();
    const traced = recordSpans();
    return Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const issue = (secretsAnswer: boolean) =>
          auth
            .issueMcpClientSession({
              label: "Jevons",
              access: "full-access",
              peerLink: false,
              client: { deviceType: "bot" },
              secretsAnswer,
            })
            .pipe(Effect.map((issued) => issued.token));
        const answering = yield* issue(true);
        const plain = yield* issue(false);

        const toolkit = McpHttpServer.layerSecretRequestToolkit.pipe(
          Layer.provide(SecretRequests.layer),
          Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
          Layer.provide(threads.layer),
        );
        yield* HttpRouter.serve(
          McpHttpServer.layerMcpTransport(toolkit).pipe(
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(ServerHttp.layerBrowserApiCors),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build, Effect.withTracer(traced.tracer));

        const httpClient = yield* HttpClient.HttpClient;
        const bodies: Array<string> = [];
        const rpc = (token: string, sessionId: string | undefined, id: number, body: object) =>
          Effect.gen(function* () {
            const response = yield* httpClient.post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
                ...(sessionId === undefined
                  ? {}
                  : { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }),
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id, ...body }),
                "application/json",
              ),
            });
            const text = yield* response.text;
            bodies.push(text);
            const json = text.startsWith("{")
              ? text
              : text
                  .split("\n")
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5))
                  .join("");
            return { headers: response.headers, payload: JSON.parse(json) as Record<string, any> };
          });
        const connect = (token: string) =>
          Effect.gen(function* () {
            const initialized = yield* rpc(token, undefined, 1, {
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "jevons", version: "1.0.0" },
              },
            });
            const sessionId = initialized.headers["mcp-session-id"]!;
            let id = 1;
            return {
              list: () =>
                rpc(token, sessionId, ++id, { method: "tools/list", params: {} }).pipe(
                  Effect.map(({ payload }) =>
                    (payload.result.tools as Array<{ name: string }>).map((tool) => tool.name),
                  ),
                ),
              call: (args: object) =>
                rpc(token, sessionId, ++id, {
                  method: "tools/call",
                  params: { name: "t3_secret_request", arguments: args },
                }).pipe(Effect.map(({ payload }) => payload)),
            };
          });
        // Declared failures arrive as JSON text; the rest as plain text or a JSON-RPC error.
        const text = (payload: Record<string, any>): string => {
          const raw: string = payload.result?.content?.[0]?.text ?? payload.error?.message;
          return raw.startsWith("{") ? (JSON.parse(raw) as { message: string }).message : raw;
        };

        const jevons = yield* connect(answering);
        const other = yield* connect(plain);
        expect(yield* jevons.list()).toEqual(["t3_secret_request"]);
        expect(yield* other.list()).toEqual([]);

        const listed = yield* jevons.call({ action: "list", threadId });
        expect(listed.result.structuredContent).toEqual({
          requests: [{ turnItemId, label: "Solar inverter Wi-Fi network" }],
        });
        const read = yield* jevons.call({ action: "read", threadId, turnItemId });
        expect(read.result.structuredContent).toEqual({
          turnItemId,
          label: "Solar inverter Wi-Fi network",
          reason: "The inverter joins this network.",
          delivery: "file",
          status: "pending",
          fields: [
            { name: "ssid", label: "Network name", secret: false },
            {
              name: "password",
              label: "Password",
              placeholder: "At least 8 characters",
              secret: true,
            },
          ],
        });

        // A client without the scope cannot reach the tool, and what it sent is not repeated.
        const refused = yield* other.call({
          action: "respond",
          threadId,
          turnItemId,
          answer: { type: "save", values: { ssid: REFUSED, password: REFUSED } },
        });
        expect(text(refused)).toBe("Tool 't3_secret_request' not found");

        // An answer carrying keys its type does not take is refused, and the card stays pending.
        for (const answer of [
          { type: "decline", values: { ssid: DECLINED, password: DECLINED } },
          { type: "decline", [DECLINED]: DECLINED },
          { type: "save", values: { ssid: NETWORK, password: SECRET }, note: STRAY },
        ]) {
          const extra = yield* jevons.call({ action: "respond", threadId, turnItemId, answer });
          expect.soft(text(extra)).toContain("one string per field name");
        }
        // Arguments the tool cannot decode, a secret in the wrong place among them, get one fixed
        // sentence that names nothing sent.
        for (const args of [
          { action: STRAY, threadId },
          { action: "respond", threadId: MALFORMED, turnItemId },
          { action: "respond", threadId, turnItemId: { password: STRAY } },
          { action: "respond", threadId, turnItemId, values: { password: STRAY } },
          { action: "respond", threadId, turnItemId, [STRAY]: true },
        ]) {
          const stray = yield* jevons.call(args);
          expect.soft(text(stray)).toMatch(/^Pass only action \(list, read or respond\)/u);
        }
        expect(threads.dispatched).toEqual([]);

        // Malformed and misnamed answers are refused without quoting them.
        const malformed = yield* jevons.call({
          action: "respond",
          threadId,
          turnItemId,
          answer: { type: "save", values: { ssid: NETWORK, password: MALFORMED } },
        });
        expect.soft(text(malformed)).toContain("one string per field name");
        const misnamed = yield* jevons.call({
          action: "respond",
          threadId,
          turnItemId,
          answer: { type: "save", values: { network: MISNAMED, password: MISNAMED } },
        });
        expect(text(misnamed)).toBe("Answer with exactly these values: ssid, password.");

        const saved = yield* jevons.call({
          action: "respond",
          threadId,
          turnItemId,
          answer: { type: "save", values: { ssid: NETWORK, password: SECRET } },
        });
        expect(saved.result.structuredContent).toEqual({ status: "saved" });
        const again = yield* jevons.call({
          action: "respond",
          threadId,
          turnItemId,
          answer: { type: "save", values: { ssid: NETWORK, password: SECRET } },
        });
        expect(text(again)).toBe("This secret request is no longer pending: saved.");

        // The thread learned only that the card was saved.
        const recorded = threads.dispatched.filter(
          (command) => command.type === "secret_request.record",
        );
        expect(recorded.map((command) => command.secretStatus)).toEqual(["saved"]);

        // The agent's side is unchanged: request_secret hands it one owner-only file per field.
        const secretRequests = yield* SecretRequests.SecretRequests.pipe(
          Effect.provide(
            SecretRequests.layer.pipe(
              Layer.provide(
                SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
              ),
              Layer.provide(threads.layer),
            ),
          ),
        );
        const delivered = yield* secretRequests.saveToFile({ threadId, turnItemId });
        if (!("files" in delivered)) return expect.fail("expected one file per field");
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.readFileString(delivered.files.password!)).toBe(SECRET);
        expect(yield* fileSystem.readFileString(delivered.files.ssid!)).toBe(NETWORK);

        // Nowhere else: not in what the thread stored, any response, any span or any log.
        const everywhere = {
          dispatched: JSON.stringify(threads.dispatched),
          responses: bodies.join("\n"),
          spans: traced.spans.map(spanText).join("\n"),
          logs: logs.join("\n"),
        };
        expect(traced.spans.some((span) => span.name === "mcp.tool.t3_secret_request")).toBe(true);
        for (const [where, haystack] of Object.entries(everywhere)) {
          for (const sentinel of SENTINELS) {
            expect.soft(haystack.includes(sentinel), `${sentinel} in ${where}`).toBe(false);
          }
        }
      }),
    ).pipe(
      Effect.provide(
        layerAuth.pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          // As if tool arguments were recorded on spans: the transport must still keep them off.
          Layer.provideMerge(Layer.succeed(Toolkit.RecordToolArguments, true)),
        ),
      ),
    );
  },
);
