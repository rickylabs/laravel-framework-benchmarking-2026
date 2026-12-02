# netscript-deno-web web layer

## One-screen path

Before manually constructing this path, run
`netscript generate resource <resource> --procedure <query> --client <service> --partial --app <app>`.

`contract → createQueryFactories → definePage layers → QueryIsland/useMutation → live stream`

1. The contract owns request, response, and error shapes.
2. `createQueryFactories` derives one client/query vocabulary from that contract.
3. `definePage` layers keep policy, loading, telemetry, partials, and server-rendered layout
   explicit.
4. `QueryIsland` hydrates only the interactive region; `useMutation` invalidates the canonical query
   keys.
5. A live stream updates the same cache instead of creating a second state model.

Add a real service contract first, then follow the architecture below without inventing a parallel
client or state layer.

Use `routes/(_components)/dashboard-view.tsx` and `components/ui/mod.ts` for app-owned composition.
The ownership rules are rendered at `/design/composition`.

## Copy this architecture / delete this sample data

**Copy:** contract-derived query factories, named page layers, server/island boundaries, mutation
invalidation, partial refresh, live-stream cache updates, and app-owned UI primitives.

**Delete or replace:** sample records, example names and labels, seeded statuses, explanatory demo
controls, and any domain prose that is not true for your product.
