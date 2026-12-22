"use strict";

const htmlButton = document.querySelector("#export");
const markdownButton = document.querySelector("#export-markdown");
const status = document.querySelector("#status");

// Inspect only the current conversation in an already mounted router or query provider.
function cachedConversations() {
  const id = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)\/?$/)?.[1];
  if (!id) return [];
  const matches = new Set();
  function collect(entry) {
    for (const data of [entry, entry?.conversation, entry?.data, entry?.data?.conversation]) {
      if (data?.conversation_id === id && data.mapping) matches.add(data);
    }
  }
  for (const entry of Object.values(window.__reactRouterContext?.state?.loaderData || {})) collect(entry);

  // A router snapshot can hold just the initial window. Inspect providers below
  // main as well, without stopping at the first matching cache entry.
  const visited = new Set();
  for (const selector of ["main [data-message-id]", "[data-turn-key]", "[data-content-search-unit-key]", "main"]) {
    const root = document.querySelector(selector);
    if (!root) continue;
    const key = Object.keys(root).find(name => name.startsWith("__reactFiber$"));
    for (let fiber = root[key]; fiber && !visited.has(fiber); fiber = fiber.return) {
      visited.add(fiber);
      const props = fiber.memoizedProps;
      collect(props);
      collect(props?.value);
      const client = props?.value;
      if (typeof client?.getQueryCache === "function") {
        for (const query of client.getQueryCache().getAll()) collect(query.state?.data);
      }
    }
  }
  return [...matches];
}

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
    if (format === "md") {
      status.textContent = "正在读取对话数据…";
      const cached = await chrome.scripting.executeScript({ target, world: "MAIN", func: cachedConversations })
        .catch(() => []);
      options.conversations = cached[0]?.result ?? [];
    }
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

const current = chrome.runtime.getManifest().version;
const checkButton = document.querySelector("#check");
const update = document.querySelector("#update");
document.querySelector("#version").textContent = "v" + current;

function isNewer(version) {
  const local = current.split(".").map(Number);
  const remote = version.split(".").map(Number);
  const index = remote.findIndex((part, i) => part !== local[i]);
  return index >= 0 && remote[index] > local[index];
}

async function refreshUpdate(force) {
  checkButton.disabled = true;
  try {
    const release = await chrome.runtime.sendMessage({ type: "check-update", force });
    update.replaceChildren();
    if (release.version && isNewer(release.version)) {
      const link = document.createElement("a");
      link.href = release.url;
      link.rel = "noreferrer";
      link.textContent = "下载 v" + release.version + " ZIP";
      update.append(link, document.createElement("br"), "解压覆盖原扩展目录，再重新加载扩展。");
    } else if (force && !release.failed) {
      update.textContent = "已是最新版本。";
    }
    if (force && release.failed) update.append(" 检查失败，" + (release.reason || "请稍后重试") + "。");
  } catch {
    if (force) update.textContent = "检查失败，请重新加载扩展后重试。";
  } finally {
    checkButton.disabled = false;
  }
}

checkButton.addEventListener("click", () => refreshUpdate(true));
refreshUpdate(false);
