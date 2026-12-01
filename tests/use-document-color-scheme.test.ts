// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocumentColorScheme } from "@/components/theme/use-document-color-scheme";

// The agent/admin ThemeProvider (and its pre-paint ThemeScript) express dark
// mode as a `dark` class on <html>; the customer portal strips it again. The
// Toaster lives outside any provider, so it reads that class through this hook.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  return createElement("span", { id: "scheme" }, useDocumentColorScheme());
}

describe("useDocumentColorScheme", () => {
  let container: HTMLElement;
  let root: Root;

  const shown = () => container.querySelector("#scheme")?.textContent;

  beforeEach(() => {
    document.documentElement.className = "";
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.className = "";
  });

  it("reports light when <html> has no dark class", async () => {
    await act(async () => root.render(createElement(Probe)));
    expect(shown()).toBe("light");
  });

  it("reports dark when <html> already carries the dark class", async () => {
    document.documentElement.classList.add("dark");
    await act(async () => root.render(createElement(Probe)));
    expect(shown()).toBe("dark");
  });

  it("follows the class as the theme provider toggles it", async () => {
    await act(async () => root.render(createElement(Probe)));

    await act(async () => {
      document.documentElement.classList.add("dark");
    });
    await vi.waitFor(() => expect(shown()).toBe("dark"));

    await act(async () => {
      document.documentElement.classList.remove("dark");
    });
    await vi.waitFor(() => expect(shown()).toBe("light"));
  });

  it("ignores unrelated classes on <html>", async () => {
    document.documentElement.classList.add("font-sans", "darker");
    await act(async () => root.render(createElement(Probe)));
    expect(shown()).toBe("light");
  });

  it("renders light on the server, where there is no document", () => {
    document.documentElement.classList.add("dark");
    expect(renderToString(createElement(Probe))).toContain(">light<");
  });
});
