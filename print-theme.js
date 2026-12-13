(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};

  function applyLightPrintTheme(doc) {
    const root = doc.documentElement;
    const restoreTheme = [];
    const canvas = doc.createElement("canvas").getContext("2d");
    const getStyle = (node) => doc.defaultView.getComputedStyle(node);
    function colorKey(color) {
      canvas.fillStyle = "rgba(0, 0, 0, 0)";
      canvas.fillStyle = color;
      return canvas.fillStyle;
    }

    function readSVG(image) {
      const url = image.currentSrc || image.src;
      const match = /^data:image\/svg\+xml([^,]*),([\s\S]+)$/i.exec(url);
      if (!match) return "";
      try {
        if (!/;base64$/i.test(match[1])) return decodeURIComponent(match[2]);
        return new TextDecoder().decode(Uint8Array.from(atob(match[2]), (byte) => byte.charCodeAt(0)));
      } catch {
        return "";
      }
    }

    // An SVG loaded as an image has its own CSS document. Some renderers save
    // the host's computed color in its root so internal currentColor works.
    // Recognize that binding before switching themes; leave independent colors.
    const boundImages = [];
    for (const image of doc.images) {
      const text = readSVG(image);
      if (!text) continue;
      const svg = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
      if (svg.localName !== "svg" || svg.namespaceURI !== "http://www.w3.org/2000/svg") continue;
      const bakedColor = svg.style.color || svg.getAttribute("color");
      const oldColor = colorKey(getStyle(image).color);
      if (bakedColor && !/^(?:currentcolor|inherit|var\()/i.test(bakedColor) && colorKey(bakedColor) === oldColor) {
        boundImages.push({ image, svg, oldColor });
      }
    }

    for (const node of doc.querySelectorAll('.dark, [data-theme="dark"]')) {
      if (node.classList.contains("dark")) {
        const hadLight = node.classList.contains("light");
        node.classList.remove("dark");
        node.classList.add("light");
        restoreTheme.push(() => {
          if (!hadLight) node.classList.remove("light");
          node.classList.add("dark");
        });
      }
      if (node.getAttribute("data-theme") === "dark") {
        node.setAttribute("data-theme", "light");
        restoreTheme.push(() => node.setAttribute("data-theme", "dark"));
      }
    }

    const scheme = root.style.getPropertyValue("color-scheme");
    const priority = root.style.getPropertyPriority("color-scheme");
    root.style.setProperty("color-scheme", "light", "important");

    const previous = new Map();
    const visited = new Set();
    function visit(sheet) {
      if (!sheet || visited.has(sheet)) return;
      visited.add(sheet);
      const media = sheet.media;
      const text = media?.mediaText;
      if (text && /prefers-color-scheme/i.test(text)) {
        const updated = text.replace(/\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/gi,
          (_, scheme) => scheme.toLowerCase() === "light" ? "(min-width: 0px)" : "(width < 0px)");
        if (updated !== text) {
          try {
            media.mediaText = updated;
            previous.set(media, text);
          } catch {
            // Read-only media rules keep the page's original behavior.
          }
        }
      }
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        return; // Cross-origin stylesheets may not expose their CSS rules.
      }
      for (const rule of rules || []) {
        if (rule.styleSheet) visit(rule.styleSheet);
        if (rule.cssRules || rule.media) visit(rule);
      }
    }
    for (const sheet of [...doc.styleSheets, ...doc.adoptedStyleSheets]) visit(sheet);

    const restoreImages = [];
    function change(node, key, value) {
      const before = node.getAttribute(key);
      if (value === null) node.removeAttribute(key);
      else node.setAttribute(key, value);
      restoreImages.push(() => {
        if (before === null) node.removeAttribute(key);
        else node.setAttribute(key, before);
      });
    }
    for (const { image, svg, oldColor } of boundImages) {
      const color = getStyle(image).color;
      if (colorKey(color) === oldColor) continue;
      if (svg.style.color) svg.style.setProperty("color", color, svg.style.getPropertyPriority("color"));
      else svg.setAttribute("color", color);
      const data = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
      if (image.loading === "lazy") change(image, "loading", "eager");
      change(image, "src", data);
      if (image.hasAttribute("srcset")) change(image, "srcset", null);
      if (image.parentElement?.localName === "picture") {
        for (const source of image.parentElement.querySelectorAll(":scope > source[srcset]")) change(source, "srcset", null);
      }
      image.decode().catch(() => {});
    }

    return {
      restore() {
        for (const restore of restoreImages.reverse()) restore();
        for (const [media, text] of previous) media.mediaText = text;
        for (const restore of restoreTheme) restore();
        if (scheme) root.style.setProperty("color-scheme", scheme, priority);
        else root.style.removeProperty("color-scheme");
      },
    };
  }

  function listenForSnapshotPrint(applyTheme) {
    const panel = document.querySelector("body > details[data-export-toc]");
    panel?.addEventListener("click", (event) => {
      if (event.target.closest("a")) panel.open = false;
    });
    let theme;
    window.addEventListener("beforeprint", () => {
      theme ||= applyTheme(document);
    });
    window.addEventListener("afterprint", () => {
      theme?.restore();
      theme = undefined;
    });
  }

  exporter.installSnapshotPrint = async function installSnapshotPrint(doc) {
    if (doc.querySelector("script[data-chatgpt-snapshot-print]")) return;

    // The offline file may execute this exact navigation and print handler. No page script
    // is copied into the snapshot or authorized by its security policy.
    const scriptText = `(${listenForSnapshotPrint.toString()})(${applyLightPrintTheme.toString()});`;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scriptText));
    const digest = btoa(String.fromCharCode(...new Uint8Array(hash)));
    const csp = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
    csp.content += `; script-src 'sha256-${digest}'`;

    const style = doc.createElement("style");
    style.textContent = '@media print { html[data-chatgpt-snapshot="active"] { print-color-adjust: exact !important; } }';
    doc.head.append(style);
    const script = doc.createElement("script");
    script.setAttribute("data-chatgpt-snapshot-print", "");
    script.textContent = scriptText;
    doc.body.append(script);
  };
})();
