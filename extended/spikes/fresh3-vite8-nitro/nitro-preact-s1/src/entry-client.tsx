import { hydrate } from "preact";
import "@app/assets/styles.css";
import "@app/assets/design.css";
import "@app/assets/workspace.css";
import ChirpFeed from "./ChirpFeed.tsx";
import SidebarToggle from "./ui/SidebarToggle.tsx";
import ThemeToggle from "./ui/ThemeToggle.tsx";
import type { S1Chirp } from "@app/lib/chirps.ts";

function mountIslands() {
  const feedHost = document.querySelector<HTMLElement>('[data-island="chirp-feed"]');
  if (feedHost) {
    const dataEl = document.getElementById("__INITIAL_CHIRPS__");
    const initialChirps: S1Chirp[] = dataEl?.textContent ? JSON.parse(dataEl.textContent) : [];
    hydrate(<ChirpFeed initialChirps={initialChirps} />, feedHost);
  }
  const sidebarHost = document.querySelector<HTMLElement>('[data-island="sidebar-toggle"]');
  if (sidebarHost) {
    hydrate(<SidebarToggle />, sidebarHost);
  }
  const themeHost = document.querySelector<HTMLElement>('[data-island="theme-toggle"]');
  if (themeHost) {
    hydrate(<ThemeToggle />, themeHost);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", mountIslands, { once: true });
} else {
  mountIslands();
}
