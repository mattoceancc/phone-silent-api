import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  buildConfirmationEmail,
  buildVerificationEmail,
  sendEmail,
  sendRegistrationConfirmation,
} from "./email";

const VENUE_ASSET_HEADLINE = "Help your guests silence their phones automatically";
const VENUE_ASSET_BODY =
  "Your Quiet Space is registered. Download your free Projector Slide (for screens before events) and Printable Sign (for doors and lobbies) so guests know to get Phone Silent.";
const PROJECTOR_SLIDE_URL =
  "https://phonesilent.com/downloads/phone-silent-projector-slide.png";
const PRINTABLE_SIGN_URL =
  "https://phonesilent.com/downloads/phone-silent-printable-sign.pdf";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const originalWarn = console.warn;
const warnings: string[] = [];

describe("registration email", () => {
  afterEach(() => {
    console.warn = originalWarn;
    warnings.length = 0;
    delete process.env.RESEND_API_KEY;
  });

  test("verification mail includes a code and a link", () => {
    const built = buildVerificationEmail({
      firstName: "Ada",
      code: "042813",
      url: "http://127.0.0.1:43123/verify-email?token=abc",
    });
    assert.match(built.subject, /verify your email/i);
    assert.match(built.text, /042813/);
    assert.match(built.text, /verify-email\?token=abc/);
    assert.match(built.html, /042813/);
  });

  test("confirmation mail names the account manager and the free quiet zone", () => {
    const built = buildConfirmationEmail({
      firstName: "Ada",
      spaceName: "Main sanctuary",
      active: true,
    });
    assert.match(built.subject, /registered/i);
    assert.match(built.text, /account manager/i);
    assert.match(built.text, /125 ft/);
    assert.match(built.text, /Main sanctuary/);
    assert.match(built.html, /account manager/i);
    assert.match(built.html, /Main sanctuary/);
  });

  test("confirmation mail offers the projector slide and printable sign", () => {
    const inactive = buildConfirmationEmail({
      firstName: "Ada <script>",
      spaceName: "Main & sanctuary",
      active: false,
    });
    for (const built of [
      inactive,
      buildConfirmationEmail({
        firstName: "Ada",
        spaceName: "Main sanctuary",
        active: true,
      }),
    ]) {
      assert.ok(built.text.includes(VENUE_ASSET_HEADLINE));
      assert.ok(built.text.includes(VENUE_ASSET_BODY));
      assert.ok(
        built.text.includes(`Download Slide (16:9): ${PROJECTOR_SLIDE_URL}`),
      );
      assert.ok(
        built.text.includes(`Download Printable Sign (PDF): ${PRINTABLE_SIGN_URL}`),
      );
      assert.ok(built.html.includes(VENUE_ASSET_HEADLINE));
      assert.ok(built.html.includes(VENUE_ASSET_BODY));
      assert.match(
        built.html,
        new RegExp(
          `<a href="${escapeRegExp(PROJECTOR_SLIDE_URL)}"[^>]*>Download Slide \\(16:9\\)</a>`,
        ),
      );
      assert.match(
        built.html,
        new RegExp(
          `<a href="${escapeRegExp(PRINTABLE_SIGN_URL)}"[^>]*>Download Printable Sign \\(PDF\\)</a>`,
        ),
      );
    }
    assert.match(inactive.text, /verify your email/i);
    assert.equal(inactive.html.includes("<script>"), false);
    assert.match(inactive.html, /Ada &lt;script&gt;/);
    assert.match(inactive.html, /Main &amp; sanctuary/);
  });

  test("registration confirmation is logged when email is not configured", async () => {
    delete process.env.RESEND_API_KEY;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((item) => String(item)).join(" "));
    };
    const result = await sendRegistrationConfirmation({
      to: "ada@example.com",
      firstName: "Ada",
      spaceName: "Main sanctuary",
      active: true,
    });
    assert.equal(result.sent, false);
    const log = warnings.join("\n");
    assert.match(log, /email_logged/);
    assert.match(log, /"kind":"confirm"/);
    assert.match(log, /RESEND_API_KEY is not set/);
    assert.ok(log.includes(VENUE_ASSET_HEADLINE));
    assert.ok(log.includes(PROJECTOR_SLIDE_URL));
    assert.ok(log.includes(PRINTABLE_SIGN_URL));
  });

  test("missing Resend credentials log the message instead of throwing", async () => {
    delete process.env.RESEND_API_KEY;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((item) => String(item)).join(" "));
    };
    const result = await sendEmail(
      {
        to: "ada@example.com",
        subject: "Verify your email for Phone Silent",
        text: "Verification code: 042813",
        html: "<p>042813</p>",
      },
      "verify",
    );
    assert.equal(result.sent, false);
    assert.match(warnings.join("\n"), /email_logged/);
    assert.match(warnings.join("\n"), /RESEND_API_KEY is not set/);
    assert.match(warnings.join("\n"), /042813/);
  });
});
