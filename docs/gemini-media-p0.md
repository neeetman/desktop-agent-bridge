# Gemini Web media experiment (Windows)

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
