(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};
  const backgroundUI = '[hidden], [inert], [aria-hidden="true"], .sr-only, button, script, style, template, noscript, [data-message-actions], [data-message-attribution]';
  const block = "article, aside, blockquote, details, div, dl, dt, dd, figure, figcaption, footer, h1, h2, h3, h4, h5, h6, header, hr, main, ol, p, pre, section, summary, table, ul, .katex-display, math[display=block], mjx-container[display=true]";
  const math = ".katex, .katex-display, math, mjx-container";
  const special = "canvas, iframe, object, embed, svg, video, audio";
  const emphasis = new Map([
    ["strong", "**"], ["b", "**"], ["em", "*"], ["i", "*"], ["s", "~~"], ["del", "~~"], ["strike", "~~"],
  ]);
  const escapeText = (text) => text.replace(/[\\`*_[\]<>&$~]/g, (character) => "\\" + character);
  const singleLine = (text) => text.replace(/\s+/g, " ").trim();
  const blockText = (text) => text.replace(/^([ \t]*)(#{1,6}(?=\s)|[+-](?=\s)|[-=]{3,}$|(\d{1,9})[.)](?=\s))/gm,
    (_, indent, marker, number) => indent + (number ? number + "\\" + marker.slice(number.length) : "\\" + marker));

  function ticks(text, minimum) {
    return "`".repeat((text.match(/`+/g) || []).reduce((length, run) => Math.max(length, run.length + 1), minimum));
  }

  function codeBlock(node) {
    const code = node.querySelector("code") || node;
    const language = [code.getAttribute("data-language"), node.getAttribute("data-language"),
      /(?:^|\s)language-([\w+#.-]+)/.exec(code.className)?.[1]]
      .find((name) => name && /^[\w+#.-]+$/.test(name)) || "";
    const value = code.textContent.replace(/\r\n?/g, "\n");
    const fence = ticks(value, 3);
    return fence + language + "\n" + value + (value.endsWith("\n") ? "" : "\n") + fence;
  }

  function codeSpan(value) {
    const text = value.replace(/[\r\n]+/g, " ");
    if (!text) return "";
    const fence = ticks(text, 1);
    const pad = /^`|`$/.test(text) || (/^ .+ $/.test(text) && text.trim()) ? " " : "";
    return fence + pad + text + pad + fence;
  }

  function linkTarget(value, base, image) {
    if (!value) return "";
    try {
      const link = new URL(value, base);
      if (link.username || link.password) return "";
      if (image && [...link.searchParams.keys()].some((key) =>
        /^(?:token|access_token|signature|sig|x-amz-credential|x-amz-signature)$/i.test(key))) return "";
      const protocols = image ? ["http:", "https:"] : ["http:", "https:", "mailto:", "tel:"];
      return protocols.includes(link.protocol) ? "<" + link.href.replace(/</g, "%3C").replace(/>/g, "%3E") + ">" : "";
    } catch {
      return "";
    }
  }

  function readMath(node) {
    const parts = [...node.children];
    const part = (i) => parts[i] ? readMath(parts[i]) : "";
    switch (node.localName) {
      case "semantics": return part(0);
      case "annotation":
      case "annotation-xml": return "";
      case "mfrac": return "(" + part(0) + ")/(" + part(1) + ")";
      case "msup": return part(0) + "^(" + part(1) + ")";
      case "msub": return part(0) + "_(" + part(1) + ")";
      case "msubsup": return part(0) + "_(" + part(1) + ")^(" + part(2) + ")";
      case "msqrt": return "√(" + parts.map(readMath).join("") + ")";
      default: return parts.length ? parts.map(readMath).join("") : node.textContent;
    }
  }

  function renderMessage(root, base) {
    const issues = new Set();
    const skipped = (node) => node.matches(backgroundUI) ||
      node.style?.display === "none" || node.style?.visibility === "hidden";

    function equation(node) {
      const source = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent.trim();
      if (source) {
        const displayed = node.matches(".katex-display, math[display=block], mjx-container[display=true]") ||
          node.querySelector('math[display="block"]');
        return displayed ? "\n\n$$\n" + source + "\n$$\n\n" : "$" + source + "$";
      }
      issues.add("部分公式没有可用的 LaTeX 源码");
      const formula = node.matches("math") ? node : node.querySelector("math");
      const readable = node.getAttribute("aria-label") || (formula ? readMath(formula) : node.textContent);
      return escapeText(singleLine(readable) || "（公式未能转换）");
    }

    function imageLink(node) {
      const caption = singleLine(node.getAttribute("alt") || node.getAttribute("title") || "图片");
      const target = linkTarget(node.currentSrc || node.getAttribute("src"), base, true);
      issues.add(target ? "图片使用原链接，可能需要联网或登录" : "部分图片仅保留说明");
      return target ? "![" + escapeText(caption) + "](" + target + ")" : "（图片：" + escapeText(caption) + "）";
    }

    function attachment(node) {
      issues.add("部分嵌入内容仅保留说明或链接");
      const label = escapeText(singleLine(node.getAttribute("aria-label") || node.getAttribute("title") ||
        node.querySelector(":scope > title")?.textContent || "嵌入内容"));
      const target = linkTarget(node.getAttribute("src") || node.getAttribute("data"), base);
      return target ? "[" + label + "](" + target + ")" : "（" + label + "）";
    }

    function textNode(node) {
      const value = node.data;
      if (/\r|\n/.test(value) && node.parentElement &&
          /^(?:pre|pre-line|pre-wrap|break-spaces)$/.test(getComputedStyle(node.parentElement).whiteSpace)) {
        const lines = value.split(/\r\n?|\n/).map((line) => blockText(escapeText(line.trim())));
        return lines.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1\\\n");
      }
      return blockText(escapeText(value.replace(/\s+/g, " ")));
    }

    function inline(node) {
      if (node.nodeType === Node.TEXT_NODE) return textNode(node);
      if (node.nodeType !== Node.ELEMENT_NODE || skipped(node)) return "";
      if (node.matches(math)) return equation(node);
      if (node.matches(special)) return attachment(node);
      switch (node.localName) {
        case "br": return "\\\n";
        case "img": return imageLink(node);
        case "code": return codeSpan(node.textContent);
        case "input":
          return node.type === "checkbox" ? (node.checked ? "[x] " : "[ ] ") : "";
        case "a": {
          const target = linkTarget(node.getAttribute("href"), base);
          const label = inlines(node).trim();
          return target ? "[" + (label || escapeText(new URL(node.getAttribute("href"), base).href)) + "](" + target + ")" : label;
        }
        default: {
          const content = inlines(node);
          const format = emphasis.get(node.localName);
          const trimmed = content.trim();
          return format && trimmed ? content.replace(trimmed, () => format + trimmed + format) : content;
        }
      }
    }

    function inlines(node) {
      return [...node.childNodes].map(inline).join("");
    }

    function list(node) {
      let number = node.start;
      return [...node.children].filter((item) => item.localName === "li" && !skipped(item)).map((item) => {
        if (node.localName === "ol" && item.hasAttribute("value")) number = item.value;
        const marker = node.localName === "ol" ? (number++) + ". " : "- ";
        const lines = blocks(item).split("\n");
        const inset = " ".repeat(marker.length);
        return [marker + lines[0], ...lines.slice(1).map((line) => line ? inset + line : "")].join("\n");
      }).join("\n");
    }

    function table(node) {
      const rows = [...node.rows].filter((row) => !skipped(row));
      if (!rows.length) return "";
      const cells = rows.map((row) => [...row.cells].filter((cell) => !skipped(cell)));
      const width = cells[0].length;
      const caption = node.caption && inlines(node.caption).trim();
      const lines = cells.map((row) => row.map((cell) => inlines(cell).trim().replace(/\\?\n+/g, " ")));
      let output;
      if (!width || cells.some((row) => row.length !== width || row.some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1))) {
        issues.add("部分复杂表格按行导出");
        output = lines.map((row) => "- " + row.join(" · ")).join("\n");
      } else {
        const header = cells[0].some((cell) => cell.localName === "th") ? lines.shift() : Array(width).fill("");
        const row = (values) => "| " + values.map((value) => value.replace(/\|/g, "\\|")).join(" | ") + " |";
        output = [row(header), row(Array(width).fill("---")), ...lines.map(row)].join("\n");
      }
      return caption ? caption + "\n\n" + output : output;
    }

    function renderBlock(node) {
      if (node.matches(math)) return equation(node).trim();
      if (/^h[1-6]$/.test(node.localName)) {
        const title = singleLine(inlines(node));
        return title ? "#".repeat(Math.min(6, Number(node.localName[1]) + 2)) + " " + title : "";
      }
      switch (node.localName) {
        case "pre": return codeBlock(node);
        case "ul":
        case "ol": return list(node);
        case "table": return table(node);
        case "hr": return "---";
        case "blockquote": return blocks(node).split("\n").map((line) => line ? "> " + line : ">").join("\n");
        default: return blocks(node);
      }
    }

    function blocks(node) {
      const sections = [];
      let paragraph = "";
      for (const child of node.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE && child.matches(block)) {
          if (paragraph.trim()) sections.push(paragraph.trim());
          paragraph = "";
          if (!skipped(child)) {
            const content = renderBlock(child);
            if (content) sections.push(content);
          }
        } else {
          paragraph += inline(child);
        }
      }
      if (paragraph.trim()) sections.push(paragraph.trim());
      return sections.join("\n\n");
    }

    let content = "";
    if (!skipped(root)) {
      if (root.matches(block)) content = renderBlock(root);
      else if (root.matches(math + ", " + special + ", img")) content = inline(root);
      else content = blocks(root);
    }
    if (!content) issues.add("部分消息没有可转换的正文");
    return { content: content || "（无可转换的正文）", issues };
  }

  async function loadConversation(id, signal, checkPage) {
    const origin = location.origin;
    if (!["https://chatgpt.com", "https://chat.openai.com"].includes(origin)) {
      throw new Error("请打开 ChatGPT 对话页。");
    }
    // Use fixed absolute URLs in the isolated content script. Neither page
    // markup nor cached data may supply a destination for authenticated requests.
    const url = origin + "/backend-api/conversation/" + encodeURIComponent(id);
    const init = {
      credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
      referrerPolicy: "no-referrer", signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    };
    const headers = { Accept: "application/json" };
    const device = document.cookie.match(/(?:^|;\s*)oai-did=([a-zA-Z0-9-]{1,128})(?:;|$)/);
    if (device) headers["oai-device-id"] = device[1];
    let response;
    try {
      response = await fetch(url, { ...init, headers });
      if ([401, 403, 404].includes(response.status)) {
        checkPage();
        const session = await fetch(origin + "/api/auth/session", init);
        const auth = session.ok ? await session.json().catch(() => null) : null;
        if (typeof auth?.accessToken === "string" && auth.accessToken) {
          checkPage();
          response = await fetch(url, {
            ...init, headers: { ...headers, Authorization: "Bearer " + auth.accessToken },
          });
        }
      }
    } catch {
      checkPage();
      throw new Error(init.signal.aborted ? "读取对话超时。" : "无法连接当前对话服务。");
    }
    if (!response.ok) {
      const reason = response.status === 404 ? "请核对当前账号、工作区和对话链接" :
        response.status === 429 ? "请求频繁，请稍后重试" : "请检查登录状态和访问权限";
      throw new Error("无法读取完整对话（HTTP " + response.status + "），" + reason + "。");
    }
    const data = await response.json().catch(() => null);
    if (data?.conversation_id !== id) throw new Error("返回的对话标识不匹配，未生成文件。");
    return data;
  }

  function currentPath({ mapping, current_node }, mounted) {
    const nodes = new Map(Object.entries(mapping || {}));
    if (!nodes.size) throw new TreeError("对话没有消息树。");
    const parents = new Map();
    const children = new Map();
    const aliases = new Map();
    const messageKeys = new Map();
    for (const [key, node] of nodes) {
      if (!node || typeof node !== "object") throw new TreeError("消息节点为空。");
      for (const alias of [key, node.id, node.message?.id]) {
        if (!alias) continue;
        if (aliases.has(alias) && aliases.get(alias) !== key) throw new TreeError("消息标识冲突。");
        aliases.set(alias, key);
      }
      if (node.message) messageKeys.set(node.message.id || key, key);
      children.set(key, new Set());
    }

    // Either direction can be omitted. Conflicting edges must never be guessed.
    function connect(parent, child) {
      const from = aliases.get(parent);
      const to = aliases.get(child);
      if (!from || !to) throw new TreeError("历史消息缺失，找不到关联节点。");
      if (parents.has(to) && parents.get(to) !== from) throw new TreeError("同一消息关联了多个父节点。");
      parents.set(to, from);
      children.get(from).add(to);
    }
    for (const [key, node] of nodes) {
      if (node.parent != null) connect(node.parent, key);
      if (node.children != null && !Array.isArray(node.children)) throw new TreeError("子节点列表格式异常。");
      for (const child of node.children || []) connect(key, child);
    }
    const roots = [...nodes.keys()].filter(key => !parents.has(key));
    if (!roots.length) throw new TreeError("消息树存在循环，找不到起点。");
    if (roots.length !== 1) throw new TreeError("历史消息断开，无法确定唯一的对话起点。");
    const root = roots[0];
    const reachable = [root];
    for (const id of reachable) {
      for (const child of children.get(id)) reachable.push(child);
    }
    if (reachable.length !== nodes.size) throw new TreeError("消息树包含未连接的循环。");
    if (nodes.has("client-created-root") && root !== "client-created-root") throw new TreeError("对话起点冲突。");
    if (nodes.get(root).parent === undefined && nodes.get(root).message && root !== "client-created-root") {
      throw new TreeError("缺少历史起点，无法确认对话完整。");
    }

    // A mounted message may precede a fork. Follow the active node when
    // compatible, but respect an explicit page selection on another branch.
    const active = aliases.get(current_node);
    if (current_node != null && !active) throw new TreeError("当前分支末端缺失。");
    const anchor = mounted.findLast(item => item.id);
    const visible = anchor && messageKeys.get(anchor.id);
    if (anchor && !visible) throw new TreeError("找不到页面当前消息对应的分支。");
    const activePath = new Set();
    for (let key = active; key; key = parents.get(key)) activePath.add(key);

    // The tree is already checked for cycles and multiple parents. Propagate
    // visibility upward so hidden-only siblings do not count as alternatives.
    const hasContent = new Set();
    for (let i = reachable.length - 1; i >= 0; i--) {
      const key = reachable[i];
      const message = nodes.get(key).message;
      if (isConversationMessage(message)) hasContent.add(key);
      if (hasContent.has(key) && parents.has(key)) hasContent.add(parents.get(key));
    }
    const path = [];
    function append(key) {
      path.push({ id: key, message: nodes.get(key).message });
    }
    const tip = visible && !activePath.has(visible) ? visible : active || root;
    for (let key = tip; key; key = parents.get(key)) append(key);
    path.reverse();
    while (children.get(path.at(-1).id).size) {
      const next = [...children.get(path.at(-1).id)].filter(key => hasContent.has(key));
      if (!next.length) break;
      if (next.length > 1) throw new TreeError("存在多个可见回答，但缺少当前回答标识，未生成文件。");
      append(next[0]);
    }
    // Used only for comparing a whole-tree count with a single path.
    const branched = [...children.values()].some(group => group.size > 1);
    return { path, branched };
  }

  function isConversationMessage(message) {
    return ["user", "assistant"].includes(message?.author?.role) &&
      !message.metadata?.is_visually_hidden_from_conversation &&
      !["thoughts", "reasoning_recap"].includes(message.content?.content_type) &&
      (!message.recipient || message.recipient === "all");
  }

  // Treat component templates as inert text. Never evaluate expressions from a conversation.
  function componentText(source, issues) {
    issues.add("交互图表仅保留可提取的文字和静态公式。");
    const lines = [];
    const graphic = source.includes("<svg");
    const append = value => {
      const text = value.trim();
      if (!text || (graphic && /^[\d\s.,%+−=●–:：-]+$/.test(text))) return;
      lines.push(text);
    };
    // Read only literal data, never run widget code.
    const quiz = /\{q:("(?:\\.|[^"\\])*"),o:(\[(?:"(?:\\.|[^"\\])*"\s*,?\s*)+\]),a:(\d+),e:("(?:\\.|[^"\\])*")\}/g;
    for (const [, q, choices, answer, explanation] of source.matchAll(quiz)) {
      try {
        const options = JSON.parse(choices);
        if (options[answer]) append("**" + escapeText(JSON.parse(q)) + "**\n\n" +
          escapeText(options.join(" / ")) + "\n\n答案：" + escapeText(options[answer]) + "。 " + escapeText(JSON.parse(explanation)));
      } catch { /* Nonliteral component data is omitted. */ }
    }
    if (lines.length) return lines.join("\n\n");
    for (const match of source.matchAll(/\b(?:t|s|title|label|text):("(?:\\.|[^"\\])*")/g)) {
      try { append(escapeText(JSON.parse(match[1]))); } catch { /* Not a literal. */ }
    }
    const equations = [];
    const hold = text => "\x00" + (equations.push(text) - 1) + "\x00";
    const body = source.replace(/^\s*\{@body[^\n]*/gm, "")
      .replace(/<math\b[^>]*?\bvalue=("(?:\\.|[^"\\])*")[^>]*\/>/g, (_, value) => {
        try { return hold("$$\n" + JSON.parse(value) + "\n$$"); } catch { return ""; }
      })
      .replace(/(?<!\\)\\\[([\s\S]*?)\\\]|(?<!\\)\\\((.*?)\\\)/g, (_, display, inline) =>
        hold(display !== undefined ? "$$\n" + display.trim() + "\n$$" : "$" + inline + "$"));
    // Skip balanced template expressions and tags, including comparisons in attributes.
    let depth = 0, tag = false, quote = "", plain = "";
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
      } else if ((depth || tag) && "\"'\x60".includes(ch)) quote = ch;
      else if (ch === "{" && (depth || tag || /[#@:/a-zA-Z(]/.test(body[i + 1]))) {
        if (!depth && !tag && body[i + 1] === "/") {
          const end = body.indexOf("}", i);
          if (end >= 0) { i = end; continue; }
        }
        depth++;
      } else if (depth) {
        if (ch === "}") depth--;
      } else if (tag) {
        if (ch === ">") tag = false;
      } else if (ch === "<" && /[a-zA-Z/]/.test(body[i + 1])) {
        tag = true;
        plain += "\n";
      } else plain += ch;
    }
    for (const line of plain.split("\n")) {
      append(line.replace(/\x00(\d+)\x00/g, (_, i) => equations[i]));
    }
    if (!lines.length) return "（交互图表，详见原对话）";
    if (graphic && !lines.some(line => line.includes("$$"))) {
      return "> 图表文字 · " + lines.join(" · ");
    }
    return lines.join("\n\n");
  }

  function normalizeMarkdown(text, issues) {
    // Match code before markup and math, so examples and TeX row spacing survive.
    const tokens = /^(?:\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^(?:\x60{3,}|~{3,})[ \t]*$|\x60+[^\n\x60]*\x60+|^(?:\{@body[^\n]*\n)*<(box|card|grid|svg)\b[^\n]*\n[\s\S]*?^<\/\1>[ \t]*$|^<text\b[^>]*>([^\n]*)<\/text>$|<FileCite\b[^>]*\/>|(?<!\\)\\\[([\s\S]*?)\\\]|(?<!\\)\\\((.*?)\\\)/gm;
    return text.replace(/\r\n/g, "\n").replace(tokens, (raw, component, label, display, inline) => {
      if (component) return componentText(raw, issues);
      if (label !== undefined) return label;
      if (display !== undefined) return "$$\n" + display.trim() + "\n$$";
      if (inline !== undefined) return "$" + inline + "$";
      if (raw.startsWith("<FileCite")) {
        const range = raw.match(/line_range_start=\{(\d+)\}\s+line_range_end=\{(\d+)\}/);
        return "〔附件引用" +
          (range ? "，第 " + range[1] + "–" + range[2] + " 行" : "") + "〕";
      }
      return raw;
    });
  }

  function sourceMessage(message, mounted) {
    const role = message.author.role;
    const meta = message.metadata || {};
    const parts = message.content?.parts || [];
    const rich = message.content?.content_type !== "text" || meta.attachments?.length ||
      meta.content_references?.length || meta.citations?.length || parts.some(part => typeof part !== "string");
    // A mounted node can be a partial virtual row. Prefer complete source text.
    if (rich && mounted && !parts.some(part => typeof part === "string" && part.trim())) {
      return { role, ...renderMessage(mounted, mounted.baseURI) };
    }
    const issues = new Set();
    const text = parts.map(part => typeof part === "string" ? part : part?.text || "").join("\n");
    if (rich) issues.add("部分图片、附件或引用无法完整还原，请对照原对话。");
    const labels = (meta.attachments || []).map(file => "附件：" + escapeText(file.name || "未命名"));
    const body = role === "user" ? blockText(escapeText(text)).replace(/\n/g, "  \n") : normalizeMarkdown(text, issues);
    const content = [body, ...labels].filter(Boolean).join("\n\n");
    if (!content.trim()) issues.add("部分消息没有可读取的文字。");
    return { role, content: content || "（此消息无法转换为 Markdown）", issues };
  }

  exporter.markdownConversation = async function markdownConversation({
    title, checkPage, progress, options = {}, signal = new AbortController().signal,
  }) {
    const ranges = exporter.parseRanges(options.rounds);
    const id = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)\/?$/)?.[1];
    if (!id) throw new Error("请打开自己的 ChatGPT 对话，当前页面不支持 Markdown 导出。");
    const caches = options.conversations ?? [];
    let fresh, requestError;
    try {
      fresh = await loadConversation(id, signal, checkPage);
    } catch (error) {
      requestError = error;
    }
    checkPage();
    const mounted = exporter.mountedMessages();
    const candidates = [];
    let invalid;
    for (const source of [fresh, ...caches]) {
      if (source?.conversation_id !== id) continue;
      try {
        const { path, branched } = currentPath(source, mounted);
        const ids = path.filter(n => isConversationMessage(n.message)).map(n => n.message.id || n.id);
        const first = path.find(n => n.message?.author?.role === "user" &&
          !n.message.metadata?.is_visually_hidden_from_conversation);
        const previous = first?.message.metadata?.parent_id;
        const partial = source.has_more || source.is_truncated || source.is_partial ||
          (previous && !path.some(n => n.id === previous || n.message?.id === previous)) ||
          (Number.isInteger(source.total_message_count) &&
            source.total_message_count > path.filter(n => n.message).length &&
            !branched);
        if (ids.length) candidates.push({ source, path, ids, partial });
      } catch (error) {
        if (source === fresh || !(error instanceof TreeError)) throw error;
        invalid ||= error;
      }
    }
    if (!candidates.length) throw invalid || requestError || new TreeError("未找到可核对的历史消息。");
    candidates.sort((a, b) => b.ids.length - a.ids.length);
    const chosen = candidates[0];
    for (const other of candidates.slice(1)) {
      const offset = chosen.ids.indexOf(other.ids[0]);
      if (offset < 0 || other.ids.some((key, i) => chosen.ids[offset + i] !== key)) {
        throw new TreeError("对话来源之间有缺口或分支冲突，未生成文件。");
      }
      if (other.partial && !offset) throw new TreeError("未取得更早的历史记录，未生成文件。");
    }
    if (chosen.partial) throw new TreeError("返回的历史记录不完整，未生成文件。");

    // A valid suffix is still a valid tree. Check independent page numbering
    // before assigning any round numbers, including for selective exports.
    const lastIndex = Math.max(0, ...mounted.map(item => item.index || 0));
    if (lastIndex > chosen.ids.length + 1) {
      throw new TreeError("页面已到第 " + lastIndex + " 条，但只取得 " + chosen.ids.length + " 条消息，未生成文件。");
    }
    const recovered = candidates.some(other => chosen.ids.indexOf(other.ids[0]) > 0);
    if (!fresh && !recovered) {
      throw new TreeError(requestError.message + " 页面缓存可能只有最后几轮，已停止导出。");
    }
    const result = convertConversation(chosen.path, mounted, title, ranges, options, progress);
    if (chosen.source !== fresh) {
      result.issues = ["已从页面补回较早的历史，请核对首轮提问。", result.issues].filter(Boolean).join(" · ");
    }
    return result;
  };

  class TreeError extends Error {}

  function convertConversation(path, mounted, title, ranges, options, progress) {
    const byId = new Map(mounted.filter(item => item.id).map(item => [item.id, item.node]));
    const messages = new Map();
    const records = new Map();
    const order = [];
    let tools = false;
    for (const node of path) {
      const message = node.message;
      const role = message?.author?.role;
      if (message && !message.metadata?.is_visually_hidden_from_conversation &&
          !["system", "developer"].includes(role) && !["thoughts", "reasoning_recap"].includes(message.content?.content_type)) {
        if (role === "tool" || (message.recipient && message.recipient !== "all")) {
          tools = true;
        } else {
          if (!["user", "assistant"].includes(role) || message.status === "in_progress") {
            throw new TreeError("消息尚未完成或类型未知，未生成文件。");
          }
          const key = message.id || node.id;
          if (messages.has(key)) throw new TreeError("对话消息重复，未生成文件。");
          messages.set(key, message);
          records.set(key, [role]);
          order.push({ key });
        }
      }
    }
    if (records.get(order[0]?.key)?.[0] !== "user") throw new TreeError("无法确认对话开头，未生成文件。");
    if (mounted.filter(item => item.role === "user").length > order.filter(item => records.get(item.key)[0] === "user").length) {
      throw new TreeError("当前页面的提问数超过返回的历史记录，未生成文件。");
    }
    const positions = new Map(order.map(({ key }, i) => [key, i]));
    let last = -1;
    for (const { id, role } of mounted) {
      if (!id) continue;
      const index = positions.get(id);
      if (index === undefined || index <= last || records.get(id)[0] !== role) {
        throw new TreeError("页面与对话分支不一致，请刷新后重试。");
      }
      last = index;
    }
    const { count, turns } = exporter.selectMessages(order, records, ranges, options.answersOnly);
    progress(count);
    const notes = new Set();
    if (tools) notes.add("工具调用及独立工具输出未导出。");
    const parts = ["# " + escapeText(singleLine(title))];
    for (const { key } of turns) {
      const { role, content, issues } = sourceMessage(messages.get(key), byId.get(key));
      parts.push((role === "user" ? "## 用户" : "## ChatGPT") + "\n\n" + content);
      for (const issue of issues) notes.add(issue);
    }
    return { count, markdown: parts.join("\n\n") + "\n", issues: [...notes].join(" · ") };
  };
})();
