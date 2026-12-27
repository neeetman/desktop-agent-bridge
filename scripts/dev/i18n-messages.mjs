// The console's texts, read from its source. Chinese is both the source language and the key:
// tr("还有 {0} 件", n) on the page, plain text in the static markup, and what the services say,
// which I18n.text() recognises when it is shown.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";
import { simple, ancestor } from "acorn-walk";

export const root = fileURLToPath(new URL("../..", import.meta.url));
export const LANGUAGES = ["en"];
export const PAGE = ["renderer.js", "workbench.js", "answer-card.js", "hive-view.js", "hive-model.js", "tray-view.js"].map((name) => "src/console/" + name);
const MARKUP = ["src/console/index.html", "src/console/tray.html"];
// Written in Chinese by code that also logs or stores them; translated when shown.
export const SERVICES = ["src/console/console-core.cjs", "src/console/relay-view.cjs", "src/console/tray.cjs", "src/console/main.cjs", "src/compat/update-watch.mjs", "src/compat/certify.mjs"];
export const CHINESE = /[\u3001-\u3011\u3400-\u9fff\uff01-\uff5e]/;
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
export const parse = (source, file) => acorn.parse(source, { ecmaVersion: "latest", sourceType: file.endsWith(".mjs") ? "module" : "script", allowReturnOutsideFunction: true });
const isText = (node) => node.type === "Literal" && typeof node.value === "string";
const hasMarkup = (node) => { let found = false; simple(node, { Literal(n) { if (typeof n.value === "string" && /[<>"]/.test(n.value)) found = true; } }); return found; };

// The operands of a concatenation, in order: {text} or {node}. A sum before the first text stays one operand.
export function operands(node) {
  if (isText(node)) return [{ text: node.value }];
  if (node.type === "TemplateLiteral") return node.quasis.flatMap((q, i) => [{ text: q.value.cooked }, ...(node.expressions[i] ? [{ node: node.expressions[i] }] : [])]);
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = operands(node.left), right = operands(node.right);
    const textual = (list) => list.some((item) => item.text !== undefined);
    return textual(left) ? [...left, ...(node.right.type === "BinaryExpression" && !textual(right) ? [{ node: node.right }] : right)]
      : textual(right) && node.right.type !== "BinaryExpression" ? [{ node: node.left }, ...right] : textual(right) ? [{ node: node.left }, ...right] : [{ node }];
  }
  return [{ node }];
}
// Splits a concatenation at markup and line breaks. Each piece is {raw} or {message, args, before, after}.
export function pieces(node) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    if (!run.some((item) => item.text !== undefined && CHINESE.test(item.text))) out.push(...run.map((item) => (item.node ? { node: item.node } : { raw: item.text })));
    else {
      let message = "";
      const args = [];
      for (const item of run) if (item.node) { message += "{" + args.length + "}"; args.push(item.node); } else message += item.text;
      const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(message);
      out.push({ message: body, args, before, after });
    }
    run = [];
  };
  for (const item of operands(node)) {
    if (item.node) { if (hasMarkup(item.node)) { flush(); out.push({ node: item.node }); } else run.push(item); continue; }
    for (const part of item.text.split(/([<>"\n]+)/)) {
      if (!part) continue;
      if (/^[<>"\n]/.test(part)) { flush(); out.push({ raw: part }); } else run.push({ text: part });
    }
  }
  flush();
  return out;
}
// Whole concatenations and single texts, outermost first.
export function texts(ast) {
  const found = [];
  const visit = (node, ancestors) => {
    const parent = ancestors.at(-2);
    if (parent?.type === "BinaryExpression" && parent.operator === "+") return;
    if (parent?.type === "Property" && parent.key === node && !parent.computed) return;
    found.push({ node, parent });
  };
  ancestor(ast, { Literal(node, _state, ancestors) { if (isText(node)) visit(node, ancestors); }, TemplateLiteral(node, _state, ancestors) { visit(node, ancestors); },
    BinaryExpression(node, _state, ancestors) { if (node.operator === "+") visit(node, ancestors); } });
  return found;
}
export function markupTexts(html) {
  const body = html.replace(/<!--[\s\S]*?-->|<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, "");
  return [...body.replace(/<[^>]*>/g, "\n").split("\n"), ...[...body.matchAll(/\s(?:title|aria-label|placeholder)="([^"]*)"/g)].map((match) => match[1])]
    .map((line) => line.trim()).filter((line) => CHINESE.test(line));
}
// { messages: every key, stray: page texts that are not in tr() }
export function collect() {
  const messages = new Set(), stray = [];
  for (const file of PAGE) {
    const ast = parse(read(file), file);
    simple(ast, { CallExpression(node) { if (node.callee.type === "Identifier" && node.callee.name === "tr" && isText(node.arguments[0])) messages.add(node.arguments[0].value); } });
    for (const { node, parent } of texts(ast)) if (!(parent?.type === "CallExpression" && parent.callee.name === "tr") && pieces(node).some((piece) => piece.message)) stray.push(file + ": " + pieces(node).find((piece) => piece.message).message);
  }
  for (const file of MARKUP) for (const text of markupTexts(read(file))) messages.add(text);
  for (const file of SERVICES) for (const { node } of texts(parse(read(file), file))) for (const piece of pieces(node)) if (piece.message && /[\u3400-\u9fff]/.test(piece.message)) messages.add(piece.message);
  for (const [file, literal, slot] of [["src/console-shell/src/main.rs", /"([^"\n]*)"/g, /\{\w*\}/g], ["scripts/install/app_setup.py", /'([^'\n]*)'/g, /\{\w+\}/g]])
    for (const [, value] of read(file).matchAll(literal)) if (CHINESE.test(value)) { let n = 0; messages.add(value.replace(slot, () => "{" + n++ + "}")); }
  return { messages: [...messages], stray };
}
