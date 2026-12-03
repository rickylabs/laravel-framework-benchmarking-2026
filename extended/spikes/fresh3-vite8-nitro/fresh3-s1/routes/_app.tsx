import { app } from "./$_app.ts";
import "../assets/styles.css";
import "../assets/design.css";
import "../assets/workspace.css";

const THEME_INIT_SCRIPT =
  `(function(){var t;try{t=localStorage.getItem('ns-theme')}catch(e){}if(t!=='light'&&t!=='dark'){t='light'}document.documentElement.setAttribute('data-scheme',t)})()`;

export default app(function AppShell({ children }) {
  return (
    <html
      lang="en"
      data-theme="studio-utility"
      data-scheme="light"
      data-density="compact"
    >
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <meta
          name="description"
          content="Chirper timeline built on Fresh 3 + Vite 8 + Nitro v3 SSR, client island hydration, progressive streaming, and SSE live updates."
        />
        <title>Chirper — Fresh 3 + Vite 8 + Nitro v3</title>
        <link rel="icon" href="data:," />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body f-client-nav>
        <a href="#workspace-content" class="ns-skip-link">
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  );
});
