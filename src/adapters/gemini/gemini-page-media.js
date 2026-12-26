// Experimental renderer-side facade, evaluated in Gemini's main world by
// scripts/dev/gemini-v8.mjs. It drives the signed-in web UI; it is not a
// substitute for a vendor-supported generation API.
(() => {
  try {
    const KEY = "__DAB_GEMINI_MEDIA_V1__";
    if (globalThis[KEY]) {
      return JSON.stringify({ ok: true, installed: true, existing: true, version: 1 });
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
        await sleep(150);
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
      await waitFor(() => location.pathname === "/app" && composer(), "new chat");
      await sleep(350);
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

    const submit = async (input) => {
      const kind = input?.kind;
      const prompt = input?.prompt;
      if (kind !== "image" && kind !== "music") {
        throw Object.assign(Error("kind must be image or music"), { code: "invalid_kind" });
      }
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 8000 || /[\r\n]/.test(prompt)) {
        throw Object.assign(Error("prompt must be one non-empty line of at most 8000 characters"), {
          code: "invalid_prompt",
        });
      }
      const before = status();
      if (before.busy) throw Object.assign(Error("gemini_busy"), { code: "gemini_busy" });
      if (before.draftLength) throw Object.assign(Error("composer_not_empty"), { code: "composer_not_empty" });

      await startNewChat();
      await selectTool(kind);
      if (kind === "music") {
        await chooseOption("时长", "短版", "时长，短版");
        await chooseOption("人声", "纯音乐", "人声，纯音乐");
      }
      const text = prompt.trim();
      await setPrompt(text);
      const send = requireControl(button("发送"), "send_missing");
      send.click();
      await waitFor(
        () => /^\/app\/[0-9a-f]{8,}$/.test(location.pathname) || (isBusy() && !(composer()?.innerText || "").trim()),
        "submission acknowledgement",
        15000,
      );
      await sleep(350);
      return {
        ok: true,
        submitted: true,
        kind,
        promptLength: text.length,
        ...(kind === "music" ? { duration: "short", vocal: "instrumental" } : {}),
        status: status(),
      };
    };

    Object.defineProperty(globalThis, KEY, {
      value: Object.freeze({ version: 1, status, submit }),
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
