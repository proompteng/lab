# Tengri agent chat

The Tengri window connects Codex to the signed-in user's microVM. The browser sends chat requests to the
authenticated Next.js BFF. The BFF signs the GitHub subject for the Rust control plane, which reaches Nanoagent
through the owner's authenticated Firecracker slot supervisor.

```text
Tengri chat
  -> authenticated Next.js BFF
  -> signed internal gRPC
  -> Tengri owner check and signed admission
  -> Restate run/control workflow and workspace claim
  -> fresh Ofz authority, runtime fence and Nanoagent dispatch receipt
  -> Codex app-server supervisor
  -> one Codex account and persisted threads in the owner's PVC
```

The browser never receives Kubernetes credentials, the internal HMAC key, the guest bootstrap token, or another
owner's agent identifiers. Every account, thread, turn, approval, and event-stream operation is authorized from the
signed GitHub subject and the server-owned `MicroVM` owner hash.

## User flow

1. The desktop opens the Tengri window for the active microVM.
2. The BFF reads the guest's Codex account state without forcing a token refresh. **Retry** appears after two
   seconds and cancels the previous check. Each login status read has a seven-second gRPC deadline and a
   nine-second browser deadline. A timeout on the initial check leaves the user on the retry screen. If Codex reports a signed-out
   account, Tengri looks for an active ChatGPT device login in Nanoagent. Reconnecting or retrying preserves
   the original device code and expiry. Only an explicit restart invalidates that attempt.
3. Nanoagent persists the resulting Codex login under the PVC-backed user home. Tengri does not inject or share an
   `OPENAI_API_KEY`.
4. The first message creates a thread. The browser keeps the selected thread ID in `tengri-thread:${agentId}`;
   the sidebar reads the native, paginated `thread/list` index, ordered by update time. Titles come from the native
   name or first-message preview. **New chat** starts an empty local draft. A session's action menu offers **Archive**;
   **Archived chats** lists saved sessions with **Restore**. Both operations change native retained state, so another
   browser sees the same archive state. Archiving the selected session preserves its unsent draft. Active responses
   must finish before archiving; other session navigation remains available. The former browser-only registry is removed.
5. A message submits one identified durable run. Each conversation admits one active run; different conversations
   run concurrently in the same workspace. While its exact turn is active, subsequent input steers it. Stop records durable cancellation even before a native turn exists and waits
   for that exact turn to report a terminal outcome.
6. Typed app-server events update assistant text, reasoning summaries, plans, tools, file changes, approvals, usage,
   warnings, and errors in place.

Chat, Finder, Code, Terminal, and the app preview share the guest home and `/workspace` filesystem.

## Preview an app while Codex builds it

Ask Codex to build or edit a web app. Once the development server serves HTML, Codex can open the app beside
the conversation with `tengri_preview.show_app`. The successful tool result also leaves a **Preview** link in the
transcript. Ask Codex to switch apps or revisit a route with `tengri_preview.navigate_app` (for example,
`localhost:5174/play`). Only a verified local HTML response can open. URLs in ordinary messages and command
output never launch apps.

A recognized development server launch or an explicit **Preview** request can check ports 5173, 5174, 5175, 3000 and
4173 in the signed-in workspace. A single confirmed app opens automatically. If you already have an app open,
a new launch can switch to one newly discovered server. When there are several, use **Switch app** beside the
address to choose a port. A conversation can contain more than one project. Keep a separate build folder
for each app. When you switch back to an app opened with a prepared build, its publication controls stay
with that build. If you switch desktop windows during discovery, the check resumes when you return.

When a thread has a registered app, restoring the conversation checks just that app. If the server is offline and
Codex saved a self-contained HTML build, the pane opens it as **Saved preview**. Use **Check live app** to reconnect.
Saved builds stay private inside the workspace. They contain the UI and its bundled assets. API routes, external
resources and live updates require the server. A historical link alone never launches a stale port.

- To open a server yourself, choose **Preview** in the chat header, enter a port such as `5173` or a local HTTP
  address such as `localhost:5173/menu`, and press Enter. The port belongs to the workspace. The app stays private.
- Drag the divider or focus it and use the arrow keys. Double-click it to reset the split. Choose **Desktop**,
  **Tablet**, or **Phone** to check a fixed viewport. Choose the same size again to fit the pane. A narrow window
  shows one pane at a time and uses a size menu.
- Choose **Comment on preview**. Click an element or drag over any area. Use the arrow keys and Enter to
  position a pin with the keyboard. Open **Selection details** to review the local route, viewport size, coordinates,
  structural selector and label. Enter sends the comment, Shift+Enter inserts a line break and Escape cancels.
  A separate chat draft stays intact. Comments can steer an active turn. Form values, query strings, fragments and
  raw HTML stay out of this context.
- Choose **Select element**, then click part of the app to attach it to your draft. Press Escape to cancel.
  Expand the attachment to review the CSS selector, local port and preview width, or remove it with **×**.
  Describe the change and send when ready. The selection includes no page text or form values.
- Hide the preview or return to chat to keep the page mounted. Closing the preview, switching conversations or
  signing out releases its browser session. Closing the pane leaves the development server running.
- Clicking, tapping and typing in the app count as workspace activity. Automatic preview refreshes and background
  connection renewals leave the idle timer unchanged. Open **Settings → Power & Sleep** to see the current
  interval, last reported activity and next scheduled idle check. Work in progress can defer the check.
  The sleeping screen reports inactivity only when the controller recorded an idle stop for this runtime.
  A saved interval or a past deadline alone cannot establish why a workspace stopped.
- Live changes use the development server's own hot reload support. For a static server, use **Reload preview**.
  If the server stops, the preview briefly retries the current route while you restart it. Choose **Retry preview**
  to try again immediately. If a local stylesheet or script fails to load, the page stays open with a reload option.

### Publish a static app

**Publish** in the preview toolbar puts the prepared build on a public HTTPS subdomain with one click.
Anyone with the link can open it. Use the arrow beside the button to review the app name, files and
total size before publishing. Check for private data, credentials and third-party keys in the compiled
files. When no build is ready, **Ask Codex to prepare** sends a build request and keeps the result private.

The workspace owner controls publishing. **Live** opens the link and copy button. A new build from the
same entry file offers **Update** and keeps the address. A failed or stale update leaves the current
site online. To revoke the link, open **Live** or **Apps** and confirm **Unpublish**. Publishing
again after removal creates a different address. The sleeping workspace screen also offers **Published apps**
without waking the workspace. Sleep preserves published sites. Deleting the workspace removes its sites and files.

For a standalone HTML document, call `tengri_preview.show_app` with `snapshot` as described above.
For a multi-file app, run the production build and supply `buildDir` instead, for example
`{"port":5173,"buildDir":"/workspace/gallery/dist"}`. Use a generated `dist`, `out` or `build` folder with
an `index.html` at the root. The entry file path identifies the project even if its port changes.
The guest saves a private, content-addressed file list. Only an explicit publish action copies that
revision to the controller's publication store. No inbound connection to the guest is required.

Sites support local JavaScript modules, CSS, fonts, images, audio, video and model assets. Use site-relative
paths with URL-safe names. Hidden files, links, source maps, package metadata and private routes are
excluded from the accepted formats. Builds that contain them are rejected. Each workspace can host
12 sites, each up to 128 files, 4 MiB per file and 12 MiB total. The public host serves static files
with an isolated browser origin. Backend processes, cookies, persistent browser storage, forms, workers
and external network dependencies are unavailable. A live workspace preview can use features that the
public host restricts. Test a self-contained build before sharing its link.

### Manage apps and chat preferences

Open **Apps** from Tengri’s chat sidebar or choose **Manage apps** from the new tab menu. Search by name
or public address across chats. **Published** lists public sites. **Saved** lists build registrations grouped
by entry file. Select a build to view its files, check whether it matches the public version, publish a
private build or update a site. An earlier saved build can replace a newer publication at the same address.

**Open preview** loads the selected standalone snapshot, even if a different server now owns that port.
For multi-file builds, **Running** checks the common local server ports on request. Enter another address
in a new tab. A server address alone cannot identify a saved project.

Unpublish a site before using **Delete app**. Confirming removal deletes the listed saved registrations.
You can also remove a single inactive build. Source files, shared assets, conversations and running servers
stay in the workspace. Preparing a new build adds it to the list again.

Open **Settings** in the chat sidebar or press Command-comma or Control-comma in the active window.
Check your profile and Codex connection, choose how Enter sends messages and toggle the context ring.
These chat preferences stay in this browser. **Back to app** returns to the draft and tools.
Use the desktop’s **System Settings** for workspace power, storage and other OS preferences.

### Verify a release

Open **Settings → Versions** in chat. This reads the current workspace through the authorized controller.
It does not wake the guest, extend its idle timer or start an update. **Check again** requests a fresh observation.

- **Desktop** compares the commit that served this tab to the one serving the check. Save drafts before reloading.
- **Controller** compares the responding controller with the served desktop. The two can differ during a rollout.
- **Guest** compares the assigned Nanoagent image digest to the controller’s default for new workspaces.
  An unconfirmed runtime is labeled **Assigned guest**. Running status requires the controller to have observed
  readiness for the current generation, runtime epoch and slot Pod.

The comparison uses full identifiers. A match describes the observed release and cannot prove a particular PR
shipped. Use **Copy report** to compare the full identifiers with the [promoted release](../release-automation.md).
**Draft in chat** appends a question and the report to your current draft. You decide when to send it.
The report omits workspace and account identifiers, file contents, prompts and drafts.

The panel flags known active work and unsaved changes in this desktop. Check other sessions, terminal processes
and pending work before an interruption. A guest keeps its image through sleep and wake. Changing a claimed
image requires an operator and the [retained-home procedure](operations.md#replacing-a-claimed-guest-while-retaining-its-home).

When the guest differs, you can save a **Recovery check** before planned maintenance.

1. Finish active work, save your changes and reopen an existing conversation. Choose **Save recovery check**.
   This stores the two image digests and hashes of the home binding, session and a restored message identifier
   in this browser for your account and workspace. It saves no message text and starts no maintenance.
2. After the operator completes the cold boot, reload the desktop in the same browser profile and reopen
   that conversation. Load earlier messages if needed. Open **Settings → Versions** again.
3. **Recovery check passed** requires a new session, the planned guest still matching the release, the same
   home claim and the saved message in restored history. The desktop and controller must agree. This check
   cannot verify every file or the contents of the disk. Confirm your files separately, then choose **Clear check**.

Clearing browser storage removes the comparison. An ordinary sleep and wake retains the old image.

### Use the right pane

Click **+** to open a new tab alongside the preview. Search for a workspace file or enter a web address.
Choose a result with the arrow keys and Enter. A local address opens in the private preview. A web address
opens in the workspace's Chrome browser. Use its address bar and tabs as usual. The **…** menu opens the
browser without entering a URL or checks for running apps again.

- **Terminal** starts a shell in this workspace. Switching tabs keeps the session running.
- **Side chat** starts a separate conversation with the same agent. Returning to the original tab preserves its draft.
- **Page** edits a Markdown file. Preview it before saving to the workspace. Saving checks for changes on disk.
- **Code review** opens the GitHub review inbox. Paste a pull request link or enter `owner/repo#123`.
- **Files** opens a reader alongside the conversation. Expand folders in **All files** or filter the
  workspace by name. Selecting a file opens it in a tab. Use the folder button to hide or reopen the tree.
  Read highlighted source, switch Markdown between source and preview, or inspect images and media.
  **Changed files** and **Show changes** use the latest file patches in this conversation. They can include
  deleted files and do not represent the whole Git working tree. The desktop's Finder remains separate.

Switch tools with the arrow keys on the tab strip. Close a selected tab with Delete or the **×** inside
its tab. Use the outer **×** to close the pane and its sessions. Hide it from the chat header to keep them open.

### Review a GitHub pull request

Choose the **Code review** icon between **Apps** and **Settings**, use **+** in the right pane or click a GitHub pull request link in a
message. Each pull request opens in its own tab. Links to a file, line, discussion or checks return to that
location in the same tab. Use **… → Pin pull request** to keep a shortcut in the sidebar and inbox.

- **Overview** shows the description, activity, reviewers, checks, labels and related pull requests.
  Use the comment count to focus on discussion. Search or filter activity to find a decision or a commit.
- **Diff** shows the changes side by side when there is room. Switch to a unified view, wrap lines or
  open the file tree from the toolbar. Search filenames or patch text with Command+F or Ctrl+F while
  focused in the diff. Expand gaps to read unchanged lines from the reviewed file. The checkbox marks
  a file as viewed and collapses its diff. Click its name to expand it while keeping the checkmark.
  Unchecking the box also expands the file. The marks stay on this device and reset with each new revision.
- **Review with Codex** appends a review request with the commit ID to your chat draft. Edit it before
  sending. Set reusable guidance under **Tengri settings → Code review** or with the gear in the inbox.
  The review stays in chat. You decide what feedback to send to GitHub.

You can open public pull requests without connecting. Choose **Connect to GitHub** to see requests
assigned to you or your team, your own open PRs, and private
repositories you can access. This uses the existing GitHub CLI in a temporary workspace terminal. If needed,
run `gh auth login` in **Terminal** with the same GitHub account you use for Tengri. Each request verifies
that the accounts match. GitHub credentials stay in the workspace. Disconnect in the inbox or close the pane
to end the connection.

To post, use **Leave a comment**, the line comment control, **Reply** or **Submit review**. The last one
lets eligible reviewers approve or request changes. Review decisions and new line comments check the
head commit again before sending. If it changed, refresh and recheck the diff first. After an interrupted
submission, check GitHub before sending again. Reactions and label actions also update GitHub.
Unsent comments are kept in the open tab. Pins, viewed markers and instructions are saved in this
browser for the current account and workspace.

### Develop Tengri inside Tengri

In a checkout with dependencies installed, run `bun run --cwd apps/landing dev:preview`. The local UI
preview binds to `127.0.0.1:4173`. Pass a different port as the last argument if needed. Wait for the first
page to compile, then open `4173` in the outer chat's **Preview**. Codex can open it with
`tengri_preview.show_app`. The development server includes read-only samples in the first desktop response.
The isolated `inspect_app` browser can render them without a live connection or permission to send writes.
To save a full PNG locally, run `bun run --cwd apps/landing inspect:preview --width 1121 --height 720 --scale 2 --selector '[aria-label="New conversation"]'`.
This starts an isolated browser, waits for the desktop, and prints a screenshot path, bounds and computed styles.
Use `--x` and `--y` in place of the selector to check a point at the same viewport size as the comment.

The inner desktop runs the checkout's actual Next.js UI with sample identity and workspace data. It has
no production session. Guest commands, real messages and account changes are unavailable there.
Use **Comment on preview** in the outer window to select an inner control and send feedback to the
agent editing the checkout. Save a change in `apps/landing/src`, wait for Fast Refresh, and inspect
the same control again. Stop the development preview with Ctrl+C.

To exercise real chat rendering with local sample history, start
`bun run --cwd apps/landing dev:preview 4173 --examples` and open `localhost:4173/examples`.
Choose **Preview and publish**, **Build report**, **Interactive replies** or **Review a pull request** in the inner sidebar.
The review example opens `studio/sunrise#42` with a discussion, a failed check and a two-file diff. Use it
to check the review UI, including unsent replies, without a live repository or a GitHub CLI session.
Open **Files** and select `beacon-bay/src/light.ts` to try the reader with a sample project.
The special route and these conversations exist only in this development mode. To inspect the
first sample, use `inspect_app` with `{"port":4173,"path":"/examples","selector":"[data-reply=checklist]","width":365,"height":780,"deviceScaleFactor":2}`.
The scale controls screenshot density. Measurements still use CSS pixels. On older guests run
`bun run --cwd apps/landing inspect:preview --examples --selector '[data-reply="cards"]' --scale 2`.

Open `localhost:4173/examples/review` and select **Keep the horizon level** to try the review panel. In **Diff**,
mark a file as viewed to collapse it. You can reopen the file without clearing its checkmark. The sample uses
local data and cannot post feedback to GitHub.

Open `localhost:4173/examples/versions` to rehearse a guest image mismatch. The release identifiers in this
example are synthetic. Try **Draft in chat** to inspect the report without sending anything. Use the outer
desktop’s **Settings → Versions** to check your own workspace.

### Check the desktop before and after release

With the development preview running, use `bun run --cwd apps/landing check:workspace`.
Pass `--port 4174` if you used a different port. The command needs the Tengri Chromium runtime
or Playwright Chromium. It checks the preview header first so a different local server is easy to spot.

After [release promotion](../release-automation.md), run
`bun run --cwd apps/landing check:workspace --release <full-merge-commit>` with the 40-character
commit selected for the desktop. It checks the revision on the public HTML before, during and after
the tests. A missing marker, a different revision or a skipped scenario fails the check.
On failure, inspect the diagnostic directory printed by the command. Successful runs clean up their
temporary results.

Each scenario opens a fresh browser context. The runner reads desktop HTML and assets anonymously,
then serves them to the browser on an isolated origin. The sign-in screens, retry after a hung login,
recovered approval, generated image, publish dialog and review submission all run against test data.
No external login, app publication or GitHub post takes place. The checks establish how the desktop
handles those interactions. For the real gateway, guest and published files, also check the
**Tengri desktop browser** workflow on the same merge commit. Its disposable guest publishes a test
site, opens the built page and removes the publication.

## Interactive responses

Ask for a comparison, a chart, a calculator or a checklist in the conversation. The assistant can read
`tengri_preview.reply_guide` for the supported [reply formats](../../services/nanoagent/reply-guide.md).
Use Markdown for headings, links, task lists, tables, code, equations, image galleries and Mermaid diagrams.
Tables support filtering, sorting and downloading the current rows as CSV. For a chart, focus the plot
and press the arrow keys to inspect values, or choose **Data** to see the measurements as a table.

Interactive blocks require a closed `tengri` fence in an assistant message with a supported JSON object.
Unfinished and invalid blocks retain their original data. Controls work locally while the response is
mounted. Save or copy edits before leaving the chat. A suggested question appends to your draft and
waits for you to send it. External links require a click. These blocks do not execute scripts, connect to
live feeds or publish apps. Information cards and maps show the data in the response. The map uses
a bundled outline from [Natural Earth](https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/).

## Model and reasoning selection

The chat defaults to `gpt-6.3-astra` with High reasoning. Click the model name to choose from the
signed-in guest's paginated `model/list` catalog. Tengri excludes the retired Luna model. Saved Luna
preferences return to the chat default. Click the effort label beside the model to adjust the slider.
Arrow keys move between supported levels. Home and End move to the first and last levels. Use **∞** for
Persistent when available, or the reset arrow for the selected model's default. The browser saves both settings per agent and sends them on thread creation and every new turn.
Resuming history does not apply them.
Changing models resets an incompatible effort to the selected model's default. New conversations keep the settings.
An active turn keeps its original settings. The selectors become available after it finishes.

Hover over or activate the ring beside the model to inspect context usage. It uses the most recent
`thread/tokenUsage/updated` report for this thread and compares `last.totalTokens` with `modelContextWindow`.
Until the guest reports both, the meter says no token count is available. Cumulative usage across the
conversation is a separate measure.

Tengri uses the regular arrow for links and controls, including menus outside the window.
Keep specialized cursors for text, resizing, dragging and selecting preview targets. The desktop
uses translucency for navigation, with an opaque reading pane. Turn on Reduce Transparency or
Increase Contrast in the host operating system to use solid surfaces in browsers that report the preference.

If the catalog fails to load, the chat displays the error with **Retry models** and blocks starting a new turn.
Every supported guest exposes `model/list`; a missing RPC is a request failure, not a compatibility mode that drops
the selected settings. Retrying the catalog restores the selectors once it succeeds. Automatic conversation recovery
can still read history without applying unavailable options, preserving the guest configuration and thread settings.
If the account does not offer the selected model or effort, the selection stays visible until the user chooses an
available option. An unavailable saved selection is not applied during automatic recovery, and the selectors stay
editable after recovery fails so the user can choose valid settings and retry the same conversation. Tengri does not
silently substitute a model. A running turn can still be steered or interrupted.

## Guest administration

Terminal and Codex operate in a guest with a writable operating-system root and passwordless `sudo` for the
`nanoagent` user. The owner can install system packages, edit `/etc` and `/usr/local`, manage guest processes, mount
filesystems, and configure guest networking. Codex uses `danger-full-access`; the Firecracker VM provides the isolation
boundary around guest administration.

The root filesystem has 1.5 GiB capacity. Snapshot sleep/resume preserves root changes and guest processes while releasing
resident guest RAM. A fenced cold replacement resets the root from the image. Home and `/workspace` use the retained
32 GiB PVC, including Codex credentials, threads, and installed tools. Ordinary sleep keeps the claimed runtime image.

## API path

The public browser surface uses strict action schemas rather than exposing arbitrary app-server calls:

| Browser action        | Internal gRPC            | Guest operation                        |
| --------------------- | ------------------------ | -------------------------------------- |
| `codex-account`       | `GetCodexAccount`        | `account/read`                         |
| `codex-login-status`  | `GetCodexLogin`          | Nanoagent active-login snapshot        |
| `codex-login`         | `StartCodexLogin`        | `account/login/start`                  |
| `codex-models`        | `ListCodexModels`        | `model/list`                           |
| `stat-file`           | `StatFile`               | path metadata, without sibling listing |
| `list-threads`        | `ListCodexThreads`       | `thread/list`                          |
| `set-thread-archived` | `SetCodexThreadArchived` | `thread/archive`, `thread/unarchive`   |
| `create-thread`       | `CreateCodexThread`      | `thread/start`                         |
| `resume-thread`       | `ResumeCodexThread`      | `thread/read` and history page reads   |
| `active-codex-runs`   | `GetActiveCodexRuns`     | Restate workspace claim and run state  |
| `codex-run`           | `GetCodexRun`            | Restate run state                      |
| `send-turn`           | `SendCodexInput`         | durable admission, then `turn/start`   |
| `steer-turn`          | `SteerCodexInput`        | `turn/steer`                           |
| `interrupt-turn`      | `InterruptCodexTurn`     | `turn/interrupt`                       |
| `resolve-approval`    | `ResolveCodexApproval`   | pending action approval response       |
| `answer-questions`    | `ResolveCodexApproval`   | typed user-input/elicitation response  |
| event stream          | `WatchCodexEvents`       | replayable app-server notifications    |

Caller-supplied IDs and prompts are bounded and validated at the BFF and control-plane boundaries. Accepted inputs
and controls retain their UUID across retries. Restate owns their orchestration; the guest records native intent before
IPC and returns the committed result for an identical retry. The worker waits for truthful guest readiness and never
wakes an explicitly sleeping workspace. Image inputs are staged by content hash before admission and revalidated by the
worker before native dispatch. A retry recovers an existing accepted run before contacting the guest.

## Concurrent conversation ownership

The workspace-wide exclusion came from the initial durable-run implementation in
[PR #15241](https://github.com/proompteng/lab/pull/15241). Its Restate object stored one `active` claim and one `stop`
value per workspace, and the sleep annotation held one run ID. The browser mirrored that restriction by disabling
Send in every other conversation. Removing the browser notice alone would leave server admission blocked.

The underlying execution supports multiple conversations. The [Codex SDK contract](https://github.com/openai/codex/blob/main/sdk/python/docs/api-reference.md)
allows concurrent active turns, and Nanoagent already tracks active turns by thread in
[`codex_activity.go`](../../services/nanoagent/codex_activity.go). Restate serializes short state mutations per object
key, while independent run workflows can execute concurrently; see the
[Rust SDK object contract](https://docs.rs/restate-sdk/0.12.1/restate_sdk/attr.object.html).

The workspace object now maps each conversation to its claim and submitting principal. Active-run recovery returns only the caller's runs, while other principals' claims still prevent duplicate work in their conversations. Stop is stored under its exact run ID, and the sleep
fence holds all active run IDs under the existing resource-version CAS. Independent conversations therefore share
the workspace without sharing execution or cancellation ownership. They still share files under `/workspace`;
concurrent edits to the same file have the same conflict risk as parallel terminals.

Guest API 10 scopes Nanoagent's pending-operation fence by the SHA-256 hash of the thread ID. An uncertain start in
one conversation cannot prevent another conversation from journaling and dispatching its own start. Reconciliation
and duplicate suppression retain the exact operation UUID. The controller, guest and BFF reject earlier API versions.
The existing publication guard holds Kargo aliases until retained homes and prepared slots are qualified and enrolled
for protocol 10; draining old runs and pending-operation fences precedes the retained-home replacement.

## Event and recovery contract

- On reload, the desktop queries the workspace's active Restate runs and recovers the selected thread, turn and pending
  approvals, including when browser storage is empty. Transcript events are display progress; the durable run owns
  admission and terminal state. Other conversations can start while this conversation is running or awaiting approval.
- A matching native `turn/completed` event ends response activity immediately. Terminal turns in recovered history
  have the same effect. An older durable status poll cannot restore their Thinking indicator, Working label, or Stop
  action. Completion of another turn cannot clear the current response. Restate still owns finalization and the
  conversation admission fence; cancellation remains **Stopping** until its cleanup receipt is confirmed.
- Identified controls retain the accepting process generation, thread and turn. An approval journals its exact native
  scope before delivery. An uncertain control is not automatically repeated with a new identity.
- Lost native acceptance is reconciled by the persisted Codex client message ID without resubmitting. An outcome that
  cannot be established remains `needs_reconciliation` and blocks another run in that conversation. A workflow cannot make opaque
  shell or browser effects transactional.
- Active runs and automatic idle sleep compete through one UID/resourceVersion CAS. The sleep fence holds the set of
  admitted run IDs; completing one removes only its own ID. The VM stays awake while any run remains.
  Explicit sleep, removal and revocation retain authority. Snapshot sleep preserves the process, so Stop stays
  pending until the resumed exact turn confirms interruption; completed Ofz removal can close an abandoned run.
- Event sequence numbers are monotonic per Nanoagent process. The browser reconnects with its last accepted sequence.
- Nanoagent retains a bounded replay window. Each thread snapshot carries the event sequence captured atomically when
  the app-server response is received. The browser drops snapshot-covered events and merges only events after that
  cursor into an in-progress restored item, so independent HTTP and SSE delivery cannot duplicate or truncate output.
- If the requested sequence is older than the replay window, Nanoagent emits `tengri/replayWarning`. The browser then
  resumes the authoritative thread, restores its transcript, and recovers any still-active turn before accepting more
  input.
- If a parsed event is too large for desktop replay, the browser refreshes saved history for a gap newer than its
  snapshot. It skips gaps the snapshot already covers. Protocol input errors and approval requests remain visible.
- When a run needs fresh authorization, choose **Reconnect**. You can edit your draft or stop the run while waiting.
  Tengri leaves the draft unsent until you submit it after reconnecting.
- Completed item notifications replace their streamed deltas. Full plan and aggregate diff notifications replace the
  prior snapshot for the same thread and turn.
- A resolved approval removes the matching pending approval card. The UI presents only the decisions advertised by the
  request, including command-policy and network-policy amendments when supplied.
- Codex's empty-form MCP tool confirmations use the same approval card, showing the requested tool and arguments.
  Oversized confirmations retain bounded display and scope metadata and explicitly report omitted arguments.
  Approve once allows that call; advertised session approval remembers the tool in the current session. Deny declines
  the call, and Stop interrupts the turn and invalidates its pending controls. Read-only tools retain Codex's normal
  approval behavior. **Approvals → Auto approve** in the composer automatically resolves advertised command, file,
  permission and connected-app confirmations while this chat remains open. The browser remembers the choice per
  workspace. It uses one-call approval where available and never invents a broader policy amendment. A failed
  automatic response remains available for manual retry instead of looping. **Ask first** restores manual controls.
- Native `item/tool/requestUserInput` questions, supported primitive MCP forms and HTTPS URL elicitations render as
  question cards. Choices and free-text answers require an explicit submission; URL requests require an explicit
  completion or cancellation. Secret native answers use password inputs. Auto-approval never answers these requests.
  Questions retain their IDs and field types through the authenticated BFF, controller and signed guest RPC. Invalid
  answers and transport failures preserve the form for retry. Explicit skipping returns an empty native answer map;
  cancellation is not presented as a user answer. Unsupported or oversized schemas remain rejected with an explicit
  integration error. Form support includes strings, booleans, numbers, integers, primitive enums and length/range bounds.
  Question responses require the updated controller and guest together; an older peer rejects them rather than
  treating them as action approvals.
- Asynchronous `request_user_input_async` questions arrive in `agentMessage.questions`. Their choices and free-text
  controls render from both live items and restored history, including messages without text. The first suggested
  choice is selected initially; nothing is submitted automatically. Answers use Codex's identified desktop question
  reply envelope through the existing durable message/steering path, preserving composer drafts and attachments.
  Failed delivery keeps the answers editable and reuses the pending message identity for an unchanged retry.
  Canonical reply messages retire the matching question controls after reload or another client's answer. The
  transcript displays readable questions and answers rather than the wire envelope. Dismiss for now hides controls
  only for the current open workspace and sends no answer. Message text remains visible alongside question controls.
  Unanswered async items survive the ordinary event-buffer limit; answered or dismissed items return to normal
  eviction. Free-text input remains editable even when it contains or exactly matches a suggested choice.
- A failed turn renders the app-server failure text as an error before clearing active-turn controls.
- A missing saved conversation returns HTTP 404 with `code: conversation_not_found`, rather than a control-plane
  outage. The desktop keeps the saved thread ID during retries and offers **Start a new conversation** beside the
  error. Only that explicit action clears the browser's active selection; the next message creates a thread in the same
  guest workspace. The matching registry entry can be marked unavailable without wiping other conversations. Temporary
  failures remain retryable without replacing the conversation or resetting the agent.
- Deleting an agent clears `tengri-thread:${agentId}` and `tengri-conversations:${agentId}` alongside other desktop
  local/session keys for that agent.
- Account refreshes and login-completion events are tied to the current device-login attempt so stale responses cannot
  overwrite a newer login.
- A reconnecting browser restores the active device-login snapshot from the same app-server generation. Nanoagent
  rejects a stale snapshot after the app server restarts, and Tengri preserves the attempt's original expiry.
- The UI caps retained events and rendered text. It does not render remote Markdown images or raw unbounded app-server
  payloads. Nanoagent projects tool-result images to `[Image output]` before the replay byte limit, retaining the
  tool's identity, status, text, and structured output. Codex receives the original image payload.
- Native image generation stays visible outside the collapsed tool group, with progress, failure, and completed preview
  states. Generated-image links open an authenticated image response. The BFF reads the exact saved image's bytes from
  the existing conversation-history contract, verifies PNG/JPEG/WebP content within 4 MiB, and retains history's
  retrieval bounds. It does not read arbitrary files from the Codex home. Markdown image previews share the four-image
  budget with workspace images.
- For a private download, save a regular file in `/workspace/Downloads` and link it in an assistant reply,
  for example `[Review](sandbox:/workspace/Downloads/motion.mp4)`. Encode spaces in filenames as `%20`.
  A paragraph containing only file links becomes a file list. Supported audio and video open on request.
  Downloading and seeking require a running workspace and the signed-in owner's access. The file is read from
  the current workspace, so moving it or deleting it breaks the link. The link does not publish a copy.
- The desktop reads download ranges in 2 MiB chunks. It checks the content digest and pins one guest file
  version per transfer. If the file changes, restart the download. Hidden paths and symlinks are excluded.
  HTML and SVG files download as attachments. The editor, saved preview and publication limits stay separate.
- Unscoped native SQLite diagnostic-log loss notices are recorded as operational warnings, once per event-stream
  connection. Their native events and cursors are retained; conversation rendering omits the CLI-only guidance.
  Scoped warnings, provider warnings and turn failures remain visible.

Closing and reopening Chrome does not terminate Codex. Nanoagent supervises one long-lived `codex app-server` process;
browser reconnects restore the persisted thread and event state from the same microVM.

## Validation

Focused local validation for the browser, BFF, and event contract:

```bash
set -euo pipefail

bun test \
  apps/landing/src/components/tengri/codex-events.test.ts \
  apps/landing/src/components/tengri/codex-event-card.test.tsx \
  apps/landing/src/lib/tengri/grpc.test.ts \
  apps/landing/src/lib/tengri/codex-models.test.ts \
  apps/landing/src/lib/tengri/schemas.test.ts \
  apps/landing/src/lib/tengri/sse.test.ts \
  apps/landing/src/lib/tengri/ready-desktop.test.tsx
bunx oxlint --type-aware \
  apps/landing/src/components/tengri/agent-chat.tsx \
  apps/landing/src/components/tengri/codex-event-card.tsx \
  apps/landing/src/components/tengri/codex-events.ts \
  apps/landing/src/components/tengri/chrome-app.tsx
bun run build:landing
```

The live acceptance path runs only after the GitOps rollout described in
[`operations.md`](./operations.md). It must prove the complete owner-scoped path:

1. Sign in with GitHub and create or resume one agent.
2. Verify its slot Pod uses the normal OCI runtime, `privileged: false`, and no host namespaces or filesystem mounts.
   In Terminal, verify `sudo -n id -u` returns `0` and an owner-requested system-file edit or package install succeeds.
3. Open Chrome at `tengri://agent`, complete a per-user Codex device login, and create a thread.
4. Select a model and supported reasoning effort. Send a real turn that reads or edits `/workspace`; confirm the
   app-server model/effort readback and typed assistant, tool, and file-diff events. Reload and verify the selection.
5. Exercise one advertised approval decision, steer or interrupt a running turn, and reload Chrome during a turn to
   prove replay and thread recovery.
6. Read the changed file in Finder, Code, and Terminal to prove all surfaces share the same guest filesystem.
7. Sleep and resume the agent; verify the VMM exited during sleep, then verify the same shell PID, Codex account,
   thread, root edits, and home files. Measure authenticated creation/resume through file, terminal, and Codex readiness.

Do not substitute fixture output, a manually created Pod, a privileged launcher, or a permanent canary DaemonSet for
this acceptance path.

## Failure recovery

- **Device code expired or invalid:** restart device login in the existing Chrome tab. Do not recreate the microVM.
- **Event stream reconnecting:** leave the tab open while the BFF or Tengri endpoint returns; the client resumes from
  its last sequence and falls back to authoritative thread recovery if the replay window expired.
- **Thread cannot resume:** keep the exact error visible. Start a new conversation only when the user chooses to; do
  not silently replace the persisted thread.
- **Approval no longer exists:** refresh the event stream or thread state. Never broaden the decision beyond the
  request's advertised choices.
- **Guest unavailable:** inspect the `MicroVM` status condition and Nanoagent readiness. Repair the source-owned guest
  or controller problem through CI and GitOps; do not cordon, drain, reboot, or mutate Talos.
