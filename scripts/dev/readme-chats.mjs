// The README picture "Chats that work together": one exchange, drawn as five chat windows.
// An illustration, not screenshots: invented chats, and plain windows in the manner of each app.
const APPS = {
  claude: { name: "Claude", mark: "Cl", color: "#c4693f", paper: ["#faf9f5", "#262624"], soft: ["#f0eee6", "#30302e"], ink: ["#2b2a27", "#ecebe6"], sub: ["#7a776e", "#a09d94"], line: ["#e4e1d6", "#3d3c39"] },
  codex: { name: "Codex", mark: "Cx", color: "#3b6ea8", paper: ["#ffffff", "#181818"], soft: ["#f3f3f3", "#262626"], ink: ["#1c1c1c", "#ededed"], sub: ["#767676", "#9b9b9b"], line: ["#e6e6e6", "#333333"] },
  deepseek: { name: "DeepSeek Harness", mark: "Ds", color: "#5566d6", paper: ["#fbfcff", "#1b1e28"], soft: ["#edf0fd", "#282d3d"], ink: ["#1f2333", "#e8eaf4"], sub: ["#6c7288", "#989eb5"], line: ["#dfe3f5", "#343a4d"] },
  antigravity: { name: "Antigravity", mark: "Ag", color: "#2f8f7a", paper: ["#fafcfb", "#1a1d1f"], soft: ["#eaf3f0", "#25302d"], ink: ["#1d2624", "#e6eceb"], sub: ["#687672", "#95a39f"], line: ["#dbe7e3", "#33403c"] },
};
const story = (say) => {
  const release = say("Release check", "发布前检查");
  const from = (app, chat, text) => ({ from: app, chat, text });
  const ask = (text) => from("claude", release, text);
  return [
    { app: "deepseek", title: say("Data cleaning", "数据清洗"), at: [-620, 34, -5, 0.86, 1], lines: [ask(say("Make 200 test records with broken dates.", "请生成 200 条日期有误的测试数据。")),
      { run: "make_samples.py" }, { text: say("200 records with 14 kinds of broken dates.", "已生成 200 条，覆盖 14 种错误日期。") }, { tool: "bridge_reply", to: release }] },
    { app: "codex", title: say("Code review", "代码审查"), at: [-322, 6, -2.5, 0.95, 2], lines: [ask(say("Please review the 2.4 changes, the retry logic above all.", "请审查 2.4 的改动，重点看重试逻辑。")),
      { run: "git diff v2.3..HEAD" }, { run: "npm test" }, { text: say("The retry logic is right. One case has no test: a timeout after the last try.", "重试逻辑没问题。有一种情况没有测试：最后一次重试后超时。") }, { tool: "bridge_reply", to: release }] },
    { app: "codex", title: say("Windows tests", "Windows 测试"), where: "laptop", at: [620, 34, 5, 0.86, 1], lines: [ask(say("Run the Windows tests on this machine.", "请在这台机器上跑一遍 Windows 测试。")),
      { run: "npm test" }, { text: say("All 212 tests pass on Windows 11.", "Windows 11 上 212 项全部通过。") }, { tool: "bridge_reply", to: release }] },
    { app: "antigravity", title: say("Docs cleanup", "文档整理"), at: [322, 6, 2.5, 0.95, 2], lines: [ask(say("maxRetries is now retryLimit. Update the docs.", "maxRetries 改名为 retryLimit，请同步文档。")),
      { run: "grep -r maxRetries docs" }, { text: say("Updated 6 examples on 3 pages.", "已更新 3 个页面里的 6 处示例。") }, { tool: "bridge_reply", to: release }] },
    { app: "claude", title: release, at: [0, 0, 0, 1, 3], lines: [{ me: say("Get 2.4 ready for release.", "把 2.4 准备好发布。") }, { tool: "bridge_send", to: say("4 chats", "4 个会话") },
      from("codex", say("Code review", "代码审查"), say("The retry logic is right. One case has no test.", "重试逻辑没问题，有一种情况没有测试。")),
      from("antigravity", say("Docs cleanup", "文档整理"), say("Updated 6 examples on 3 pages.", "已更新 3 个页面里的 6 处示例。")),
      { text: say("The docs are done. I am adding the missing test now.", "文档已同步，我来补上缺的测试。") }, { run: "retry.test.js  +18" }] },
  ];
};
const esc = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const mark = (app) => '<i class="mark" style="background:' + APPS[app].color + '">' + APPS[app].mark + "</i>";

export function chatsPage(theme, zh) {
  const say = (en, cn) => (zh ? cn : en), shade = theme === "dark" ? 1 : 0;
  const line = (item) => item.me ? '<p class="me">' + esc(item.me) + "</p>"
    : item.from ? '<div class="card"><small>' + mark(item.from) + "<b>" + APPS[item.from].name + "</b><span>" + esc(item.chat) + "</span></small>" + esc(item.text) + "</div>"
      : item.run ? '<p class="run"><s>›</s><code>' + esc(item.run) + "</code></p>"
        : item.tool ? '<p class="tool"><code>' + item.tool + "</code><span>→ " + esc(item.to) + "</span><em>✓</em></p>" : "<p>" + esc(item.text) + "</p>";
  const chat = ({ app, title, where, at: [x, y, turn, scale, z], lines }) => {
    const look = APPS[app], colors = ["paper", "soft", "ink", "sub", "line"].map((key) => "--" + key + ":" + look[key][shade]).join(";");
    return "<article" + (z === 3 ? ' class="front"' : x > 0 ? ' class="right"' : "") + ' style="' + colors + ";--mark:" + look.color + ";z-index:" + z + ";transform:translate(" + x + "px," + y + "px) rotate(" + turn + "deg) scale(" + scale + ')">' +
      "<header>" + mark(app) + "<div><b>" + esc(title) + "</b><small>" + look.name + (where ? " · " + where : "") + '</small></div><u></u><u></u><u></u></header><main>' + lines.map(line).join("") + "</main><footer>" + esc(say("Message ", "给 ") + look.name + say("", " 发消息")) + "<i>↑</i></footer></article>";
  };
  return '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="tokens.css"><style>:root{color-scheme:' + theme + `}*{box-sizing:border-box}
body{margin:0;height:100vh;overflow:hidden;position:relative;background:var(--canvas-image),var(--canvas);font:15px/1.5 var(--font)}
article{position:absolute;left:50%;top:50%;width:348px;height:440px;margin:-220px 0 0 -174px;display:flex;flex-direction:column;border:1px solid var(--line);border-radius:18px;overflow:hidden;background:var(--paper);color:var(--ink);box-shadow:0 24px 54px light-dark(#3344662e,#00000080),0 3px 10px light-dark(#3344661a,#00000050)}
.front{height:584px;margin-top:-292px}.right header{padding-left:26px}.right main{padding-left:30px}.right footer{margin-left:26px}
header{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--line)}header div{flex:1;min-width:0;line-height:1.3}header b{display:block;font-weight:600;font-size:16px}header small{color:var(--sub);font-size:12.5px}
header .mark{width:30px;height:30px;font-size:13px;border-radius:9px}u{width:9px;height:9px;border-radius:50%;background:var(--line)}
.mark{flex:none;display:inline-grid;place-items:center;width:20px;height:20px;border-radius:6px;color:#fff;font:700 9.5px var(--font)}
main{flex:1;padding:16px 16px 0;display:flex;flex-direction:column;gap:13px}p{margin:0}
.me{align-self:flex-end;max-width:88%;padding:8px 13px;border-radius:14px;background:var(--soft)}
.card{padding:10px 12px 11px;border:1px solid var(--line);border-radius:11px;background:var(--soft)}
.card small{display:flex;align-items:center;gap:7px;margin-bottom:5px;font-size:12.5px;color:var(--sub);white-space:nowrap}.card b{font-weight:600;color:var(--ink)}
code{font:13px var(--mono,Consolas,monospace)}.run{color:var(--sub)}.run s{text-decoration:none;margin-right:8px}
.tool{display:flex;align-items:center;gap:8px;align-self:flex-start;padding:5px 11px;border:1px solid var(--line);border-radius:999px;font-size:13px;color:var(--sub);white-space:nowrap}.tool code{color:var(--ink)}.tool em{font-style:normal;color:light-dark(#2f7d4f,#7fcf9c)}
footer{display:flex;align-items:center;justify-content:space-between;margin:14px;padding:9px 9px 9px 14px;border:1px solid var(--line);border-radius:13px;color:var(--sub);font-size:14px}footer i{display:grid;place-items:center;width:26px;height:26px;border-radius:50%;font-style:normal;background:var(--mark);color:#fff}
</style>` + story(say).map(chat).join("");
}
