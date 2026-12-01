import nodemailer from "nodemailer";
import { describe, expect, it } from "vitest";

// Customers type their own address into the ticket form; create-ticket.ts only
// checks it against /^[^\s@]+@[^\s@]+\.[^\s@]+$/ and later passes it straight
// to nodemailer as `to:`. nodemailer's address parser was rewritten in 9.x/10.x
// (stricter, linear-time), so this pins the addresses real customers have:
// each must still produce one recipient and must not make sendMail throw, or
// the worker would retry the confirmation email until it gives up.
//
// streamTransport builds the full message in memory without opening a socket.
const transport = nodemailer.createTransport({
  streamTransport: true,
  buffer: true,
});

async function recipientsFor(to: string): Promise<string[]> {
  const info = await transport.sendMail({
    from: "support@docket.test",
    to,
    subject: "Subject",
    text: "Body",
  });
  return info.envelope.to as string[];
}

describe("nodemailer recipient handling for customer-submitted addresses", () => {
  it.each([
    ["plain", "jane@example.com"],
    ["plus tag", "jane.doe+billing@example.com"],
    ["apostrophe", "o'brien@example.com"],
    ["subdomain and country TLD", "jane@mail.example.co.uk"],
    ["single-letter TLD", "jane@example.c"],
  ])("keeps a %s address as the single recipient", async (_name, address) => {
    expect(await recipientsFor(address)).toEqual([address]);
  });

  it("converts an internationalised domain to its punycode form", async () => {
    expect(await recipientsFor("jane@exämple.com")).toEqual([
      "jane@xn--exmple-cua.com",
    ]);
  });

  it("joins the addresses the worker passes as an array with commas", async () => {
    // lib/smtp/client.ts joins arrays with ", " before calling sendMail.
    expect(
      await recipientsFor(["a@example.com", "b@example.com"].join(", "))
    ).toEqual(["a@example.com", "b@example.com"]);
  });
});
