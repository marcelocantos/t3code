import { describe, expect, it } from "@effect/vitest";

import { stripInheritedAgentEnv, stripInheritedAgentEnvInPlace } from "./inheritedAgentEnv.ts";

describe("stripInheritedAgentEnv", () => {
  it("drops thread, ACP and Claude session identity in any letter case", () => {
    const env = {
      HOME: "/home/ada",
      T3CODE_THREAD_ID: "thread-a",
      t3_acp_mcp_authorization: "Bearer x",
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc.sock",
      CLAUDECODE: "1",
    };

    expect(stripInheritedAgentEnv(env)).toEqual({ HOME: "/home/ada" });
    expect(env.T3CODE_THREAD_ID).toBe("thread-a");
  });

  it("returns an environment without inherited identity unchanged", () => {
    const env = { HOME: "/home/ada", CLAUDE_CONFIG_DIR: "/home/ada/.claude" };

    expect(stripInheritedAgentEnv(env)).toBe(env);
  });

  it("clears the identity from an environment in place", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/home/ada", T3CODE_THREAD_ID: "thread-a" };

    stripInheritedAgentEnvInPlace(env);

    expect(env).toEqual({ HOME: "/home/ada" });
  });
});
