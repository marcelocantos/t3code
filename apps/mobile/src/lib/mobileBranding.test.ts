import { describe, expect, it } from "vite-plus/test";

import { resolveMobileStageLabel, resolveMobileWordmarkSuffix } from "./mobileBranding";

describe("mobile branding", () => {
  it("names the fork T3 Code+ with no stage label", () => {
    expect(resolveMobileStageLabel("production", true)).toBeNull();
    expect(resolveMobileWordmarkSuffix(true)).toBe("Code+");
  });

  it("keeps the official stage labels", () => {
    expect(resolveMobileStageLabel("production")).toBe("Beta");
    expect(resolveMobileStageLabel("preview")).toBe("Nightly");
    expect(resolveMobileStageLabel("development")).toBe("Dev");
    expect(resolveMobileWordmarkSuffix(undefined)).toBe("Code");
  });
});
