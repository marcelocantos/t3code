// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/extends-native-error -- Standalone maintainer script uses the Node process and filesystem.
// Installs a T3 Code+ DMG (T3CODE_PLUGIN_BUILD=1) over the installed app, so that a failed
// install always leaves a working app and data to go back to:
//
//   1. refuses anything that is not a com.t3tools.t3code build newer than the installed one,
//   2. copies the app next to the installed one and checks the copy as Gatekeeper will,
//   3. quits the running app and waits for it, because replacing a running bundle breaks both,
//   4. moves the old app (never to the Bin) and clones the state database into ~/.t3-backups,
//      along with any other app in the way: T3 Code (Beta).app from before the rename, or the
//      retired side-by-side T3 Code+ build that used the name,
//   5. renames the new app into place, launches it and waits for its backend to answer.
//
// Before step 2 it also refuses a build whose commit does not contain the installed build's
// commit as an ancestor, naming the commits it lacks: an install must never silently drop work the
// running app has. `--override "<reason>"` is the explicit, logged way to do that deliberately.
// One lock covers the whole run, so two installs never overlap. Decisions go to
// ~/.t3-backups/install-guard.log.
//
// --check stops after step 2 and touches nothing installed. If it fails after step 3, `--rollback <backup dir>` puts the old app and state back.
//
//   node scripts/install-upgrade-build.ts --check release/T3-Code-0.9.0-arm64.dmg
//   node scripts/install-upgrade-build.ts release/T3-Code-0.9.0-arm64.dmg
//   node scripts/install-upgrade-build.ts --override "why live commits may be dropped" <dmg>
//   node scripts/install-upgrade-build.ts --rollback ~/.t3-backups/upgrade-0.8.0-to-0.9.0-20261205-1000
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  InstallRefusedError,
  guardInstall,
  readAppCommit,
  recordInstall,
  withInstallLock,
} from "./lib/install-guard.ts";

const BUNDLE_ID = "com.t3tools.t3code";
const APP_NAME = "T3 Code+.app";
// Overridable only so tests can run this script against a scratch directory.
const APPLICATIONS_DIR = process.env.T3_INSTALL_APPLICATIONS_DIR ?? "/Applications";
const APP = `${APPLICATIONS_DIR}/${APP_NAME}`;
// Upgrade builds before 0.9 kept the official app's file name.
const LEGACY_APP = `${APPLICATIONS_DIR}/T3 Code (Beta).app`;
const HOME = NodeOS.homedir();
const STATE_DIR = NodePath.join(HOME, ".t3/userdata");
const PROFILE_DIR = NodePath.join(HOME, "Library/Application Support/t3code-v2");
const BACKUP_ROOT = process.env.T3_INSTALL_BACKUP_ROOT ?? NodePath.join(HOME, ".t3-backups");
const LOCK_PATH = NodePath.join(BACKUP_ROOT, "install.lock");
const GUARD_LOG = NodePath.join(BACKUP_ROOT, "install-guard.log");
const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const STATE_FILES = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];
const BACKEND_READY_URL = "http://127.0.0.1:3773/.well-known/t3/environment";
const QUIT_TIMEOUT_MS = 120_000;
// The first launch after an upgrade runs the database migrations before the backend answers.
const START_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 2_000;
const LAUNCH_REGISTER_MS = 30_000;

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    rollback: { type: "string" },
    check: { type: "boolean", default: false },
    "allow-same-version": { type: "boolean", default: false },
    // Install although the build lacks commits of the running one. Needs a reason; it is logged.
    override: { type: "string" },
    // The repository the builds' commits are looked up in; the one holding this script by default.
    repo: { type: "string", default: REPO_ROOT },
  },
});

const run = (command: string, args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8" }).trim();
const tryRun = (command: string, args: ReadonlyArray<string>): string | null => {
  try {
    return run(command, args);
  } catch {
    return null;
  }
};
// `open` hands the caller's environment to the app it launches. Inherited from an agent's
// shell, variables like T3CODE_THREAD_ID would reach every agent the app starts afterwards.
const LAUNCH_ENV_KEYS = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "__CF_USER_TEXT_ENCODING",
];
const launchApp = (app: string) => {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  for (const key of LAUNCH_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  NodeChildProcess.execFileSync("open", [app], { env });
};
// `::step` lines become the checklist on a cv job's status page; elsewhere they read as progress.
const step = (text: string) => console.log(`::step ${text}`);
class InstallError extends Error {}
const fail = (message: string): never => {
  throw new InstallError(message);
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const plist = (app: string, key: string) =>
  tryRun("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, `${app}/Contents/Info.plist`]);
const compareVersions = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

const bundleId = (app: string) => plist(app, "CFBundleIdentifier");
// The app this script upgrades, wherever it is installed.
const installedApp = () =>
  [APP, LEGACY_APP].find((app) => NodeFS.existsSync(app) && bundleId(app) === BUNDLE_ID);

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
// AppleScript stops seeing an app once its bundle has moved, but LaunchServices still has its pid.
const runningPid = () => {
  const info = tryRun("lsappinfo", ["info", "-only", "pid", "-app", BUNDLE_ID]) ?? "";
  const pid = /pid = (\d+)/.exec(info)?.[1];
  // LaunchServices can keep listing a pid after the process has exited.
  return pid !== undefined && processExists(Number(pid)) ? pid : null;
};
const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const isRunning = () =>
  runningPid() !== null ||
  run("osascript", ["-e", `application id "${BUNDLE_ID}" is running`]) === "true";
// Set once this script has asked T3 to quit, so a failure afterwards can reopen it.
let quitRequested = false;
async function quitApp() {
  if (!isRunning()) return;
  step("Quitting T3 Code");
  quitRequested = true;
  tryRun("osascript", ["-e", `tell application id "${BUNDLE_ID}" to quit`]);
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  while (isRunning()) {
    if (Date.now() > deadline) {
      const pid = runningPid();
      const process = pid === null ? null : tryRun("ps", ["-o", "lstart=,command=", "-p", pid]);
      fail(
        `T3 Code did not quit. LaunchServices pid: ${pid ?? "none"}` +
          (process ? ` (${process})` : "") +
          `; AppleScript says running: ${tryRun("osascript", ["-e", `application id "${BUNDLE_ID}" is running`])}.`,
      );
    }
    await wait(POLL_MS);
  }
  // Its backend and helpers exit after the app does.
  await wait(5_000);
}

// Gatekeeper's own launch check, plus a full signature check that catches a partial copy.
function checkApp(app: string) {
  if (tryRun("codesign", ["--verify", "--deep", "--strict", app]) === null)
    fail(`${app} fails its signature check; the copy may be incomplete.`);
  if (tryRun("spctl", ["--assess", "--type", "execute", app]) === null)
    fail(`Gatekeeper rejects ${app}.`);
}

function cloneState(backup: string) {
  for (const name of ["userdata", "t3code-v2"])
    NodeFS.rmSync(NodePath.join(backup, name), { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(backup, "userdata"), { recursive: true });
  for (const name of STATE_FILES) {
    const source = NodePath.join(STATE_DIR, name);
    if (NodeFS.existsSync(source))
      run("cp", ["-c", source, NodePath.join(backup, "userdata", name)]);
  }
  for (const name of NodeFS.readdirSync(STATE_DIR)) {
    const source = NodePath.join(STATE_DIR, name);
    if (name.endsWith(".json") && NodeFS.statSync(source).isFile())
      run("cp", ["-c", source, NodePath.join(backup, "userdata", name)]);
  }
  run("cp", ["-Rc", PROFILE_DIR, NodePath.join(backup, "t3code-v2")]);
}

async function waitForBackend(version: string) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  const versionFile = NodePath.join(STATE_DIR, "desktop-last-started-version");
  // `open` returns before LaunchServices lists the new process.
  const registerDeadline = Date.now() + LAUNCH_REGISTER_MS;
  let seen = false;
  while (Date.now() < deadline) {
    const started = NodeFS.existsSync(versionFile)
      ? NodeFS.readFileSync(versionFile, "utf8").trim()
      : null;
    const ready = await fetch(BACKEND_READY_URL).then(
      (response) => response.ok,
      () => false,
    );
    if (started === version && ready) return true;
    const pid = runningPid();
    if (pid === null) {
      if (seen || Date.now() > registerDeadline) return false;
      await wait(POLL_MS);
      continue;
    }
    seen = true;
    const executable = tryRun("ps", ["-o", "comm=", "-p", pid]) ?? "";
    if (!executable.startsWith(`${APP}/`)) {
      console.error(`Another copy of the app is running instead: ${executable}`);
      return false;
    }
    await wait(POLL_MS);
  }
  return false;
}

async function rollback(backup: string) {
  // The previous app keeps its own file name in the backup, which is where it goes back to.
  const oldName = NodeFS.readdirSync(backup).find((name) => name.endsWith(".app"));
  if (oldName === undefined) fail(`${backup} holds no app to restore.`);
  const oldApp = NodePath.join(backup, oldName!);
  await quitApp();
  const failed = NodePath.join(backup, "failed");
  NodeFS.mkdirSync(failed, { recursive: true });
  if (NodeFS.existsSync(APP)) NodeFS.renameSync(APP, NodePath.join(failed, APP_NAME));
  for (const name of STATE_FILES) {
    const current = NodePath.join(STATE_DIR, name);
    if (NodeFS.existsSync(current)) NodeFS.renameSync(current, NodePath.join(failed, name));
    const saved = NodePath.join(backup, "userdata", name);
    if (NodeFS.existsSync(saved)) run("cp", ["-c", saved, current]);
  }
  NodeFS.renameSync(PROFILE_DIR, NodePath.join(failed, "t3code-v2"));
  run("cp", ["-Rc", NodePath.join(backup, "t3code-v2"), PROFILE_DIR]);
  const restored = NodePath.join(APPLICATIONS_DIR, oldName!);
  run("ditto", [oldApp, restored]);
  console.log(
    `Restored the app and state from ${backup}; what the failed build wrote is in ${failed}.`,
  );
  launchApp(restored);
}

async function install(dmg: string) {
  const current =
    installedApp() ?? fail(`No ${BUNDLE_ID} app is installed; this script upgrades it in place.`);
  const installed =
    plist(current, "CFBundleShortVersionString") ?? fail("Cannot read the installed version.");

  const mount = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upgrade-"));
  if (tryRun("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg]) === null)
    fail(`Cannot mount ${dmg}. If it is already open in Finder, eject it first.`);
  const staged = NodePath.join(APPLICATIONS_DIR, `${APP_NAME}.installing`);
  let version: string;
  try {
    const source = NodePath.join(mount, APP_NAME);
    // Builds before 0.9 also came as a side-by-side T3 Code+ with its own, empty, state.
    if (bundleId(source) !== BUNDLE_ID)
      fail(`${dmg} is not a T3 Code+ upgrade: it holds no ${BUNDLE_ID} app named ${APP_NAME}.`);
    version = plist(source, "CFBundleShortVersionString") ?? fail("Cannot read the new version.");
    const order = compareVersions(version, installed);
    if (order < 0 || (order === 0 && !values["allow-same-version"]))
      fail(`${dmg} is ${version}; ${installed} is installed.`);
    // Before anything is copied or quit: the new build must contain what the running one has.
    const decision = guardInstall({
      repo: NodePath.resolve(values.repo),
      live: readAppCommit(current),
      candidate: readAppCommit(source),
      override: values.override,
      logPath: GUARD_LOG,
    });
    if (decision.outcome === "override") step(`Override logged in ${GUARD_LOG}`);
    NodeFS.rmSync(staged, { recursive: true, force: true });
    step(`Copying ${version} beside the installed ${installed}`);
    run("ditto", [source, staged]);
  } finally {
    tryRun("hdiutil", ["detach", mount]);
  }
  try {
    checkApp(staged);
  } catch (error) {
    NodeFS.rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  if (values.check) {
    NodeFS.rmSync(staged, { recursive: true, force: true });
    console.log(`${version} passes its checks; nothing installed was changed.`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const backup = NodePath.join(BACKUP_ROOT, `upgrade-${installed}-to-${version}-${stamp}`);
  NodeFS.mkdirSync(backup, { recursive: true });
  // Something relaunched the app during the first 0.9.0 install, so copy the state only while
  // nothing runs, and check again afterwards.
  for (let attempt = 1; ; attempt++) {
    await quitApp();
    step(`Backing up ${installed} and its state to ${backup}`);
    cloneState(backup);
    if (!isRunning()) break;
    if (attempt === 3)
      fail("T3 Code keeps being relaunched during the backup. Find what opens it.");
    console.log("The app was relaunched during the backup; quitting it and backing up again.");
  }
  step(`Installing ${version} as ${APP}`);
  const saved = NodePath.join(backup, NodePath.basename(current));
  // A clone, not a move: a pinned Dock icon follows a moved app, and would open the backup.
  run("cp", ["-Rc", current, saved]);
  NodeFS.rmSync(current, { recursive: true, force: true });
  // Another app with this name, such as the retired side-by-side build, would block the rename.
  if (NodeFS.existsSync(APP)) {
    const displaced = NodePath.join(backup, "displaced");
    NodeFS.mkdirSync(displaced, { recursive: true });
    NodeFS.renameSync(APP, NodePath.join(displaced, APP_NAME));
    console.log(`Moved another ${APP_NAME} out of the way, to ${displaced}.`);
  }
  NodeFS.renameSync(staged, APP);
  try {
    checkApp(APP);
  } catch (error) {
    NodeFS.renameSync(APP, staged);
    NodeFS.renameSync(saved, current);
    launchApp(current);
    throw error;
  }
  // LaunchServices would otherwise relaunch the old copy in the backup by its bundle id.
  tryRun(LSREGISTER, ["-u", saved]);

  // `open` would only bring forward a copy that is already running.
  await quitApp();
  step(`Launching ${version}; the first launch migrates the database, which can take minutes`);
  launchApp(APP);
  if (await waitForBackend(version)) {
    step(`T3 Code+ ${version} is running. The previous app and state are in ${backup}`);
    return;
  }
  fail(
    `${version} did not come up. Do not move it to the Bin. To go back to ${installed}:\n` +
      `  node scripts/install-upgrade-build.ts --rollback '${backup}'`,
  );
}

try {
  // A rollback is the owner's own recovery from a failed install, so it needs no reason; it
  // still takes the lock, so it cannot run under an install, and is logged.
  await withInstallLock(LOCK_PATH, async () => {
    if (values.rollback !== undefined) {
      recordInstall(GUARD_LOG, { outcome: "rollback", backup: values.rollback });
      await rollback(values.rollback);
    } else if (positionals.length === 1) await install(NodePath.resolve(positionals[0]!));
    else
      fail(
        'usage: install-upgrade-build.ts [--override "<reason>"] <upgrade DMG> | --rollback <backup dir>',
      );
  });
} catch (error) {
  if (error instanceof InstallRefusedError) {
    console.error(`install-upgrade-build: ${error.message}`);
    // Nothing was quit or changed, so there is nothing to reopen or clean up.
    process.exit(1);
  }
  if (!(error instanceof InstallError)) throw error;
  console.error(`install-upgrade-build: ${error.message}`);
  process.exitCode = 1;
  // Never leave the owner without T3 because this script gave up after quitting it.
  NodeFS.rmSync(NodePath.join(APPLICATIONS_DIR, `${APP_NAME}.installing`), {
    recursive: true,
    force: true,
  });
  const app = installedApp();
  if (quitRequested && !isRunning() && app !== undefined) {
    step(`Reopening ${app}`);
    launchApp(app);
  }
}
