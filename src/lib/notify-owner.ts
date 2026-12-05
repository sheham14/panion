import { emailConfigured, sendEmail } from "@/lib/email";

/**
 * Email the owner (ADMIN_EMAIL) about something that needs a person, such as a
 * weekly scrape that failed because a session cookie expired. Quietly does
 * nothing when email isn't configured; never throws, so a failed notice can't
 * mask the failure it reports.
 */
export async function notifyOwner(subject: string, text: string): Promise<void> {
  const to = process.env.ADMIN_EMAIL;
  if (!to || !emailConfigured()) return;
  try {
    await sendEmail({ to, subject, text });
  } catch (err) {
    console.error("[notifyOwner] failed to send:", err);
  }
}
