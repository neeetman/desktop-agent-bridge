// The card of a chat that waits for its owner: what it asks, and the offered answers
// (docs/multi-node-relay.md §11.7). No state of its own.
(function (scope, make) {
  if (typeof module === "object" && module.exports) { scope.tr ??= require("./i18n.js").tr; module.exports = make(); }
  else scope.AnswerCard = make();
})(typeof globalThis === "object" ? globalThis : this, () => {
  const keyOf = (w) => [w.node?.id ?? "", w.app, w.threadId].join("|");
  // Two rows with the same signature show the same request.
  const signature = (w) => JSON.stringify([w.awaiting.kind, w.awaiting.question, w.awaiting.options, w.awaiting.tool, w.awaiting.detail, w.awaiting.prompt]);
  // Text an agent wrote, with characters that change how it reads spelled out. For display only:
  // answers carry the labels unchanged.
  const HIDDEN = /(?![\n\t\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
  const visible = (value) => String(value).replaceAll("\r\n", "\n").replace(HIDDEN, (char) => "\\u{" + char.codePointAt(0).toString(16) + "}");
  const REASONS = { sent_unconfirmed: tr("回答已交出，但没有等到确认，不会重发"), unknown_shape: tr("这类请求的格式还没有验证过"), app_dialog: tr("这是应用自己的确认窗口"), too_long: tr("内容太长，这里显示不全"), incomplete: tr("应用没有给出完整内容") };
  const ERRORS = {
    WAITING_GONE: tr("这个请求已经不在了：可能已在别处回答，或会话已继续。"),
    WAITING_CHANGED: tr("请求的内容变了，已重新读取，请再看一遍。"),
    ANSWER_UNKNOWN: tr("回答已交出，但没有等到确认。请先打开会话看一眼，不要直接重发。"),
    ANSWER_UNSUPPORTED: tr("这个请求只能在应用里回答。"), CAPABILITY_UNSUPPORTED: tr("这个应用当前的适配包还不能作答。重启应用载入新版后再试。"),
    NODE_TOO_OLD: tr("那台机器离线，或上面的桥接还不支持代答，需要先更新。"), NODE_NO_ANSWER: tr("那台机器没有及时回应。"),
    THREAD_NOT_EXPOSED: tr("那台机器没有共享这个会话（可能受保护），请到那边回答。"),
  };
  // An app or machine that still runs the version that asked for Windows Hello refuses this way.
  const OLD_HELPER = tr("那边还是要求 Windows Hello 的旧版接入，没有提交。重启那个应用（另一台机器则先更新桥接）后再试。");
  const errorText = (error) => ERRORS[error?.code] ?? (/^PROOF_/.test(error?.code ?? "") ? OLD_HELPER : null) ?? tr("没有完成：{0}", error?.message ?? tr("未知错误"));
  const draftKey = (w, request) => keyOf(w) + "|" + request.requestId + "|" + request.digest;

  // The answer the draft makes, or null while a question is still open.
  function collect(request, draft = {}) {
    const answers = request.questions.map((q) => {
      const mine = draft[q.id] ?? {}, text = q.allowText ? (mine.text ?? "").trim() : "", selected = (mine.selected ?? []).filter((label) => q.options.some((o) => o.label === label));
      return { id: q.id, selected, ...(text ? { text } : {}) };
    });
    return answers.length && answers.every((a) => a.selected.length || a.text) ? { answers } : null;
  }

  function questionHtml(q, index, count, mine = {}, plain, name, locked) {
    const esc = (value) => plain(visible(value));
    const picked = new Set(mine.selected ?? []), off = locked ? " disabled" : "";
    return '<fieldset class="ask-q"><legend>' + (count > 1 ? '<span class="ask-n">' + (index + 1) + "/" + count + "</span>" : "") + (q.header ? '<span class="ask-tag">' + esc(q.header) + "</span>" : "") +
      '<span class="ask-text ask-head">' + esc(q.question) + "</span>" + (q.multiSelect ? '<span class="muted small">' + tr("可多选") + "</span>" : "") + "</legend>" +
      (q.detail ? '<p class="muted small ask-text">' + esc(q.detail) + "</p>" : "") +
      q.options.map((o, i) => '<label class="ask-option"><input type="' + (q.multiSelect ? "checkbox" : "radio") + '" name="' + plain(name + ":" + q.id) + '" data-ask-pick="' + plain(q.id) + '" data-ask-option="' + i + '"' + (picked.has(o.label) ? " checked" : "") + off + ">" +
        "<span><b>" + esc(o.label) + "</b>" + (o.description ? "<small>" + esc(o.description) + "</small>" : "") + (o.preview ? '<pre class="ask-detail">' + esc(o.preview) + "</pre>" : "") + "</span></label>").join("") +
      (q.allowText ? '<textarea rows="2" data-ask-write="' + plain(q.id) + '" aria-label="' + tr("自己写回答") + '" placeholder="' + (q.options.length ? tr("或者自己写") : tr("写下你的回答")) + '"' + off + ">" + plain(mine.text ?? "") + "</textarea>" : "") + "</fieldset>";
  }
  function requestHtml(w, request, view, draft, esc) {
    const at = ' data-ask-request="' + esc(request.requestId) + '" data-ask-digest="' + esc(request.digest) + '"', locked = !!view.busy, off = locked ? " disabled" : "";
    const detail = request.detail ? '<pre class="ask-detail" tabindex="0">' + esc(request.detail) + "</pre>" : "";
    if (!request.answerable) return '<section class="ask-request">' + (request.title ? '<p class="ask-text">' + esc(request.title) + "</p>" : "") + detail + '<p class="muted small">' + (w.node ? tr("{0}，请在那台机器的应用里处理。", REASONS[request.reason] ?? tr("这里不能回答")) : tr("{0}，请在应用里处理。", REASONS[request.reason] ?? tr("这里不能回答"))) + "</p></section>";
    if (request.kind === "approval") return '<section class="ask-request"' + at + ">" + (request.title ? '<p class="ask-text ask-head">' + esc(request.title) + "</p>" : "") + detail + '<div class="ask-actions ask-decide"><button class="ghost" data-ask-decide="deny"' + off + ">" + tr("拒绝") + '</button><button class="primary" data-ask-decide="allow"' + off + ">" + tr("允许一次") + "</button></div></section>";
    return '<section class="ask-request"' + at + ">" + request.questions.map((q, i) => questionHtml(q, i, request.questions.length, draft?.[q.id], esc, draftKey(w, request), locked)).join("") + '<div class="ask-actions ask-decide"><button class="primary" data-ask-submit' + (locked || !collect(request, draft) ? " disabled" : "") + ">" + tr("提交回答") + "</button></div></section>";
  }
  // The opened part of a card. view: { loading, requests, error, note, action, busy }.
  function body(w, view = {}, drafts, esc) {
    const note = view.note ? '<p class="ask-note small" role="status">' + esc(view.note) + "</p>" : "";
    if (view.error) return '<p class="ask-note small" role="status">' + esc(errorText(view.error)) + '</p><div class="ask-actions"><button class="secondary" data-ask-reload>' + tr("重新读取") + "</button></div>";
    if (!view.requests) return '<p class="muted small">' + tr("正在读取…") + "</p>";
    if (!view.requests.length) return note || '<p class="muted small">' + tr("这个会话现在没有在等回答。") + "</p>";
    return note + view.requests.map((request) => requestHtml(w, request, view, drafts.get(draftKey(w, request)), esc)).join("");
  }

  return { visible, keyOf, signature, draftKey, collect, body, errorText };
});
