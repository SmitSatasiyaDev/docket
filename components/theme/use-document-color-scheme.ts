"use client";

import { useSyncExternalStore } from "react";

export type DocumentColorScheme = "light" | "dark";

// Dark mode is expressed as a `dark` class on <html>: ThemeScript sets it
// before first paint and ThemeProvider keeps it in sync (light / dark / auto),
// while ThemeResetScript strips it on the customer portal, which is always
// light. Components rendered outside ThemeProvider (the root-layout Toaster)
// can't use its context — `useTheme` throws there — so they read the document.

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}

function getSnapshot(): DocumentColorScheme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

// No document on the server: render light and let hydration pick up the class.
function getServerSnapshot(): DocumentColorScheme {
  return "light";
}

export function useDocumentColorScheme(): DocumentColorScheme {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
