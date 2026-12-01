// @vitest-environment happy-dom
import { act, type ComponentProps, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ChartConfig, ChartContainer } from "@/components/ui/chart";

// components/ui/chart.tsx styles Recharts' SVG through attribute selectors
// ([stroke='#ccc'] on grid lines) and `.recharts-*` class names, because
// daisyUI has no chart component. A Recharts upgrade that renames either
// silently drops those overrides, so pin the DOM contract they rely on.
// Recharts 3 only emits the SVG after effects run (a server render is an empty
// wrapper), so this mounts a fixed-size chart in a DOM.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const config: ChartConfig = {
  open: { label: "Open", color: "var(--chart-1)" },
};

const data = [
  { agent: "Ada", open: 3 },
  { agent: "Grace", open: 5 },
];

describe("Recharts DOM contract used by components/ui/chart.tsx", () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function mountBarChart() {
    await act(async () =>
      root.render(
        createElement(
          BarChart,
          { data, height: 200, width: 400 },
          createElement(CartesianGrid, { vertical: false }),
          createElement(XAxis, { dataKey: "agent" }),
          createElement(YAxis),
          createElement(Bar, {
            dataKey: "open",
            fill: "var(--color-open)",
            isAnimationActive: false,
          })
        )
      )
    );
  }

  it("renders the surface, axis ticks and bars chart.tsx targets", async () => {
    await mountBarChart();

    expect(container.querySelector(".recharts-surface")).not.toBeNull();
    expect(
      container.querySelector("text.recharts-cartesian-axis-tick-value")
    ).not.toBeNull();
    expect(container.querySelector(".recharts-bar-rectangle")).not.toBeNull();
  });

  it("keeps the #ccc stroke on grid lines that chart.tsx overrides", async () => {
    await mountBarChart();

    expect(
      container.querySelector(".recharts-cartesian-grid line[stroke='#ccc']")
    ).not.toBeNull();
  });
});

describe("ChartContainer", () => {
  it("scopes the series colour variables to its own chart id", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () =>
      root.render(
        createElement(
          ChartContainer,
          // `children` is a required prop, which createElement's third
          // argument does not satisfy for a typed component.
          { config, id: "scoped" } as ComponentProps<typeof ChartContainer>,
          createElement(BarChart, { data })
        )
      )
    );

    const style = container.querySelector("style")?.textContent ?? "";
    expect(
      container.querySelector("[data-chart='chart-scoped']")
    ).not.toBeNull();
    expect(style).toContain("[data-chart=chart-scoped]");
    expect(style).toContain("--color-open: var(--chart-1);");

    act(() => root.unmount());
    container.remove();
  });
});
