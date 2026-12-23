// The card of a chat that waits for its owner: what it asks, the offered answers, and the
// passkey that confirms an approval (docs/multi-node-relay.md §11.7). No state of its own.
(function (scope, make) {
  if (typeof module === "object" && module.exports) module.exports = make();
  else scope.AnswerCard = make();
})(typeof globalThis === "object" ? globalThis : this, () => {
  const keyOf = (w) => [w.node?.id ?? "", w.app, w.threadId].join("|");
  // Two rows with the same signature show the same request.
  const signature = (w) => JSON.stringify([w.awaiting.kind, w.awaiting.question, w.awaiting.options, w.awaiting.tool, w.awaiting.detail, w.awaiting.prompt]);
  // Text an agent wrote, with characters that change how it reads spelled out. For display only:
  // answers carry the labels unchanged.
  const HIDDEN = /(?![\n\t\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
  const visible = (value) => String(value).replaceAll("\r\n", "\n").replace(HIDDEN, (char) => "\\u{" + char.codePointAt(0).toString(16) + "}");
  const REASONS = { sent_unconfirmed: "回答已交出，但没有等到确认，不会重发", unknown_shape: "这类请求的格式还没有验证过", app_dialog: "这是应用自己的确认窗口", too_long: "内容太长，这里显示不全", incomplete: "应用没有给出完整内容" };
  const ERRORS = {
    WAITING_GONE: "这个请求已经不在了：可能已在别处回答，或会话已继续。",
    WAITING_CHANGED: "请求的内容变了，已重新读取，请再看一遍。",
    ANSWER_UNKNOWN: "回答已交出，但没有等到确认。请先打开会话看一眼，不要直接重发。",
    ANSWER_UNSUPPORTED: "这个请求只能在应用里回答。", CAPABILITY_UNSUPPORTED: "这个应用当前的适配包还不能作答。重启应用载入新版后再试。",
    NODE_TOO_OLD: "那台机器离线，或上面的桥接还不支持代答，需要先更新。", NODE_NO_ANSWER: "那台机器没有及时回应。",
    THREAD_NOT_EXPOSED: "那台机器没有共享这个会话（可能受保护），请到那边回答。",
    PROOF_EXPIRED: "确认已过期，请重新确认。", PROOF_USED: "这次确认已经用过，请重新确认。",
  };
  const errorText = (error) => ERRORS[error?.code] ?? "没有完成：" + (error?.message ?? "未知错误");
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
      '<span class="ask-text">' + esc(q.question) + "</span>" + (q.multiSelect ? '<span class="muted small">可多选</span>' : "") + "</legend>" +
      (q.detail ? '<p class="muted small ask-text">' + esc(q.detail) + "</p>" : "") +
      q.options.map((o, i) => '<label class="ask-option"><input type="' + (q.multiSelect ? "checkbox" : "radio") + '" name="' + plain(name + ":" + q.id) + '" data-ask-pick="' + plain(q.id) + '" data-ask-option="' + i + '"' + (picked.has(o.label) ? " checked" : "") + off + ">" +
        "<span><b>" + esc(o.label) + "</b>" + (o.description ? "<small>" + esc(o.description) + "</small>" : "") + (o.preview ? '<pre class="ask-detail">' + esc(o.preview) + "</pre>" : "") + "</span></label>").join("") +
      (q.allowText ? '<textarea rows="2" data-ask-write="' + plain(q.id) + '" aria-label="自己写回答" placeholder="' + (q.options.length ? "或者自己写" : "写下你的回答") + '"' + off + ">" + plain(mine.text ?? "") + "</textarea>" : "") + "</fieldset>";
  }
  function requestHtml(w, request, view, draft, esc) {
    const at = ' data-ask-request="' + esc(request.requestId) + '" data-ask-digest="' + esc(request.digest) + '"', locked = !!view.busy, off = locked ? " disabled" : "";
    const passkey = request.proof || !!w.node;
    const detail = request.detail ? '<pre class="ask-detail" tabindex="0">' + esc(request.detail) + "</pre>" : "";
    if (!request.answerable) return '<section class="ask-request">' + (request.title ? '<p class="ask-text">' + esc(request.title) + "</p>" : "") + detail +
      '<p class="muted small">' + (REASONS[request.reason] ?? "这里不能回答") + "，请在" + (w.node ? "那台机器的" : "") + "应用里处理。</p></section>";
    if (request.kind === "approval") return '<section class="ask-request"' + at + ">" + (request.title ? '<p class="ask-text"><b>' + esc(request.title) + "</b></p>" : "") + detail +
      '<div class="ask-actions"><button class="primary" data-ask-decide="allow"' + off + '>允许一次</button><button class="secondary" data-ask-decide="deny"' + off + '>拒绝</button><span class="muted small">用 Windows Hello 确认</span></div></section>';
    return '<section class="ask-request"' + at + ">" + request.questions.map((q, i) => questionHtml(q, i, request.questions.length, draft?.[q.id], esc, draftKey(w, request), locked)).join("") +
      '<div class="ask-actions"><button class="primary" data-ask-submit' + (locked || !collect(request, draft) ? " disabled" : "") + ">提交回答</button>" + (passkey ? '<span class="muted small">用 Windows Hello 确认</span>' : "") + "</div></section>";
  }
  // The opened part of a card. view: { loading, requests, error, note, action, busy }.
  function body(w, view = {}, drafts, esc) {
    const note = view.note ? '<p class="ask-note small" role="status">' + esc(view.note) + "</p>" : "";
    const action = view.action === "enroll" ? '<div class="ask-actions"><button class="primary" data-passkey-enroll>登记这台电脑的 Windows Hello</button></div>'
      : view.action === "offer" ? '<div class="ask-actions"><button class="primary" data-passkey-offer="' + esc(w.node?.id ?? "") + '">请求那台机器信任</button></div>' : "";
    if (view.error) return '<p class="ask-note small" role="status">' + esc(errorText(view.error)) + '</p><div class="ask-actions"><button class="secondary" data-ask-reload>重新读取</button></div>';
    if (!view.requests) return '<p class="muted small">正在读取…</p>';
    if (!view.requests.length) return note || '<p class="muted small">这个会话现在没有在等回答。</p>';
    return note + action + view.requests.map((request) => requestHtml(w, request, view, drafts.get(draftKey(w, request)), esc)).join("");
  }

  // ---- passkey ----
  const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const bytes = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  // The same text as answer-gate.cjs writes for the same value; a test keeps the two together.
  function canonical(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    return "{" + Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  const supported = () => typeof PublicKeyCredential === "function" && globalThis.isSecureContext === true && /^https?:$/.test(location.protocol);
  const LIFETIME_MS = 110 * 1000;
  async function sign(statement, credentialIds) {
    const issuedAt = Date.now(), part = { nonce: b64u(crypto.getRandomValues(new Uint8Array(24))), issuedAt, expiresAt: issuedAt + LIFETIME_MS };
    const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical({ ...statement, ...part })));
    const made = await navigator.credentials.get({ publicKey: { challenge, rpId: location.hostname, userVerification: "required", timeout: 60000,
      allowCredentials: credentialIds.map((id) => ({ type: "public-key", id: bytes(id), transports: ["internal"] })) } });
    const r = made.response;
    return { ...part, assertion: { credentialId: b64u(made.rawId), authenticatorData: b64u(r.authenticatorData), clientDataJSON: b64u(r.clientDataJSON), signature: b64u(r.signature) } };
  }
  async function register(machine, known) {
    const made = await navigator.credentials.create({ publicKey: { rp: { id: location.hostname, name: "Desktop Agent Bridge" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: machine, displayName: machine }, challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], timeout: 60000,
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
      excludeCredentials: known.map((id) => ({ type: "public-key", id: bytes(id) })) } });
    const key = made.response.getPublicKey?.();
    if (!key) throw Error("Windows Hello 没有给出可用的公钥");
    return { id: b64u(crypto.getRandomValues(new Uint8Array(12))), name: machine, rpId: location.hostname, origins: [location.origin], credentialId: b64u(made.rawId), publicKey: b64u(key), alg: made.response.getPublicKeyAlgorithm() };
  }
  const answerStatement = (w, request, answer) => ({ purpose: "dab.answer/1", app: w.app, threadId: w.threadId, requestId: request.requestId, digest: request.digest, answer });
  const approverStatement = (approver) => ({ purpose: "dab.approver/1", approver });

  return { visible, keyOf, signature, draftKey, collect, body, errorText, canonical, answerStatement, approverStatement, passkey: { supported, sign, register } };
});
