import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tests/setup.ts mocks sendEmail for every other test; this file checks the
// real one, with fetch stubbed so nothing leaves the machine.
const { sendEmail, emailConfigured } =
  await vi.importActual<typeof import("@/lib/email")>("@/lib/email");

const saved = { key: process.env.RESEND_API_KEY, from: process.env.EMAIL_FROM };

beforeEach(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM = "no-reply@panion.dev";
});

afterEach(() => {
  process.env.RESEND_API_KEY = saved.key;
  process.env.EMAIL_FROM = saved.from;
});

const ok = () => vi.fn(async () => new Response('{"id":"x"}', { status: 200 }));

describe("sendEmail", () => {
  it("posts one message to Resend with our sender name and the key", async () => {
    const f = ok();
    await sendEmail(
      { to: "a@example.com", subject: "Hi", text: "Body", replyTo: "b@example.com" },
      { fetchImpl: f as unknown as typeof fetch },
    );

    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    expect(JSON.parse(init.body as string)).toEqual({
      from: "Panion <no-reply@panion.dev>",
      to: ["a@example.com"],
      subject: "Hi",
      text: "Body",
      reply_to: "b@example.com",
    });
  });

  it("omits html and reply_to when not given", async () => {
    const f = ok();
    await sendEmail({ to: "a@example.com", subject: "s", text: "t" }, {
      fetchImpl: f as unknown as typeof fetch,
    });
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).not.toHaveProperty("html");
    expect(body).not.toHaveProperty("reply_to");
  });

  // The incident this file exists for: a rejected key failed every send for
  // four months. A non-2xx answer must throw, never pass as sent.
  it("throws on a rejected key, with the status in the message", async () => {
    const f = vi.fn(async () => new Response('{"message":"API key is invalid"}', { status: 401 }));
    await expect(
      sendEmail({ to: "a@example.com", subject: "s", text: "t" }, {
        fetchImpl: f as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/401.*API key is invalid/);
  });

  it("throws without calling out when the key is missing", async () => {
    delete process.env.RESEND_API_KEY;
    const f = ok();
    await expect(
      sendEmail({ to: "a@example.com", subject: "s", text: "t" }, {
        fetchImpl: f as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/RESEND_API_KEY/);
    expect(f).not.toHaveBeenCalled();
    expect(emailConfigured()).toBe(false);
  });
});
