// T3 Code started from an agent's shell (an installer's `open`, a `t3` run in a thread) inherits that
// agent's identity. Children carrying it would be taken for that thread or that Claude session:
// cv posts their job notices there, port discovery files their servers under it, and a claude
// spawned with the session variables joins the other session.
const INHERITED_AGENT_ENV_KEYS = [
  "T3CODE_THREAD_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
] as const;
const INHERITED_AGENT_ENV_PREFIX = "T3_ACP_MCP_";

// Windows reads names without regard to case.
const isInheritedAgentEnvKey = (key: string) => {
  const name = key.toUpperCase();
  return (
    (INHERITED_AGENT_ENV_KEYS as ReadonlyArray<string>).includes(name) ||
    name.startsWith(INHERITED_AGENT_ENV_PREFIX)
  );
};

export function stripInheritedAgentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!Object.keys(env).some(isInheritedAgentEnvKey)) return env;
  return Object.fromEntries(Object.entries(env).filter(([key]) => !isInheritedAgentEnvKey(key)));
}

/** Removes the inherited identity from this process, so nothing it starts later carries it. */
export function stripInheritedAgentEnvInPlace(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (isInheritedAgentEnvKey(key)) delete env[key];
  }
}
