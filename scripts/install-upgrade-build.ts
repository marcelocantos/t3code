// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off globalFetch:off extendsNativeError:off
// Installs an upgrade-mode DMG (T3CODE_PLUGIN_BUILD=upgrade) over the official app, so that a
// failed install always leaves a working app and data to go back to:
//
//   1. refuses anything that is not an upgrade build newer than the installed one,
//   2. copies the app next to the installed one and checks the copy as Gatekeeper will,
//   3. quits the running app and waits for it, because replacing a running bundle breaks both,
//   4. moves the old app (never to the Bin) and clones the state database into ~/.t3-backups,
//   5. renames the new app into place, launches it and waits for its backend to answer.
//
// --check stops after step 2 and touches nothing installed. If it fails after step 3, `--rollback <backup dir>` puts the old app and state back.
//
//   node scripts/install-upgrade-build.ts --check release/T3-Code-0.8.0-upgrade-arm64.dmg
//   node scripts/install-upgrade-build.ts release/T3-Code-0.8.0-upgrade-arm64.dmg
//   node scripts/install-upgrade-build.ts --rollback ~/.t3-backups/upgrade-20261205-1000
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const BUNDLE_ID = "com.t3tools.t3code";
const APP = "/Applications/T3 Code (Beta).app";
const HOME = NodeOS.homedir();
const STATE_DIR = NodePath.join(HOME, ".t3/userdata");
const PROFILE_DIR = NodePath.join(HOME, "Library/Application Support/t3code-v2");
const BACKUP_ROOT = NodePath.join(HOME, ".t3-backups");
const STATE_FILES = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];
const BACKEND_READY_URL = "http://127.0.0.1:3773/.well-known/t3/environment";
const QUIT_TIMEOUT_MS = 120_000;
// The first launch after an upgrade runs the database migrations before the backend answers.
const START_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 2_000;

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    rollback: { type: "string" },
    check: { type: "boolean", default: false },
    "allow-same-version": { type: "boolean", default: false },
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

const isRunning = () =>
  run("osascript", ["-e", `application id "${BUNDLE_ID}" is running`]) === "true";
async function quitApp() {
  if (!isRunning()) return;
  console.log("Quitting T3 Code (Beta)…");
  tryRun("osascript", ["-e", `tell application id "${BUNDLE_ID}" to quit`]);
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  while (isRunning()) {
    if (Date.now() > deadline) fail("T3 Code (Beta) did not quit. Quit it yourself and run again.");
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
  while (Date.now() < deadline) {
    const started = NodeFS.existsSync(versionFile)
      ? NodeFS.readFileSync(versionFile, "utf8").trim()
      : null;
    const ready = await fetch(BACKEND_READY_URL).then(
      (response) => response.ok,
      () => false,
    );
    if (started === version && ready) return true;
    if (!isRunning()) return false;
    await wait(POLL_MS);
  }
  return false;
}

async function rollback(backup: string) {
  const oldApp = NodePath.join(backup, "T3 Code (Beta).app");
  if (!NodeFS.existsSync(oldApp)) fail(`${backup} holds no app to restore.`);
  await quitApp();
  const failed = NodePath.join(backup, "failed");
  NodeFS.mkdirSync(failed, { recursive: true });
  if (NodeFS.existsSync(APP)) NodeFS.renameSync(APP, NodePath.join(failed, "T3 Code (Beta).app"));
  for (const name of STATE_FILES) {
    const current = NodePath.join(STATE_DIR, name);
    if (NodeFS.existsSync(current)) NodeFS.renameSync(current, NodePath.join(failed, name));
    const saved = NodePath.join(backup, "userdata", name);
    if (NodeFS.existsSync(saved)) run("cp", ["-c", saved, current]);
  }
  NodeFS.renameSync(PROFILE_DIR, NodePath.join(failed, "t3code-v2"));
  run("cp", ["-Rc", NodePath.join(backup, "t3code-v2"), PROFILE_DIR]);
  run("ditto", [oldApp, APP]);
  console.log(
    `Restored the app and state from ${backup}; what the failed build wrote is in ${failed}.`,
  );
  run("open", [APP]);
}

async function install(dmg: string) {
  if (!NodeFS.existsSync(APP)) fail(`${APP} is not installed; this script upgrades it in place.`);
  const installed =
    plist(APP, "CFBundleShortVersionString") ?? fail("Cannot read the installed version.");

  const mount = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upgrade-"));
  if (tryRun("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg]) === null)
    fail(`Cannot mount ${dmg}. If it is already open in Finder, eject it first.`);
  const staged = `${APP}.installing`;
  let version: string;
  try {
    const source = NodePath.join(mount, "T3 Code (Beta).app");
    // A parallel build (T3 Code+) here would start with empty state; it is not an upgrade.
    if (plist(source, "CFBundleIdentifier") !== BUNDLE_ID)
      fail(`${dmg} is not an upgrade build: it holds no ${BUNDLE_ID} app named T3 Code (Beta).`);
    version = plist(source, "CFBundleShortVersionString") ?? fail("Cannot read the new version.");
    const order = compareVersions(version, installed);
    if (order < 0 || (order === 0 && !values["allow-same-version"]))
      fail(`${dmg} is ${version}; ${installed} is installed.`);
    NodeFS.rmSync(staged, { recursive: true, force: true });
    console.log(`Copying ${version} beside the installed ${installed}…`);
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

  await quitApp();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const backup = NodePath.join(BACKUP_ROOT, `upgrade-${installed}-to-${version}-${stamp}`);
  NodeFS.mkdirSync(backup, { recursive: true });
  console.log(`Backing up ${installed} and its state to ${backup}…`);
  cloneState(backup);
  NodeFS.renameSync(APP, NodePath.join(backup, "T3 Code (Beta).app"));
  NodeFS.renameSync(staged, APP);
  try {
    checkApp(APP);
  } catch (error) {
    NodeFS.renameSync(APP, staged);
    NodeFS.renameSync(NodePath.join(backup, "T3 Code (Beta).app"), APP);
    run("open", [APP]);
    throw error;
  }

  console.log(
    `Launching ${version}. The first launch migrates the database, which can take minutes.`,
  );
  run("open", [APP]);
  if (await waitForBackend(version)) {
    console.log(
      `T3 Code (Beta) ${version} is running. The previous app and state are in ${backup}.`,
    );
    return;
  }
  fail(
    `${version} did not come up. Do not move it to the Bin. To go back to ${installed}:\n` +
      `  node scripts/install-upgrade-build.ts --rollback '${backup}'`,
  );
}

try {
  if (values.rollback !== undefined) await rollback(values.rollback);
  else if (positionals.length === 1) await install(NodePath.resolve(positionals[0]!));
  else fail("usage: install-upgrade-build.ts <upgrade DMG> | --rollback <backup dir>");
} catch (error) {
  if (!(error instanceof InstallError)) throw error;
  console.error(`install-upgrade-build: ${error.message}`);
  process.exitCode = 1;
}
