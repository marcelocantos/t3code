# Sidebar panel plugins

## Install the macOS plugin build

The fork is **T3 Code+**. It replaces the official T3 Code desktop app and continues its installation: it has the official bundle identifier, reads `~/.t3` and the `t3code-v2` browser profile, and uses the same Keychain item for saved secrets, so settings, projects and threads carry over. The official app and the fork cannot be installed side by side. Before 0.9.0 the fork came in two variants: a side-by-side **T3 Code+** with its own data in `~/.t3-plugins`, and an in-place build named **T3 Code (Beta)**. Only the in-place build remains, now named T3 Code+.

Download the Apple Silicon DMG from [this fork's releases](https://github.com/marcelocantos/t3code/releases) and install it with the script, not by dragging it from the DMG:

```sh
node apps/server/scripts/rehearse-migrations.ts "$(scratch-root)/t3-rehearse"   # optional: migrate a copy of the real database first
node scripts/install-upgrade-build.ts --check T3-Code-<version>-arm64.dmg
node scripts/install-upgrade-build.ts T3-Code-<version>-arm64.dmg
```

The script refuses anything but a newer `com.t3tools.t3code` build, and refuses a build whose commit does not contain the installed build's commit as an ancestor. Each build names its own commit (`t3codeCommitHash` in the `package.json` inside its `app.asar`), so the check needs no separate record; the refusal lists the commits the new build lacks, and nothing is copied or quit. A deliberate rollback to a tree without them is `--override "<reason>"`, which is logged with the dropped commits in `~/.t3-backups/install-guard.log`; `--repo <dir>` names the checkout the commits are looked up in (this one by default). One lock, `~/.t3-backups/install.lock`, covers every run including `--rollback`, so a second install refuses while the first runs. Then it checks its copy of the new app with `codesign` and `spctl` before touching the installed one. Then it quits the running app, moves the old app and clones its state into `~/.t3-backups/upgrade-<old>-to-<new>-<time>`, puts the new app at `/Applications/T3 Code+.app` and waits for its backend to answer. The old app may be `T3 Code (Beta).app`, the name before 0.9.0; another app already at `T3 Code+.app`, such as the retired side-by-side build, is moved into the backup's `displaced` folder. A Dock icon kept for `T3 Code (Beta).app` stops working after the rename; drag T3 Code+ to the Dock again.

A drag from the DMG copies over the app even while it runs. When that was done with 0.8.0, Gatekeeper refused the copy, although the DMG's app passes every check. macOS then offers to move the app to the Bin, which removes the only installed copy. If a new build does not come up, do not move it to the Bin. Run `node scripts/install-upgrade-build.ts --rollback <backup dir>`, which restores the old app, database and browser profile. A rollback discards what the new build wrote, and an older build may not open a database the new one has migrated.

Use this fork's desktop app or bundled web client for panels; official T3 clients do not include the panel renderers.

A plugin that advertises itself (see [Discovery](#discovery)) appears in **Settings → Plugins**; nothing needs configuring by hand. The URL it advertises is resolved by the T3 environment hosting the thread, so a loopback address refers to that machine. T3 never launches a discovered plugin: each one is a service its own project runs. Only a sidecar entry in `panel-plugins.json` (below) makes T3 start a process.

## Build modes

`T3CODE_PLUGIN_BUILD=1` builds the fork; unset builds upstream. Set it for both `vp run build:desktop` and `vp run dist:desktop:artifact --platform mac --target dmg --arch arm64 --skip-build`; the build rejects any other value.

| Value | Variant  | App identity                             | State                        | Updates          |
| ----- | -------- | ---------------------------------------- | ---------------------------- | ---------------- |
| unset | Upstream | `com.t3tools.t3code`, **T3 Code (Beta)** | `~/.t3`, `t3code-v2` profile | Upstream feed    |
| `1`   | Fork     | `com.t3tools.t3code`, **T3 Code+**       | `~/.t3`, `t3code-v2` profile | Disabled in code |

Only the product name differs, which renames the app bundle, its window and menus. Electron keys the Keychain "Safe Storage" item to the package name (`t3code`), which both variants share, so renaming the app keeps saved secrets readable. Plugin configuration lives in its own files and the fork adds no schema of its own. The merged upstream code may still migrate the shared database, which an older official build may not open, so keep the backup until the new build has proven itself. A build signed with a different identity than the installed app may prompt for Keychain access.

The updater is switched off by the build itself, not only by the absence of a publish feed: the packaged app carries no `app-update.yml`, and the desktop refuses to configure or check any feed, including a managed-policy or mock feed. Otherwise an official release could replace the fork without notice. About shows "Plugin panels build".

### Signing and notarization

Desktop releases are built, signed and notarized on the maintainer's Mac, not in CI. `.github/workflows/plugin-release.yml` builds an unsigned DMG for pull requests and never uploads to a release.

```sh
T3CODE_PLUGIN_BUILD=1 node scripts/release-plugin-desktop.ts
```

This builds the app and DMG and signs them with `Developer ID Application: <team> (<team id>)`, using the hardened runtime and `apps/desktop/resources/entitlements.plugins.mac.plist`. It notarizes and staples the DMG, whose ticket also covers the app, then fails unless `codesign`, `stapler` and `spctl` accept the result. Notarization can take hours, especially a team's first submissions. If the script is interrupted, run it again: it waits on the recorded submission (`release/T3-Code-<version>-arm64.dmg.notary-submission.json`) while the DMG is unchanged, instead of rebuilding. Attach `release/T3-Code-<version>-arm64.dmg` and `release/SHA256SUMS` to the GitHub release. The script writes `SHA256SUMS` only after stapling, because stapling changes the DMG's checksum. A `--skip-notarize` build gets no `SHA256SUMS` and is not for release. Publishing or editing a release runs `.github/workflows/plugin-release-verify.yml`, which downloads the assets and fails unless the checksums match and Gatekeeper accepts the DMG and the app as notarized. Replacing assets does not trigger it; run it by hand with the tag.

The build needs T3 Connect's public configuration (relay URL, Clerk publishable key and CLI OAuth client id) from `.env`, `.env.local` or the environment; copy `.env.example` to `.env` for the production values. Without it the app compiles T3 Connect out, so the script refuses to run.

The script reads the team and the App Store Connect API key from `~/.appstoreconnect/canticode.json` (`--notary-config` to change it). It expects the Developer ID certificate and its private key in the login keychain. Only the team's Account Holder can create that certificate, at [Certificates](https://developer.apple.com/account/resources/certificates/add) → **Developer ID Application**, from a certificate signing request made on this Mac. Double-click the downloaded `.cer` to pair it with the key.

Keep the team and the bundle identifier unchanged between releases. macOS ties privacy permissions and Keychain access to the signing team and the bundle identifier. An ad-hoc signature is tied to one exact build instead, so every ad-hoc upgrade can lose them.

`--identity <name> --skip-notarize` signs with another identity, such as an Apple Development certificate, to check signing and launch without notarizing.

### Mobile

`T3CODE_PLUGIN_BUILD=1` gives the mobile app the matching identity: `com.marcelocantos.t3code.plugins`, **T3 Code+**, scheme `t3code-plugins`, signed by the maintainer's paid team, so iOS does not ask to trust the developer after each reinstall as it does for a Personal Team's 7-day profiles. It installs beside the store app and never checks the upstream OTA feed. The extension targets, App Groups, push and associated domains belong to T3's team, so the build has no widgets, share extension or push notifications, and `app.t3.codes` links keep opening the official app. Unlike the desktop fork it cannot replace the official app, because the official identifiers only sign inside T3's team.

Both builds bundle the JavaScript, so no Metro server is needed. Run them from `apps/mobile`.

Android release APK:

```bash
export ANDROID_HOME=$HOME/Library/Android/sdk
T3CODE_PLUGIN_BUILD=1 APP_VARIANT=production EXPO_NO_GIT_STATUS=1 npx expo prebuild --clean --platform android
(cd android && ./gradlew assembleRelease)
"$ANDROID_HOME"/build-tools/37.0.0/apksigner sign --ks ~/.local/state/t3-fork-android.keystore \
  --out t3-code-plugins.apk android/app/build/outputs/apk/release/app-release.apk
adb -s <serial> install -r t3-code-plugins.apk
```

Gradle signs the release with the template's debug key. Re-sign with a keystore kept outside the repository so later installs upgrade in place instead of failing on a signature change.

iOS on a physical device:

```bash
T3CODE_PLUGIN_BUILD=1 APP_VARIANT=production EXPO_NO_GIT_STATUS=1 npx expo prebuild --clean --platform ios
DERIVED="${TMPDIR:-/tmp}/t3-code-plugins-ios"
xcodebuild -workspace ios/T3Code.xcworkspace -scheme T3Code -configuration Release \
  -destination "id=<hardware udid>" -allowProvisioningUpdates -derivedDataPath "$DERIVED" build
xcrun devicectl device install app --device <coredevice id> "$DERIVED"/Build/Products/Release-iphoneos/T3Code.app
```

Keep derived data outside the repository: Swift package checkouts under it carry TypeScript that `vp run typecheck` would otherwise pick up. `xcodebuild` takes the hardware UDID and `devicectl` the CoreDevice identifier; `xcrun devicectl list devices` shows both.

Both builds read the public relay and Clerk values from the environment, like the release workflow does from `.env.example`: set `T3CODE_RELAY_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY` and `T3CODE_CLERK_JWT_TEMPLATE` for the prebuild, or T3 Connect sign-in has nothing to talk to. Sign in with an email code: T3's Clerk instance only accepts the official apps' OAuth callback URLs, so Google, Apple, GitHub and Microsoft sign-in fail with a redirect URL error in the fork. Direct pairing from the desktop's Settings → Sharing & access also works once that environment has Network access on.

## Discovery

A plugin running on the same machine as a T3 environment can advertise itself instead of being
configured by hand. Discovery runs on the environment that hosts the thread, so web, desktop and
mobile clients, local or remote, see the same offers through their existing connection and permissions.

**Advertise.** Write one JSON file into `$XDG_DATA_HOME/t3code/plugins/` (`~/.local/share/t3code/plugins/`
when `XDG_DATA_HOME` is unset or not an absolute path), and write it atomically: create a temporary file
in the same directory beginning with `.`, then rename it. Keep the directory private to the user (mode
`0700`; T3 ignores a directory other users can write), remove the file when the service stops, and
replace it only if it still holds what you wrote. Files left by a crashed service are harmless: they
fail the probe below and are ignored.

The file is named after the plugin's identity: `host+owner+repo.json`, optionally `host+owner+repo+instance.json`.
Give each simultaneously running instance its own `instance` (for example its port) so they never
share a file. T3 ignores a file whose name does not decode to the manifest's `id`.

```json
{
  "protocol": 1,
  "id": "github.com/example/example",
  "name": "Example",
  "connection": { "kind": "server", "baseUrl": "http://127.0.0.1:49152/plugins/t3" }
}
```

(for example `github.com+example+example+49152.json`)

- `id` is the plugin's stable identity: the `host/owner/repo` of the project that runs it, in lowercase
  (`github.com/example/example`). The host is a DNS name; owner and repo are letters, digits, `.`,
  `_` and `-`, starting with a letter or digit; the whole id is at most 128 characters. `+` never occurs
  in an id, so replacing `/` with `+` gives the file name without ambiguity, and two ids can never share
  a name. `instance` is 1 to 32 characters of `a-z`, `0-9`, `.`, `_` and `-`. The id becomes the plugin id in panels
  (including the `pluginId` of filter selections), and a user's decision is remembered under it.
- `name` is the display name, at most 128 characters.
- `connection.kind` must be `"server"`. A discovered file can never name a command: T3 does not start
  discovered programs. Managed sidecars remain a hand-written configuration.
- `baseUrl` is the plugin's panel endpoint described below. Discovered endpoints must be `http` on
  `127.0.0.1`, `localhost` or `[::1]` with an explicit port, no credentials, query or fragment.
- Files are limited to 4 KiB, T3 reads at most 32 files per directory, and unknown properties are
  ignored. Symbolic links and anything that is not a regular file are skipped.

**Probe.** Before offering a plugin, T3 sends a plain `GET` to `baseUrl` with `Accept: application/json`
and no `Upgrade` header, cookies, thread or workspace. The plugin must answer `200` with a JSON content
type and a body of at most 48 KiB:

```json
{ "protocol": 1, "id": "github.com/example/example", "name": "Example" }
```

`id` and `name` must equal the manifest's. Redirects, other statuses and unreachable endpoints mean
the advertisement is stale and it is ignored. The same route's WebSocket upgrade is the
[protocol](#protocol-version-1) connection and is unaffected.

**Consent.** T3 re-checks advertisements when the directory changes and every ten seconds while a
client is connected. New plugins appear in **Settings → Plugins**, which explains why it opened:
the first time a desktop or web client sees an undecided plugin, it opens that page once; a plugin
found later in the session gets a "New plugin found" notice instead. Until each one is decided, a
puzzle-piece button with a dot stays in the sidebar footer and opens that page. Mobile shows a
count on its Plugins settings row. Select plugins and choose **Enable selected** (the unselected ones are
dismissed) or **Not now** (nothing is decided). Nothing connects, and no workspace or thread reaches
the plugin, until the user enables it. Enabling saves the endpoint the user saw, and the scopes it
declared, to `plugin-discovery.json` beside `settings.json` and shows its panels without a restart.
The choice requires the `settings:write` permission; viewing requires only `orchestration:read`.

- **Dismiss** is remembered per plugin id across restarts and endpoint changes; the plugin is not
  offered again until the user chooses **Ask again**.
- **Disable** removes the panel but remembers the endpoint, so **Enable** works again even while the
  plugin is not running. **Forget** returns it to the undecided state.
- If an enabled plugin advertises a different endpoint (for example it restarted on another port), T3
  keeps using the endpoint the user approved and offers **Switch** or **Keep current**. A changed
  endpoint is never trusted silently.
- If an enabled plugin starts declaring a scope the user did not approve, such as `environment`
  (which reveals every project root), T3 keeps the approved scopes and asks again with **Allow**.
  Dropping a scope needs no consent.
- When several instances advertise one id, the newest advertisement is offered; each live endpoint
  can still be enabled by its own address.
- A plugin in `panel-plugins.json` takes precedence over a discovered one with the same id, and T3
  never rewrites that file. A hand-written entry may use any id (a short one such as `example` keeps
  working); it is a different plugin from the advertised `github.com/...` identity, so a service that
  accepts filter selections should treat its old short id as an alias of its canonical one.

## Configure other installations

A plugin runs outside T3 Code and supplies live, thread-scoped sidebar sections over a
WebSocket. T3 connects from the environment hosting the thread and relays snapshots over its
authenticated client connection. A remote browser or phone never connects to a localhost
plugin directly. Web and desktop show sections in thread details; mobile shows them below
the thread list in the sidebar for the selected thread.

Configure the environment's `panel-plugins.json` beside `settings.json` in its userdata
folder. While a client is connected, T3 re-reads the file every 10 seconds and when the plugin manifest directory changes; it is also read when a sidebar subscribes and when a discovery decision changes.
This file is environment-owned because sidecar commands execute with the server's privileges.
Repository `t3.json` does not install or execute plugins.

```json
[
  {
    "id": "example",
    "connection": {
      "kind": "sidecar",
      "command": "node",
      "args": ["/path/to/t3code/apps/server/scripts/plugin-spa-demo.mjs"]
    }
  }
]
```

This source example needs the checkout's dependencies. It demonstrates managed sidecars;
an independently running service uses the server connection below instead.

To connect to an existing plugin server, replace `connection` with:

```json
{ "kind": "server", "baseUrl": "https://plugins.example.test/panels" }
```

The base URL identifies the WebSocket endpoint itself: the path and query are preserved,
`http` becomes `ws`, and `https` becomes `wss`. There is no appended discovery path.
Existing servers remain running after T3 disconnects. Remove the configuration entry to
remove the plugin on the next subscription.

## Protocol version 1

A managed sidecar binds a random loopback port and writes one newline-terminated readiness
record to stdout within ten seconds:

```json
{ "type": "ready", "protocol": 1, "url": "ws://127.0.0.1:49152" }
```

Other stdout lines and stderr are drained as diagnostics. T3 shares one process and socket
per plugin configuration across all subscribing threads. After the last subscription leaves,
a short grace period allows filter changes to reuse it; then T3 closes the socket and sends
SIGTERM, escalating to SIGKILL if needed. Disconnections restart managed processes or reconnect
to existing servers every second while a subscription remains. Plugins must accept replayed
subscriptions after reconnect and provide a fresh snapshot.

T3 sends:

```json
{
  "type": "subscribe",
  "protocol": 1,
  "subscriptionId": "opaque-id",
  "threadId": "thread-id",
  "cwd": "/workspace",
  "filters": []
}
```

A filter selection adds `{ "pluginId": "example", "panelId": "targets", "filter": "all" }`
to `filters`. Unsubscription sends `{ "type": "unsubscribe", "subscriptionId": "opaque-id" }`.
The plugin responds with a complete replacement snapshot for that subscription:

```json
{
  "type": "panels",
  "subscriptionId": "opaque-id",
  "panels": [
    {
      "id": "targets",
      "title": "Example",
      "rows": [{ "id": "row-1", "label": "A row", "detail": "Optional detail" }],
      "filters": [
        { "id": "frontier", "label": "Frontier" },
        { "id": "all", "label": "All" }
      ],
      "filter": "frontier"
    }
  ]
}
```

An empty `panels` array removes all panels for that subscription. IDs are scoped to plugin
and thread; do not reuse panel or row IDs within a snapshot. Panels without a `kind` remain native lists for backwards compatibility.
Use `kind: "web"` for the isolated SPA renderer described below.

A thread panel of either kind may replace built-in thread details items with
`"supersedes": ["usage"]`. The ids are the web client's item ids: `environment`, `openIn`,
`scripts`, `branch`, `gitActions`, `changes`, `servers`, `automations`, `lineage`, `sideChats`,
`usage` and `context`; unknown ids are ignored. The item is hidden only while the plugin is
connected and its panel is shown, so it returns when the plugin stops. The thread details menu
marks it "Replaced by <panel title>", and checking it there keeps it beside the panel. Mobile
has no thread details items and ignores the field.

Frames are limited to 1 MiB, snapshots to 20 panels, and panels to 2,000 rows. Malformed
frames disconnect the plugin and show an error. Plugins should validate all incoming messages
and bind locally unless deliberately deployed remotely. The example rejects browser Origins;
a separately deployed plugin must provide its own transport access controls.

## Row actions, surfaces and environment panels

These additions keep `protocol: 1`. A plugin that sends none of the new fields behaves exactly as before.

**Rows** may carry `badges` (`{ "label", "tone"? }`, tones `default`, `muted`, `info`, `success`,
`warning`, `danger`), `actions`, a `primaryActionId` shown as a visible button, a `hoverSurfaceId`
fetched as a hover card, and, in environment panels, `navigate: { "projectIds": [...] }`. Every other
action appears in the row's `…` menu. Action kinds:

| `kind`    | T3 does                                                                                                                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`   | Sends `prompt` to the thread as the user's own message, then offers Stop while that run is active. Thread panels only; needs `orchestration:operate`. The plugin never sees it.                                        |
| `plugin`  | Sends an `action` frame. `confirm` asks the user first.                                                                                                                                                                |
| `date`    | Offers Tomorrow, the day after tomorrow (by weekday name), Next week (the coming Monday), Custom… and, when `value` is set, Clear (`clearLabel`). The value is a local calendar date `YYYY-MM-DD`, or `null` to clear. |
| `surface` | Requests surface `surfaceId` for the row and opens it as a dialog (`modal: true` blocks the panel).                                                                                                                    |
| `menu`    | A submenu of the kinds above.                                                                                                                                                                                          |

**Header buttons.** A panel of either kind may carry `actions`: up to three `plugin` or `surface`
actions drawn at the right of its heading, beside any filter. One with an `icon` (`pencil`,
`paintbrush`, `diagram`, `chart`, `image`, `document`, `bot`, `target`) is drawn as that icon with
its `label` as the tooltip; one without, as its label. Their `action` and `surface` requests name the
panel but carry no `rowId`. A list panel with no rows and at least one header button shows only its
heading, so a plugin can offer, say, a pencil to create the first item instead of an empty list.
Older clients ignore the field.

**Surfaces** are structured content T3 renders: `{ "title", "blocks", "width"? }` with blocks `heading`,
`text`, `fields`, `list` (an item with `surfaceId` opens a child card anchored to it and sends the item
id), `form` (submitting sends `actionId` with `{ fieldId: value }`), and `actions` (buttons). Children
close with their parent. A plugin never supplies executable UI to T3's page.

**Requests.** T3 sends:

```json
{ "type": "action", "requestId": "r1", "scope": "thread", "threadId": "…", "cwd": "/workspace",
  "panelId": "targets", "rowId": "T12", "actionId": "due", "surfaceId": "details", "value": "2026-11-12" }
{ "type": "surface", "requestId": "r2", "scope": "thread", "threadId": "…", "cwd": "/workspace",
  "panelId": "targets", "rowId": "T12", "surfaceId": "details", "itemId": "T9" }
```

`rowId` (for header buttons), `surfaceId`, `value` and `itemId` are omitted when not applicable. The plugin answers each with
`{ "type": "result", "requestId": "r1", "ok": true, "surface"?: {…}, "close"?: true }` or
`{ "type": "result", "requestId": "r1", "ok": false, "error": "Shown to the user" }`. A surface request
must answer with a `surface`. For an action, `close` closes the surface it came from and `surface`
opens a child of it (or a dialog for a row action). T3 waits ten seconds and allows 64 outstanding
requests per connection; a result for an unknown request is ignored. Push a fresh `panels` snapshot
after a change rather than waiting for your own refresh cycle. Actions need `orchestration:operate`;
surfaces need `orchestration:read`.

**Scopes.** A plugin declares where its panels go with `"scopes": ["thread", "environment"]` in its
discovery probe answer, or in its `panel-plugins.json` entry. The default is `["thread"]`, so an older
plugin never receives the frames below. Thread panels sit in thread details; environment panels sit
in the left sidebar. `links`, `completions`, `instructions` and `post` are not panels and send no
`subscribe` frames; `post` is described in [Posting into threads](#posting-into-threads). An
environment subscription has no thread:

```json
{
  "type": "subscribe",
  "protocol": 1,
  "scope": "environment",
  "subscriptionId": "opaque-id",
  "projects": [{ "projectId": "…", "title": "t3code", "cwd": "/work/t3code" }],
  "filters": []
}
```

`projects` lists the environment's unarchived projects. When it changes, T3 sends `subscribe` again
with the same `subscriptionId`; treat that as a replacement. Environment `action` and `surface` frames
carry `"scope": "environment"` and the same `projects` instead of `threadId` and `cwd`, so encode
enough in row ids to find your data. A row's `navigate.projectIds` lets T3 open a thread of one of
those projects, ask the user to choose when several exist, or offer a new thread. Environment web
panels receive neither `x-t3-thread-id` nor `x-t3-workspace`.

## Link cards

A plugin can show a card when the user hovers or focuses a chat link it recognizes, for example a
staff profile, a message viewer, or a Markdown file the agent wrote. On mobile, tapping the link
shows the card with an Open link button. It needs no panels. Declare the `links` scope and up to 16
link patterns in the probe answer or the `panel-plugins.json` entry:

```json
{
  "scopes": ["links"],
  "links": [
    { "id": "message", "prefix": "https://viewer.example/msg/" },
    { "id": "markdown", "glob": "/**/*.{md,markdown}" }
  ]
}
```

A pattern has either a `prefix` or a `glob`; a malformed one is ignored.

- A `prefix` is an absolute `http` or `https` URL with a path (at most 2,048 characters), and
  claims web links that start with it. It can instead name a scheme the plugin owns, such as
  `bullseye://`, for references to things that have no web address (see
  [Composer completions](#composer-completions)). The scheme must be written with `//`; `http`,
  `https`, `file`, `mailto`, `sandbox`, `t3` and `t3-…` schemes cannot be claimed, and when two
  plugins claim one scheme the first by id keeps it. A link in a scheme no connected plugin claims
  shows as plain text, never as a link.
- A `glob` (at most 512 characters) must match the whole target. `*` and `?` match within one
  `/`-separated segment, `**` matches across segments, and `{a,b}` matches either alternative.
  Everything else is literal. The target is the URL of a web link, or the absolute path of a file
  link, including a path in inline code. Relative paths resolve against the thread's workspace,
  and a path that still contains `.` or `..` segments matches no glob. A file link's `url` in
  requests is that path.

When several patterns match, the one with the longest literal start wins. For a glob, that is the
text before its first wildcard. A matching link gets the card, unless the pattern says
`"card": false`; T3 then never asks for one. Clicking it opens the link, unless the plugin takes the
link over (below). Adding `links` to an enabled plugin's scopes asks the user
again, like `environment`; changing the patterns does not. T3 keeps a plugin with link patterns
connected while a client is open, and lists its patterns to clients only while it is connected.

On hover T3 sends a request with no thread or projects, after checking the URL against the pattern:

```json
{
  "type": "surface",
  "requestId": "r3",
  "scope": "link",
  "linkId": "message",
  "url": "https://viewer.example/msg/42"
}
```

Answer with a structured `surface`, or with `"web": { "path": "/cards/msg/42", "height"?: 160 }`, a
page on the plugin's own origin that T3 shows in a sandboxed frame through the gateway (heights
80–800 px). `height` is the card's starting size; the page can then size itself to its content
with the bridge's `surface.resize` feature. Card pages receive neither `x-t3-thread-id` nor `x-t3-workspace`, the path cannot carry
a query, and assets should be relative or inline. Web cards need `orchestration:operate`; structured
cards need only `orchestration:read`. Cards are read-only: actions in them are not run. Clients
cache a URL's card for the page session.

### Taking a link over

A link pattern can also say what the link does and where it leads:

```json
{
  "id": "person",
  "prefix": "https://intranet.example/staff/",
  "click": "card",
  "href": "https://directory.example/people/{rest}",
  "resolve": true
}
```

- `click`: `"card"` makes a click show the card as a dialog (on mobile, a sheet) instead of
  following the link. `"activate"` hands the click to the plugin (below). `"open"`, the default,
  follows the link. A modified click (⌘, Ctrl, Shift or Alt) always follows it. On mobile, a tap
  shows the card unless `click` is `"open"` or `"activate"`, or the pattern has no card.
- `href`: where following the link goes. `{url}` is the whole link encoded as one URL component;
  `{rest}` is what follows the prefix, or the glob's literal start, keeping its slashes. A result
  that is not an http(s) URL is ignored. When a rewritten file link is clicked, the new URL opens
  in place of the file.
- `resolve`: T3 asks the plugin once per distinct link, the first time a client shows it, and
  caches the answer for the app session:

  ```json
  {
    "type": "resolve",
    "requestId": "r4",
    "scope": "link",
    "linkId": "person",
    "url": "…/staff/jdoe"
  }
  ```

  Answer `"link": { "href"?: "https://…", "text"?: "Jane Doe" }`. `href` overrides the template.
  `text` replaces a bare URL on web and desktop; on mobile it replaces the link's text even when
  the message gave the link its own text. File chips on web and desktop keep their file name. A
  failed or empty answer leaves the link as it is.

- With `"click": "activate"`, a plain click or tap asks the plugin to handle it:

  ```json
  {
    "type": "activate",
    "requestId": "r5",
    "scope": "link",
    "linkId": "markdown",
    "url": "/work/notes/plan.md",
    "client": { "local": true }
  }
  ```

  Answer `"activate": { "handled": true }` when you dealt with the click, for example by opening
  the file in an application on this machine; T3 then does nothing more. Answer
  `{ "handled": false }` to decline. A decline, an error, no answer within two seconds, or a
  disconnected plugin makes the client do what it does for an unclaimed link: follow it, or open
  the file in T3. Decide before acting, so a slow answer never does both. Activation needs
  `orchestration:operate`; a client without it never asks.

  `client.local` says whether the person clicking sits at this machine. It is true only when the
  client says it runs here (desktop, or a browser on a loopback address of this machine) and its
  connection to T3 comes from a loopback address. Mobile is never local. A tunnel or SSH forward
  also arrives on loopback, so treat `local` as where the user is, not as authentication: any
  client with `orchestration:operate` can already open editors on this machine.

Cards, hovers, resolution and activation requests carry the link as written (a file link as its
absolute path), not the rewritten href.

## Composer completions

A plugin can suggest completions when the user types `@` or `#` in the composer, beside T3's own
(files, threads, machines and models for `@`; pull requests for `#`). Declare the `completions`
scope and up to 8 sources in the probe answer or the `panel-plugins.json` entry:

```json
{
  "scopes": ["links", "completions"],
  "links": [{ "id": "target", "prefix": "bullseye://", "click": "card" }],
  "completions": [
    {
      "id": "target",
      "trigger": "@",
      "label": "Targets",
      "prefix": "target",
      "match": "^[Tt]\\d[\\d.]*$"
    }
  ]
}
```

- `trigger` is `@` or `#`.
- `match` is the pattern of a query the source answers without a prefix, such as `@T10`. It must
  start with `^`, compile as a JavaScript `u` regular expression, stay under 129 characters, and not
  repeat a group that holds a quantifier; a source with a bad pattern is ignored. Write it to accept
  a partly typed id (`@T`, `@T1`), since it is tested as the user types. Queries over 64 characters
  are never sent.
- `prefix` lets the user name the source: `@target:10` goes only to this source, as `10`, and the
  menu shows only its suggestions. Use it for queries the pattern does not cover, such as searching
  by name.

T3 asks only sources whose pattern or prefix the query fits, after a short pause in typing, with
the thread's workspace (for a draft thread, its project's):

```json
{
  "type": "complete",
  "requestId": "r6",
  "scope": "thread",
  "threadId": "thread-id",
  "cwd": "/workspace",
  "sourceId": "target",
  "query": "T1"
}
```

Answer within three seconds with up to 20 suggestions:

```json
{
  "type": "result",
  "requestId": "r6",
  "ok": true,
  "completions": {
    "items": [
      {
        "id": "T10",
        "label": "🎯T10",
        "detail": "The installed app is T3 Code+ on the upgrade path",
        "exact": true,
        "insert": { "link": { "url": "bullseye://github.com/acme/repo#T10", "text": "🎯T10" } }
      }
    ]
  }
}
```

`detail` is the one-line description shown beside the label. A plugin's suggestions lead the menu,
those marked `exact` first, at most five per source beside T3's own. `insert` says what choosing one
writes: `{ "text": "…" }` writes the text, and `{ "link": { "url", "text" } }` writes a Markdown
link. A link must be an `http(s)` URL or one in a scheme the same plugin claims; T3 drops any other
suggestion. When the plugin also claims the link with a pattern, the reference is a chip in the web
and desktop composer, a link in the sent message, and shows the plugin's card on hover, focus or
click (on mobile, on tap), so a reference to something with no web address can still be looked at.
The agent reads the link as written, so make its text and URL meaningful on their own. Card
requests carry no workspace: put what the card needs, such as the repository, in the URL.

## Agent instructions

A plugin can add one short block to the agent system prompt, so the agent learns a reference form
the plugin owns. It needs no panels. Declare the `instructions` scope and one `instructions` string
in the probe answer or the `panel-plugins.json` entry:

```json
{
  "scopes": ["instructions"],
  "instructions": "When you mention a ledger entry, write it as a Markdown link, [E12](ledger://acme/ledger#E12), not as a bare id."
}
```

The string is at most 1,024 UTF-8 bytes. T3 removes control characters other than newline and tab,
rejects the string when it contains `<` or `>`, and rejects it when nothing remains. A rejected
string does not make the plugin incompatible: the plugin still connects, and that block is left out.
One string, one block.

Adding the `instructions` scope asks the user, the same way adding link cards does. Changing the
text of a plugin that already has the scope does not ask again. The agent sees the block only while
the plugin is enabled and the scope is allowed. A disabled plugin contributes nothing. Harnesses
that receive T3's runtime instructions also receive this block.

## Posting into threads

A plugin with the `post` scope can post messages into threads that allow it, with no panel or
window open, and learns which threads those are. Declare the scope in the probe answer or the
`panel-plugins.json` entry:

```json
{ "scopes": ["post"] }
```

Adding `post` asks the user, the same way adding link cards does. Enabling the plugin does not let
it post anywhere yet: each thread allows it separately. A user switches it on under **Plugin
messages** in the thread's details, and an agent calls the `t3_thread_plugins` tool
(`action: "allow"`, `pluginId`; the calling thread unless `threadId` is given). The same tool lists
and revokes. A grant survives restarts, and disabling the plugin, until the thread revokes it.

While a `post` plugin is enabled, T3 keeps its connection open whether or not a client is
connected, and reconnects every second after it drops. There is no separate credential: the plugin
posts on the socket T3 opened to the endpoint the user approved, so only that connection can post
as the plugin.

**Grants.** On every connection, and whenever a grant changes, T3 sends the full list of threads
that allow the plugin. Archived and deleted threads are left out.

```json
{
  "type": "grants",
  "protocol": 1,
  "grants": [{ "threadId": "thread-id", "cwd": "/workspace", "title": "Thread title" }]
}
```

**Post.** The plugin sends:

```json
{
  "type": "post",
  "requestId": "r-17",
  "deliveryId": "T231-achieved-2026-12-07T10:00:00Z",
  "threadId": "thread-id",
  "text": "🎯T231 was achieved."
}
```

`requestId` and `deliveryId` are 1 to 128 characters and `text` 1 to 16,384. `deliveryId` makes
a retry safe: T3 posts each delivery id once per thread, and answers a repeat as a duplicate. T3
answers every post:

```json
{
  "type": "post-result",
  "requestId": "r-17",
  "deliveryId": "…",
  "ok": true,
  "status": "posted",
  "messageId": "plugin-post:…",
  "delivery": "started"
}
```

`status` is `posted` or `duplicate`. `delivery` is `started` when the thread was idle and
`queued` when it waits behind a running turn; a post never steers a running turn. The message
reaches the agent as an incoming message from T3 Code, not from the user, after a line naming the
plugin and telling the agent to treat it as data from that plugin. Posts are handled one at a time,
in the order they arrive.

A refused post answers `"ok": false` with a `code` and an `error` text:

- `not-allowed`: the thread does not allow this plugin, or the plugin lacks the `post` scope.
- `thread-not-found`: the thread was deleted or never existed.
- `thread-archived`: the thread is archived.
- `invalid`: the frame is malformed or the text too long. The connection stays open.
- `failed`: T3 could not post it; retry later with the same `deliveryId`.

**Knowing which thread called.** An agent's stdio MCP servers run with `T3CODE_THREAD_ID` set to
the calling thread for Claude, Codex, Grok, ACP providers and Pi. A bridge in front of a plugin's
daemon can forward it, for example as an `x-t3-thread-id` header, so the plugin does not post a
thread's own changes back to it.

## Embedded web applications

A plugin may also send a web panel alongside native lists:

```json
{ "kind": "web", "id": "dashboard", "title": "Dashboard", "path": "/app/", "height": 420 }
```

`path` is a directory ending in `/` on the **same origin as the plugin's WebSocket**.
The plugin serves its HTML at that directory. T3 replaces the path with a temporary gateway
capability before sending it to clients. HTML, styles, module scripts, dynamic imports, HTTP
API calls, and WebSocket connections all travel through that gateway, including on remote
web, desktop, and mobile clients. The capability is scoped to this subscription and panel;
removing the panel, losing the plugin connection, or closing the subscription revokes it and
closes active requests and sockets. Do not persist or share gateway URLs.

Build the SPA with relative asset URLs and a relative base, for example `./main.js`,
`import('./chunk.js')`, and `fetch('./api/context')`. Use a hash router, or keep all paths within
the panel's directory. Absolute `/api` and `/assets` paths address T3, not the plugin. For a
WebSocket, resolve a relative path against `location.href` and change `http:` to `ws:` or
`https:` to `wss:`. External origins and redirects are not supported.

Each upstream HTTP request and socket handshake receives `x-t3-thread-id` and
`x-t3-workspace` (the workspace is URI-component encoded). Use these server-supplied values to
scope data; do not trust a client-provided thread identifier in an API payload. T3's cookies,
authorization, DPoP and other client headers are not forwarded. Plugin response cookies are
also discarded. Store state in the plugin backend, keyed by thread.

Web panels run in an opaque-origin sandbox with scripts and forms enabled. They cannot read
T3's DOM, cookies, local storage, or credentials. Local storage, service workers, popups,
embedding other frames, arbitrary external resources and JavaScript `eval` are unavailable.
WebAssembly compiles (`'wasm-unsafe-eval'`), so a panel can ship a wasm build of its engine.
The gateway's response CSP applies even when a panel URL is navigated directly. Module/API
responses allow the sandbox's `null` origin without credentialed CORS. Native mobile uses a
sandboxed iframe inside an isolated WebView with no native message bridge.

Requests are limited to 1 MiB, HTTP responses to 8 MiB, WebSocket frames to 1 MiB and concurrent
operations to 32 per capability. HTTP requests time out after 30 seconds. Web panels require `orchestration:operate`; read-only viewers see a permission notice and
receive no web capability. Native lists remain available with `orchestration:read`. Configure
only trusted plugins. Use a DNS name or IPv4 address for the T3 browser connection: Chromium
does not accept IPv6 literal hosts in the gateway’s path-restricted CSP sources.

### Host bridge

A web panel cannot draw outside its iframe, so T3 offers a narrow bridge for hover cards, dialogs
and agent requests. After each load T3 posts `{ "type": "t3.bridge.init", "version": 1, "features": ["surface.maximize", "surface.resize"] }` with a
`MessagePort` (`event.ports[0]`); talk only over that port. A script that starts listening late,
for example after a top-level `await`, can post `{ "type": "t3.bridge.hello" }` to `parent` and T3 sends
a fresh init (closing anything opened over the previous port). Messages are JSON, at most 256 KiB, and
validated; an invalid one gets an `error` reply.

| Panel → T3                                                                                                               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `surface.open { requestId, surfaceId, parentSurfaceId?, presentation, anchor?, placement?, size?, content, maximized? }` | `presentation` is `popover`, `dialog` or `modal`. `anchor` is a `{ x, y, width, height }` rectangle from `getBoundingClientRect()` in the panel's viewport; T3 translates and clamps it. `placement` is `left`, `right`, `top` or `bottom`, optionally with `-start` or `-end`. `content` is `{ "kind": "structured", "surface": {…} }` or `{ "kind": "web", "path": "./card.html" }`; a web path is relative and must stay inside the panel's directory. Sizes are clamped to 160–800 × 80–900 px; `maximized: true` (web content only) ignores `size`. |
| `surface.update { surfaceId, anchor?, content?, maximized?, size? }`                                                     | Move or refresh a surface this frame opened. A web surface may send its own `surfaceId` with only `maximized` or `size`.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `surface.close { surfaceId, result? }`                                                                                   | Close a surface this frame opened, or the frame's own surface.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agent.prompt { requestId, prompt }`, `agent.stop { requestId }`                                                         | Ask to send a message to the thread, or stop a run this panel started. T3 asks the user first.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

| T3 → panel                                                                | Meaning                                                                                                    |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `surface.opened { requestId, surfaceId }`                                 | The surface is showing.                                                                                    |
| `surface.closed { surfaceId, reason, result? }`                           | `reason` is `closed`, `dismissed` or `parent`. A child web surface's `result` reaches its parent this way. |
| `surface.action { surfaceId, actionId, value? }`                          | A button, form or list item in a structured surface this frame opened.                                     |
| `agent.result { requestId, ok, error? }`, `error { requestId?, message }` | Outcomes.                                                                                                  |

`features` lists optional abilities; offer one only when it is listed.
On web and desktop, `surface.hover` allows `hover: true` on a `surface.open`
popover. The host uses the native plugin-card hover timer: entering its source
frame or card cancels dismissal, and leaving both closes it after the crossing
grace period. Leave `hover` unset for keyboard-opened or persistent surfaces.
Mobile hosts keep their existing sheet behavior and do not advertise this feature.

The `panel.resize` feature lets a panel report its content height with
`{ "type": "panel.resize", "height": 144 }` over its port (integer 1–800 px; hosts
that predate the `panel.collapse` feature accept 16–800). A panel with nothing to show can
report 1 px and collapse to its sidebar heading.
The host fits both the iframe and sidebar section to it and hides manual resize
controls for that panel. Report only changes, for example with `ResizeObserver`
on a content element whose height does not depend on the iframe viewport.
Web surfaces cannot resize sidebar panels. Hosts without the feature keep the
configured height and manual controls.

The `surface.resize` feature lets a web surface take a new size with
`{ "type": "surface.update", "surfaceId": "<its id>", "size": { "height": 420 } }`, sent by the page
itself (its id is in its init; a link card's is `link:<linkId>`) or by the frame that opened it.
`size` takes `width` and `height`; a side left out keeps its size. Hosts clamp it to 160–800 px wide
and 80–900 px tall, within the window less a 16 px margin. Mobile sheets use only the height.
Structured surfaces size to their content and ignore it.

A web surface shown
`maximized` fills the window less a 1rem margin on web and desktop, whose dialogs with web content
also get a maximize toggle in their header. On mobile it becomes a full-height sheet; Android's
sheet keeps its maximum width on large tablets. The page sees the change as an ordinary `resize`.

On mobile every presentation is a sheet and anchors are ignored; the protocol is otherwise the same.
Surfaces with web content are sandboxed frames like the panel and get their own bridge, whose init
message also carries their `surfaceId`. Surface ids are chosen by the frame and unique within it.
Closing a surface closes its children, and everything closes when the panel unmounts or the thread
changes. The demo plugin opens a structured hover card, a web dialog that returns a result to its
parent, and an agent request. Opened from its composer button, it closes once the request is sent.

### Composer entry

A web panel with `"composer": { "label": "Sketch", "icon": "diagram" }` also puts a button beside the composer's
attachment button, in thread views of web, desktop and mobile. `icon` is optional: `pencil`, `paintbrush`,
`diagram`, `chart`, `image`, `document`, `bot` or `target`. It opens the same page with the
fragment `#t3-composer` in a modal (a sheet on mobile) about 800 × 720 px. The page has the bridge
with `surfaceId` `"composer"`. It typically sends its result with `agent.prompt`, which T3
confirms first, and closes itself with `surface.close`. Because the page and the panel share a
backend, the panel can show the same state as a thumbnail.

The runnable example `apps/server/scripts/plugin-spa-demo.mjs` (server package script
`plugin:spa-demo`) serves a thread counter. Configure it as a sidecar using the example above.
Add `"scopes": ["thread", "links"]` and `"links": [{ "id": "message", "prefix": "https://example.invalid/msg/" }, { "id": "page", "prefix": "https://example.invalid/page/" }, { "id": "markdown", "glob": "/**/*.md", "click": "card" }]`
to see a structured link card and a web link card on chat links such as
`https://example.invalid/msg/42`, and a card on Markdown file links.
It exercises a stylesheet, module entrypoint, dynamic import, a JSON API, a POST mutation and
live WebSocket updates. Its “Isolated” indicator checks parent DOM and local-storage denial.
