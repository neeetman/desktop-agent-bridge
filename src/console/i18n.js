// The console's languages. Chinese is the source language and the key of every catalog, so a text
// reads the same in the code and on a Chinese screen. locale-en.js holds the English one.
//   tr("还有 {0} 件", n)   a text of the page
//   I18n.text(value)       a finished text of a service (progress, errors, notifications)
// In a translation, {0|chat|chats} picks the word for the number in {0}.
(function (scope, make) {
  if (typeof module === "object" && module.exports) module.exports = make({ en: require("./locale-en.js") });
  else { scope.I18n = make({ en: scope.LOCALE_EN ?? {} }); scope.tr = scope.I18n.tr; scope.I18n.start(scope); }
})(typeof globalThis === "object" ? globalThis : this, (catalogs) => {
  const LANGUAGES = ["zh", ...Object.keys(catalogs)];
  const HAN = /[\u3400-\u9fff]/;
  let language = "zh", templates = null;
  const fill = (template, args) => template.replace(/\{(\d+)(?:\|([^|}]*)\|([^}]*))?\}/g, (match, n, one, many) =>
    (one !== undefined ? (Number(args[n]) === 1 ? one : many) : n < args.length ? String(args[n]) : match));
  // An empty part leaves no double or trailing space behind.
  const translated = (key, args) => (args.length ? fill(catalogs[language][key], args).replace(/ {2,}/g, " ").replace(/(\S) +$/, "$1") : catalogs[language][key]);
  const has = (key) => language !== "zh" && Object.hasOwn(catalogs[language], key);
  const tr = (key, ...args) => (has(key) ? translated(key, args) : args.length ? fill(key, args) : key);

  // Texts the services built, matched against the same keys; what is not known stays as it is.
  const patterns = () => templates ??= Object.keys(catalogs[language]).filter((key) => /\{\d+\}/.test(key) && (key.match(/[\u3400-\u9fff]/g)?.length ?? 0) >= 2)
    .sort((a, b) => b.replace(/\{\d+\}/g, "").length - a.replace(/\{\d+\}/g, "").length)
    .map((key) => { const order = []; return { key, order, pattern: new RegExp("^" + key.split(/(\{\d+\})/).map((part) => { const slot = /^\{(\d+)\}$/.exec(part); if (slot) { order.push(Number(slot[1])); return "([\\s\\S]*?)"; } return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }).join("") + "$") }; });
  function known(value) {
    if (!HAN.test(value)) return value;
    const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(value);
    if (has(body)) return before + catalogs[language][body] + after;
    if (body.includes("\n")) return before + body.split("\n").map(text).join("\n") + after;
    for (const { key, order, pattern } of patterns()) {
      const match = pattern.exec(body);
      // A counted slot holds a number: "2 个会话和1 个项目" is a list, not one long count.
      if (!match || order.some((slot, i) => catalogs[language][key].includes("{" + slot + "|") && !/^\d+$/.test(match[i + 1]))) continue;
      const args = [];
      order.forEach((slot, i) => { args[slot] = text(match[i + 1]); });
      return before + translated(key, args) + after;
    }
    const sentences = body.split(/(?<=[。！？])/);
    if (sentences.length > 1) return before + sentences.map((part) => text(part).trim()).join(" ") + after;
    for (const joint of ["；", "、", "和"]) {
      if (!body.includes(joint)) continue;
      const parts = body.split(joint).map(known);
      if (parts.every((part) => part !== null)) return before + parts.join(tr(joint)) + after;
    }
    return null;
  }
  const text = (value) => (language === "zh" || typeof value !== "string" ? value : known(value) ?? value);
  // The fields of a service's answer that hold such texts. Titles, names and message text are the owner's.
  const FIELDS = new Set(["label", "error", "lastError", "lines", "reason", "message", "hint", "cleanupHint", "status", "summary", "repair"]);
  const deep = (value, own = true) => language === "zh" ? value : typeof value === "string" ? (own ? text(value) : value)
    : Array.isArray(value) ? value.map((item) => deep(item, own)) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item, FIELDS.has(key))])) : value;

  const pick = (choice, system) => (LANGUAGES.includes(choice) ? choice : /^zh\b/i.test(system ?? "zh") ? "zh" : "en");
  function set(value) { if (!LANGUAGES.includes(value)) throw Error("Invalid language"); language = value; templates = null; }
  // On a page: the saved choice or the language of the system, then the static markup.
  function start(scope) {
    let choice = null;
    try { choice = scope.localStorage?.getItem("language") ?? null; } catch {}
    set(pick(choice, scope.navigator?.language));
    api.choice = LANGUAGES.includes(choice) ? choice : "system";
    if (language === "zh" || typeof scope.document?.createTreeWalker !== "function") return;
    document.documentElement.lang = language;
    document.title = text(document.title);
    const walker = document.createTreeWalker(document.body, 4);
    while (walker.nextNode()) {
      const node = walker.currentNode, key = node.data.trim();
      if (has(key)) node.data = node.data.replace(key, () => tr(key));
    }
    for (const name of ["title", "aria-label", "placeholder"])
      for (const element of document.querySelectorAll("[" + name + "]")) element.setAttribute(name, tr(element.getAttribute(name)));
  }
  const api = { LANGUAGES, tr, text, deep, set, pick, start, choice: "system", get language() { return language; }, get locale() { return language === "zh" ? "zh-CN" : "en-US"; } };
  return api;
});
