"use client";

import {
  CheckCircleIcon,
  InfoIcon,
  SpinnerIcon,
  WarningIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { useDocumentColorScheme } from "@/components/theme/use-document-color-scheme";

// Intentionally not daisyUI's `toast`, which is only a stacking container with
// no surface of its own — and Sonner owns the whole toast DOM regardless. Its
// theming hook is CSS variables, so the theme tokens go straight in below.
// The Toaster is mounted in the root layout, outside ThemeProvider, so its
// light/dark follows the `dark` class on <html> rather than the OS setting.
const Toaster = ({ ...props }: ToasterProps) => {
  const theme = useDocumentColorScheme();

  return (
    <Sonner
      className="toaster group"
      icons={{
        success: <CheckCircleIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <WarningIcon className="size-4" />,
        error: <XCircleIcon className="size-4" />,
        loading: <SpinnerIcon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--base-100)",
          "--normal-text": "var(--base-content)",
          "--normal-border": "var(--base-300)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      theme={theme}
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
