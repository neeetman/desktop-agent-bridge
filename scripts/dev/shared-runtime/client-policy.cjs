"use strict";
// Separate trust boundaries for packaged files and signed-out, public HTTPS sites.
const path = require("node:path");
const urls = Object.freeze({claude:"https://claude.ai/",gemini:"https://gemini.google.com/app"});
const domains = {
  gemini:["google.com","googleapis.com","gstatic.com","googleusercontent.com","googlevideo.com"],
  claude:["claude.ai","anthropic.com","claudeusercontent.com","claudeassets.com","cloudflare.com"],
};
function allowRequest(local, raw, id, mainFrame) {
  try {
    const u = new URL(raw);
    if (u.username || u.password || u.port) return false;
    if (local) return u.protocol==="lab-asset:" && u.host===id;
    if (!Object.hasOwn(urls,id)) return false;
    if (!mainFrame && ["blob:", "data:"].includes(u.protocol)) return true;
    if (u.protocol!=="https:") return false;
    if (mainFrame) return u.hostname===new URL(urls[id]).hostname;
    return domains[id].some(d=>u.hostname===d || u.hostname.endsWith("."+d));
  } catch {return false;}
}
const types = {".html":"text/html; charset=UTF-8",".js":"text/javascript",".mjs":"text/javascript",
  ".css":"text/css",".json":"application/json",".woff":"font/woff",".woff2":"font/woff2",".svg":"image/svg+xml",
  ".png":"image/png",".jpg":"image/jpeg",".webp":"image/webp",".ico":"image/x-icon"};
function asset(raw,id) {
  if (!allowRequest(true,raw,id,true)) return null;
  try {
    const file = decodeURIComponent(new URL(raw).pathname.slice(1));
    const ext = path.extname(file);
    if (!Object.hasOwn(types,ext) || !/^[A-Za-z0-9_./@-]+$/.test(file) ||
        file.split("/").some(x=>!x || x==="." || x===".." || x.endsWith(".") || x==="node_modules")) return null;
    return {file,ext,mime:types[ext]};
  } catch { return null; }
}
module.exports = {urls,allowRequest,asset};
