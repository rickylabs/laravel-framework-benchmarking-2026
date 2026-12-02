window.chirperSyncFilter = () => {
  const el = document.querySelector('[data-testid="filter-input"]');
  return el ? el.value : "";
};

(() => {
  const startSse = () => {
    const liveFeed = document.querySelector('[data-testid="live-feed"]');
    if (
      !liveFeed || liveFeed.dataset.sseBound === "1" ||
      typeof EventSource === "undefined"
    ) {
      return;
    }
    liveFeed.dataset.sseBound = "1";
    const es = new EventSource("/events");
    es.onmessage = (ev) => {
      try {
        const target = document.querySelector('[data-testid="live-feed"]');
        if (!target) return;
        const msg = JSON.parse(ev.data);
        const li = document.createElement("li");
        li.textContent = msg.author
          ? `${msg.text} — ${msg.author}`
          : String(msg.text || "");
        target.appendChild(li);
      } catch {
        // ignore keepalive/malformed
      }
    };
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startSse);
  } else {
    startSse();
  }
})();
