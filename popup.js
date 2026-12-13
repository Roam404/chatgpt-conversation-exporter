"use strict";

const htmlButton = document.querySelector("#export");
const markdownButton = document.querySelector("#export-markdown");
const status = document.querySelector("#status");

async function run(format) {
  const rounds = document.querySelector("#rounds");
  const answers = document.querySelector("#answers");
  const options = { rounds: rounds.value, answersOnly: answers.checked };
  rounds.disabled = answers.disabled = htmlButton.disabled = markdownButton.disabled = true;
  status.removeAttribute("data-error");
  status.textContent = "请保持对话页在前台。关闭弹窗可查看进度或取消。";

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url || !/^https:\/\/(?:chatgpt\.com|chat\.openai\.com)(?:\/|$)/.test(tab.url)) {
      throw new Error("请先打开一个 ChatGPT 对话，再点击导出。");
    }

    const target = { tabId: tab.id };
    const files = format === "md"
      ? ["extract.js", "markdown.js", "export.js"]
      : ["extract.js", "scope.js", "print-theme.js", "fonts.js", "archive.js", "snapshot.js", "export.js"];
    await chrome.scripting.executeScript({ target, files });
    const [{ result }] = await chrome.scripting.executeScript({
      target,
      func: (url, format, options) => globalThis.ChatGPTConversationExporter.run(url, format, options),
      args: [tab.url, format, options],
    });

    if (!result?.ok) throw new Error(result?.message || "未收到导出结果，请重试。");
    status.textContent = result.message;
  } catch (error) {
    status.setAttribute("data-error", "");
    status.textContent = error.message;
  } finally {
    rounds.disabled = answers.disabled = htmlButton.disabled = markdownButton.disabled = false;
  }
}

htmlButton.addEventListener("click", () => run("html"));
markdownButton.addEventListener("click", () => run("md"));
