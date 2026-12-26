// Experimental renderer-side facade, evaluated in Gemini's main world by
// scripts/dev/gemini-v8.mjs. It drives the signed-in web UI; it is not a
// substitute for a vendor-supported generation API.
(() => {
  try {
    const KEY = "__DAB_GEMINI_MEDIA_V1__";
    if (globalThis[KEY]?.revision === 8) {
      return JSON.stringify({ ok: true, installed: true, existing: true, version: 1 });
    }

    // Chromium can throttle background timers to one minute. DOM updates
    // should wake a waiter immediately, even when Gemini is occluded.
    const nextChange = () => new Promise(resolve => {
      if (typeof MutationObserver !== "function") return setTimeout(resolve,150);
      const observer = new MutationObserver(finish);
      const timer = setTimeout(finish,250);
      function finish() {
        observer.disconnect();
        clearTimeout(timer);
        resolve();
      }
      observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
    });
    const all = (selector) => Array.from(document.querySelectorAll(selector));
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const accessibleText = (element) =>
      `${element.getAttribute("aria-label") || ""} ${element.textContent || ""}`.trim();
    const button = (name) =>
      all("button,[role=button],a,[role=link]").find(
        (element) => visible(element) && accessibleText(element).includes(name),
      );
    const menuItem = (name) =>
      all("[role=menuitemcheckbox],[role=menuitemradio],[role=menuitem]").find(
        (element) => visible(element) && element.textContent.trim() === name,
      );
    const requireControl = (element, code) => {
      if (!element) throw Object.assign(Error(code), { code });
      return element;
    };
    const waitFor = async (probe, label, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = probe();
        if (value) return value;
        await nextChange();
      }
      throw Object.assign(Error(`timed out waiting for ${label}`), { code: "ui_timeout" });
    };
    const composer = () => document.querySelector('[role=textbox][contenteditable=true]');
    const isBusy = () => {
      const stop = button("停止回答") || button("Stop responding");
      return Boolean(stop);
    };
    const selectedTools = () =>
      all("button,[role=button]")
        .filter(visible)
        .map((element) => element.getAttribute("aria-label") || "")
        .filter((label) => label.startsWith("取消选择“") && label.endsWith("”"))
        .map((label) => label.slice(5, -1));

    const status = () => {
      const box = composer();
      const images = Array.from(document.images)
        .filter((image) => image.naturalWidth > 50 && /AI 生成|Generated/i.test(image.alt || ""))
        .map((image) => ({
          width: image.naturalWidth,
          height: image.naturalHeight,
          alt: (image.alt || "").slice(0, 80),
          sourceKind: (image.currentSrc || image.src || "").split(":")[0],
        }));
      const media = all("audio,video")
        .filter((element) => visible(element) || (element.currentSrc || element.src))
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          duration: Number.isFinite(element.duration) ? Math.round(element.duration) : null,
          readyState: element.readyState,
          host: (() => {
            try {
              return new URL(element.currentSrc || element.src).host;
            } catch {
              return "";
            }
          })(),
        }));
      return {
        ok: true,
        path: location.pathname,
        title: document.title,
        busy: isBusy(),
        hasComposer: Boolean(box),
        draftLength: box ? (box.innerText || "").trim().length : 0,
        selectedTools: selectedTools(),
        generatedImages: images,
        media,
        downloadControls: all("button,[role=button]")
          .filter(visible)
          .map((element) => element.getAttribute("aria-label") || "")
          .filter((label) => /下载|Download/i.test(label)),
      };
    };

    const startNewChat = async () => {
      const target = requireControl(button("发起新对话"), "new_chat_missing");
      target.click();
      await waitFor(() => location.pathname === "/app" && composer() && !queries().length && !replies().length, "new chat");

    };

    const selectTool = async (kind) => {
      const label = kind === "image" ? "制作图片" : "制作音乐";
      const selected = kind === "image" ? "图片" : "音乐";
      if (selectedTools().includes(selected)) return;
      requireControl(button("上传和工具"), "tools_missing").click();
      await waitFor(() => menuItem("更多工具") || menuItem(label), "tools menu");
      if (!menuItem(label)) {
        requireControl(menuItem("更多工具"), "more_tools_missing").click();
        await waitFor(() => menuItem(label), "more tools menu");
      }
      requireControl(menuItem(label), "media_tool_missing").click();
      await waitFor(
        () => selectedTools().includes(selected),
        `selected ${selected} tool`,
      );
    };

    const chooseOption = async (controlName, optionName, expectedAria) => {
      const control = all("button,[role=button]").find(
        (element) => visible(element) && element.textContent.trim() === controlName,
      );
      requireControl(control, `${controlName}_control_missing`).click();
      const option = await waitFor(() => menuItem(optionName), `${optionName} option`);
      option.click();
      await waitFor(() => button(expectedAria), `${expectedAria} state`);
    };

    const setPrompt = async (prompt) => {
      const box = requireControl(composer(), "composer_missing");
      if ((box.innerText || "").trim()) {
        throw Object.assign(Error("composer_not_empty"), { code: "composer_not_empty" });
      }
      if (occupied()) fail("busy_or_draft");
      box.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(box);
      selection.removeAllRanges();
      selection.addRange(range);
      const inserted = document.execCommand("insertText", false, prompt);
      if (!inserted) throw Object.assign(Error("prompt_insert_failed"), { code: "prompt_insert_failed" });
      await waitFor(() => (box.innerText || "").trim() === prompt, "prompt text");
      await waitFor(
        () => {
          const send = all("button,[role=button]").find(
            (element) => visible(element) && (element.getAttribute("aria-label") || "") === "发送",
          );
          return send && !send.disabled && send.getAttribute("aria-disabled") !== "true" ? send : null;
        },
        "enabled send button",
      );
    };

    const fail = code => { throw Object.assign(Error(code), { code }); };
    // This Desktop build suspends rendering on blur. A visible window can
    // be idle. Track only the time of real interaction, never input values.
    globalThis[KEY]?.dispose?.();
    let lastInput = Date.now();
    const activity = event => { if (event.isTrusted) lastInput = Date.now(); };
    const events = ["pointerdown","keydown","wheel","paste","drop","touchstart"];
    for (const type of events) document.addEventListener?.(type,activity,true);
    const dispose = () => {
      for (const type of events) document.removeEventListener?.(type,activity,true);
    };
    const occupied = () => document.visibilityState === "hidden" ||
      (document.hasFocus?.() && Date.now() - lastInput < 5000);
    const checkIdle = () => {
      if (button("登录") || button("重新登录")) fail("quota_or_auth");
      if (!composer() || !button("发起新对话")) fail("ui_changed");
      if (isBusy() || composer().innerText.trim() || occupied()) fail("busy_or_draft");
    };
    const queries = () => all("user-query");
    const replies = () => all("model-response");
    const queryText = node => (node?.querySelector(".query-text .query-text-line") || node?.querySelector(".query-text") || node)?.innerText?.trim();
    const remoteId = () => /^\/app\/([a-zA-Z0-9_-]{8,128})$/.exec(location.pathname)?.[1];
    const checkContext = ({remote, turn, kind}) => {
      const newPage = location.pathname === "/app" ||
        (["image","music"].includes(kind) && location.pathname === "/" + kind);
      if ((remote ? remoteId() !== remote : !newPage) ||
          queries().length !== turn - 1 || replies().length !== turn - 1) fail("conversation_mismatch");
    };
    const prepare = async ({kind, prompt, remote, turn = 1}) => {
      if (!["image","music","text"].includes(kind)) fail("invalid_kind");
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 8000 || /[\r\n]/.test(prompt)) fail("invalid_prompt");
      checkIdle();
      if (!remote && (location.pathname !== "/app" || queries().length)) await startNewChat();
      checkIdle();
      checkContext({remote,turn,kind});
      if (kind !== "text") await selectTool(kind);
      else if (selectedTools().length) fail("ui_changed");
      if (kind === "music" && !remote) {
        await chooseOption("时长", "短版", "时长，短版");
        await chooseOption("人声", "纯音乐", "人声，纯音乐");
      }
      checkIdle();
      checkContext({remote,turn,kind});
      await setPrompt(prompt.trim());
      return true;
    };
    const dispatch = async ({prompt, remote, kind, turn = 1}) => {
      checkContext({remote,turn,kind});
      if (isBusy() || composer()?.innerText.trim() !== prompt.trim() || occupied()) fail("busy_or_draft");
      const send = all("button,[role=button]").find(el => visible(el) && el.getAttribute("aria-label") === "发送");
      if (!send || send.disabled || send.getAttribute("aria-disabled") === "true") fail("ui_changed");
      send.click();
      return waitFor(() => {
        const id = remoteId();
        if (id && (!remote || remote === id) && queries().length === turn &&
            queryText(queries().at(-1)) === prompt.trim()) return id;
      }, "turn acknowledgement", 45000);
    };
    const submit = async input => {
      await prepare(input);
      await dispatch(input);
      return {ok:true, submitted:true, kind:input.kind, promptLength:input.prompt.trim().length, status:status()};
    };

    function control(scope, labels) {
      const matches = Array.from(scope.querySelectorAll("button,[role=button],[role=menuitem],a"))
        .filter(el => visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true" &&
          labels.includes((el.getAttribute("aria-label") || el.textContent || "").trim()));
      return matches.length === 1 ? matches[0] : null;
    }
    const inspectTurn = ({remote, turn, prompt, kind, format}, click = false) => {
      if (!remote || remoteId() !== remote || queries().length !== turn ||
          queryText(queries()[turn-1]) !== prompt) fail("conversation_mismatch");
      const response = replies()[turn-1];
      if (button("登录") || all("[role=alert]").some(el => visible(el) && /达到.*上限|额度已用完/.test(el.innerText))) fail("quota_or_auth");
      if (isBusy() || !response || replies().length !== turn) return null;
      if (!(queries()[turn-1].compareDocumentPosition(response) & 4)) fail("conversation_mismatch");
      const answer = response.querySelector("message-content,.markdown")?.innerText?.trim() || "";
      if (kind === "text") {
        if (!answer || !control(response,["复制","复制回答","复制回复"])) return null;
      } else {
        const direct = control(response, kind === "image"
          ? ["下载原图","下载完整尺寸的图片","下载原始大小的图片"] : ["下载音乐作品"]);
        const trigger = direct || (kind === "image" &&
          control(response,["更多选项"])?.closest("generated-image-overflow-menu")?.querySelector("button"));
        if (!trigger) return null;
        if (click) {
          checkIdle();
          if (all("[role=menu]").some(visible)) fail("busy_or_draft");
          trigger.click();
          return kind === "music" || !direct ? "menu" : "direct";
        }
      }
      return {remote,turn,answer};
    };
    const download = async input => {
      const mode = inspectTurn(input,true);
      if (!mode) fail("ui_changed");
      if (mode === "menu") {
        const option = await waitFor(() => {
          const menus = all("[role=menu]").filter(visible);
          const ext = input.format.toUpperCase();
          const labels = input.kind === "image" ? ["下载"] :
            [ext,"下载 "+ext,"下载为 "+ext,ext === "MP3" ? "纯音频MP3 音轨" : "视频音频和封面图片"];
          return menus.length === 1 && control(menus[0],labels);
        }, "download format");
        checkIdle();
        if (!inspectTurn(input)) fail("conversation_mismatch");
        option.click();
      }
      return true;
    };

    Object.defineProperty(globalThis, KEY, {
      value: Object.freeze({ version: 1, revision: 8, status, submit, prepare, dispatch, inspectTurn, download, checkIdle, dispose }),
      configurable: true,
    });
    return JSON.stringify({ ok: true, installed: true, existing: false, version: 1 });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      installed: false,
      error: String(error?.message || error),
      code: error?.code || "page_helper_failed",
    });
  }
})()
