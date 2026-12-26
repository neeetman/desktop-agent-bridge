// Injected into Gemini Desktop's Electron browser process by native/v8host.
// The V8 host expects the script's completion value to be a JSON string.
(() => {
  const KEY = "__DAB_GEMINI_V8_BRIDGE__";
  try {
    const existing = globalThis[KEY];
    if (existing?.server?.listening) {
      return JSON.stringify({
        installed: true,
        existing: true,
        pid: process.pid,
        port: existing.port,
      });
    }

    const get = process.getBuiltinModule.bind(process);
    const fs = get("fs");
    const path = get("path");
    const http = get("http");
    const crypto = get("crypto");
    const os = get("os");
    const URL = get("url").URL;
    const electron = get("module").createRequire(process.execPath)("electron");
    const { app, webContents } = electron;

    const stateDir = path.join(
      process.env.LOCALAPPDATA || os.tmpdir(),
      "DAB-Gemini-V8",
    );
    fs.mkdirSync(stateDir, { recursive: true });
    const pid = process.pid;
    const connectionPath = path.join(stateDir, `connection-${pid}.json`);
    const token = crypto.randomBytes(32).toString("hex");
    let port = 0;
    let server = null;

    const safeUrl = (raw) => {
      try {
        const u = new URL(raw);
        return u.protocol === "https:" || u.protocol === "http:"
          ? `${u.origin}${u.pathname}`
          : `${u.protocol}${u.pathname}`;
      } catch {
        return "";
      }
    };
    const isGeminiPage = (raw) => {
      try {
        const u = new URL(raw);
        return u.protocol === "https:" && u.hostname === "gemini.google.com";
      } catch {
        return false;
      }
    };
    const isAppPage = (raw) => {
      try {
        return isGeminiPage(raw) && /^\/app(?:\/|$)/.test(new URL(raw).pathname);
      } catch {
        return false;
      }
    };
    const liveContents = () =>
      webContents.getAllWebContents().filter((item) => !item.isDestroyed());
    const describe = (item) => {
      const raw = item.getURL();
      return {
        id: item.id,
        type: item.getType(),
        url: safeUrl(raw),
        eligible: isGeminiPage(raw),
      };
    };
    const pickPage = (requestedId) => {
      const all = liveContents();
      if (requestedId !== undefined && requestedId !== null) {
        const item = all.find((candidate) => candidate.id === Number(requestedId));
        if (!item) throw Object.assign(Error("webContents not found"), { code: "target_not_found" });
        if (!isGeminiPage(item.getURL())) {
          throw Object.assign(Error("only gemini.google.com pages may be evaluated"), {
            code: "target_not_gemini",
          });
        }
        return item;
      }
      const candidates = all.filter((item) => isGeminiPage(item.getURL()));
      candidates.sort((a, b) => {
        const score = (item) => {
          const raw = item.getURL();
          if (isAppPage(raw)) return 0;
          if (safeUrl(raw).endsWith("/mini")) return 3;
          return item.getType() === "window" ? 1 : 2;
        };
        return score(a) - score(b) || a.id - b.id;
      });
      if (!candidates.length) {
        throw Object.assign(Error("no Gemini web page is loaded"), { code: "target_not_found" });
      }
      return candidates[0];
    };
    const withDeadline = async (promise, ms) => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(Error("page evaluation timed out"), { code: "page_timeout" })),
          ms,
        );
      });
      try {
        return await Promise.race([promise, timeout]);
      } finally {
        clearTimeout(timer);
      }
    };
    const evaluate = async (body) => {
      const expression = body?.expression;
      if (typeof expression !== "string" || !expression.trim()) {
        throw Object.assign(Error("expression must be a non-empty string"), { code: "invalid_expression" });
      }
      if (expression.length > 8 * 1024 * 1024) {
        throw Object.assign(Error("expression is too large"), { code: "invalid_expression" });
      }
      const timeout = Math.max(1000, Math.min(Number(body?.timeoutMs) || 30000, 300000));
      const page = pickPage(body?.webContentsId ?? body?.wcId);
      const value = await withDeadline(
        Promise.resolve(page.executeJavaScript(expression, true)),
        timeout,
      );
      return { value: value === undefined ? null : value };
    };
    // WebContentsView can stop rendering when its owner is minimized. Keep
    // the host awake only for this job, with an independent crash deadline.
    let renderLease;
    const releaseRender = () => {
      if (!renderLease) return;
      const {page, original, timer, onNavigate} = renderLease;
      renderLease = undefined;
      clearTimeout(timer);
      page.removeListener("destroyed", releaseRender);
      page.removeListener("did-navigate", onNavigate);
      if (!page.isDestroyed() && original) page.setBackgroundThrottling(true);
    };
    const render = ({jobId, webContentsId, release}) => {
      const fail = code => { throw Object.assign(Error(code), {code}); };
      if (typeof jobId !== "string" || !/^[a-f0-9-]{36}$/.test(jobId) || !Number.isInteger(webContentsId))
        fail("invalid_job");
      if (renderLease && (renderLease.jobId !== jobId || renderLease.page.id !== webContentsId))
        fail("render_busy");
      if (release === true) {
        releaseRender();
        return {ok:true,active:false};
      }
      const page = pickPage(webContentsId);
      const supported = raw => isGeminiPage(raw) && /^\/(?:app(?:\/|$)|image$|music$)/.test(new URL(raw).pathname);
      if (!supported(page.getURL()) || !page.getBackgroundThrottling || !page.setBackgroundThrottling)
        fail("render_unavailable");
      if (!renderLease) {
        const onNavigate = (_event,url) => { if (!supported(url)) releaseRender(); };
        renderLease = {jobId,page,original:page.getBackgroundThrottling(),onNavigate};
        page.once("destroyed",releaseRender);
        page.on("did-navigate",onNavigate);
      }
      clearTimeout(renderLease.timer);
      renderLease.timer = setTimeout(releaseRender, 240000);
      if (page.getBackgroundThrottling()) page.setBackgroundThrottling(false);
      if (page.getBackgroundThrottling()) fail("render_unavailable");
      return {ok:true,active:true};
    };
    let abortDownload;
    const download = async ({webContentsId, input, file}) => {
      const page = pickPage(webContentsId);
      const extensions = {original:/\.(png|jpe?g|webp)$/i, mp3:/\.mp3$/i, mp4:/\.mp4$/i};
      if (abortDownload || !isAppPage(page.getURL()) || !Object.hasOwn(extensions,input.format) ||
          !path.isAbsolute(file) || !/^[a-f0-9-]{36}\.part$/.test(path.basename(file)) || fs.existsSync(file))
        throw Object.assign(Error("download_failed"),{code:"download_failed"});
      return new Promise((resolve,reject) => {
        const session = page.session;
        let active, timer, settled = false;
        const finish = ok => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          session.removeListener("will-download", capture);
          active?.removeListener("done", done);
          active?.removeListener("updated", progress);
          abortDownload = undefined;
          if (ok) resolve({ok:true});
          else {
            try { active?.cancel(); } catch {}
            reject(Object.assign(Error("download_failed"),{code:"download_failed"}));
          }
        };
        const progress = () => {
          if (active.getReceivedBytes() > 512 * 1024 * 1024) finish(false);
        };
        const done = (_event,state) => {
          try {
            const bytes = active.getReceivedBytes();
            finish(state === "completed" && bytes > 0 && bytes <= 512 * 1024 * 1024 &&
              (!active.getTotalBytes() || active.getTotalBytes() === bytes) && fs.statSync(file).size === bytes);
          } catch { finish(false); }
        };
        const capture = (_event,item,source) => {
          if (source !== page || active || settled) return;
          try {
            if (!isAppPage(page.getURL()) || new URL(page.getURL()).pathname !== "/app/" + input.remote ||
                !extensions[input.format].test(item.getFilename())) return;
            active = item;
            item.setSavePath(file);
            item.once("done",done);
            item.on("updated",progress);
            clearTimeout(timer);
            timer = setTimeout(() => finish(false),180000);
          } catch { finish(false); }
        };
        abortDownload = () => finish(false);
        timer = setTimeout(abortDownload,15000);
        session.on("will-download",capture);
        Promise.resolve().then(() => page.executeJavaScript(
          "globalThis.__DAB_GEMINI_MEDIA_V1__.download(" + JSON.stringify(input) + ")",true
        )).then(ok => { if (!ok) finish(false); }, () => finish(false));
      });
    };
    const readJson = (req) =>
      new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", (chunk) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            reject(Object.assign(Error("request body is too large"), { code: "request_too_large" }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          try {
            resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
          } catch {
            reject(Object.assign(Error("invalid JSON body"), { code: "invalid_json" }));
          }
        });
        req.on("error", reject);
      });
    const respond = (res, status, value) => {
      if (res.headersSent || res.writableEnded) return;
      const payload = Buffer.from(JSON.stringify(value));
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": payload.length,
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(payload);
    };
    const sendError = (res, error) => {
      if (res.headersSent || res.writableEnded) {
        try {
          res.destroy();
        } catch {
          // The response was already closed by the failed write.
        }
        return;
      }
      const code = typeof error?.code === "string" ? error.code : "bridge_error";
      const status =
        code === "target_not_found" ? 404 :
        code === "target_not_gemini" || code === "invalid_expression" || code === "invalid_json" ? 400 :
        code === "page_timeout" ? 504 :
        code === "request_too_large" ? 413 : 500;
      respond(res, status, { ok: false, code, error: String(error?.message || error) });
    };
    const authorized = (req) => {
      const value = String(req.headers.authorization || "");
      const expected = `Bearer ${token}`;
      const a = Buffer.from(value);
      const b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    };
    const removeConnection = () => {
      try {
        if (fs.existsSync(connectionPath)) fs.unlinkSync(connectionPath);
      } catch {
        // The next controller will reject a dead endpoint and replace the file.
      }
    };
    const bridge = {
      pid,
      stateDir,
      connectionPath,
      token,
      server: null,
      get port() {
        return port;
      },
    };

    server = http.createServer((req, res) => {
      (async () => {
        if (req.headers.origin) {
          respond(res, 403, { ok: false, code: "browser_origin_forbidden" });
          return;
        }
        const host = String(req.headers.host || "").toLowerCase();
        if (host !== `127.0.0.1:${port}`) {
          respond(res, 403, { ok: false, code: "invalid_host" });
          return;
        }
        if (!authorized(req)) {
          respond(res, 401, { ok: false, code: "unauthorized" });
          return;
        }
        const route = String(req.url || "").split("?")[0];
        if (req.method === "GET" && route === "/health") {
          respond(res, 200, {
            ok: true,
            pid,
            appVersion: app.getVersion(),
            appPath: app.getAppPath(),
            electron: process.versions.electron,
            node: process.versions.node,
            v8: process.versions.v8,
            chrome: process.versions.chrome,
            bridgeVersion: 4,
            renderActive: Boolean(renderLease),
            startedAt: bridge.startedAt,
            contents: liveContents().map(describe),
          });
          return;
        }
        if (req.method === "GET" && route === "/v1/contents") {
          respond(res, 200, { ok: true, contents: liveContents().map(describe) });
          return;
        }
        if (req.method === "POST" && route === "/v1/eval") {
          const body = await readJson(req);
          respond(res, 200, { ok: true, ...(await evaluate(body)) });
          return;
        }
        if (req.method === "POST" && route === "/v1/render") {
          respond(res,200,render(await readJson(req)));
          return;
        }
        if (req.method === "POST" && route === "/v1/download") {
          respond(res,200,await download(await readJson(req)));
          return;
        }
        if (req.method === "POST" && route === "/v1/shutdown") {
          abortDownload?.();
          releaseRender();
          respond(res, 200, { ok: true, pid });
          setImmediate(() => {
            for (const page of liveContents().filter(item => isAppPage(item.getURL()))) {
              try { Promise.resolve(page.executeJavaScript("globalThis.__DAB_GEMINI_MEDIA_V1__?.dispose?.(); delete globalThis.__DAB_GEMINI_MEDIA_V1__")).catch(() => {}); } catch {}
            }
            removeConnection();
            if (globalThis[KEY] === bridge) delete globalThis[KEY];
            try {
              server.close();
            } catch {
              // Process exit closes the listener in all other cases.
            }
            try {
              server.closeAllConnections?.();
            } catch {
              // Older Node versions do not expose closeAllConnections.
            }
          });
          return;
        }
        respond(res, 404, { ok: false, code: "not_found" });
      })().catch((error) => sendError(res, error));
    });
    server.on("error", () => {
      releaseRender();
      removeConnection();
      if (globalThis[KEY] === bridge) delete globalThis[KEY];
    });
    bridge.server = server;
    bridge.startedAt = new Date().toISOString();
    globalThis[KEY] = bridge;
    server.listen(0, "127.0.0.1", () => {
      port = server.address().port;
      const connection = {
        pid,
        port,
        token,
        appVersion: app.getVersion(),
        createdAt: bridge.startedAt,
      };
      const pending = `${connectionPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(pending, JSON.stringify(connection), { mode: 0o600 });
      fs.renameSync(pending, connectionPath);
    });
    process.once("exit", removeConnection);

    return JSON.stringify({
      installed: true,
      existing: false,
      pid,
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      v8: process.versions.v8,
    });
  } catch (error) {
    return JSON.stringify({
      installed: false,
      error: String(error?.message || error),
    });
  }
})()
