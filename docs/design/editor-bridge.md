# Editor bridge for the MCP server

**Status:** steps 1 (per-scene undo histories) and 2 (the bridge with automatic pairing, scene tools in the editor,
`flush`, the status chip), 3 (scene switching and the editor tools), 4 (Play and input) and 5 (pairing by hand) done.
The tools' definitions are in `src/agent/editorTools.ts`, what they do in `src/editor/bridgeTools.ts`, and a pairing code
lasts as long as the tab (`sessionStorage`). Decided: scene tools on another scene switch the editor to it, there are tools that
drive the editor (editor-only), an editor can be paired by hand, and the bridge only listens on `127.0.0.1`. Roadmap: "Alongside: the command line and agent tools".

`messier mcp` works on a project folder's files. An editor with the same folder open picks the changes up about a
second later, but the agent never sees the editor's state (the selection, unsaved edits, Play), and its changes are not
undo steps. The bridge lets the MCP server run its tools *inside* an open editor tab, the way the ✦ AI assistant does,
and fall back to the files when no editor is attached. It also lets the agent drive the editor: open scenes, select,
frame, play and stop. Claude Code (or any MCP client) stays the model, so no API key is involved.

## What exists

- `src/agent/tools.ts`: the tools, written against `AgentHost`. Two hosts implement it: `ProjectSession`
  (`src/cli/session.ts`, files) and `EditorAgent.host()` (`src/editor/assistant/editorHost.ts`, the open scene).
- `EditorAgent.run()` already does what the bridge needs on the editor side: it stops a timeline preview, runs the
  tool, pushes one `Command` per call that changed something, refreshes the panels, selects what was created, and
  refuses changes during Play (`runner().blocked`). `EditorAgent.capture()` renders a screenshot on the real GPU.
- `McpServer` (`src/cli/mcp.ts`) runs one call at a time through `ProjectSession.call()`.
- The editor's `ProjectManager` writes the open scene to its file about once a second and `FolderSync` reads changes
  made outside. Dot files and folders are left out of its snapshot, and `.messier/` is in every project's `.gitignore`.
- `ProjectManager.switchScene()` captures the current scene and shows another. `Editor.beforeSceneLoad()` clears the
  undo history when it does, so a scene switch can't be undone and takes the history with it (see "Scene switches").
- `Editor.togglePlay()` starts Play on a clone of the scene with a fresh `History` and stops it again.

## Shape

```
Claude Code ──stdio (JSON-RPC)──▶ messier mcp (Node) ──HTTP on 127.0.0.1──▶ editor tab (browser)
                                   │  ToolRouter                            EditorBridge → EditorAgent.run()
                                   └─ ProjectSession (files, or a snapshot from the editor)
```

A browser page can't accept connections, so **the editor connects to the MCP server**, not the other way round. The
server listens on `127.0.0.1` on a free port, with plain `node:http` and no new dependency:

- `GET /events?token=…`: Server-Sent Events from the server to the editor. Each event is one call:
  `{ id, tool, input }`, or a control message (`flush`, `snapshot`, `bye`). `EventSource` can't set headers, so the
  token goes in the query string.
- `POST /reply` (token in a header): `{ id, output }` with a `ToolOutput` (`text`, `image`, `isError`), or
  `{ id, error }`. Replies to `snapshot` carry the packed project (`Project.encode()`) as the body.
- `POST /state`: what the editor has open, sent in a `hello` on connect and whenever it changes:
  `{ protocol, client, folder, project, scene, scenes, playing, selection }`.

SSE plus `fetch` is enough because calls are serial, and it avoids writing a WebSocket server by hand or depending on
`ws`.

## Pairing

The editor needs the server's port and token. There are two ways to get them.

### Automatic: the folder is the rendezvous

When `messier mcp` starts with a folder, it writes `.messier/bridge.json` into the project: `{ port, token, pid,
version }`, with a random 128-bit token. It deletes the file on exit (best effort: a stale file only means a refused
connection).

An editor that has a **folder project** open reads `.messier/bridge.json` through its `FolderIO`. It checks once when
the folder opens, then every two seconds or so next to `FolderSync`, which skips dot folders and so won't notice it.
When the file names a live server, the editor connects. This gives three things without any configuration:

- **Right project:** the editor only connects to a server that serves the folder it has open.
- **Auth:** only someone who can read the folder learns the token. The server refuses requests without it, so other
  pages and local processes can't drive the editor.
- **No ports to pick:** the user does nothing beyond opening the folder.

### By hand: a pairing code

For a project kept only in the browser (IndexedDB), for Firefox and Safari (which can't open folders read-write), and
for an editor on a folder the server doesn't serve.

- **The code** is one string, `messier-bridge:<port>:<token>`, so there's one thing to copy.
- **Getting it:** Claude Code doesn't show the server's stderr, so the agent hands the code over through a tool,
  `pair_editor`. When the user says "connect the editor", the agent calls it and shows the code. The server also writes
  the code to stderr (for other clients) and to `.messier/bridge.json` when it has a folder.
- **Entering it:** ☰ → **Connect to Claude Code…** opens a dialog with one field. The editor connects and shows the
  client's name from `hello`.
- **Rotation:** the token stays valid until the server exits. `pair_editor` with `{ "new": true }` issues a new one and
  disconnects the paired editor, for when a code was shared by mistake.
- **No folder needed:** `messier mcp` can start without one (`messier mcp --editor`). Then everything goes to the
  editor, and there is no file fallback.

**Which project:** when a hand-paired editor has a project other than the server's folder (a browser project, or
another folder), the server serves **the editor's project** while it's attached:

- Scene and editor tools run in the editor as usual.
- Project tools that need a whole project (`run_scene`, `check_project`, `build_game`, `get_project`,
  `list_assets`, `read_script`) run in Node on a **snapshot**. The server sends `snapshot`, the editor replies with
  `project.encode()`, and the server loads it into a `MemoryFolder`. The snapshot is cached until the editor reports a
  change in `/state` (a revision counter it bumps on `markChanged()`).
- Every result says which project it was about (`[editor: Gem Rush]`), and so does `get_editor_state`, so the agent
  never mixes the two up.
- When the editor detaches, the server goes back to its folder (or to "no project" with `--editor`), and the next
  result says so.

### Browser details

Chrome treats `http://127.0.0.1` as a secure context, so a page served over https may call it. A public origin calling
a loopback address needs the Private Network Access preflight, so the server answers `OPTIONS` with
`Access-Control-Allow-Private-Network: true` and CORS headers (`*` is acceptable; the token is the gate). Firefox and
Safari allow `fetch` and `EventSource` to loopback from https pages without the preflight. Those browsers can only
pair by hand.

## Routing calls (`ToolRouter`, Node side)

`McpServer` calls a `ToolTarget` (`call(tool, input): Promise<ToolOutput>`) instead of `ProjectSession` directly. The
router picks one of these per call:

| Call | Editor attached | No editor |
| --- | --- | --- |
| Scene tool, `scene` omitted or naming the open scene | Editor | Files |
| Scene tool naming another scene | Editor, which switches to it first (below) | Files |
| Editor tools (below) | Editor | Error: "no editor attached; call pair_editor" (the play tools also point to `run_scene`) |
| Project tools (`run_scene`, `check_project`, `build_game`, `get_project`…) | Node, on the folder after a `flush`, or on a snapshot | Node, on the folder |
| `screenshot` | Editor (`EditorAgent.capture`, real GPU, `view: editor \| camera`) from step 3; Node (Dawn) until then | Node (Dawn) |
| `pair_editor` | Node | Node |

`flush` asks the editor to write its pending files now (`ProjectManager.writeChanges()` through `enqueue()`) and waits
for its reply, so a Node-side tool never reads a file that's about a second out of date. After a call that ran in the
editor, the router marks `ProjectSession`'s snapshot stale, so the next file-side call reloads.

The tool list stays the same whether an editor is attached or not: the server already declares `listChanged: false`,
and the editor tools error when nothing is attached. Each result starts with where it ran (`[editor]` or `[files]`), so
the model knows whether the user saw it happen.

**Timeouts:** a call waits up to 60 s for the editor. If the tab closes mid-call, the SSE stream drops and the call
fails with "the editor disconnected; the change may or may not have been applied, look before retrying". The router
doesn't retry it against the files, which could apply it twice.

## Scene switches

A scene tool whose `scene` isn't the open one switches the editor to that scene (`ProjectManager.switchScene()`), then
runs. The user sees where the agent is working, and the change becomes an undo step like any other.

The catch is that a switch clears the undo history today. If agent switches came in quietly, they would throw away the
user's undo steps. So:

- **Per-scene undo history (prerequisite):** `Editor` keeps one `History` per scene id while the project is open,
  instead of clearing it in `beforeSceneLoad()`. Switching back gets that scene's steps back. Commands hold live
  objects of the scene they were made in, and reloading a scene from its data makes new objects. So the editor keeps
  each visited scene's `Scene` instance (as `sceneManager.preload` keeps one ready), or drops a scene's history only when
  that scene is reloaded from its file. This helps users switching by hand too, so it's worth doing on its own first.
- **Not while busy:** a switch is refused during Play, during a drag or other gesture (`endActiveGesture()` would cut
  the user off), and while `canSwitch()` says no. The tool fails with the reason; it doesn't wait.
- **Announced:** the editor shows "Claude Code opened Level 2" as a notice, and the tool's result says it switched.
- **No switching back:** the editor stays on the new scene. Jumping back and forth would be disorienting, and the
  agent's next call is likely on the same scene. The agent can call `open_scene` to go back.

## Editor tools

These are new tools that drive the editor itself. They exist only where an editor is attached (the file host has no
editor), and live in `src/editor/bridgeTools.ts` as `AgentTool`s with an editor-only context, not in `SCENE_TOOLS`.

| Tool | What it does |
| --- | --- |
| `get_editor_state` | Project and open scene, the scenes, the selection (paths and ids), playing or not, the editor camera, which view tab is shown |
| `open_scene` | Switches to a scene (the same rules as above) |
| `select` | Sets the selection (paths or ids; empty clears it), as `selection.setMany()` |
| `frame` | Points the editor camera at objects (or the selection), like the frame shortcut |
| `set_view` | Places the editor camera (`position`, `target`, or a preset such as top/front), for screenshots from a set angle |
| `play` / `stop` | Starts and stops Play (`togglePlay()`); `play` takes an optional `seconds` and stops by itself afterwards |
| `send_input` | During Play only: presses and releases keys, buttons and gamepad controls and moves the pointer, as steps by time (the `--input` format of `messier run`), fed to `input` as the editor's forwarding does |
| `get_play_state` | During Play: the play copy's objects (as `get_objects`), the console lines and script errors since Play started |

Rules for the editor tools:

- **Shown, not hidden:** each one is noted in the status chip's list ("Claude Code: play"). Play started by the agent
  looks the same as the user's, with the same Esc to stop.
- **The user wins:** a user gesture in progress makes `select`, `frame`, `set_view` and `open_scene` fail with "the
  user is working in the editor". If the user stops Play while `play { seconds }` runs, the tool returns early and says
  so.
- **Play and changes:** scene tools that change something stay refused during Play, as with the assistant. `play`
  says in its result that changes made in Play are lost at Stop.
- **Undo:** only scene changes are undo steps. Selection, camera and Play aren't: a user's selection and camera moves
  aren't undo steps either.
- **Testing a game:** `play` + `send_input` + `get_play_state` + `screenshot { view: camera }` lets the agent try a
  script in the real runtime with rendering, which `run_scene` (headless, no GPU) can't.

## Editor side (`src/editor/bridge.ts`)

`EditorBridge` owns the connection and hands calls to a second `EditorAgent`, separate from the assistant panel's, so
"undo this reply" in the panel doesn't take back Claude Code's steps:

- **One at a time:** calls run serially, like `McpServer`. User edits between calls are fine, because the undo history
  is linear.
- **Undo labels:** `Claude Code: set transform Cube`. `EditorAgent` takes a label prefix; the client name comes from
  MCP `initialize`'s `clientInfo`, which the server passes on.
- **During Play:** mutating scene tools are refused with the existing `blocked` message. Read-only scene tools read the
  play copy, and the result says so.
- **Deletes:** Claude Code asks for permission itself, so the editor doesn't ask again by default. The assistant's
  "confirm deletes" setting can apply here too.
- **Status chip:** "● MCP" in the toolbar while attached (the client's name is in its tooltip and menu: a name would
  push Build off narrower toolbars). Clicking it shows the last calls, the pairing (folder
  or by hand) and a Disconnect button, which tells the server `bye`. After a Disconnect the editor doesn't pair again
  automatically until the folder is opened again or a code is entered.
- **Remembering a pairing:** a code entered by hand is kept for the session (`sessionStorage`) so a reload reconnects,
  never in `localStorage`. The server's token dies with it anyway.
- **Selection as context:** objects a call creates are selected, as with the assistant. The selection is also sent in
  `/state`, so "the selected object" means something to the agent.
- **More than one tab:** the server takes the most recent `hello` and sends `bye` to the old tab, which shows "taken
  over by another tab".

### Versioning

`hello` carries a bridge protocol number. On a mismatch, the server sends `bye` with a reason and the editor shows
"messier mcp is version X; restart it", which matters when a released editor meets a dev checkout or the reverse.

## Code layout

- `src/cli/bridge.ts` (engine-only, no Node APIs): message types, `ToolRouter`, the routing table, snapshot caching.
  Unit-testable with a fake editor.
- `src/cli/mcp.ts`: depends on `ToolTarget` rather than `ProjectSession`, and passes `clientInfo` through.
- `scripts/messier.mjs`: the `node:http` server, writing and deleting `bridge.json`, the `--editor` switch, wiring
  `ToolRouter` into `McpServer` in `mcp()`. `messier tool` stays files-only.
- `src/editor/bridge.ts`: `EditorBridge` (discovery, `EventSource`, replies, state, snapshots).
- `src/editor/bridgeTools.ts`: the editor tools.
- `src/editor/bridgeDialog.ts`: Connect to Claude Code… and the status chip's panel.
- `src/editor/editor.ts`: per-scene undo histories.
- `src/editor/assistant/editorHost.ts`: a label prefix option.
- `index.html`, the wiki's Command-Line-and-MCP page: the menu item, the chip, and a "Driving the editor" part in the MCP section.

## Order of work

1. Per-scene undo histories. This is useful without the bridge, and agent scene switches need it.
2. The bridge with automatic pairing, scene tools in the editor, `flush`, and the status chip.
3. Scene switching from scene tools, and `open_scene`, `select`, `frame`, `set_view`, `get_editor_state`.
4. `play`, `stop`, `send_input`, `get_play_state`.
5. Pairing by hand: `pair_editor`, the dialog, `--editor`, snapshots of the editor's project.

## Testing

- `tests/unit/bridge.test.ts`, with a fake editor on the message level (no HTTP):
  - routing: open scene → editor, other scene → editor with a switch, editor tools without an editor → error,
  - an editor that goes away mid-call → error, no retry,
  - token checks, `pair_editor { new }` invalidating the old token,
  - takeover by a newer tab, protocol mismatch,
  - snapshot caching by revision.
- Unit tests for per-scene histories: switching away and back keeps both scenes' steps, and undo on each acts on that
  scene's objects.
- `test:ui`, starting a real `messier mcp` on a copy of the demo folder in the origin-private file system (as the folder
  tests do) and opening it in the editor:
  - `set_transform` over stdio moves the object, `Ctrl+Z` undoes it, and the label names the client;
  - a call on another scene switches to it, and the first scene's undo steps are still there after switching back;
  - `play` with `send_input` moves the player, and `stop` brings the scene back unchanged;
  - a change during Play is refused;
  - a screenshot comes back as an image;
  - pairing by hand: a browser-only project pairs with a code, and `run_scene` runs on its snapshot.

## Decisions

### The play tools are editor-only

`send_input` and `get_play_state` don't get a headless version: `run_scene` already is one. It takes the same input
steps and reports objects, console lines and script errors. The two answer different questions:

- **Live Play in the editor** is stateful and real: the agent presses something, looks (`get_play_state`, a
  screenshot), and decides what to do next over several calls, with rendering and real frame timing.
- **`run_scene`** is one batch: seeded, repeatable, no GPU.

Giving both the same tools would hide which one the agent is looking at, and that matters when it judges timing,
frame rate or what's on screen. With no editor attached, `play`, `stop`, `send_input` and `get_play_state` fail with
"no editor attached; use `run_scene` with `input` to play the scene headless, or call `pair_editor`".

### Loopback only, no LAN pairing

The server listens only on `127.0.0.1`. The bridge edits scenes and scripts and starts Play, which runs scripts, so
whoever holds the token can effectively run code in the editor's tab:

- on loopback, only processes on the same machine can reach the server, and the token keeps other pages out;
- on a LAN, the token would cross the network in plain HTTP, and HTTPS on a local network means self-signed
  certificates the browser warns about.

Remote use, such as an editor on a tablet or a server on another machine, goes through a tunnel that already handles
encryption and access, such as `ssh -L <port>:127.0.0.1:<port>` or Tailscale. The wiki's MCP section says so in a
sentence. This can be reconsidered if someone needs more than a tunnel gives.
