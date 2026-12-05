/**
 * Every email Panion sends goes through here: magic-link sign-in, the owner's
 * signup and failure notices, and the feedback form.
 *
 * One file on purpose. SendGrid's trial ended on 2026-07-25 and every send
 * failed with a 401 from then until 2026-12-05 — sign-in links, failure
 * notices, feedback — with nothing on screen saying so. Swapping provider
 * then meant editing four call sites; now it means editing this file.
 *
 * The provider is Resend, called over its HTTP API with plain `fetch`, so
 * there is no SDK to keep in step.
 */

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const SENDER_NAME = "Panion";

export type OutgoingEmail = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Where a reply goes; the sender stays our own address. */
  replyTo?: string | null;
};

/** Whether email can be sent at all in this environment. */
export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

/**
 * Send one email. Throws on any failure — a missing key, a network error or
 * a non-2xx answer — with the provider's message, so each caller decides
 * whether a failed send is fatal (sign-in) or only logged (notices).
 */
export async function sendEmail(
  email: OutgoingEmail,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey) throw new Error("RESEND_API_KEY is not set");
  if (!from) throw new Error("EMAIL_FROM is not set");

  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `${SENDER_NAME} <${from}>`,
      to: [email.to],
      subject: email.subject,
      text: email.text,
      ...(email.html ? { html: email.html } : {}),
      ...(email.replyTo ? { reply_to: email.replyTo } : {}),
    }),
    // A hung provider must not hold a sign-in request open indefinitely.
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Email send failed (${res.status}): ${body.slice(0, 300)}`);
  }
}
