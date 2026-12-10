(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};
  const snapshotMarker = "data-chatgpt-snapshot";
  const stateMarker = "data-chatgpt-snapshot-state";
  const policy = "default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; frame-src about:; form-action 'none'; base-uri 'none'";
  let bundledFonts;

  function headersAndBody(text) {
    const stop = /\r?\n\r?\n/.exec(text);
    if (!stop) throw new Error("浏览器网页归档格式不完整。");
    const headers = new Map();
    for (const line of text.slice(0, stop.index).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
    return { headers, body: text.slice(stop.index + stop[0].length) };
  }

  function readArchive(text) {
    const { headers, body } = headersAndBody(text);
    const boundary = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(headers.get("content-type") || "");
    if (!boundary) throw new Error("浏览器未返回可读取的网页归档。");
    const separator = (boundary[1] || boundary[2]).replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
    const entries = new Map();
    let root;

    for (const raw of body.split(new RegExp("(?:^|\\r?\\n)--" + separator + "(?:--)?(?:\\r?\\n|$)")).slice(1, -1)) {
      const { headers, body } = headersAndBody(raw);
      const location = headers.get("content-location");
      const contentId = headers.get("content-id");
      const type = headers.get("content-type") || "application/octet-stream";
      const mime = type.split(";")[0].trim().toLowerCase();
      const encoding = headers.get("content-transfer-encoding")?.toLowerCase();
      const entry = { location, mime, type, encoding, body };
      if (location) entries.set(location, entry);
      if (contentId) entries.set("cid:" + contentId.replace(/^<|>$/g, ""), entry);
      if (!root && mime === "text/html") root = entry;
    }
    if (!root?.location) throw new Error("网页归档中没有可读取的对话文档。");
    return { root, entries };
  }

  function entryBytes(entry) {
    if (entry.encoding === "base64") {
      const input = entry.body.replace(/\s/g, "");
      return Uint8Array.fromBase64?.(input) ?? Uint8Array.from(atob(input), (char) => char.charCodeAt(0));
    }
    if (entry.encoding === "quoted-printable") {
      const raw = entry.body.replace(/=\r?\n/g, "").replace(/=([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return Uint8Array.from(raw, (char) => char.charCodeAt(0));
    }
    return new TextEncoder().encode(entry.body);
  }

  function readText(entry) {
    const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(entry.type)?.[1] || "utf-8";
    const bytes = entryBytes(entry);
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return new TextDecoder().decode(bytes);
    }
  }

  function dataUrl(entry) {
    if (!entry.dataUrl) {
      const bytes = entryBytes(entry);
      const encoded = bytes.toBase64?.() ?? btoa(Array.from({ length: Math.ceil(bytes.length / 8192) }, (_, index) =>
        String.fromCharCode(...bytes.subarray(index * 8192, (index + 1) * 8192))
      ).join(""));
      entry.dataUrl = "data:" + entry.mime + ";base64," + encoded;
    }
    return entry.dataUrl;
  }

  function resolveUrl(value, base) {
    try {
      return new URL(value, base).href;
    } catch {
      return "";
    }
  }

  function cssData(css) {
    const bytes = new TextEncoder().encode(css);
    return "data:text/css;charset=utf-8;base64," + (bytes.toBase64?.() ?? btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")));
  }

  // Keep the browser's CSS rules and cascade; only substitute resource addresses.
  function inlineCSS(css, base, asset, importStyle) {
    const source = css.replace(/^\s*@charset\s+["'][^"']+["']\s*;/i, "");
    const token = /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|"([^"]*)"|'([^']*)')\s*([^;]*);|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi;
    return source.replace(token, (match, imp1, imp2, imp3, imp4, imp5, media, url1, url2, url3) => {
      const importUrl = imp1 ?? imp2 ?? imp3 ?? imp4 ?? imp5;
      if (importUrl !== undefined) {
        const content = importStyle(importUrl, base);
        if (!content) return "";
        return '@import url("' + cssData(content) + '") ' + media.trim() + ";";
      }
      const url = url1 ?? url2 ?? url3;
      return url === undefined || /^(?:data:|#)/i.test(url.trim())
        ? match : 'url("' + (asset(url.trim(), base) || "data:,") + '")';
    });
  }

  function prune(doc) {
    const paths = [...doc.querySelectorAll('[' + snapshotMarker + '="path"]')];
    for (const parent of paths) {
      for (const child of [...parent.children]) {
        if (!child.hasAttribute(snapshotMarker) && !/^(STYLE|LINK)$/.test(child.tagName)) child.remove();
      }
      for (const node of [...parent.childNodes]) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) node.remove();
      }
    }
  }

  exporter.unpackSnapshot = async function unpackSnapshot(archiveText, states, usedUrls, activeFonts) {
    const { root, entries } = readArchive(archiveText);
    const warnings = new Map();
    const used = new Set(usedUrls);
    const warning = (type) => warnings.set(type, (warnings.get(type) || 0) + 1);
    const styleStack = new Set();
    const nativeFonts = new Map();

    function lookup(value, base) {
      const absolute = resolveUrl(value, base);
      return entries.get(value) || entries.get(absolute) || entries.get(absolute.split("#")[0]);
    }

    const fonts = exporter.createFontInliner({
      nativeAsset(value, absolute) {
        const entry = entries.get(value) || entries.get(absolute) || entries.get(absolute.split("#")[0]);
        if (!entry) return "";
        if (!nativeFonts.has(entry)) {
          const bytes = entryBytes(entry);
          const mime = exporter.fontType(bytes);
          nativeFonts.set(entry, mime ? exporter.fontData(bytes, mime) : "");
        }
        return nativeFonts.get(entry);
      },
      usedUrls, activeFonts,
      readBundle: () => bundledFonts ||= chrome.runtime.sendMessage({ type: "read-bundled-math-fonts" }),
      warn: warning,
    });

    function asset(value, base, report) {
      if (!value || value.startsWith("#")) return value;
      if (/^data:/i.test(value)) return value;
      const entry = lookup(value, base);
      if (entry && /^(?:image\/|font\/|audio\/|video\/|application\/(?:font|x-font|octet-stream))/.test(entry.mime)) {
        const absolute = resolveUrl(value, base);
        const hash = absolute.includes("#") ? "#" + absolute.split("#").at(-1) : "";
        return dataUrl(entry) + hash;
      }
      if (report || used.has(resolveUrl(value, base))) warning(report || "部分已加载的样式资源无法内嵌");
      return "";
    }

    function importStyle(value, base, required = false) {
      const entry = lookup(value, base);
      if (entry?.mime !== "text/css" || styleStack.has(entry)) {
        if (required) warning("样式表无法内嵌");
        return "";
      }
      styleStack.add(entry);
      const css = styleText(readText(entry), entry.location || base);
      styleStack.delete(entry);
      return css;
    }

    function styleText(css, base) {
      return inlineCSS(fonts.rewrite(css, base), base, asset, importStyle).replace(/<\/style/gi, "<\\/style");
    }

    function fixSources(element, base, saved) {
      const tag = element.localName;
      if (tag === "img") {
        const original = saved?.src || element.getAttribute("src") || "";
        const data = asset(original, base, original ? "图片无法内嵌" : "");
        element.removeAttribute("srcset");
        element.removeAttribute("sizes");
        element.removeAttribute("loading");
        if (data) element.setAttribute("src", data);
        else {
          element.removeAttribute("src");
          if (original) element.setAttribute("alt", [element.getAttribute("alt"), "图片未内嵌"].filter(Boolean).join(" · "));
        }
      }

      if (tag === "source" && element.parentElement?.localName === "picture") {
        element.remove();
        return false;
      }
      if (["source", "audio", "video", "track", "image", "use"].includes(tag)) {
        for (const key of ["src", "poster", "href", "xlink:href"]) {
          if (!element.hasAttribute(key)) continue;
          if (tag === "use" && !element.getAttribute(key).startsWith("#")) {
            element.removeAttribute(key);
            warning("外部 SVG 符号无法离线展开");
            continue;
          }
          const value = asset(element.getAttribute(key), base, tag === "use" || tag === "image" ? "SVG 资源无法内嵌" : "媒体资源无法内嵌");
          if (value) element.setAttribute(key, value);
          else element.removeAttribute(key);
        }
        element.removeAttribute("autoplay");
        element.removeAttribute("srcset");
      }
      return true;
    }

    function rewrite(tree, base, depth) {
      for (const element of [...tree.querySelectorAll("*")]) {
        if (!tree.contains(element)) continue;
        const tag = element.localName;
        const state = states.get(element.getAttribute(stateMarker));
        element.removeAttribute(stateMarker);
        for (const { name, value } of [...element.attributes]) {
          if (/^on/i.test(name) || ["ping", "formaction", "action"].includes(name)) element.removeAttribute(name);
          if (name === "style") element.setAttribute(name, styleText(value, base));
        }

        if (["script", "noscript", "object", "embed", "portal", "base"].includes(tag)) {
          if (["object", "embed", "portal"].includes(tag)) {
            element.replaceWith(tree.ownerDocument.createTextNode("嵌入内容未保存"));
            warning("嵌入内容无法离线保存");
          } else element.remove();
          continue;
        }
        if (tag === "meta" && (element.hasAttribute("http-equiv") || element.hasAttribute("charset"))) {
          element.remove();
          continue;
        }
        if (tag === "link") {
          if (element.relList.contains("stylesheet")) {
            const style = element.ownerDocument.createElement("style");
            if (element.media) style.media = element.media;
            style.textContent = importStyle(element.getAttribute("href"), base, true);
            element.replaceWith(style);
          } else element.remove();
          continue;
        }
        if (tag === "style") element.textContent = styleText(element.textContent, base);
        if (tag === "template") {
          if (element.hasAttribute("shadowmode")) element.setAttribute("shadowrootmode", element.getAttribute("shadowmode"));
          if (element.hasAttribute("shadowdelegatesfocus")) element.setAttribute("shadowrootdelegatesfocus", "");
          element.removeAttribute("shadowmode");
          element.removeAttribute("shadowdelegatesfocus");
          rewrite(element.content, base, depth);
        }
        if (tag === "iframe" || tag === "frame") {
          const entry = lookup(element.getAttribute("src") || "", base);
          element.removeAttribute("src");
          element.removeAttribute("srcdoc");
          element.removeAttribute("loading");
          if (entry?.mime === "text/html" && depth < 12) {
            element.setAttribute("sandbox", "");
            element.setAttribute("srcdoc", serialize(makeDocument(entry, depth + 1)));
          } else {
            element.replaceWith(element.ownerDocument.createTextNode("嵌入页面未保存"));
            warning("嵌入页面无法离线保存");
          }
          continue;
        }
        if (tag === "canvas") {
          if (state?.src) {
            const image = element.ownerDocument.createElement("img");
            for (const { name, value } of element.attributes) image.setAttribute(name, value);
            image.setAttribute("src", state.src);
            image.setAttribute("alt", element.getAttribute("aria-label") || "Canvas 静态画面");
            element.replaceWith(image);
            warning("Canvas 已保存为局部静态图");
          } else {
            element.replaceWith(element.ownerDocument.createTextNode("Canvas 画面未保存"));
            warning("Canvas 画面无法读取");
          }
          continue;
        }
        if (!fixSources(element, base, state)) continue;

        if (tag === "textarea" && state) element.textContent = state.value;
        if (tag === "input") {
          if (["password", "file"].includes(element.type)) element.removeAttribute("value");
          else if (state) {
            element.setAttribute("value", state.value);
            element.toggleAttribute("checked", state.checked);
          }
        }
        if (tag === "option" && state) element.toggleAttribute("selected", state.selected);

        for (const { name, value } of [...element.attributes]) {
          if ((tag === "a" || tag === "area") && ["href", "xlink:href"].includes(name) && !value.startsWith("#")) {
            const url = resolveUrl(value, base);
            if (/^(https?:|mailto:|tel:)/i.test(url)) element.setAttribute(name, url);
            else element.removeAttribute(name);
          }
        }
      }
    }

    function makeDocument(entry, depth) {
      const doc = new DOMParser().parseFromString(readText(entry), "text/html");
      const base = resolveUrl(doc.querySelector("base[href]")?.getAttribute("href") || entry.location, entry.location);
      if (!depth) prune(doc);
      rewrite(doc, base, depth);
      const charset = doc.createElement("meta");
      charset.charset = "utf-8";
      const csp = doc.createElement("meta");
      csp.httpEquiv = "Content-Security-Policy";
      csp.content = policy;
      doc.head.prepend(charset, csp);
      return doc;
    }

    function addInlineFonts(tree, base) {
      for (const style of tree.querySelectorAll("style")) fonts.add(style.textContent, base);
      for (const template of tree.querySelectorAll("template")) addInlineFonts(template.content, base);
    }

    for (const entry of new Set([root, ...entries.values()])) {
      if (entry.mime === "text/css") {
        fonts.add(readText(entry), entry.location || root.location);
      } else if (entry.mime === "text/html") {
        const markup = readText(entry);
        if (!/@font-face/i.test(markup)) continue;
        const doc = new DOMParser().parseFromString(markup, "text/html");
        const base = resolveUrl(doc.querySelector("base[href]")?.getAttribute("href") || entry.location, entry.location);
        addInlineFonts(doc, base);
      }
    }
    await fonts.prepare();
    const doc = makeDocument(root, 0);
    return { doc, warnings, fontAttribution: fonts.attribution() };
  };

  function serialize(doc) {
    return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
  }

  exporter.serializeSnapshot = serialize;
})();
