(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};
  const marker = "data-chatgpt-snapshot";
  const stateMarker = "data-chatgpt-snapshot-state";
  const messageMarker = "data-chatgpt-snapshot-message";
  const turnSelector = '[' + marker + '^="turn:"]';
  const standaloneLayout = `
    html[${marker}="active"], [${marker}="path"] {
      height: auto !important; min-height: 0 !important; max-height: none !important;
      overflow: visible !important; contain: none !important; content-visibility: visible !important;
    }
    [${marker}="path"] { position: static !important; transform: none !important; }
    main[${marker}="path"] { flex: auto !important; }
    @media print {
      [${marker}="path"] { display: block !important; }
      ${turnSelector} :is(figure, img, svg, canvas, iframe, tr) { break-inside: avoid; }
      ${turnSelector} pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    }
  `;

  function recordState(slots) {
    const states = new Map();
    const marked = [];
    const stateful = new Set(["img", "canvas", "input", "textarea", "option"]);

    function mark(node, attribute, value) {
      marked.push([node, attribute, node.getAttribute(attribute)]);
      node.setAttribute(attribute, value);
    }

    function visit(root) {
      for (const node of root.querySelectorAll("*")) {
        const shadow = node.shadowRoot || (node instanceof HTMLElement && chrome.dom?.openOrClosedShadowRoot?.(node));
        if (shadow) visit(shadow);
        if (node.localName === "iframe" && node.contentDocument) visit(node.contentDocument);
        if (!stateful.has(node.localName)) continue;
        const id = String(states.size);
        let state;
        if (node.localName === "canvas") {
          try {
            const src = node.toDataURL("image/png");
            if (src.startsWith("data:image/png;base64,")) state = { src };
          } catch {
            // The archive reader will label an unreadable canvas in place.
          }
        } else if (node.localName === "img") {
          state = { src: node.currentSrc };
        } else if (!["password", "file"].includes(node.type)) {
          state = { value: node.value, checked: node.checked, selected: node.selected };
        }
        if (!state) continue;
        mark(node, stateMarker, id);
        states.set(id, state);
      }
    }

    for (const { element, sources } of slots) {
      for (const { node, role } of sources) mark(node, messageMarker, role);
      visit(element);
    }
    return {
      states,
      restore() {
        for (const [node, attribute, original] of marked) {
          if (original === null) node.removeAttribute(attribute);
          else node.setAttribute(attribute, original);
        }
      },
    };
  }

  function withTimeout(promise, ms) {
    let timer;
    return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })])
      .finally(() => clearTimeout(timer));
  }

  function prepareImages(slots) {
    const images = slots.flatMap(({ element }) => [...element.querySelectorAll('img[loading="lazy"]')])
      .filter((image) => !image.complete);
    for (const image of images) image.loading = "eager";
    return {
      ready: images.length && withTimeout(Promise.allSettled(images.map((image) => image.decode())), 2000),
      restore() {
        for (const image of images) {
          if (image.loading === "eager") image.loading = "lazy";
        }
      },
    };
  }

  async function capture(slots, sourceUrl, checkThread) {
    const activeFonts = [...document.fonts].filter(({ status }) => status === "loaded" || status === "loading")
      .map(({ family, weight, style, unicodeRange }) => ({ family, weight, style, unicodeRange }));
    const unmark = exporter.markConversation(slots, marker, ({ key }) => "turn:" + key);
    let recorded;
    try {
      recorded = recordState(slots);
      const response = await chrome.runtime.sendMessage({ type: "archive-conversation-dom", sourceUrl });
      checkThread();
      if (!response?.archive) throw new Error(response?.error || "浏览器未返回网页归档。");
      const snapshot = await exporter.unpackSnapshot(response.archive, recorded.states,
        performance.getEntriesByType("resource").map(({ name }) => name), activeFonts);
      checkThread();
      const turns = [...snapshot.doc.querySelectorAll(turnSelector)];
      const messages = '[' + messageMarker + ']';
      if (turns.length !== slots.length || turns.some((node, index) => {
        const { key, sources } = slots[index];
        if (node.getAttribute(marker) !== "turn:" + key || node.querySelector(":scope > [data-transcript-spacer]")) return true;
        const roles = [...node.querySelectorAll(messages)].map((message) => message.getAttribute(messageMarker));
        if (node.hasAttribute(messageMarker)) roles.unshift(node.getAttribute(messageMarker));
        return roles.join() !== sources.map(({ role }) => role).join();
      })) return null;
      return snapshot;
    } finally {
      recorded?.restore();
      unmark();
    }
  }

  async function archive(resolveBatch, sourceUrl, checkThread) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
      await withTimeout(document.fonts.ready, 1500);
      const slots = resolveBatch();
      if (!slots) continue;
      const images = prepareImages(slots);
      try {
        if (images.ready) await images.ready;
        const current = resolveBatch();
        if (!current || current.some(({ element }, index) => element !== slots[index].element)) continue;
        const snapshot = await capture(current, sourceUrl, checkThread);
        if (snapshot) return snapshot;
      } finally {
        images.restore();
      }
    }
    throw new Error("归档时当前批次的消息持续重载，未能完整保存对话。请等待页面稳定后重试。");
  }

  function addContents(doc, targets, format) {
    if (targets.size < 2) return;
    const panel = doc.createElement("details");
    panel.setAttribute("data-export-toc", "");
    const summary = doc.createElement("summary");
    summary.textContent = "目录 · " + targets.size + " 轮";
    const nav = doc.createElement("nav");
    nav.setAttribute("aria-label", "对话目录");
    panel.append(summary, nav);
    for (const [round, message] of targets) {
      if (!message.id) {
        let id = "export-round-" + round;
        while (doc.getElementById(id)) id += "-";
        message.id = id;
      }
      const link = doc.createElement("a");
      link.setAttribute("href", "#" + encodeURIComponent(message.id));
      link.textContent = "第 " + round + " 轮";
      if (message.getAttribute(messageMarker) === "user") {
        const copy = message.cloneNode(true);
        for (const node of copy.querySelectorAll("button, style, template, [hidden], [aria-hidden=true], svg")) node.remove();
        const title = Array.from(copy.textContent.trim().replace(/\s+/g, " "));
        if (title.length) link.textContent += " · " + title.slice(0, 48).join("") + (title.length > 48 ? "…" : "");
      }
      nav.append(link);
    }
    doc.body.append(panel);
    format.textContent += `
      body > details[data-export-toc] {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
        max-width: calc(100vw - 32px); border: 1px solid #94a3b866; border-radius: 12px;
        box-shadow: 0 4px 20px #0002; background: Canvas; color: CanvasText;
        font: 14px/1.5 system-ui, sans-serif; overflow: hidden;
      }
      [data-export-toc] summary { cursor: pointer; padding: 9px 14px; font-weight: 600; }
      [data-export-toc] nav { width: 320px; max-width: 100%; max-height: 60vh; overflow: auto; }
      [data-export-toc] a { display: block; padding: 9px 14px; color: inherit; text-decoration: none; overflow-wrap: anywhere; }
      [data-export-toc] a:is(:hover, :focus-visible) { background: #0d948824; }
      @media print { body > details[data-export-toc] { display: none !important; } }
    `;
  }

  async function combine(bundles, selection) {
    const keys = selection.map(({ key }) => key);
    const doc = bundles[0].doc;
    const format = doc.createElement("style");
    format.textContent = standaloneLayout;
    const issues = new Map();
    const acknowledgements = new Set();
    for (const { warnings, fontAttribution } of bundles) {
      for (const [message, count] of warnings) issues.set(message, (issues.get(message) || 0) + count);
      if (fontAttribution) acknowledgements.add(fontAttribution);
    }

    if (bundles.length > 1) {
      const turns = new Map();
      const styles = new Set([...doc.head.querySelectorAll("style")].map((node) => node.textContent));
      let parent;
      for (const { doc: batch } of bundles) {
        const nodes = [...batch.querySelectorAll(turnSelector)];
        if (!nodes.length || nodes.some((node) => node.parentElement !== nodes[0].parentElement)) {
          throw new Error("网页在滚动中采用了不同的消息容器，无法确认离线快照的顺序。");
        }
        parent ||= nodes[0].parentElement;
        for (const node of nodes) turns.set(node.getAttribute(marker).slice(5), node);
        for (const style of batch.head.querySelectorAll("style")) {
          if (styles.has(style.textContent)) continue;
          styles.add(style.textContent);
          doc.head.append(doc.importNode(style, true));
        }
      }
      if (keys.some((key) => !turns.has(key))) throw new Error("仍有历史轮次未取得网页快照，未生成文件。");
      // Move the original parsed nodes so declarative shadow templates remain intact.
      for (const node of doc.querySelectorAll(turnSelector)) node.remove();
      for (const key of keys) parent.append(turns.get(key));
      format.textContent += `
        [${marker}="path"] { display: block !important; }
        ${turnSelector} { position: relative !important; inset: auto !important; }
      `;
    }
    const selected = new Map(selection.map((turn) => [turn.key, turn]));
    const targets = new Map();
    for (const node of doc.querySelectorAll(turnSelector)) {
      const turn = selected.get(node.getAttribute(marker).slice(5));
      if (!turn) {
        node.remove();
        continue;
      }
      const { keep, rounds } = turn;
      const messages = node.hasAttribute(messageMarker) ? [node] : [...node.querySelectorAll('[' + messageMarker + ']')];
      if (messages.length !== keep.length) throw new Error("无法确认所选消息，未生成文件。");
      messages.forEach((message, index) => {
        if (!keep[index]) message.remove();
        else if (!targets.has(rounds[index])) targets.set(rounds[index], message);
      });
    }
    addContents(doc, targets, format);
    for (const message of doc.querySelectorAll('[' + messageMarker + ']')) message.removeAttribute(messageMarker);
    doc.head.append(format);
    if (acknowledgements.size) doc.head.append(doc.createComment([...acknowledgements].join("\n")));

    await exporter.installSnapshotPrint(doc);
    return {
      html: exporter.serializeSnapshot(doc),
      issues: [...issues].map(([message, count]) => message + "（" + count + "）").join(" · "),
    };
  }

  exporter.snapshotConversation = async function snapshotConversation({ sourceUrl, checkPage, progress, options }) {
    const captured = new Map();
    const bundles = [];
    const { count, turns } = await exporter.extract({
      checkPage, progress, options,
      async visit(entries, resolveBatch, checkThread) {
        const batch = entries.filter(({ key, roles }) => captured.get(key) !== roles.join());
        if (!batch.length) return;
        bundles.push(await archive(() => resolveBatch(batch), sourceUrl, checkThread));
        for (const { key, roles } of batch) captured.set(key, roles.join());
      },
    });
    const missing = turns.filter(({ key, roles }) => captured.get(key) !== roles.join());
    if (missing.length) {
      throw new Error(`有 ${missing.length} 个对话轮次未能完整归档，未生成文件。`);
    }
    return { count, ...await combine(bundles, turns) };
  };
})();
