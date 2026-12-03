import { type ComponentChildren, type VNode } from "preact";
import { Suspense } from "preact/compat";
import { renderToReadableStream } from "preact-render-to-string/stream";

type PromiseState<T> =
  | { status: "pending"; promise: Promise<T> }
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; reason: unknown };

const promiseStateCache = new WeakMap<Promise<unknown>, PromiseState<unknown>>();

export function usePromise<T>(promise: Promise<T>): T {
  let state = promiseStateCache.get(promise) as PromiseState<T> | undefined;
  if (!state) {
    state = { status: "pending", promise };
    promiseStateCache.set(promise, state);
    promise.then(
      (value) => {
        promiseStateCache.set(promise, { status: "fulfilled", value });
      },
      (reason: unknown) => {
        promiseStateCache.set(promise, { status: "rejected", reason });
      },
    );
  }
  if (state.status === "fulfilled") return state.value;
  if (state.status === "rejected") throw state.reason;
  throw state.promise;
}

export interface DeferredProps<T> {
  promise: Promise<T>;
  fallback?: ComponentChildren;
  children: (data: T) => ComponentChildren;
}

function DeferredInner<T>({ promise, children }: { promise: Promise<T>; children: (data: T) => ComponentChildren }) {
  const data = usePromise(promise);
  return <>{children(data)}</>;
}

export function Deferred<T>({ promise, fallback, children }: DeferredProps<T>) {
  return (
    <Suspense fallback={fallback ?? null}>
      <DeferredInner promise={promise}>{children}</DeferredInner>
    </Suspense>
  );
}

export function createStreamingResponse(vnode: VNode, status = 200): Response {
  const stream = renderToReadableStream(vnode);
  return new Response(stream, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-content-type-options": "nosniff",
    },
  });
}
