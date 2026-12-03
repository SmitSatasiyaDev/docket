"use client";

import {
  cloneElement,
  isValidElement,
  type ReactNode,
  type Ref,
  use,
  useMemo,
} from "react";
import { cn } from "@/lib/utils";

interface SlotProps extends React.HTMLAttributes<HTMLElement> {
  children?: ReactNode;
  ref?: Ref<HTMLElement>;
}

function composeRefs<T>(...refs: Array<Ref<T> | null | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (typeof ref === "function") {
        ref(node);
      } else if (ref && "current" in ref) {
        (ref as { current: T | null }).current = node;
      }
    }
  };
}

const REACT_LAZY_TYPE = Symbol.for("react.lazy");

/** A Server Component's element can reach this Client Component as a lazy
 * reference (`$$typeof: react.lazy`) instead of a plain element: the Flight
 * client wraps an element in one while a chunk it depends on is unresolved
 * (in `next dev`, its debug owner/stack chunks). `isValidElement` is false for
 * it, so without unwrapping, SSR emits the child unmerged while the client —
 * where the chunk has resolved — merges, and hydration mismatches. `use()`
 * reads the chunk's thenable, suspending only if it is still pending. A plain
 * `React.lazy()` object has a non-thenable payload (`use()` would throw
 * "unsupported type"), so it is returned as-is for React to resolve itself. */
function unwrapLazy(node: ReactNode): ReactNode {
  let current = node;
  while (
    typeof current === "object" &&
    current !== null &&
    (current as { $$typeof?: symbol }).$$typeof === REACT_LAZY_TYPE
  ) {
    const payload = (
      current as unknown as { _payload?: PromiseLike<ReactNode> }
    )._payload;
    if (typeof payload?.then !== "function") {
      break;
    }
    current = use(payload);
  }
  return current;
}

/** Merges its props onto a single child instead of rendering a DOM node, backing
 * `asChild` without a radix-ui dependency; both refs are composed. That composed
 * ref must stay memoized — callers like Floating UI's `refs.setReference` set
 * state on every ref call, so a fresh identity per render loops forever. */
export function Slot({
  children: rawChildren,
  className,
  ref,
  ...props
}: SlotProps) {
  // `use` may run conditionally; `useMemo` below must still run every render.
  const children = unwrapLazy(rawChildren);

  const childRef = isValidElement(children)
    ? ((children.props as { ref?: Ref<HTMLElement> }).ref ?? null)
    : null;

  // composeRefs must stay referentially stable while its inputs don't change —
  // the whole point of this memo.
  const composedRef = useMemo(
    () => composeRefs(ref, childRef),
    [ref, childRef]
  );

  if (!isValidElement(children)) {
    return children;
  }

  const childProps = children.props as Record<string, unknown>;

  return cloneElement(children, {
    ...props,
    ...childProps,
    className: cn(className, childProps.className as string | undefined),
    ref: composedRef,
  } as React.Attributes);
}
