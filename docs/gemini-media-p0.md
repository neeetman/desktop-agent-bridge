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
3. Poll `gemini_job` with `{"id":"teapot-001"}`. Success returns a path
   under `%LOCALAPPDATA%\DAB-Gemini-Windows\jobs\<id>`. Results stay on
   disk, and chat history may remain in Gemini. Local IDs are shared by
   all callers under the same Windows account. Use unique, unpredictable IDs.

Each server serializes its queue. A session mutex prevents overlapping
desktop jobs across servers. A competing request may return `not_submitted`.
An ID always refers to one request. Polling or repeating it cannot start
another generation. When the outcome is unknown or a worker exits, check
the Gemini conversation and job folder before taking further action.
There is no automatic replay or restart recovery. The desktop backend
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
