(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};
  const legacyTurn = '[data-testid^="conversation-turn-"], article[data-turn="user"], article[data-turn="assistant"]';
  const legacyRole = '[data-message-author-role="user"], [data-message-author-role="assistant"]';
  const mainRoots = 'main, [role="main"], [data-app-shell-focus-area="main"]';
  const modernRoots = [
    "[data-chatgpt-conversation-selection-target]", '[data-thread-find-target="conversation"]',
    "[data-thread-user-message-navigation-content]", "[data-app-action-timeline-scroll]",
  ];
  const modernTurn = "[data-turn-key], [data-content-search-turn-key]";
  const unitKeyAttributes = ["data-content-search-unit-key", "data-chatgpt-search-unit-key"];
  const roleKeys = new Map([["user", "user"], ["u", "user"], ["assistant", "assistant"], ["a", "assistant"]]);
  const userBubble = '[data-user-message-bubble="true"]';
  const modernMessages = [
    ...unitKeyAttributes.flatMap((attribute) => [...roleKeys.keys()].map((role) => `[${attribute}$=":${role}"]`)),
    userBubble, '[data-markdown-text-style="assistant-message"]',
    'h4[data-conversation-role="assistant"] + [data-chatgpt-selection-message-id]',
  ].join(",");
  const transcriptRole = 'li[data-message-role="user"], li[data-message-role="assistant"]';
  const transcriptTurn = transcriptRole.split(", ").map((selector) => `:scope > ${selector}`).join(",");
  const hidden = '[hidden], [inert], [aria-hidden="true"]';
  const metadata = `${hidden}, script, style, template, noscript, button, [role="button"], [data-message-actions], [data-message-attribution]`;
  const media = "img[src], svg, math, canvas, iframe, video, audio, object, embed";
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isVisible(node) {
    if (node.closest(hidden)) return false;
    const visible = node.checkVisibility?.({ visibilityProperty: true }) ??
      (node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible");
    // A display:contents wrapper has no box and can still contain the visible transcript.
    return visible || (getComputedStyle(node).display === "contents" && [...node.children].some(isVisible));
  }

  function findModernThread(roots, marked) {
    const visibleRoots = roots.filter(isVisible);
    const hasVisibleMatch = (root, selector) => [...root.querySelectorAll(selector)].some(isVisible);
    const grouped = visibleRoots.find((root) =>
      hasVisibleMatch(root, modernTurn) && (marked || hasVisibleMatch(root, modernMessages)),
    );
    if (grouped) return { root: grouped, modern: true, selector: modernTurn };

    const root = visibleRoots.find((candidate) => hasVisibleMatch(candidate, modernMessages));
    return root ? { root, modern: true, selector: modernMessages, elementKeys: new WeakMap(), nextKey: 0 } : null;
  }

  function findThread() {
    const markedRoots = modernRoots.flatMap((selector) => [...document.querySelectorAll(selector)]);
    const modern = findModernThread(markedRoots, true);
    if (modern) return modern;

    const transcript = [...document.querySelectorAll('ol[data-conversation-transcript]')].find(
      (node) => isVisible(node) && node.querySelector(transcriptTurn),
    );
    if (transcript) return { root: transcript, transcript: true, selector: transcriptTurn, elementKeys: new WeakMap(), nextKey: 0 };

    const main = [...document.querySelectorAll(mainRoots)];
    const legacy = [...document.querySelectorAll("#thread"), ...main].find(
      (node) => isVisible(node) && node.querySelector(`${legacyTurn}, ${legacyRole}`),
    );
    if (legacy) return { root: legacy, selector: legacy.querySelector(legacyTurn) ? legacyTurn : legacyRole };
    return findModernThread(main, false);
  }

  function readSlots(thread) {
    const { root, selector } = thread;
    const slots = [];
    const seen = new Set();
    for (const element of root.querySelectorAll(selector)) {
      const parentTurn = thread.transcript ? null : element.parentElement.closest(selector);
      if ((parentTurn && root.contains(parentTurn)) || element.closest(hidden)) continue;

      const testId = element.getAttribute("data-testid") || "";
      const index = /^conversation-turn-(\d+)$/.exec(testId)?.[1];
      let key = element.getAttribute("data-turn-key") || element.getAttribute("data-content-search-turn-key") || element.getAttribute("data-turn-id") ||
        element.getAttribute("data-message-id") || (index === undefined ? "" : testId);
      if (!key && thread.modern) {
        key = unitKeyAttributes.map((attribute) => element.getAttribute(attribute)).find(Boolean) ||
          element.getAttribute("data-chatgpt-selection-message-id");
      }
      if (!key && thread.elementKeys) {
        if (!thread.elementKeys.has(element)) thread.elementKeys.set(element, `element:${thread.nextKey++}`);
        key = thread.elementKeys.get(element);
      }
      if (!key || seen.has(key)) throw new Error("页面的消息标记缺失或重复，无法核对完整对话。");
      seen.add(key);
      slots.push({ element, key, index: index === undefined ? null : Number(index) });
    }
    return slots;
  }

  function modernRole(node) {
    for (const attribute of unitKeyAttributes) {
      const role = roleKeys.get(node.getAttribute(attribute)?.split(":").at(-1));
      if (role) return role;
    }
    return node.matches(userBubble) ? "user" : "assistant";
  }

  function readMessages({ element }, thread) {
    if (thread.transcript) {
      // Share pages can leave the role and list item mounted while displaying
      // an empty virtual-scroll spacer in place of the actual message.
      return isVisible(element) && !element.querySelector(":scope > [data-transcript-spacer]")
        ? [{ node: element, role: element.getAttribute("data-message-role") }] : [];
    }
    if (!thread.modern) {
      return (element.matches(legacyRole) ? [element] : [...element.querySelectorAll(legacyRole)])
        .filter((node) => isVisible(node) && (node === element || !node.parentElement.closest(legacyRole)))
        .map((node) => ({ node, role: node.getAttribute("data-message-author-role") }));
    }

    if (element.matches(modernMessages)) return isVisible(element) ? [{ node: element, role: modernRole(element) }] : [];
    return [...element.querySelectorAll(modernMessages)]
      .filter((node) => {
        if (!isVisible(node)) return false;
        const outer = node.parentElement.closest(modernMessages);
        return !outer || !element.contains(outer) || !isVisible(outer);
      })
      .map((node) => ({ node, role: modernRole(node) }));
  }

  function findScroller(slot) {
    let nearest;
    for (let node = slot.element.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.matches("[data-app-action-timeline-scroll]")) return node;
      if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY) || !node.clientHeight) continue;
      if (node.scrollHeight > node.clientHeight + 1) return node;
      nearest ||= node;
    }
    const page = document.scrollingElement;
    return page.scrollHeight > page.clientHeight + 1 ? page : nearest || page;
  }

  function scrollState(scroller, reversed) {
    const range = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const top = reversed ? -range : 0;
    const bottom = reversed ? 0 : range;
    const y = Math.min(bottom, Math.max(top, scroller.scrollTop));
    return { top, bottom, y };
  }

  function scrollViewport(scroller) {
    if (scroller === document.scrollingElement) {
      return { top: 0, bottom: window.innerHeight, left: 0, right: document.documentElement.clientWidth };
    }
    const box = scroller.getBoundingClientRect();
    const left = box.left + scroller.clientLeft;
    const top = box.top + scroller.clientTop;
    return {
      left, right: left + scroller.clientWidth,
      top: Math.max(0, top), bottom: Math.min(window.innerHeight, top + scroller.clientHeight),
    };
  }

  function isStreaming(root) {
    const stop = '[data-testid="stop-button"], [data-composer-stop], button[aria-label="Stop generating"], button[aria-label="停止生成"]';
    return Boolean(root.closest('[aria-busy="true"]') || [...document.querySelectorAll(stop)].some(isVisible));
  }

  function mergeSlots(slots, order, positions) {
    if (!slots.length) return null;
    const overlap = slots.findIndex(({ key }) => positions.has(key));
    const offset = order.length && overlap >= 0 ? positions.get(slots[overlap].key) - overlap : 0;
    if (order.length && overlap < 0) return null;
    if (slots.some(({ key }, index) => {
      const position = offset + index;
      return position >= 0 && position < order.length ? order[position].key !== key : positions.has(key);
    })) return null;
    if (offset < 0) return "prepended";

    for (const { key, index } of slots.slice(order.length - offset)) {
      positions.set(key, order.length);
      order.push({ key, index });
    }
    return "matched";
  }

  function measureSlot(element) {
    const rect = element.getBoundingClientRect();
    if (rect.height || getComputedStyle(element).display !== "contents") return rect;
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  }

  function hasMessageContent(element) {
    if (element.matches(metadata)) return false;
    if (element.matches(media)) return true;
    for (const child of element.childNodes) {
      if (child.nodeType === Node.TEXT_NODE && child.data.trim()) return true;
      if (child.nodeType === Node.ELEMENT_NODE && hasMessageContent(child)) return true;
    }
    return element instanceof HTMLElement &&
      Boolean(element.shadowRoot || globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element));
  }

  function readReadyMessages(slot, thread) {
    if (slot.element.closest('[aria-busy="true"]') || slot.element.querySelector('[aria-busy="true"]')) return [];
    const sources = readMessages(slot, thread);
    return sources.every(({ node }) => !node.closest(metadata) && hasMessageContent(node)) ? sources : [];
  }

  function numberedFromStart(slots) {
    return slots[0].index !== null && slots[0].index <= 2 &&
      slots.every(({ index }, i) => index === slots[0].index + i);
  }

  function readVisible(slots, thread, records, viewport) {
    const entries = [];
    let pending = false;
    let unmounted = 0;

    for (const slot of slots) {
      const rect = measureSlot(slot.element);
      if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      const sources = readReadyMessages(slot, thread);
      if (!sources.length) {
        pending = true;
        unmounted++;
        continue;
      }
      for (const { node } of sources) {
        for (const image of node.querySelectorAll("img")) {
          if (image.complete) continue;
          const box = image.getBoundingClientRect();
          if (box.bottom > viewport.top && box.top < viewport.bottom && box.width > 0) pending = true;
        }
      }
      const roles = sources.map(({ role }) => role);
      if (roles.length >= (records.get(slot.key)?.length ?? 0)) {
        records.set(slot.key, roles);
        entries.push({ key: slot.key, roles });
      }
    }
    return { pending, unmounted, entries };
  }

  function parseRanges(value = "") {
    if (!value.trim()) return [];
    return value.split(/[,，]/).map((part) => {
      const match = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(part.trim());
      const start = Number(match?.[1]);
      const end = Number(match?.[2] ?? start);
      if (!(start >= 1 && end >= start && Number.isSafeInteger(end))) {
        throw new Error("请输入正整数轮次或连续范围，例如 1, 3-5。");
      }
      return { start, end };
    });
  }

  // Assign rounds only after late prepends and virtualized batches have settled.
  function selectMessages(order, records, ranges, answersOnly) {
    let round = 0;
    let count = 0;
    const turns = [];
    for (const { key } of order) {
      const roles = records.get(key);
      const rounds = [];
      const keep = roles.map((role) => {
        if (role === "user") round++;
        rounds.push(round);
        const selected = !ranges.length || ranges.some(({ start, end }) => start <= round && round <= end);
        if (!selected || (answersOnly && role !== "assistant")) return false;
        count++;
        return true;
      });
      if (keep.some(Boolean)) turns.push({ key, roles, keep, rounds });
    }
    if (ranges.some(({ end }) => end > round)) throw new Error('当前对话只有 ' + round + ' 轮，请调整范围。');
    if (!count) throw new Error("所选轮次没有可导出的回答。");
    return { count, turns };
  }

  exporter.selectMessages = selectMessages;
  exporter.parseRanges = parseRanges;
  exporter.mountedMessages = () => {
    const thread = findThread();
    if (!thread) return [];
    if (isStreaming(thread.root)) throw new Error("回复仍在生成，请稍后导出。");
    return readSlots(thread).flatMap(slot => readMessages(slot, thread).map(({ node, role }) => ({
      node, role, index: slot.index, id: node.getAttribute("data-message-id") || node.getAttribute("data-chatgpt-selection-message-id") ||
        node.closest("[data-message-id]")?.getAttribute("data-message-id"),
    })));
  };

  exporter.extract = async function extract({ checkPage, progress, visit, options = {} }) {
    const ranges = parseRanges(options.rounds);
    let lastProgress = performance.now();
    const started = lastProgress;
    let thread;
    let slots;
    do {
      checkPage();
      thread = findThread();
      slots = thread && readSlots(thread);
      if (slots?.length) break;
      await pause(180);
    } while (performance.now() - started < 5500);
    if (!slots?.length) {
      const turns = document.querySelectorAll(`${modernTurn}, ${legacyTurn}`).length;
      const roles = document.querySelectorAll(`${modernMessages}, ${legacyRole}, ${transcriptRole}`).length;
      throw new Error(`未识别到可导出的对话。请确认页面已加载后重试。识别统计（轮次标记 ${turns}，角色标记 ${roles}）。`);
    }

    const scroller = findScroller(slots[0]);
    const reversed = getComputedStyle(scroller).flexDirection === "column-reverse";
    const initial = scrollState(scroller, reversed);
    const initialFirst = slots[0].key;
    const initialViewport = scrollViewport(scroller);
    const anchor = slots.find(({ element }) => {
      const box = measureSlot(element);
      return box.bottom > initialViewport.top && box.top < initialViewport.bottom;
    });
    const anchorTop = anchor && measureSlot(anchor.element).top;
    const setScroll = (top) => scroller.scrollTo({ top, behavior: "instant" });
    const records = new Map();
    const order = [];
    const positions = new Map();

    function checkThread() {
      checkPage();
      if (!thread.root.isConnected || !scroller.isConnected) throw new Error("导出期间对话页面重新加载了，请重试。");
      if (isStreaming(thread.root)) throw new Error("对话仍在生成或加载，请等待结束后重新导出。");
    }

    function resolveBatch(entries) {
      checkThread();
      const keys = new Set(entries.map(({ key }) => key));
      const mounted = readSlots(thread).filter(({ key }) => keys.has(key));
      if (mounted.length !== entries.length) return null;
      const batch = mounted.map((slot) => ({ ...slot, threadRoot: thread.root, sources: readReadyMessages(slot, thread) }));
      return batch.every(({ key, sources }, index) => key === entries[index].key &&
        sources.map(({ role }) => role).join() === entries[index].roles.join()) ? batch : null;
    }

    async function waitAtTop() {
      // History may be prepended asynchronously after reaching the top.
      const deadline = performance.now() + 30000;
      let stableSince = performance.now();
      let lastTop = "";
      while (true) {
        checkThread();
        const { top, bottom, y } = scrollState(scroller, reversed);
        if (y > top + 1) setScroll(top);
        slots = readSlots(thread);
        const signature = JSON.stringify([top, bottom, slots[0]?.key, slots.length]);
        if (signature !== lastTop || y > top + 1 || !slots.length) stableSince = performance.now();
        lastTop = signature;
        if (performance.now() - stableSince >= 1600) return slots[0].key;
        if (performance.now() >= deadline) throw new Error("较早历史持续加载，未能确认对话开头。请等待后重试。");
        await pause(125);
      }
    }

    let firstAtTop;
    try {
      firstAtTop = await waitAtTop();
      const previousOrders = [];
      let lastBottom = "";
      let stableSince = performance.now();
      let pendingSince;
      let unmatchedSince;
      let lastAdvance;
      let recovery;
      let nextProgress = 0;
      let furthest = -Infinity;
      while (true) {
        checkThread();
        slots = readSlots(thread);
        if (performance.now() - lastProgress > 60000) throw new Error("超过一分钟未发现新消息或滚动进展，未生成文件。请等待页面稳定后重试。");
        const match = mergeSlots(slots, order, positions);
        if (match === "prepended") {
          if (previousOrders.length >= 3) throw new Error("较早历史持续插入，未能确认对话开头。请等待后重试。");
          previousOrders.push(order.splice(0));
          positions.clear();
          records.clear();
          firstAtTop = await waitAtTop();
          pendingSince = unmatchedSince = lastAdvance = recovery = undefined;
          lastBottom = "";
          continue;
        }
        if (!match) {
          const now = performance.now();
          unmatchedSince ??= now;
          pendingSince = undefined;
          lastBottom = "";
          // Moving the viewport while the list is loading can restart the update.
          if (now - unmatchedSince >= 5000) {
            const { top, y, bottom } = scrollState(scroller, reversed);
            const checkpoint = lastAdvance && slots.find(({ key }) => key === lastAdvance.anchorKey);
            const oldTop = checkpoint ? y + measureSlot(checkpoint.element).top - lastAdvance.anchorTop : lastAdvance?.from;
            const rewind = Math.max(top, oldTop ?? y);
            if (recovery || !lastAdvance?.distance || y - rewind < 1) {
              throw new Error("历史消息出现缺口或顺序发生变化。请先滚到对话顶部，等待加载后重新导出。");
            }
            recovery = {
              end: Math.min(bottom, rewind + lastAdvance.distance),
              step: Math.max(12, Math.floor(lastAdvance.distance / 2)),
            };
            unmatchedSince = now;
            setScroll(rewind);
          }
          await pause(130);
          continue;
        }
        unmatchedSince = undefined;
        const viewport = scrollViewport(scroller);
        const previousSize = records.size;
        const { pending, unmounted, entries } = readVisible(slots, thread, records, viewport);
        pendingSince = pending ? pendingSince ?? performance.now() : undefined;
        if (performance.now() > nextProgress) {
          progress([...records.values()].reduce((sum, roles) => sum + roles.length, 0));
          nextProgress = performance.now() + 450;
        }

        const { y, bottom } = scrollState(scroller, reversed);
        if (records.size > previousSize || y > furthest) {
          furthest = Math.max(furthest, y);
          lastProgress = performance.now();
        }
        if (pendingSince !== undefined) {
          if (performance.now() - pendingSince >= 5000) {
            const missing = unmounted ? `当前可见区域有 ${unmounted} 个对话轮次` : "当前可见区域有图片";
            throw new Error(`${missing}仍未加载完成，未生成文件。请等待页面加载后重试。`);
          }
          await pause(130);
          continue;
        }

        const atBottom = bottom - y < 1;
        if (atBottom) {
          const signature = JSON.stringify([bottom, order.length, records.size, slots.at(-1)?.key]);
          if (signature !== lastBottom || !slots.length) stableSince = performance.now();
          lastBottom = signature;
          if (performance.now() - stableSince < 1100) {
            await pause(130);
            continue;
          }
        }
        if (!(viewport.bottom > viewport.top)) throw new Error("对话滚动区域不可见。");
        await visit(entries, resolveBatch, checkThread);
        checkThread();
        const after = scrollState(scroller, reversed);
        if (atBottom) {
          const current = readSlots(thread);
          if (after.bottom === bottom && after.bottom - after.y < 1 &&
              current.length === slots.length && current.every(({ key }, index) => key === slots[index].key)) break;
          lastBottom = "";
          continue;
        }
        lastBottom = "";
        if (recovery && after.y >= recovery.end - 1) recovery = undefined;
        const step = Math.min(recovery?.step ?? Infinity, Math.max(12, Math.floor((viewport.bottom - viewport.top) * .7)));
        const next = Math.min(after.bottom, after.y + step);
        const checkpointKey = entries.at(-1)?.key;
        const checkpoint = slots.find(({ key, element }) => key === checkpointKey && element.isConnected);
        lastAdvance = {
          from: after.y,
          distance: next - after.y,
          anchorKey: checkpoint?.key,
          anchorTop: checkpoint && measureSlot(checkpoint.element).top,
        };
        setScroll(next);
        await pause(130);
      }

      for (const previous of previousOrders) {
        const offset = positions.get(previous[0].key);
        if (offset === undefined || previous.some(({ key }, index) => order[offset + index]?.key !== key)) {
          throw new Error("重新检查对话开头后，历史轮次仍出现缺口或顺序变化，未生成文件。");
        }
      }
      const missing = order.filter(({ key }) => !records.has(key));
      if (missing.length) {
        throw new Error(`检测到 ${missing.length} 个对话轮次没有可读取的消息，未导出。请等待加载后重试。`);
      }
      const numbered = order.length > 0 && order.every(({ index }) => index !== null);
      if (numbered && !numberedFromStart(order)) {
        throw new Error("检测到对话轮次编号有缺口。请先滚到对话顶部，等待加载后重新导出。");
      }
      if (records.get(order[0]?.key)?.[0] !== "user") throw new Error("无法确认对话开头的用户消息，请先加载较早历史后重试。");
      progress([...records.values()].reduce((sum, roles) => sum + roles.length, 0));
      return selectMessages(order, records, ranges, options.answersOnly);
    } finally {
      if (scroller.isConnected) {
        await pause(40);
        const { bottom } = scrollState(scroller, reversed);
        if (!reversed && initialFirst === firstAtTop) {
          setScroll(initial.y);
        } else {
          setScroll(bottom - (initial.bottom - initial.y));
          if (anchor?.element.isConnected) setScroll(scroller.scrollTop + measureSlot(anchor.element).top - anchorTop);
        }
      }
    }
  };
})();
