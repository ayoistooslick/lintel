import { config } from "../config";
import { createLogger } from "../lib/logger";

const log = createLogger("email");

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailResult {
  sent: boolean;
  provider: string;
  reason?: "not_configured" | "delivery_failed";
  id?: string;
}

type EmailSender = (message: EmailMessage) => Promise<EmailResult>;

let testSender: EmailSender | null = null;

/** Test-only injection. Production always uses the configured provider. */
export function setEmailSenderForTests(sender: EmailSender | null): void {
  testSender = sender;
}

/** Files in tests can use this to inspect messages without a network call. */
export function resetEmailSenderForTests(): void {
  testSender = null;
}

export function emailProviderName(): string {
  if (config.emailProvider) return config.emailProvider;
  if (config.resendApiKey) return "resend";
  return "";
}

export function emailConfigured(): boolean {
  if (testSender) return true;
  return emailProviderName() === "resend" && Boolean(config.resendApiKey) && Boolean(config.emailFrom);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function emailLayout(message: { heading: string; body: string[]; actionLabel: string; actionUrl: string }): {
  text: string;
  html: string;
} {
  const text = [
    message.heading,
    "",
    ...message.body,
    "",
    `${message.actionLabel}: ${message.actionUrl}`,
    "",
    "If you did not request this, you can ignore this email. Do not share this link with anyone.",
  ].join("\n");
  const paragraphs = message.body.map((line) => `<p style="margin:0 0 12px;line-height:1.5">${escapeHtml(line)}</p>`).join("");
  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#0b0f14;color:#e6edf3;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#111820;border:1px solid #263241;border-radius:10px">
    <tr><td style="padding:24px">
      <h1 style="margin:0 0 16px;font-size:20px;line-height:1.3">${escapeHtml(message.heading)}</h1>
      ${paragraphs}
      <p style="margin:20px 0"><a href="${escapeHtml(message.actionUrl)}" style="display:inline-block;padding:10px 16px;background:#2f81f7;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">${escapeHtml(message.actionLabel)}</a></p>
      <p style="margin:0;font-size:12px;line-height:1.5;color:#8b98a5">If the button does not work, copy this address into your browser:<br><span style="word-break:break-all">${escapeHtml(message.actionUrl)}</span></p>
      <p style="margin:16px 0 0;font-size:12px;line-height:1.5;color:#8b98a5">If you did not request this, you can ignore this email. Do not share this link with anyone.</p>
    </td></tr>
  </table>
</body></html>`;
  return { text, html };
}

export async function sendTransactionalEmail(message: EmailMessage): Promise<EmailResult> {
  if (testSender) return testSender(message);
  if (!emailConfigured()) {
    return { sent: false, provider: "none", reason: "not_configured" };
  }
  const provider = emailProviderName();
  try {
    const body: Record<string, unknown> = {
      from: config.emailFrom,
      to: [message.to],
      subject: message.subject,
      text: message.text,
      html: message.html,
    };
    if (config.emailReplyTo) body.reply_to = config.emailReplyTo;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = (await res.json().catch(() => null)) as { id?: string; message?: string } | null;
    if (!res.ok) {
      log.error("transactional email was rejected", {
        provider,
        status: res.status,
        message: String(payload?.message ?? "provider rejected the message").slice(0, 200),
      });
      return { sent: false, provider, reason: "delivery_failed" };
    }
    return { sent: true, provider, id: payload?.id ? String(payload.id) : undefined };
  } catch (err) {
    log.error("transactional email could not be sent", {
      provider,
      message: err instanceof Error ? err.message : String(err),
    });
    return { sent: false, provider, reason: "delivery_failed" };
  }
}

export function publicAppUrl(): string {
  return (config.emailBaseUrl || config.baseUrl).replace(/\/+$/, "");
}
