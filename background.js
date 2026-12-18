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
  if (request?.type === "check-update" && sender.url === chrome.runtime.getURL("popup.html")) {
    checkUpdates(request.force === true).then(respond, () => respond({ failed: true }));
    return true;
  }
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

const repository = "Roam404/chatgpt-conversation-exporter";
const daily = "check-releases";
let checking;

async function readVersion(fromApi) {
  const endpoint = fromApi
    ? "https://api.github.com/repos/" + repository + "/releases/latest"
    : "https://raw.githubusercontent.com/" + repository + "/main/manifest.json";
  const response = await fetch(endpoint, {
    credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
    throw new Error("GitHub 请求已限流");
  }
  if (!response.ok) throw new Error("GitHub 返回 HTTP " + response.status);
  const data = await response.json();
  const version = fromApi ? /^v(\d+\.\d+\.\d+)$/.exec(data?.tag_name)?.[1] : data?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) || data.draft || data.prerelease) {
    throw new Error("版本信息异常");
  }
  const name = "chatgpt-conversation-exporter-" + version + ".zip";
  const url = "https://github.com/" + repository + "/releases/download/v" + version + "/" + name;
  if (fromApi && !data.assets?.some(asset => asset.name === name && asset.browser_download_url === url)) {
    throw new Error("发布附件异常");
  }
  return { version, url };
}

async function checkRelease(force) {
  const { release } = await chrome.storage.local.get("release");
  const ttl = release?.failed ? 900000 : 86400000;
  if (!force && release && Date.now() - release.checked < ttl) return release;

  let next;
  try {
    const result = await readVersion(false).catch(() => readVersion(true));
    next = { ...result, checked: Date.now() };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? "请求超时" :
      error instanceof TypeError ? "无法连接 GitHub" :
      error instanceof SyntaxError ? "版本信息异常" : error.message;
    next = { ...release, checked: Date.now(), failed: true, reason };
  }
  await chrome.storage.local.set({ release: next });
  return next;
}

function checkUpdates(force = false) {
  checking ||= checkRelease(force).finally(() => { checking = null; });
  return checking;
}

async function scheduleUpdates() {
  if ((await chrome.alarms.get(daily))?.periodInMinutes !== 15) {
    await chrome.alarms.create(daily, { periodInMinutes: 15 });
  }
  await checkUpdates();
}

chrome.runtime.onInstalled.addListener(scheduleUpdates);
chrome.runtime.onStartup.addListener(scheduleUpdates);
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === daily) checkUpdates();
});
