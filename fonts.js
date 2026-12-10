(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};
  const facePattern = /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@font-face\s*\{(?:\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'{}\/]|\/(?!\*))*\}/gi;
  const sourcePattern = /local\((?:"(?:\\.|[^"\\])*"|[^)])*\)|url\("((?:\\.|[^"\\])*)"\)(?:\s+(?:format|tech)\([^)]*\))*/gi;

  function faceKey(family, weight, style) {
    weight = weight === "bold" ? "700" : !weight || weight === "normal" ? "400" : weight;
    return [family.replace(/^["']|["']$/g, "").toLowerCase(), weight, style || "normal"].join("|");
  }

  function usageKey(key, unicodeRange) {
    return key + "|" + (unicodeRange || "U+0-10FFFF").replace(/\s/g, "").toUpperCase();
  }

  function fontType(bytes) {
    const id = String.fromCharCode(...bytes.subarray(0, 4));
    if (bytes.length < 12) return "";
    if (id === "wOF2") return "font/woff2";
    if (id === "wOFF") return "font/woff";
    if (id === "OTTO") return "font/otf";
    if (id === "\0\u0001\0\0" || id === "true") return "font/ttf";
    if (id === "ttcf") return "font/collection";
    return "";
  }

  function fontData(bytes, mime) {
    const encoded = bytes.toBase64?.() ?? btoa(Array.from({ length: Math.ceil(bytes.length / 8192) }, (_, i) =>
      String.fromCharCode(...bytes.subarray(i * 8192, (i + 1) * 8192))
    ).join(""));
    return "data:" + mime + ";base64," + encoded;
  }

  function resolve(value, base) {
    try {
      return new URL(value, base).href;
    } catch {
      return "";
    }
  }

  function eachFace(css, callback) {
    if (!/@font-face/i.test(css)) return css;
    return css.replace(facePattern, (rule) => /^@font-face/i.test(rule) ? callback(rule) : rule);
  }

  function fontFace(rule, base) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rule);
    const face = sheet.cssRules[0];
    if (!face?.style) return null;
    const src = face.style.getPropertyValue("src");
    const family = face.style.getPropertyValue("font-family");
    const weight = face.style.getPropertyValue("font-weight");
    const style = face.style.getPropertyValue("font-style");
    const sources = [...src.matchAll(sourcePattern)].map(([raw, url]) => ({
      raw, url, absolute: url === undefined ? "" : resolve(url, base),
    }));
    const key = faceKey(family, weight, style);
    return { face, sources, key, usage: usageKey(key, face.style.getPropertyValue("unicode-range")) };
  }

  function embeddedSource(url) {
    // A valid embedded source can also be an older font format. Reject the
    // empty data URLs left by earlier versions of the exporter.
    return /^data:[^,]*,[\s\S]+$/i.test(url);
  }

  exporter.createFontInliner = function createFontInliner({
    nativeAsset = () => "", usedUrls = [], activeFonts = [], readBundle, warn = () => {},
  } = {}) {
    const loaded = new Set(activeFonts.map((face) =>
      usageKey(faceKey(face.family, face.weight, face.style), face.unicodeRange)
    ));
    const seen = new Set(usedUrls);
    const plans = new Map();
    const requests = new Map();
    let bundle;
    let bundled = false;

    function add(css, base) {
      eachFace(css, (rule) => {
        const id = base + "\n" + rule;
        if (!plans.has(id)) {
          const plan = fontFace(rule, base);
          if (plan?.sources.length) plans.set(id, plan);
        }
        return rule;
      });
    }

    function archived(source) {
      if (source.url === undefined || embeddedSource(source.url)) return source.raw;
      const data = source.fetched || nativeAsset(source.url, source.absolute);
      // Keep the browser's format()/tech() qualifiers from the original source.
      return data ? source.raw.replace(/url\("(?:\\.|[^"\\])*"\)/i, 'url("' + data + '")') : "";
    }

    function recover(url) {
      if (!requests.has(url)) {
        requests.set(url, (async () => {
          try {
            const response = await fetch(url, {
              cache: "force-cache", credentials: "same-origin", referrerPolicy: "no-referrer",
              signal: AbortSignal.timeout(4000),
            });
            if (!response.ok) return "";
            const bytes = new Uint8Array(await response.arrayBuffer());
            const mime = fontType(bytes);
            return mime ? fontData(bytes, mime) : "";
          } catch {
            return "";
          }
        })());
      }
      return requests.get(url);
    }

    async function prepare() {
      await Promise.all([...plans.values()].map(async (plan) => {
        const remote = plan.sources.filter(({ absolute }) => /^(?:https?:|blob:)/i.test(absolute));
        plan.used = loaded.has(plan.usage) || remote.some(({ absolute }) => seen.has(absolute));
        if (!plan.used || remote.some((source) => archived(source))) return;
        for (const source of [...remote].sort((a, b) => Number(seen.has(b.absolute)) - Number(seen.has(a.absolute)))) {
          source.fetched = await recover(source.absolute);
          if (source.fetched) break;
        }
      }));
      if (readBundle && [...plans.values()].some((plan) =>
        plan.key.startsWith("katex_") && !plan.sources.some(archived)
      )) {
        try {
          bundle = await readBundle();
        } catch {
          // Original font data can still be used without the optional bundle.
        }
      }
    }

    function rewrite(css, base) {
      return eachFace(css, (rule) => {
        const plan = plans.get(base + "\n" + rule);
        if (!plan) return rule;

        const sources = plan.sources.map(archived).filter(Boolean);
        if (!sources.length) {
          const fallback = Object.hasOwn(bundle?.fonts || {}, plan.key) && bundle.fonts[plan.key];
          if (fallback) {
            sources.push('url("data:font/woff2;base64,' + fallback + '") format("woff2")');
            if (plan.used) warn("部分数学字体使用内置 KaTeX 版本");
            bundled = true;
          } else if (plan.used) {
            warn("字体无法内嵌，将使用系统备用字体");
          }
        }
        if (!sources.length) return "";
        plan.face.style.setProperty("src", sources.join(", "));
        return plan.face.cssText;
      });
    }

    function attribution() {
      return bundled ? bundle.name + " " + bundle.version + "\n" + bundle.source + "\n" + bundle.license : "";
    }

    return { add, prepare, rewrite, attribution };
  };

  exporter.fontType = fontType;
  exporter.fontData = fontData;
})();
