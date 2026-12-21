// oxlint-disable effecttsgo/node-builtin-import -- builds scratch git repositories and fake app bundles
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  InstallRefusedError,
  guardInstall,
  readAppCommit,
  withInstallLock,
} from "./install-guard.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** An asar holding only package.json, laid out as @electron/asar writes it. */
const writeAsar = (file: string, packageJson: unknown) => {
  const content = Buffer.from(JSON.stringify(packageJson));
  const header = Buffer.from(
    JSON.stringify({ files: { "package.json": { size: content.length, offset: "0" } } }),
  );
  const padded = Math.ceil(header.length / 4) * 4;
  const prefix = Buffer.alloc(16 + padded);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + padded, 4);
  prefix.writeUInt32LE(4 + padded, 8);
  prefix.writeUInt32LE(header.length, 12);
  header.copy(prefix, 16);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, Buffer.concat([prefix, content]));
};

const fakeApp = (app: string, version: string, commit: string | undefined) => {
  NodeFS.mkdirSync(NodePath.join(app, "Contents"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(app, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.t3tools.t3code</string>
<key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
  );
  writeAsar(NodePath.join(app, "Contents/Resources/app.asar"), {
    name: "t3code",
    version,
    ...(commit === undefined ? {} : { t3codeCommitHash: commit.slice(0, 12) }),
  });
};

// The repository and its commits are built once: no test changes them. Anything a test writes
// (log, lock, fake Applications and backup directories) lives in its own `scratch()` directory,
// so the tests that drive the real script can run side by side.
let root: string;
let repo: string;
const scratch = (name: string) => NodeFS.mkdtempSync(NodePath.join(root, `${name}-`));
const commits: Record<"base" | "live" | "later" | "other", string> = {
  base: "",
  live: "",
  later: "",
  other: "",
};
const commit = (message: string, parent: string) => {
  git(repo, "checkout", "-q", "--detach", parent);
  git(repo, "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

beforeAll(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "install-guard-")));
  repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  commits.base = git(repo, "rev-parse", "HEAD");
  // `other` branched from base without `live`, as a second branch's build does.
  commits.live = commit("live: the build the owner is running", commits.base);
  commits.later = commit("later: built on live", commits.live);
  commits.other = commit("other: a sibling branch", commits.base);
});
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const entries = (log: string) =>
  NodeFS.readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const guard = (
  live: string | null,
  candidate: string | null,
  override?: string,
  log = NodePath.join(scratch("guard"), "install-guard.log"),
) =>
  guardInstall({
    repo,
    live: live?.slice(0, 12) ?? null,
    candidate: candidate?.slice(0, 12) ?? null,
    override,
    logPath: log,
  });

describe("readAppCommit", () => {
  it("reads the commit a build embeds in its package.json", () => {
    const app = NodePath.join(scratch("app"), "T3 Code+.app");
    fakeApp(app, "0.11.0", commits.live);
    expect(readAppCommit(app)).toBe(commits.live.slice(0, 12));
  });

  it("is null for a build that embeds none, or no app at all", () => {
    const app = NodePath.join(scratch("app"), "T3 Code+.app");
    fakeApp(app, "0.11.0", undefined);
    expect(readAppCommit(app)).toBeNull();
    expect(readAppCommit(NodePath.join(root, "missing.app"))).toBeNull();
  });
});

describe("guardInstall", () => {
  it("refuses a tree missing the live commit and names the missing commits", () => {
    const log = NodePath.join(scratch("guard"), "install-guard.log");
    const refusal = (() => {
      try {
        guard(commits.live, commits.other, undefined, log);
      } catch (error) {
        return error;
      }
    })();
    expect(refusal).toBeInstanceOf(InstallRefusedError);
    const message = (refusal as Error).message;
    expect(message).toContain(commits.live.slice(0, 12));
    expect(message).toContain("live: the build the owner is running");
    expect(message).not.toContain(commits.base.slice(0, 12));
    expect(entries(log).map((entry) => entry.outcome)).toEqual(["refused"]);
  });

  it("lets a descendant of the live commit proceed", () => {
    expect(guard(commits.live, commits.later)).toEqual({ outcome: "installed", missing: [] });
    expect(guard(commits.live, commits.live).outcome).toBe("installed");
  });

  it("proceeds on an override, and logs the reason and what it drops", () => {
    const log = NodePath.join(scratch("guard"), "install-guard.log");
    const decision = guard(commits.later, commits.live, "later is broken", log);
    expect(decision.outcome).toBe("override");
    expect(decision.missing).toHaveLength(1);
    expect(decision.missing[0]).toContain("later: built on live");
    const [entry] = entries(log);
    expect(entry).toMatchObject({
      outcome: "override",
      reason: "later is broken",
      previous: commits.later.slice(0, 12),
      revision: commits.live.slice(0, 12),
    });
  });

  it("needs a reason for an override", () => {
    expect(() => guard(commits.live, commits.other, "  ")).toThrow(InstallRefusedError);
  });

  it("refuses what it cannot compare, unless overridden", () => {
    expect(() => guard(null, commits.later)).toThrow(/cannot read the live build's commit/);
    expect(() => guard(commits.live, null)).toThrow(/cannot read the new build's commit/);
    expect(() => guard("f".repeat(12), commits.later)).toThrow(/not in this repository/);
    expect(guard("f".repeat(12), commits.later, "gone from this clone").outcome).toBe("override");
  });
});

describe("withInstallLock", () => {
  let lockPath = "";
  beforeEach(() => {
    lockPath = NodePath.join(scratch("lock"), "install.lock");
  });
  const lock = () => lockPath;

  it("refuses a second install while the first runs, and names the first", async () => {
    let second: unknown;
    await withInstallLock(lock(), async () => {
      second = await withInstallLock(lock(), async () => "ran").catch((error) => error);
    });
    expect(second).toBeInstanceOf(InstallRefusedError);
    expect((second as Error).message).toContain("another install");
    expect((second as Error).message).toContain(`pid ${process.pid}`);
  });

  it("waits for the first when asked to, then runs", async () => {
    const order: string[] = [];
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    // The first call takes the lock before its first await, so the second finds it held.
    const first = withInstallLock(lock(), async () => {
      await gate;
      order.push("first");
    });
    const second = withInstallLock(
      lock(),
      async () => {
        order.push("second");
      },
      { waitMs: 5_000 },
    );
    finish();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });

  it("is released when the install fails, and when it finishes", async () => {
    await expect(
      withInstallLock(lock(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await withInstallLock(lock(), async () => "again")).toBe("again");
    expect(NodeFS.existsSync(lock())).toBe(false);
  });

  it("takes over a lock whose owner has died", async () => {
    const dead = NodeChildProcess.spawnSync("true").pid;
    NodeFS.writeFileSync(lock(), JSON.stringify({ pid: dead, since: "long ago" }));
    expect(await withInstallLock(lock(), async () => "ran")).toBe("ran");
  });
});

// Slow on purpose (about 20 s): macOS takes ~5 s to create a disk image and ~6 s to attach it,
// and two attaches at once fail. So one image is made once and used by two tests in sequence.
describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "install-upgrade-build.ts",
  () => {
    const script = NodePath.resolve(import.meta.dirname, "../install-upgrade-build.ts");
    const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
    let dmg = "";

    beforeAll(async () => {
      const source = NodePath.join(scratch("dmg"), "src");
      fakeApp(NodePath.join(source, "T3 Code+.app"), "0.11.1", commits.other);
      dmg = `${source}.dmg`;
      await execFile("hdiutil", ["create", "-quiet", "-srcfolder", source, "-format", "UDZO", dmg]);
    });

    const run = async (image: string, setup: (backups: string) => void, ...extra: string[]) => {
      const dir = scratch("install");
      const apps = NodePath.join(dir, "Applications");
      const backups = NodePath.join(dir, "backups");
      // The script reads these two paths from the environment. Refuse to run if either would be real.
      for (const dirPath of [apps, backups]) expect(dirPath.startsWith(root)).toBe(true);
      fakeApp(NodePath.join(apps, "T3 Code+.app"), "0.11.0", commits.live);
      setup(backups);
      const result = await execFile(
        process.execPath,
        [script, "--check", "--repo", repo, ...extra, image],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            T3_INSTALL_APPLICATIONS_DIR: apps,
            T3_INSTALL_BACKUP_ROOT: backups,
          },
        },
      ).then(
        ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
        (error: { code: number; stdout: string; stderr: string }) => ({
          status: error.code,
          stdout: error.stdout,
          stderr: error.stderr,
        }),
      );
      return { ...result, apps, backups };
    };
    const nothing = () => {};

    it("refuses a build missing the installed commit before touching anything", async () => {
      const result = await run(dmg, nothing);
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("Quitting");
      expect(result.stderr).toContain(commits.live.slice(0, 12));
      expect(result.stderr).toContain("live: the build the owner is running");
      expect(NodeFS.readdirSync(result.apps)).toEqual(["T3 Code+.app"]);
    });

    it("goes past the guard on --override (and stops at the fake bundle's signature), logged", async () => {
      const result = await run(dmg, nothing, "--override", "deliberate");
      expect(result.stderr).not.toContain("lacks");
      expect(result.stderr).toContain("signature check");
      expect(result.stdout + result.stderr).toContain("OVERRIDE");
      const logged = NodeFS.readFileSync(
        NodePath.join(result.backups, "install-guard.log"),
        "utf8",
      );
      expect(logged).toContain('"outcome":"override"');
      expect(logged).toContain('"reason":"deliberate"');
    });

    it("refuses while another install holds the lock", async () => {
      const result = await run(NodePath.join(root, "never-opened.dmg"), (backups) => {
        NodeFS.mkdirSync(backups, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(backups, "install.lock"),
          JSON.stringify({ pid: process.pid, since: "now" }),
        );
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("another install");
    });
  },
);
