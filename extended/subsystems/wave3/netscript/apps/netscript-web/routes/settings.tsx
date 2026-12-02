import SettingsForm from '@app/islands/SettingsForm.tsx';
import { appTheme } from '@app/lib/theme.ts';
import { readScaffoldCapabilities } from '@app/lib/scaffold-capabilities.ts';
import { appRoutes } from '@app/router.ts';
import { definePage } from '@app/utils.ts';

export const settingsPage = definePage().withRoute(appRoutes.settings)
  .withMeta(() => ({ title: 'wave3-chirper — Settings' }))
  .withLayer('settings', SettingsForm, {
    loader: async (ctx) => {
      const capabilities = await readScaffoldCapabilities(ctx.req, undefined, 'configuration');
      return {
        projectName: 'wave3-chirper',
        appName: 'netscript-web',
        theme: appTheme().label,
        capabilities,
        auth: capabilities.find((item) => item.id === 'auth')!,
      };
    },
  })
  .withLayout((slots) => slots.settings()).build();
export const { default: page } = settingsPage;
export { page as default };
