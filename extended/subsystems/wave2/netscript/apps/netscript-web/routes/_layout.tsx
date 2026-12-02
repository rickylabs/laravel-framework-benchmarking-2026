import { Partial } from 'fresh/runtime';
import ThemeToggle from '@app/islands/ui/ThemeToggle.tsx';
import SidebarToggle from '@app/islands/ui/SidebarToggle.tsx';
import { Breadcrumb, SidebarShell } from '@app/components/ui/mod.ts';
import { isCurrentNavigation, rendersAppChrome, visibleNavigation } from '@app/navigation.ts';
import { appRoutes } from '@app/router.ts';
import { appTheme } from '@app/lib/theme.ts';
import { define } from '@app/utils.ts';

function navIcon() {
  return (
    <svg
      width='16'
      height='16'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      stroke-width='1.5'
      stroke-linecap='round'
      stroke-linejoin='round'
      aria-hidden='true'
    >
      <path d='M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z' />
    </svg>
  );
}

export default define.layout(function RootLayout({ Component, url }) {
  if (!rendersAppChrome(url.pathname)) {
    return (
      <Partial name='page'>
        <Component />
      </Partial>
    );
  }
  const navigation = visibleNavigation();
  const current = navigation.find((item) => isCurrentNavigation(item, url.pathname))?.label ??
    'Timeline';
  return (
    <Partial name='page'>
      <SidebarShell
        pathname={url.pathname}
        contentId='workspace-content'
        navigation={[
          {
            label: 'Chirper',
            items: navigation.map((item) => ({
              ...item,
              icon: navIcon(),
              matchPrefix: item.match === 'prefix',
            })),
          },
        ]}
        brand={
          <a class='workspace-brand' href={appRoutes.home.href()}>
            <span class='workspace-mark' aria-hidden='true'>N</span>Chirper
          </a>
        }
        topbarStart={
          <>
            <SidebarToggle />
            <Breadcrumb
              items={[{ label: 'Chirper', href: appRoutes.home.href() }, { label: current }]}
            />
          </>
        }
        topbarEnd={<ThemeToggle />}
        footer={
          <div class='ns-dashboard__sidebar-env'>
            <span>{appTheme().label}</span>
          </div>
        }
      >
        <Component />
      </SidebarShell>
    </Partial>
  );
});
