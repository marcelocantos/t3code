// Set at build time from T3CODE_PLUGIN_BUILD (see scripts/lib/plugin-build-mode.ts).
declare const __T3CODE_PLUGIN_BUILD__: "off" | "plugins";

// The fork replaces the official app and keeps its identity and state, under the name T3 Code+.
// It must never self-update, because an official release would silently replace the fork.
export const isPluginBuild =
  typeof __T3CODE_PLUGIN_BUILD__ !== "undefined" && __T3CODE_PLUGIN_BUILD__ === "plugins";
