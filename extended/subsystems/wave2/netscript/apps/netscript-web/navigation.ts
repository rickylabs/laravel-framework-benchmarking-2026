import { appRoutes } from '@app/router.ts';

export type NavigationMatch = 'exact' | 'prefix';

export interface NavigationItem {
  readonly href: string;
  readonly label: string;
  readonly match: NavigationMatch;
  readonly developmentOnly?: boolean;
}

export const appNavigation: readonly NavigationItem[] = [
  { href: appRoutes.home.href(), label: 'Timeline', match: 'exact' },
  { href: '/stream', label: 'Activity Stream', match: 'exact' },
];

export const chromelessRoutePrefixes: readonly string[] = [
  appRoutes.design.href(),
  appRoutes.signIn.href(),
];

function isUnderPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isCurrentNavigation(item: NavigationItem, pathname: string): boolean {
  return item.match === 'exact' ? pathname === item.href : isUnderPrefix(pathname, item.href);
}

export function rendersAppChrome(pathname: string): boolean {
  return !chromelessRoutePrefixes.some((prefix) => isUnderPrefix(pathname, prefix));
}

export function visibleNavigation(): readonly NavigationItem[] {
  return appNavigation.filter((item) =>
    !item.developmentOnly || import.meta.env.MODE === 'development'
  );
}
