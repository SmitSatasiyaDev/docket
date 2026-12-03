import {
  type ComponentType,
  createElement,
  lazy,
  type ReactNode,
  Suspense,
} from "react";
import { renderToString } from "react-dom/server";
import { prerender } from "react-dom/static";
import { describe, expect, it } from "vitest";
import { Slot } from "@/lib/slot";

const REACT_LAZY_TYPE = Symbol.for("react.lazy");

// Mirrors what the Flight client hands a Client Component for an element it
// could not finish parsing yet: `{ $$typeof: react.lazy, _payload: chunk }`,
// where the chunk is a thenable that React's `use()` reads. In `next dev` the
// element's debug owner/stack chunks (`$3a3`, `$3b8`) arrive later than the
// element itself, which is what makes the element "blocked".
function flightChunk<T>(initial?: T) {
  const listeners: Array<(v: T) => void> = [];
  const chunk = {
    status: initial === undefined ? "pending" : "fulfilled",
    value: initial,
    reason: null as unknown,
    // biome-ignore lint/suspicious/noThenProperty: a thenable is exactly what a Flight chunk is
    then(resolve: (v: T) => void) {
      if (chunk.status === "fulfilled") {
        resolve(chunk.value as T);
      } else {
        listeners.push(resolve);
      }
    },
  };
  return {
    chunk,
    resolve(v: T) {
      chunk.status = "fulfilled";
      chunk.value = v;
      for (const listener of listeners) {
        listener(v);
      }
    },
  };
}

function lazyOf(chunk: unknown) {
  return {
    $$typeof: REACT_LAZY_TYPE,
    _payload: chunk,
    _init: (c: { value: unknown }) => c.value,
  } as unknown as ReactNode;
}

// Same props Button hands Slot when `asChild` is set. A variable, not a
// literal, so `data-*` attributes don't trip excess-property checks.
const buttonProps = {
  className: "btn btn-outline",
  "data-slot": "button",
  "data-variant": "outline",
};

function slot(child: ReactNode) {
  return createElement(Slot, buttonProps, child);
}

const anchor = () =>
  createElement("a", { download: true, href: "/api/account/export" }, "Go");

describe("Slot with lazy children (Flight blocked element)", () => {
  it("merges props onto an already-fulfilled lazy child during SSR", () => {
    const html = renderToString(slot(lazyOf(flightChunk(anchor()).chunk)));

    expect(html).toContain('class="btn btn-outline"');
    expect(html).toContain('data-slot="button"');
    expect(html).toContain('data-variant="outline"');
    expect(html).toContain('href="/api/account/export"');
  });

  it("matches the output for the same element passed directly", () => {
    const viaLazy = renderToString(slot(lazyOf(flightChunk(anchor()).chunk)));
    const direct = renderToString(slot(anchor()));

    expect(viaLazy).toBe(direct);
  });

  it("waits for a pending lazy child, then merges props", async () => {
    const { chunk, resolve } = flightChunk<ReturnType<typeof anchor>>();
    const pending = prerender(
      createElement(Suspense, { fallback: "loading" }, slot(lazyOf(chunk)))
    );
    resolve(anchor());

    const { prelude } = await pending;
    const html = await new Response(prelude).text();

    expect(html).toContain('class="btn btn-outline"');
    expect(html).toContain('data-slot="button"');
    expect(html).not.toContain("loading");
  });

  it("still lets the child's own className and props win", () => {
    const own = createElement("a", { className: "own", "data-slot": "mine" });
    const html = renderToString(slot(lazyOf(flightChunk(own).chunk)));

    expect(html).toContain('class="btn btn-outline own"');
    expect(html).toContain('data-slot="mine"');
  });

  it("leaves a plain React.lazy child (non-thenable payload) for React to render", async () => {
    // `React.lazy()` objects carry `{ _status, _result }` in `_payload`, not a
    // thenable, so `use()` would throw "unsupported type" on it.
    const lazyChild = lazy(() =>
      Promise.resolve({ default: "from lazy" as unknown as ComponentType })
    ) as unknown as ReactNode;

    const { prelude } = await prerender(
      createElement(Suspense, { fallback: "loading" }, slot(lazyChild))
    );
    const html = await new Response(prelude).text();

    expect(html).toContain("from lazy");
  });
});
