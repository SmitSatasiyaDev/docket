import { describe, expect, it } from "vitest";
import {
  htmlToRichTextJson,
  isRichTextEmpty,
  richTextToHtml,
  richTextToPlainText,
  textToRichTextJson,
} from "@/lib/rich-text";

// Replies are stored as Tiptap JSON. Anything that puts a reply into a text
// context (email bodies, push notifications, list previews) has to flatten it
// first. Getting this wrong means customers receive a wall of raw JSON.

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

describe("richTextToPlainText", () => {
  it("extracts the text from a Tiptap document", () => {
    expect(richTextToPlainText(doc("Hello there"))).toBe("Hello there");
  });

  it("never returns anything that looks like raw JSON", () => {
    // The failure this guards against: an email that reads
    // {"type":"doc","content":[...]} instead of the customer's message.
    const out = richTextToPlainText(doc("Hello"));
    expect(out).not.toContain('"type"');
    expect(out).not.toContain("paragraph");
    expect(out.startsWith("{")).toBe(false);
  });

  it("walks nested marks and multiple blocks", () => {
    const nested = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Bold ", marks: [{ type: "bold" }] },
            { type: "text", text: "and plain" },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "an item" }],
                },
              ],
            },
          ],
        },
      ],
    });
    const out = richTextToPlainText(nested);
    expect(out).toContain("Bold and plain");
    expect(out).toContain("an item");
  });

  it("passes legacy plain-text rows through unchanged", () => {
    // Content written before the editor existed is stored as a bare string.
    expect(richTextToPlainText("just a string")).toBe("just a string");
  });

  it("does not throw on malformed JSON", () => {
    expect(() => richTextToPlainText('{"type":"doc"')).not.toThrow();
    expect(() => richTextToPlainText("{}")).not.toThrow();
    expect(() => richTextToPlainText("")).not.toThrow();
  });
});

describe("isRichTextEmpty", () => {
  it("treats an empty document as empty", () => {
    expect(isRichTextEmpty(JSON.stringify({ type: "doc", content: [] }))).toBe(
      true
    );
  });

  it("treats a document containing only whitespace as empty", () => {
    expect(isRichTextEmpty(doc("   "))).toBe(true);
  });

  it("treats a blank legacy string as empty", () => {
    expect(isRichTextEmpty("")).toBe(true);
    expect(isRichTextEmpty("   \n  ")).toBe(true);
  });

  it("treats real content as not empty", () => {
    expect(isRichTextEmpty(doc("Hello"))).toBe(false);
    expect(isRichTextEmpty("legacy text")).toBe(false);
  });
});

describe("textToRichTextJson", () => {
  it("produces a document that flattens back to the original text", () => {
    const original = "First line\nSecond line";
    expect(richTextToPlainText(textToRichTextJson(original))).toContain(
      "First line"
    );
    expect(richTextToPlainText(textToRichTextJson(original))).toContain(
      "Second line"
    );
  });

  it("produces valid Tiptap JSON", () => {
    const parsed = JSON.parse(textToRichTextJson("Hello"));
    expect(parsed.type).toBe("doc");
    expect(Array.isArray(parsed.content)).toBe(true);
  });

  it("does not interpret input as markup", () => {
    // Public API callers send arbitrary text; it must land as literal
    // characters, not as a node the renderer will treat specially.
    const out = richTextToPlainText(
      textToRichTextJson("<script>alert(1)</script>")
    );
    expect(out).toBe("<script>alert(1)</script>");
  });
});

// These run the real @tiptap/html (and its happy-dom parser) rather than a
// stub, so a Tiptap upgrade that changes how stored JSON renders, or that
// loosens the HTML sandbox, fails here.
describe("richTextToHtml", () => {
  const linkDoc = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "bold", marks: [{ type: "bold" }] },
          { type: "text", text: " and " },
          {
            type: "text",
            text: "a link",
            marks: [{ type: "link", attrs: { href: "https://example.com/x" } }],
          },
        ],
      },
    ],
  });

  it("renders stored Tiptap JSON with our schema's tags and link attributes", () => {
    const html = richTextToHtml(linkDoc);
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain('href="https://example.com/x"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('target="_blank"');
  });

  // Link and Underline come from StarterKit v3; Docket no longer depends on
  // @tiptap/extension-link or @tiptap/extension-underline directly.
  it("renders the underline mark that StarterKit provides", () => {
    const html = richTextToHtml(
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "u", marks: [{ type: "underline" }] },
            ],
          },
        ],
      })
    );
    expect(html).toContain("<u>u</u>");
  });

  it("escapes legacy plain text instead of treating it as markup", () => {
    expect(richTextToHtml("a <b>x</b> & y\nz")).toBe(
      "<p>a &lt;b&gt;x&lt;/b&gt; &amp; y<br>z</p>"
    );
  });

  it("falls back to escaped plain text when the JSON is malformed", () => {
    expect(richTextToHtml('{"type":"doc"')).toBe(
      "<p>{&quot;type&quot;:&quot;doc&quot;</p>"
    );
  });
});

describe("htmlToRichTextJson", () => {
  it("keeps formatting that the editor schema knows", () => {
    const parsed = JSON.parse(
      htmlToRichTextJson(
        "<p>Hi <strong>there</strong></p><ul><li>one</li></ul>"
      )
    );
    expect(parsed.type).toBe("doc");
    expect(JSON.stringify(parsed)).toContain('"type":"bold"');
    expect(JSON.stringify(parsed)).toContain('"type":"bulletList"');
    expect(richTextToPlainText(JSON.stringify(parsed))).toBe("Hi there\none");
  });

  it("drops scripts, event handlers and unknown elements", () => {
    const stored = htmlToRichTextJson(
      '<p onclick="alert(1)">safe</p><script>alert(2)</script><img src=x onerror="alert(3)"><iframe src="https://evil.example"></iframe>'
    );
    expect(stored).not.toContain("onclick");
    expect(stored).not.toContain("onerror");
    expect(stored).not.toContain("iframe");
    expect(stored).not.toContain("<script");
    expect(richTextToPlainText(stored)).toContain("safe");
  });

  it("does not store javascript: links", () => {
    const stored = htmlToRichTextJson(
      '<p><a href="javascript:alert(1)">click</a></p>'
    );
    expect(stored).not.toContain("javascript:");
    expect(richTextToPlainText(stored)).toBe("click");
  });

  it("does not execute scripts while parsing", () => {
    // happy-dom's JavaScript evaluation must stay disabled inside
    // generateJSON, or this would set the global.
    const g = globalThis as { __tiptapPwned?: boolean };
    g.__tiptapPwned = false;
    htmlToRichTextJson(
      "<p>x</p><script>globalThis.__tiptapPwned = true</script>"
    );
    expect(g.__tiptapPwned).toBe(false);
  });

  it("round-trips through richTextToHtml without changing the text", () => {
    const html = richTextToHtml(
      htmlToRichTextJson("<p>one</p><blockquote><p>two</p></blockquote>")
    );
    expect(html).toContain("<blockquote>");
    expect(richTextToPlainText(htmlToRichTextJson(html))).toBe("one\ntwo");
  });
});
