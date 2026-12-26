# Files from the computer to the phone

**Status:** implemented. **Scope:** computer to phone only. The phone does not send files to the computer (images in the composer stay as they are).

## What it does

The user opens a file that pi refers to, sees a preview, and saves or shares it. There are two ways to a file:

- **A path in the transcript.** Inline code, a Markdown link, a path in prose that starts with `/`, `~/`, `./` or `../`, and the file of a Read, Wrote or Edited step. The phone finds paths by their form (`web/files-core.js`). The computer examines a path only when the user taps it, so old messages work and a wrong guess costs nothing.
- **A file card.** pi calls `send_file { path }`. The tool sends no bytes. It adds a card to the transcript, and the phone loads the file when the user taps the card. pi gets this tool only in shared sessions.

## Transport

```
phone ──fileInfo (sealed RPC)──────▶ hub ──▶ the session's pi: path, size, mtime, type, inside the project?
      ──POST /api/file (sealed) × n─▶ hub ──▶ the session's pi: one chunk ──▶ sealed binary frame
```

- **Chunks of 512 KB, three at a time.** The hub runs inside a pi process, and sealing blocks that process. One chunk blocks it for some milliseconds; a 16 MB reply blocked it for about 190 ms.
- **Binary frames.** An RPC reply holds base64 in base64, which is 1.78 times the size of the file. A frame is `nonce || box(length || head as JSON || data)` (`sealFrame` in `src/crypto.ts`), so it adds less than 1%.
- **Order.** The head repeats the random id and the offset of its request. A proxy cannot exchange two chunks, although both are sealed with the same key.
- **Changes.** Each request carries the size and modification time from `fileInfo`. If the file is different, the transfer stops and the phone says so.
- **Limits.** Regular files only, 100 MB at most. The phone holds the full file in memory before it saves it. Files over 10 MB wait for a tap, because the phone can be on mobile data.
- **Compatibility.** The hub announces `files` in its features; without it the phone shows no links. A pi that still runs older code answers "unknown request", and the sheet says to restart it.

## Security

- A paired phone can already tell pi to read any file, so a path limit would not protect against a lost phone. Revoke the phone. Outside the session's project folder (symbolic links resolved) the phone asks before it loads the file; this prevents mistakes.
- **Content from disk never runs in the app.** The app's storage holds the device keys. HTML is shown as text, SVG only in an `<img>`, and Markdown goes through the renderer that escapes first. Do not add an `<iframe>` or open a `blob:` page.

## How the phone saves a file

| Where | How | Why |
|---|---|---|
| Browser on iPhone or iPad, and the Home Screen app | `navigator.share({ files })` | A download in a Home Screen app opens a preview without a way back ([coder/coder#27853](https://github.com/coder/coder/pull/27853)). The file is loaded before the button shows, so the tap itself opens the share sheet, as iOS requires. |
| Other browsers | `<a download>` | Chrome on Android shares only some file types, 50 MB at most. |
| iPhone app | `file.*` bridge messages, then `UIActivityViewController` | One contract for both apps ([BRIDGE.md](../native/ios/BRIDGE.md)). |
| Android app | `file.*`, then the system's Save dialog or share sheet | A WebView cannot download `blob:` addresses and has no `navigator.share`. |

## Rejected

- **Taildrop:** alpha, opt-in, needs Tailscale, and the file arrives outside the app without a link to the session.
- **A one-time HTTPS link:** the user's own proxy could read the file, which breaks the end-to-end promise.
- **Streaming through a service worker:** removes the memory limit, but iOS has faults here that report success for a cut file ([StreamSaver.js#373](https://github.com/jimmywarting/StreamSaver.js/issues/373)). Look at it again if files over 100 MB are necessary.

## Check on real phones

- Home Screen app on an iPhone: a PDF, a ZIP and a file without an extension go to Save to Files, and the app stays usable.
- The iPhone app: the share sheet opens and closes; a 90 MB file arrives whole.
- The Android app: Save to Downloads, and Share to another app.
