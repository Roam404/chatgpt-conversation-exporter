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

  exporter.markdownConversation = async function markdownConversation({ title, sourceUrl, checkPage, progress, options }) {
    const converted = new Map();
    const { count, turns } = await exporter.extract({
      checkPage, progress, options,
      async visit(entries, resolveBatch, checkThread) {
        const batch = entries.filter(({ key, roles }) => converted.get(key)?.roles !== roles.join());
        if (!batch.length) return;
        let slots = resolveBatch(batch);
        if (!slots) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          checkThread();
          slots = resolveBatch(batch);
        }
        if (!slots) throw new Error("转换 Markdown 时消息节点发生变化，未生成文件。");
        for (const { key, sources } of slots) {
          converted.set(key, {
            roles: sources.map(({ role }) => role).join(),
            messages: sources.map(({ role, node }) => ({ role, ...renderMessage(node, node.baseURI || sourceUrl) })),
          });
        }
      },
    });
    const notes = new Set();
    const parts = ["# " + escapeText(singleLine(title))];
    for (const { key, roles, keep } of turns) {
      const entry = converted.get(key);
      if (entry?.roles !== roles.join()) throw new Error("有消息未能完整转换为 Markdown，未生成文件。");
      for (const { role, content, issues } of entry.messages.filter((_, index) => keep[index])) {
        parts.push((role === "user" ? "## 用户" : "## ChatGPT") + "\n\n" + content);
        for (const issue of issues) notes.add(issue);
      }
    }
    return { count, markdown: parts.join("\n\n") + "\n", issues: [...notes].join(" · ") };
  };
})();
