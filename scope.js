(() => {
  "use strict";

  const exporter = globalThis.ChatGPTConversationExporter ||= {};

  exporter.markConversation = function markConversation(slots, marker, turnValue = () => "turn") {
    const root = document.documentElement;
    const previous = new Map();

    function mark(node, value) {
      if (previous.has(node)) return;
      previous.set(node, node.getAttribute(marker));
      node.setAttribute(marker, value);
    }

    for (const slot of slots) {
      mark(slot.element, turnValue(slot));
      for (let node = slot.element.parentElement; node && node !== root; node = node.parentElement) mark(node, "path");
    }
    mark(root, "active");
    return () => {
      for (const [node, value] of previous) {
        if (value === null) node.removeAttribute(marker);
        else node.setAttribute(marker, value);
      }
    };
  };
})();
