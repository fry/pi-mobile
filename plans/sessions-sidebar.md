# Session sidebar: folders and pins — Implementation plan

The phone's session list moves from a bottom sheet to a side panel. Sessions group by the folder they run in. You can pin folders and conversations to the top. On a small screen the panel is a drawer behind a menu button; on a wide screen it stays open as a sidebar. Paseo's sidebar is the reference for the structure (projects, agents below them, a pinned area, status marks); the look comes from `docs/ui.md`.

Each phase ends green: `npm test`, `npm run typecheck`, and for UI phases `npm run shots`. Commit each phase on its own.

**Status:** phases 1–3 are done. The design system entries are in `docs/ui.md` (Session list, Folder group, Pin). Changes from this plan: pinning shows no success toast (it covered the list); the wide sidebar keeps its order while it has the pointer or focus, instead of on a timer; below 300 px the drawer takes the width and drops the chevrons.

## Decisions

| | Decision |
|---|---|
| D1 | Pins live on each computer (`~/.pi/agent/pi-mobile/pins.json`). Every paired device sees the same pins. |
| D2 | A session pin follows the conversation (`sessionId`), not the terminal (`agent`). After `/new` the pin stays with the old conversation. |
| D3 | A folder with a session that needs you moves above the pinned folders. |
| D4 | Out of scope: resuming a conversation that no longer runs, and listing earlier conversations of a folder. A later plan can add `spawn { cwd, session }` through herdr. |

## Today

- `sessionsSheet()` in `web/app.js` draws the list as a bottom sheet in three groups: Needs you → Working → Idle. The session button in the header opens it; voice mode opens it too (`web/voice.js`, `vSession`). The attention bar opens it when several sessions need you.
- `AgentInfo` (`src/protocol.ts`) already carries `cwd` and `sessionId`. The `agent` id lives as long as the pi process.
- The hub sends machine-wide events outside the sequenced ring with `enqueue` (see `offerTo` in `src/hub.ts`). Pins use the same path.

## Layout

### Small screens (below 900 px): drawer

- Header: a new menu button (☰, `i-menu`, 44 px) at the left. Its amber badge counts other sessions that need you (`#othersBadge` moves here). A tap on the session name opens the drawer too.
- The drawer slides in from the left, `min(86vw, 340px)` wide, over a backdrop. It is a `role="dialog"` with `aria-modal="true"`. Focus moves in on open, Tab stays inside, Escape and the backdrop close it, and focus returns to the opener.
- Motion: `transform` only, `--ease`, about 240 ms; the reduced-motion block cuts it.
- A swipe to the left closes the drawer. A swipe from the left edge opens it only in standalone mode and in the native apps, because Safari uses that gesture for Back.

### Wide screens (900 px and up): sidebar

- A fixed 300 px column at the left, as `<nav aria-label="Sessions">`, not modal. The menu button hides. The transcript keeps `--measure`.

### Panel content, top to bottom

1. Head: "Sessions" and the subtitle the sheet has now ("On hetzner-box", "On 2 computers"). Close button on small screens only.
2. Folder groups (order below).
3. Offline computers, one row each, as now.
4. **New session** when a computer runs herdr.

### Folder group

- Header row: `folder` icon, the folder name (last path segment; when two groups share it, add the parent: `api/server`), the short path in `--muted`, the computer name when `several()`, the session count, a pin mark when pinned, and a 44 px ⋯ button beside the header (a sibling, never inside it).
- A tap on the header collapses or opens the group. A collapsed group shows a summary in words ("1 needs you", "2 working"). The phone keeps collapsed groups in `localStorage` (`pi-mobile-collapsed`): it is a view preference of this phone.
- The ⋯ button opens a small sheet: **Pin folder** / **Unpin folder**, **New session here** (herdr only; opens `newSessionSheet` with the folder filled in).
- Session rows reuse `row()`: status dot, title, the question or the latest reply, a pin mark when pinned, a badge for open questions. When the session's name equals the folder name (the default), the row shows the task as its title instead.
- A pinned folder with no running session stays in the list with the line "No session runs here".

### Pinned conversation that no longer runs

D4 keeps this minimal: the row stays in its folder, greyed (`--off` dot), with "Not running" and the last title the computer saw. A tap opens a small sheet: "This conversation isn't running. Open pi in this folder and use /resume." and **Unpin**. No resume action.

## Sort rules

Pure functions in a new `web/sessions-core.js`, loaded by the page and by `node --test` (like `voice-core.js`).

- **Folders:** (1) folders with a session that needs you, by urgency; (2) pinned folders, in pin order; (3) the rest: working before idle, then by name.
- **Sessions in a folder:** pinned first (pin order), then Needs you → Working → Idle, then by name.
- **Folder key:** computer id + `cwd` without a trailing `/`.
- **Stable while open:** the panel sorts when it opens and when a session starts or ends. A status change updates its row in place. Rows never move under your thumb. The wide sidebar keeps its order while it has the pointer or focus, and never redraws during a press.

## Pinning

- Folder: its ⋯ button.
- Session: long press (500 ms) or right-click on a row opens a small sheet with **Pin** / **Unpin**. Handle the press like the mic button: capture the pointer, swallow the click that follows.
- The ⋯ menu (`menuSheet`) gains **Pin this conversation** and **Pin this folder** (or Unpin) for the open session. Keyboard and screen-reader users pin there.
- Pinning updates the list at once (optimistic) and rolls back with a toast if the computer refuses.

## Storage and protocol (D1)

`~/.pi/agent/pi-mobile/pins.json`, written atomically like the other stores:

```json
{
	"folders": [{ "cwd": "/home/eike/projects/api", "at": 1767225600000 }],
	"sessions": [{ "id": "<sessionId>", "cwd": "/home/eike/projects/api", "title": "Fix the login redirect", "at": 1767225600000 }]
}
```

- `src/store.ts`: `PinStore` with `list()`, `set(kind, key, on, extra)`. It caps lengths (`cwd`, `title`) and counts (for example 50 folders, 200 sessions) and ignores bad entries on read.
- `src/hub.ts`:
  - `hub` reply adds `pins`, so a phone that reconnects has them at once; `features` adds `"pins"`.
  - `pin { kind: "folder" | "session", key, on, cwd? }` changes one pin and sends `{ type: "pins", pins }` with `enqueue` to every open stream of every device.
  - When a pinned conversation's `info` arrives, the hub refreshes its stored `title` (name or task), so a pin that no longer runs still has a useful title.
- `web/fleet.js` / `web/app.js`: keep pins per computer (`S.pins: Map<machineId, Pins>`), fill from `hub` and `pins` events, send `pin` to the session's own computer. A hub without `"pins"`: hide the pin actions for its sessions and say so once in the folder sheet ("Update pi-mobile on this computer to pin").

## Phases

### 1. Grouping logic (invisible)

- `web/sessions-core.js`: `groupSessions(agents, pins, ctx)` returns folder groups with their sessions, labels and summaries; `folderLabel`, `sortFolders`, `sortSessions`.
- `test/sessions-core.test.ts`: same folder names, two computers, a pinned folder with no sessions, a pinned conversation that no longer runs, needs-you above pins, title fallback to the task.

### 2. Side panel, grouped by folder (no pins yet)

- `web/index.html`: `#sidePanel` (drawer and sidebar share it), `i-menu` and `i-pin` in the sprite style (24 px grid, 1.9 px round strokes).
- `web/app.js`:
  - `sessionTree(container, { onPick })` renders groups into any container.
  - `openSessions()` replaces `sessionsSheet()`: drawer on small screens, focus to the sidebar on wide ones. The header button, the attention bar and `window.PiMobile` use it.
  - Voice mode keeps a bottom sheet built with `sessionTree`: it is a full-screen layer and a drawer under it would be lost.
  - Re-render on `info`, `gone`, prompt changes and machine state, with the stable-order rule.
- `web/app.css`: drawer, backdrop, sidebar grid at 900 px, folder header, collapsed state; tokens only, both themes, forced colours.
- `test/ui/fixture.ts`: sessions in three folders, two with the same name, on one and on two computers.

### 3. Pins

- `src/store.ts`, `src/hub.ts`, `src/protocol.ts` (the `pins` event type) as above.
- `web/app.js`: folder ⋯ sheet, long press and right-click on rows, menu entries, pin marks, the "Not running" row and its sheet.
- `test/hub.test.ts`: pin and unpin, persistence across a hub restart, the event reaches every device, bad input, caps, title refresh.

## Checks

- `npm run shots` states, light and dark, at 390, 320 and 244 px, plus 1024 px for the sidebar: drawer closed and open, folders, same-name folders, two computers, a collapsed folder, needs you inside a folder, a pinned folder with no session, a pinned conversation that no longer runs, the folder sheet, the pin sheet. Then `--forced` and `--reduced`. Axe passes on each.
- Keyboard only: open the drawer, move through groups, collapse one, pin from the menu, close with Escape, focus returns.
- Nothing scrolls sideways at 244 px.

## Docs to update

- `docs/ui.md`: §3 layout (side panel), §4 components (side panel, folder group, pin mark), §5 patterns (the list groups by folder; needs-you folders first), §2.5 icon list (`menu`, `pin`).
- `docs/design-principles.md` §2.1: the session list order.
- `README.md`: the "Sessions are sorted by who needs you" line and the screenshot of the list.

## Risks

- **Grouping hides a session that needs you.** The folder order (D3), the menu-button badge and the attention bar keep it in view.
- **Long press fires a tap.** Reuse the mic button's pointer handling and test it in `shots` with real taps.
- **Worktrees and subfolders count as separate folders.** Grouping by git root can come later.
