import { Partial } from "fresh/runtime";
import { layout } from "./$_layout.ts";
import ThemeToggle from "@app/islands/ui/ThemeToggle.tsx";
import SidebarToggle from "@app/islands/ui/SidebarToggle.tsx";
import { Breadcrumb, SidebarShell } from "@app/components/ui/mod.ts";
import { appTheme } from "@app/lib/theme.ts";

function navIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z" />
    </svg>
  );
}

const navigation = [
  { href: "/", label: "Timeline" },
  { href: "/stream", label: "Activity Stream" },
];

export default layout(function RootLayout({ Component, url }) {
  const current = navigation.find((item) => item.href === url.pathname)?.label ?? "Timeline";
  return (
    <Partial name="page">
      <SidebarShell
        pathname={url.pathname}
        contentId="workspace-content"
        navigation={[
          {
            label: "Chirper",
            items: navigation.map((item) => ({
              ...item,
              icon: navIcon(),
            })),
          },
        ]}
        brand={
          <a class="workspace-brand" href="/">
            <span class="workspace-mark" aria-hidden="true">
              N
            </span>
            Chirper
          </a>
        }
        topbarStart={
          <>
            <SidebarToggle />
            <Breadcrumb items={[{ label: "Chirper", href: "/" }, { label: current }]} />
          </>
        }
        topbarEnd={<ThemeToggle />}
        footer={
          <div class="ns-dashboard__sidebar-env">
            <span>{appTheme().label}</span>
          </div>
        }
      >
        <Component />
      </SidebarShell>
    </Partial>
  );
});
