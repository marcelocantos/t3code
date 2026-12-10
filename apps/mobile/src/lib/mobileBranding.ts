export type MobileStageLabel = "Beta" | "Dev" | "Nightly";

// The fork is named T3 Code+ with no stage label, as on desktop.
export function resolveMobileStageLabel(
  appVariant: unknown,
  pluginBuild: unknown = false,
): MobileStageLabel | null {
  if (pluginBuild === true) return null;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release stage names stay untranslated beside the wordmark
  if (appVariant === "development") return "Dev";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release stage names stay untranslated beside the wordmark
  if (appVariant === "preview") return "Nightly";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release stage names stay untranslated beside the wordmark
  return "Beta";
}

export function resolveMobileWordmarkSuffix(pluginBuild: unknown): "Code" | "Code+" {
  return pluginBuild === true ? "Code+" : "Code";
}
