(() => {
  const input = document.querySelector('[data-testid="filter-input"]');
  const countEl = document.querySelector('[data-testid="visible-count"]');
  const items = Array.from(
    document.querySelectorAll('[data-testid="chirp-item"]'),
  );
  const liveFeed = document.querySelector('[data-testid="live-feed"]');

  const applyFilter = () => {
    if (!input || !countEl) return;
    const q = input.value.trim().toLowerCase();
    let visible = 0;
    for (const item of items) {
      const hay = item.dataset.search || item.textContent.toLowerCase();
      const show = q === "" || hay.includes(q);
      item.hidden = !show;
      if (show) visible += 1;
    }
    countEl.textContent = String(visible);
  };

  if (input) {
    input.addEventListener("input", applyFilter);
    applyFilter();
  }

  if (liveFeed && typeof EventSource !== "undefined") {
    const es = new EventSource("/events");
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        const li = document.createElement("li");
        li.textContent = msg.author
          ? `${msg.text} — ${msg.author}`
          : String(msg.text || "");
        liveFeed.appendChild(li);
      } catch {
        // ignore malformed chunk
      }
    };
  }
})();
