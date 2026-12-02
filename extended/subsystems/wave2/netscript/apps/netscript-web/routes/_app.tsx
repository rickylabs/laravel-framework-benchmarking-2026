import { define } from '@app/utils.ts';
import { appTheme } from '@app/lib/theme.ts';

const THEME_INIT_SCRIPT =
  `(function(){var t;try{t=localStorage.getItem('ns-theme')}catch(e){}if(t!=='light'&&t!=='dark'){t='light'}document.documentElement.setAttribute('data-scheme',t)})()`;

export default define.page(function AppShell({ Component, state }) {
  const { preset, previewStylesheet } = state.themePreview ?? appTheme();
  return (
    <html
      lang='en'
      data-theme={preset.language}
      data-scheme='light'
      data-density={preset.density}
      data-flavor={preset.flavor ?? undefined}
    >
      <head>
        <meta charSet='utf-8' />
        <meta name='viewport' content='width=device-width, initial-scale=1.0' />
        <meta
          name='description'
          content='Chirper timeline built on NetScript Fresh 2 SSR, client island hydration, progressive streaming, and SSE live updates.'
        />
        <title>Chirper — NetScript Fresh 2</title>
        <link rel='icon' href='data:,' />
        {previewStylesheet && <link href={previewStylesheet} rel='stylesheet' />}
        {
          // deno-lint-ignore react-no-danger
          <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        }
      </head>
      <body f-client-nav={!previewStylesheet}>
        <a href='#workspace-content' class='ns-skip-link'>Skip to main content</a>
        <Component />
      </body>
    </html>
  );
});
