// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error -- standalone install script with no Effect runtime; it must run before dependencies exist
// Guards the T3 Code+ install against replacing the running build with a tree that lacks
// commits the running build has. It uses only node builtins, so install-upgrade-build.ts
// still runs with plain `node` and no installed packages.
//
// An install of a tree that was missing seven commits the owner was running was caught by hand
// on 2026-12-17. The running build names its own commit (`t3codeCommitHash` in the package.json
// inside its app.asar), so the check needs no record kept anywhere else.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export class InstallRefusedError extends Error {}

const MAX_LISTED = 50;

/**
 * The commit a build was made from, read from the package.json inside its app.asar: an asar is
 * a size-prefixed JSON header followed by the file bytes, which needs no unpacking tool.
 * Null when the app, the file or the field is absent.
 */
export const readAppCommit = (app: string): string | null => {
  try {
    const fd = NodeFS.openSync(NodePath.join(app, "Contents/Resources/app.asar"), "r");
    try {
      const prefix = Buffer.alloc(16);
      NodeFS.readSync(fd, prefix, 0, 16, 0);
      const headerEnd = 8 + prefix.readUInt32LE(4);
      const json = Buffer.alloc(prefix.readUInt32LE(12));
      NodeFS.readSync(fd, json, 0, json.length, 16);
      const entry = (
        JSON.parse(json.toString("utf8")) as {
          files: Record<string, { size: number; offset: string }>;
        }
      ).files["package.json"];
      if (entry === undefined) return null;
      const content = Buffer.alloc(entry.size);
      NodeFS.readSync(fd, content, 0, entry.size, headerEnd + Number(entry.offset));
      const hash = (JSON.parse(content.toString("utf8")) as { t3codeCommitHash?: unknown })
        .t3codeCommitHash;
      return typeof hash === "string" && /^[0-9a-f]{7,40}$/i.test(hash) ? hash.toLowerCase() : null;
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return null;
  }
};

const gitOut = (repo: string, args: string[]) =>
  NodeChildProcess.spawnSync("git", args, { cwd: repo, encoding: "utf8" });

/**
 * Commits the live build has that the candidate lacks, newest first, as `hash subject`.
 * Empty exactly when the live commit is an ancestor of (or equal to) the candidate.
 */
export const missingCommits = (repo: string, live: string, candidate: string): string[] => {
  for (const hash of [live, candidate]) {
    if (gitOut(repo, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`]).status !== 0)
      throw new InstallRefusedError(
        `commit ${hash} is not in this repository (${repo}), so it cannot be compared with the ` +
          "running build; fetch it, or install from the repository it was built in",
      );
  }
  const listing = gitOut(repo, ["log", "--format=%H %s", `${candidate}..${live}`]);
  if (listing.status !== 0) throw new InstallRefusedError(`git log failed: ${listing.stderr}`);
  return listing.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(0, 12) + line.slice(40));
};

export const recordInstall = (logPath: string, entry: Record<string, unknown>) => {
  NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
  NodeFS.appendFileSync(
    logPath,
    JSON.stringify({
      time: new Date().toISOString(),
      user: process.env.USER ?? null,
      pid: process.pid,
      cwd: process.cwd(),
      ...entry,
    }) + "\n",
  );
};

export interface GuardInput {
  readonly repo: string;
  /** The running build's commit, or null when it cannot be read. */
  readonly live: string | null;
  readonly candidate: string | null;
  /** A deliberate override, with the reason it is being done. */
  readonly override?: string | undefined;
  readonly logPath: string;
}

/**
 * Refuses a candidate that lacks the live commit unless knowingly overridden. Every decision is
 * logged first, so an override that cannot be recorded does not go ahead.
 */
export const guardInstall = (input: GuardInput) => {
  const { repo, live, candidate, override, logPath } = input;
  const base = { previous: live, revision: candidate };
  if (override !== undefined && override.trim() === "") {
    recordInstall(logPath, { outcome: "refused", ...base, reason: "override without a reason" });
    throw new InstallRefusedError(
      "an override needs a reason; say why live commits may be dropped",
    );
  }
  let missing: string[];
  let unverifiable: string | null = null;
  if (live === null) unverifiable = "cannot read the live build's commit";
  else if (candidate === null) unverifiable = "cannot read the new build's commit";
  if (unverifiable !== null) {
    missing = [unverifiable];
  } else {
    try {
      missing = missingCommits(repo, live!, candidate!);
    } catch (error) {
      if (!(error instanceof InstallRefusedError)) throw error;
      unverifiable = error.message;
      missing = [error.message];
    }
  }
  if (missing.length === 0) {
    recordInstall(logPath, { outcome: "installed", ...base, missing });
    return { outcome: "installed" as const, missing };
  }
  if (override === undefined) {
    recordInstall(logPath, { outcome: "refused", ...base, missing });
    if (unverifiable !== null)
      throw new InstallRefusedError(
        `refusing to install: ${unverifiable}. If the install is deliberate, pass --override "reason".`,
      );
    const listed = missing
      .slice(0, MAX_LISTED)
      .map((line) => `  ${line}`)
      .join("\n");
    const more = missing.length > MAX_LISTED ? `\n  … and ${missing.length - MAX_LISTED} more` : "";
    throw new InstallRefusedError(
      `refusing to install ${candidate}: it lacks ${missing.length} commit(s) of the running build ` +
        `${live}:\n${listed}${more}\n` +
        'Merge or rebase onto the running commit and rebuild. For a deliberate rollback, pass --override "reason" (it is logged).',
    );
  }
  recordInstall(logPath, { outcome: "override", ...base, missing, reason: override });
  console.log(`OVERRIDE: dropping ${missing.length} live commit(s): ${override}`);
  return { outcome: "override" as const, missing };
};

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` as the only install: a lock file that names its owner. A second install refuses
 * (or, with `waitMs`, waits) and is then judged against what the first installed. A lock whose
 * owner has died is taken over.
 */
export const withInstallLock = async <T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> => {
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, since: new Date().toISOString() });
  const deadline = Date.now() + (options.waitMs ?? 0);
  for (;;) {
    try {
      NodeFS.writeFileSync(lockPath, mine, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const held = NodeFS.existsSync(lockPath) ? NodeFS.readFileSync(lockPath, "utf8") : "";
    let owner: { pid?: number; since?: string } = {};
    try {
      owner = JSON.parse(held);
    } catch {
      // A lock being written, or garbage: treat the owner as unknown and alive until it is stale.
    }
    if (typeof owner.pid === "number" && !processExists(owner.pid)) {
      // Remove only the lock we read, in case another taker replaced it meanwhile.
      if (NodeFS.existsSync(lockPath) && NodeFS.readFileSync(lockPath, "utf8") === held)
        NodeFS.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline)
      throw new InstallRefusedError(
        `another install is running (pid ${owner.pid ?? "unknown"}, since ${owner.since ?? "unknown"}); ` +
          `remove ${lockPath} only if that is wrong`,
      );
    await sleep(100);
  }
  try {
    return await fn();
  } finally {
    if (NodeFS.existsSync(lockPath) && NodeFS.readFileSync(lockPath, "utf8") === mine)
      NodeFS.rmSync(lockPath, { force: true });
  }
};
