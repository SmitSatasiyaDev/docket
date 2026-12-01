import { type ComponentProps, createElement } from "react";
import { Button, Link, Text } from "react-email";
import { describe, expect, it } from "vitest";
import { createEmailStyles, EmailLayout } from "@/lib/email/components/layout";
import { renderEmailTemplate } from "@/lib/email/renderer";

// Every transactional email goes through renderEmailTemplate -> render() as
// re-exported by react-email, with components from react-email. This renders the shared layout with the same
// building blocks the templates use, so a render or component upgrade that
// changes the output contract fails here instead of in a customer's inbox.

const styles = createEmailStyles("#384959");

function sampleEmail(subject: string) {
  // createElement's typings want `children` inside props for a component that
  // requires it, while Biome forbids passing it as a prop, so the props are
  // typed as the component's and the children go positionally.
  const props = {
    preview: "Preview line",
    productName: "Docket Test",
    logoUrl: null,
  } as ComponentProps<typeof EmailLayout>;
  return createElement(
    EmailLayout,
    props,
    createElement(Text, { style: styles.paragraph }, `Subject: ${subject}`),
    createElement(
      Button,
      { href: "https://help.example.com/t/abc", style: styles.button },
      "View Your Ticket"
    ),
    createElement(
      Link,
      { href: "https://help.example.com/my", style: styles.link },
      "https://help.example.com/my"
    )
  );
}

describe("renderEmailTemplate", () => {
  it("resolves to a full HTML document string", async () => {
    const html = await renderEmailTemplate(sampleEmail("Printer jam"));
    expect(typeof html).toBe("string");
    expect(html.startsWith("<!DOCTYPE html")).toBe(true);
    expect(html).toContain("Printer jam");
    expect(html).toContain("Preview line");
    expect(html).toContain("Docket Test");
  });

  it("keeps the button and link targets intact", async () => {
    const html = await renderEmailTemplate(sampleEmail("x"));
    expect(html).toContain('href="https://help.example.com/t/abc"');
    expect(html).toContain('href="https://help.example.com/my"');
    expect(html).toContain("View Your Ticket");
  });

  it("escapes customer-supplied text such as a ticket subject", async () => {
    const html = await renderEmailTemplate(
      sampleEmail('<script>alert("x")</script>')
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
