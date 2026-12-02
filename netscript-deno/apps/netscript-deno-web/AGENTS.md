# NetScript dashboard conventions

Before implementing a real data screen in **netscript-deno-web**, inspect these local canonical
examples:

- `routes/examples/orders/[id].tsx` - typed dynamic path binding and bound-reference href generation
- `routes/(_components)/dashboard-view.tsx` - server-rendered dashboard composition and app-owned
  blocks
- `components/ui/mod.ts` - the app-owned Button, Input, Card, Badge, and other UI exports
- `/design/composition` - the live L0-L4 ownership and layout guide

## Default architecture

Before manually constructing this path, run
`netscript generate resource <resource> --procedure <query> --client <service> --partial --app <app>`.

Before hand-writing a service request or probing it with curl, follow the MCP path:
`list_api_services` to discover the live service name, `list_service_operations` to select an
operation, then `get_operation_schema` for its request and response contract.

1. Start from the service contract and derive the client **and query factories** in the
   resource-local `(_lib)` module.
2. Compose the route with typed route state, `withResource`, and `definePage` layers; keep
   non-interactive regions server-rendered.
3. Hydrate only interactive regions with `QueryIsland`, and use `useMutation` with canonical query
   keys.
4. Add a live stream only where the screen needs live state; preserve the same contract and
   query-key vocabulary.
5. Use `withForm` for route-bound validated mutations unless a client-only form is justified.

Do not hand-write Button, Input, Card, or Badge equivalents. Use:

- `netscript ui:add page <path> --island` to create a typed Fresh route, a colocated hydrating
  island, and its query-loader seam.
- `netscript ui:add island <Name> --query` to create a named `QueryIsland`-based interactive
  surface.
- `netscript ui:add data-table` to copy the app-owned DataTable component and styles.

## Copy versus delete

Copy the contract-to-query flow, page layers, island boundary, mutation/query-key pattern, partial
refresh, live-stream boundary, and app-owned UI composition. Delete or replace the example records,
labels, service-specific prose, and demonstration-only controls. Before finishing, record which
canonical surfaces you used or deliberately rejected. A page-sized island requires an explicit
reason.

## Look and feel

Every page shares one theme and one chrome. Apply theme changes app-wide.

- **Theme:** `assets/theme-preset.json` names the app's one preset (Studio Utility for new apps),
  and `routes/_app.tsx` stamps it on `<html>`. Switch it with `netscript ui:apply --preset <id>`, or
  follow the theme guide to create a semantic override file, register it under `override` in the
  token config when one exists, and run `netscript tokens build`. Never hand-edit the generated
  token files, and never set tokens or `data-theme` on a page wrapper.
- **Chrome:** `routes/_layout.tsx` renders the top bar and theme toggle around every page. Its links
  are `appNavigation` in `navigation.ts`: `netscript ui:add page <path>` links a one-segment page,
  `--nav` links a nested one, and `--no-nav` skips the link. Never copy a header or theme toggle
  into a page.

Before changing the theme or the chrome, call MCP `get_doc` with slug
`web-layer/how-to/theme-your-app`. For routes, islands, and registry components, use slug
`web-layer/how-to/customize-fresh-ui`.
