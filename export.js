(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter;

  function showProgress() {
    document.documentElement.querySelector(":scope > [data-chatgpt-export-status]")?.remove();
    const host = document.createElement("div");
    host.setAttribute("data-chatgpt-export-status", "");
    const shadow = host.attachShadow({ mode: "closed" });
    const label = document.createElement("div");
    label.setAttribute("role", "status");
    Object.assign(host.style, {
      position: "fixed", top: "12px", right: "12px", maxWidth: "min(360px, 85vw)",
      zIndex: "2147483647", pointerEvents: "none",
    });
    Object.assign(label.style, {
      background: "#172033", color: "#fff", borderRadius: "8px", padding: "9px 13px",
      font: "14px/1.5 system-ui, sans-serif", boxShadow: "0 2px 12px #0004",
    });
    shadow.append(label);
    document.documentElement.append(host);
    return {
      set: (message) => { label.textContent = message; },
      finish: (message) => {
        label.textContent = message;
        setTimeout(() => host.remove(), 12000);
      },
    };
  }

  function download(content, title, format) {
    const stem = Array.from(title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").trim())
      .slice(0, 75).join("").replace(/[. ]+$/, "");
    const date = new Date();
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    const type = format === "md" ? "text/markdown" : "text/html";
    const url = URL.createObjectURL(new Blob([content], { type: type + ";charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${stem || "ChatGPT"} - ${day}.${format}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  exporter.run = async function run(initialUrl, format = "html") {
    if (exporter.running) return { ok: false, message: "此页面已有导出任务正在运行。" };
    exporter.running = true;
    const progress = showProgress();

    try {
      const title = document.title.replace(/^ChatGPT\s*[-–—]\s*/i, "").trim() || "ChatGPT 对话";
      const source = new URL(initialUrl);
      const checkPage = () => {
        if (location.origin !== source.origin || location.pathname !== source.pathname) {
          throw new Error("导出期间切换了对话，请在目标对话重新导出。");
        }
      };
      checkPage();
      progress.set("正在检查历史消息…");

      const markdown = format === "md";
      const collect = markdown ? exporter.markdownConversation : exporter.snapshotConversation;
      const result = await collect({
        title,
        sourceUrl: source.href,
        checkPage,
        progress: (total) => progress.set(`${markdown ? "正在整理 Markdown" : "正在检查网页快照"}，已确认 ${total} 条消息…`),
      });
      checkPage();

      const { count, issues } = result;
      download(markdown ? result.markdown : result.html, title, markdown ? "md" : "html");
      const message = `已发起下载，共 ${count} 条消息。${issues ? "\n" + issues : ""}`;
      progress.finish(message);
      return { ok: true, message, count };
    } catch (error) {
      const message = error instanceof Error ? error.message : "导出失败，请重试。";
      progress.finish(message);
      return { ok: false, message };
    } finally {
      exporter.running = false;
    }
  };
})();
