"use strict";

const archiveLimit = 48 * 1024 * 1024;
let bundledFontData;

async function archiveConversation(sender, sourceUrl) {
  const tab = sender.tab;
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab.windowId)) throw new Error("无法确认当前对话标签页。");
  // The extension context can retain its old URL after same-document navigation.
  const expected = new URL(sourceUrl);
  if (expected.origin !== new URL(sender.url).origin) throw new Error("无法确认归档来源。");

  async function checkActive() {
    const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (active?.id !== tab.id || !active.url) throw new Error("请保持当前对话标签页在前台。");
    const url = new URL(active.url);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      throw new Error("网页归档期间切换了对话。");
    }
  }

  await checkActive();
  const archive = await new Promise((resolve, reject) => {
    chrome.pageCapture.saveAsMHTML({ tabId: tab.id }, (blob) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!blob?.size) return reject(new Error("浏览器没有生成网页归档。"));
      if (blob.size > archiveLimit) return reject(new Error("网页归档超过浏览器的传输上限，未生成文件。"));
      blob.text().then(resolve, reject);
    });
  });
  await checkActive();
  return { archive };
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.frameId !== 0 ||
      !/^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//.test(sender.url || "")) return;
  if (request?.type === "archive-conversation-dom") {
    archiveConversation(sender, request.sourceUrl).then(respond, (error) => respond({ error: error.message }));
  } else if (request?.type === "read-bundled-math-fonts") {
    bundledFontData ||= fetch(chrome.runtime.getURL("vendor/katex-woff2.json")).then((response) => response.json());
    bundledFontData.then(respond, () => respond(null));
  } else return;
  return true;
});
