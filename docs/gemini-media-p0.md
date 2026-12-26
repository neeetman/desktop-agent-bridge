# Gemini media experiments on Windows

## Gemini Windows desktop

The optional desktop backend drives one already signed-in Gemini Windows
1.29.3 window through Windows UI Automation. It checks the installed app
path and application archive digest. It needs Simplified Chinese controls,
Windows PowerShell 5.1, Node 24.2+ and ffprobe. No browser setup, API key,
session export, native injection or DAB restart is required.

From a Git checkout register this as a separate stdio MCP with any client
that supports local commands. Replace the example path with your checkout.

```json
{
  "mcpServers": {
    "gemini-windows": {
      "command": "node",
      "args": ["C:/path/to/desktop-agent-bridge/scripts/dev/gemini-media.mjs", "--desktop"]
    }
  }
}
```

1. Check `gemini_status` with no arguments. Availability describes the UI,
   not subscription level, remaining quota or model availability.
2. Call `gemini_image` or experimental `gemini_music` with a unique ID and
   a single-line prompt, for example
   `{"id":"teapot-001","prompt":"A hand-painted jade teapot icon"}`.
   This sends the prompt to Google under the current desktop account.
   Leave the client open, with no draft or attachments. The adapter starts
   a new chat, may restore the window and opens Save As. Do not interact
   with the window during processing. Manual use can interrupt the job.
3. Poll `gemini_job` with `{"id":"teapot-001","waitMs":15000}`. The optional
   wait is bounded at 30 seconds. Success returns size, SHA-256 and a path
   under `%LOCALAPPDATA%\DAB-Gemini-Windows\jobs\<id>`. Results stay on
   disk, and chat history may remain in Gemini. Local IDs are shared by
   all callers under the same Windows account. Use unique, unpredictable IDs.

### Continue the current chat

Wait for a completed job with a conversation digest. Keep its chat selected.
To edit the image above, call `gemini_image` with
`{"id":"teapot-002","parentId":"teapot-001","prompt":"Change the glaze to blue"}`.
For the next edit, use a fresh ID and set `parentId` to `teapot-002`.
The same pattern applies to music. Every turn gets its own output folder.
The adapter checks the chat digest, turn count, previous prompt and mode
before submitting. It looks for download buttons after the last prompt.
It cannot reopen an old chat, switch media types, or branch from an earlier
turn. Keep unrelated jobs out of the queue while continuing a conversation.
Older records without a conversation digest cannot be parents.

### Output and scheduling

For music set `format` to `mp3` (default) or `mp4` (cover video with audio).
Use the same ID and format when checking a duplicate request. A different
prompt, kind or format under an existing ID produces `id_conflict`.
Clients that enable MCP logging at info or debug receive a best-effort
`notifications/message` for jobs submitted during that connection.
This does not wake an idle agent. The durable record is authoritative.

Desktop processes share a FIFO SQLite queue under
`%LOCALAPPDATA%\DAB-Gemini-Windows`. Queued prompts are stored locally
in plaintext until claimed, then cleared from the row. Keep this directory
private. A session mutex also guards the window. After a restart, sending
a queued request again or submitting a new job resumes unclaimed work.
Reading status alone does not start generation. A dead worker in preparation
is marked `not_submitted`. Once sending could have started the outcome is
`unknown` unless a finished download can be validated. A text-only result
can return `no_media`. Inspect Gemini history before considering a new ID.
Do not run older workers on the same profile. Earlier JSON records remain
readable but cannot resume. The desktop backend
expects a native Save As dialog. Automatic downloads, localization changes
and different account layouts may prevent capture. Music generation and
MP3 download remain experimental. No upload or reference edit tool is exposed.

## Separate Chrome experiment

This standalone stdio MCP is a development probe for the Simplified Chinese UI.
It uses a separate Chrome profile with a manual Gemini sign-in. It does not
read another profile's cookies or require Google AI Studio credentials.
No DAB installation, desktop restart or native helper is involved.

From a checkout with Node 24.2+, Chrome and ffprobe on PATH, run in PowerShell

```powershell
npm install --prefix "$env:LOCALAPPDATA\DAB-Gemini-P0" --no-audit --no-fund --ignore-scripts playwright-core@1.66.1
node scripts/dev/gemini-media.mjs login
```

Sign in to the subscribed account, select Simplified Chinese if necessary,
then close that dedicated browser. Configure a stdio client with command
`node` and the absolute path of `scripts/dev/gemini-media.mjs` as its sole
argument. Keep the client alive while work is queued. Use one client at a
time during this experiment. Independent processes cannot share Chrome's
profile lock. Chrome windows are visible and may take focus.

* Call `gemini_image` or `gemini_music` with a unique lowercase ID and prompt,
  e.g. `{"id":"lantern-001","prompt":"A small turquoise ceramic lantern"}`.
  Music requests select the short instrumental controls. Jobs use the
  signed-in account's quota and can appear in Gemini history.
* Poll `gemini_job` with just the same ID. Completed records include a
  validated local path under `%LOCALAPPDATA%\DAB-Gemini-P0\jobs`.
  IDs are shared locally. No arbitrary output paths or uploads are accepted.
* The queue is per process. State survives restart but pending work does
  not resume. Inspect Gemini history before considering another submission
  after an interruption or unknown outcome. Reuse the ID to look up the
  record without making another request. Never automatically change IDs.
* Keep the profile and job data private. The job record stores a prompt
  digest, not the prompt text. The browser may retain history and sign-in.

The interactive Chrome experiment and this standalone driver have separate
login contexts. Interactive success does not establish driver compatibility.
UI changes, account checks, quota errors and text-only replies may time out.
There is no model version guarantee, cross-client scheduler or DAB callback.
