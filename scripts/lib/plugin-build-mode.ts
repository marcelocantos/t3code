export type PluginBuildMode = "off" | "plugins";

/**
 * Reads `T3CODE_PLUGIN_BUILD`: unset is the upstream build, `1` is the fork. On desktop the fork
 * replaces the official app and keeps its data; on mobile it installs beside the official app.
 */
export function parsePluginBuildMode(value: string | undefined): PluginBuildMode {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return "off";
  if (trimmed === "1") return "plugins";
  throw new Error(`T3CODE_PLUGIN_BUILD must be unset or "1", got "${trimmed}".`);
}
