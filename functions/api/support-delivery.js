// Support-request delivery for /api/support-intake.
//
// A request is delivered only when at least one channel truly succeeds:
//   - Pushover (secrets PUSHOVER_APP_TOKEN + PUSHOVER_USER_KEY)
//   - Workers KV binding SUPPORT_REQUESTS (Pages-supported durable copy)
//   - Email to contact@futureautomationllc.com
//       1. Resend (https://api.resend.com/emails) when RESEND_API_KEY is set.
//          From RESEND_FROM, or onboarding@resend.dev when that is unset.
//          To SUPPORT_EMAIL_TO, or contact@futureautomationllc.com.
//          reply_to is the address the customer submitted.
//          onboarding@resend.dev needs no domain verification. Resend delivers
//          mail from that sender only to the Resend account owner.
//       2. send_email binding SUPPORT_EMAIL, when the project can attach it
//       3. otherwise Email Sending REST, when CLOUDFLARE_ACCOUNT_ID and
//          CLOUDFLARE_EMAIL_API_TOKEN are set
// Missing config skips that channel. A skipped or failed channel is not success.
// A Resend failure is logged. Pushover, KV, or another email path can still accept the request.
// See wrangler.example.jsonc for the bindings Mitch has to create.

export const SUPPORT_CONTACT = {
  phoneDisplay: "(870) 806-2555",
  phoneTel: "+18708062555",
  email: "contact@futureautomationllc.com",
};

export const NOTIFY_EMAIL = SUPPORT_CONTACT.email;
export const FROM_EMAIL = "support-intake@futureautomationllc.com";
// Resend's shared onboarding sender. It works before futureautomationllc.com
// is verified. Delivery from this address reaches only the Resend account owner.
export const RESEND_DEFAULT_FROM = "onboarding@resend.dev";

const LIMITS = {
  name: 200,
  company: 200,
  email: 200,
  phone: 40,
  requestType: 120,
  plcPlatform: 120,
  hmiType: 120,
  issue: 4000,
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function text(value, max) {
  const s = String(value ?? "").trim();
  if (!max || s.length <= max) return s;
  return s.slice(0, max);
}

export function fallbackContact() {
  return {
    phoneDisplay: SUPPORT_CONTACT.phoneDisplay,
    phoneTel: `tel:${SUPPORT_CONTACT.phoneTel}`,
    email: SUPPORT_CONTACT.email,
  };
}

export function normalizePaymentPreference(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "po" || v === "po-net30" || v === "net30" || v === "net-30" || v === "quote") {
    return "po-net30";
  }
  return "paypal";
}

export function validateIntake(body, fees) {
  const src = body && typeof body === "object" ? body : {};
  const fields = {};

  const name = text(src.name, LIMITS.name);
  const email = text(src.email, LIMITS.email);
  const requestType = text(src.requestType, LIMITS.requestType);
  const issue = text(src.issue, LIMITS.issue);

  if (!name) fields.name = "Contact name is required.";
  if (!email) fields.email = "Email is required.";
  else if (!EMAIL_RE.test(email)) fields.email = "Enter a valid email.";
  if (!requestType) fields.requestType = "Select a type of support.";
  if (!issue) fields.issue = "Describe the issue.";

  const tier = String(src.pricingTier || "standard").toLowerCase();
  const plantDown =
    src.plantDown === true ||
    src.plantDown === "true" ||
    src.plantDown === "on" ||
    tier === "emergency";
  const isEmergency = tier === "emergency" || plantDown;

  const standardFee = fees?.standardFee || "495.00";
  const emergencyFee = fees?.emergencyFee || "795.00";

  const record = {
    name,
    company: text(src.company, LIMITS.company),
    email,
    phone: text(src.phone, LIMITS.phone),
    requestType,
    plcPlatform: text(src.plcPlatform, LIMITS.plcPlatform),
    hmiType: text(src.hmiType, LIMITS.hmiType),
    issue,
    pricingTier: isEmergency ? "emergency" : "standard",
    plantDown: isEmergency,
    paymentPreference: normalizePaymentPreference(src.paymentPreference),
    amount: isEmergency ? emergencyFee : standardFee,
  };

  return { ok: Object.keys(fields).length === 0, fields, record };
}

export function buildNotification(record) {
  const subject = record.plantDown
    ? `PLANT DOWN — Support Request ${record.ticketId}`
    : `Support Request ${record.ticketId}`;
  const payment =
    record.paymentPreference === "po-net30"
      ? "PO / net-30 quote requested"
      : "PayPal prepay";
  const lines = [
    `Ticket: ${record.ticketId}`,
    `Name: ${record.name}`,
    record.company ? `Company: ${record.company}` : "Company: (not provided)",
    `Email: ${record.email}`,
    record.phone ? `Phone: ${record.phone}` : null,
    `Type: ${record.requestType}`,
    record.plcPlatform ? `PLC: ${record.plcPlatform}` : null,
    record.hmiType ? `HMI: ${record.hmiType}` : null,
    `Tier: ${record.plantDown ? "PLANT_DOWN" : "STANDARD"}`,
    `Payment: ${payment}`,
    `Prepaid fee: $${record.amount}`,
    "",
    "Issue:",
    record.issue,
  ].filter((line) => line !== null);

  return { subject, text: lines.join("\n") };
}

function channel(ok, status, detail) {
  const result = { ok, status };
  if (detail) result.detail = detail;
  return result;
}

export const PUSHOVER_MESSAGE_LIMIT = 1024;

// Pushover accepts 1,024 characters per message. A short note is sent as-is.
// A longer note is split so every character is delivered, and the channel
// succeeds only after every part is accepted.
export function splitPushoverMessages(message, limit = PUSHOVER_MESSAGE_LIMIT) {
  if (message.length <= limit) return [message];

  let count = 2;
  let parts = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const width = `(${count}/${count}) `.length;
    const size = limit - width;
    parts = [];
    for (let i = 0; i < message.length; i += size) parts.push(message.slice(i, i + size));
    if (parts.length === count) {
      return parts.map((part, index) => `(${index + 1}/${count}) ${part}`);
    }
    count = parts.length;
  }

  return parts.map((part, index) => {
    const prefix = `(${index + 1}/${parts.length}) `;
    return prefix + part.slice(0, limit - prefix.length);
  });
}

export async function sendPushover(env, { message, priority }, fetchImpl = fetch) {
  if (!env?.PUSHOVER_APP_TOKEN || !env?.PUSHOVER_USER_KEY) {
    return channel(false, "skipped", "missing_keys");
  }

  const parts = splitPushoverMessages(message);
  try {
    for (const body of parts) {
      const response = await fetchImpl("https://api.pushover.net/1/messages.json", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: env.PUSHOVER_APP_TOKEN,
          user: env.PUSHOVER_USER_KEY,
          message: body,
          priority: String(priority ?? 0),
        }),
      });
      const json = await response.json().catch(() => ({}));
      if (!(response.ok && json.status === 1)) {
        return channel(false, "failed", `http_${response.status}`);
      }
    }
    return channel(true, "sent");
  } catch {
    return channel(false, "failed", "network");
  }
}

export async function storeRequest(env, record) {
  const kv = env?.SUPPORT_REQUESTS;
  if (!kv || typeof kv.put !== "function") {
    return channel(false, "skipped", "not_configured");
  }
  try {
    await kv.put(`support-request:${record.ticketId}`, JSON.stringify(record));
    return channel(true, "stored");
  } catch {
    return channel(false, "failed", "write_failed");
  }
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function filled(value) {
  const s = String(value ?? "").trim();
  return s || "(not provided)";
}

function oneLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function paymentChoice(record) {
  return record.paymentPreference === "po-net30" ? "PO / net-30 quote requested" : "PayPal prepay";
}

export function buildResendMessage(record, env = {}) {
  const name = oneLine(record.name) || "Unknown";
  const company = oneLine(record.company);
  const who = company ? `${name} / ${company}` : name;
  const subject = `New support request: ${oneLine(record.requestType) || "Support"} from ${who}`;
  const from = String(env.RESEND_FROM || "").trim() || RESEND_DEFAULT_FROM;
  const to = String(env.SUPPORT_EMAIL_TO || "").trim() || NOTIFY_EMAIL;
  const rows = [
    ["Ticket", filled(record.ticketId)],
    ["Submitted", filled(record.receivedAt)],
    ["Name", filled(record.name)],
    ["Company", filled(record.company)],
    ["Phone", filled(record.phone)],
    ["Email", filled(record.email)],
    ["Support type", filled(record.requestType)],
    ["PLC platform", filled(record.plcPlatform)],
    ["HMI type", filled(record.hmiType)],
    ["Plant down", record.plantDown ? "Yes" : "No"],
    ["PO / net-30", paymentChoice(record)],
    ["Message", filled(record.issue)],
  ];

  const text = rows.map(([label, value]) => `${label}: ${value}`).join("\n");
  const html = [
    "<!DOCTYPE html>",
    '<html><body>',
    "<p>New support request</p>",
    '<table cellpadding="4" cellspacing="0">',
    ...rows.map(
      ([label, value]) =>
        `<tr><th align="left" valign="top">${escapeHtml(label)}</th>` +
        `<td style="white-space:pre-wrap">${escapeHtml(value)}</td></tr>`
    ),
    "</table>",
    "</body></html>",
  ].join("");

  return { from, to, subject, text, html };
}

function resendFailureDetail(env, response, json) {
  const name = typeof json?.name === "string" ? json.name : "";
  const message = typeof json?.message === "string" ? json.message.slice(0, 180) : "";
  let detail = [`http_${response.status}`, name, message].filter(Boolean).join(" ");
  const key = String(env?.RESEND_API_KEY || "");
  if (key && detail.includes(key)) detail = detail.split(key).join("[redacted]");
  return detail;
}

async function sendViaResend(env, record, fetchImpl) {
  const mail = buildResendMessage(record, env);
  try {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${String(env.RESEND_API_KEY).trim()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: mail.from,
        to: mail.to,
        reply_to: record.email,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || typeof json.id !== "string" || json.id.length === 0) {
      const detail = resendFailureDetail(env, response, json);
      console.error("support-intake resend", detail);
      return channel(false, "failed", detail);
    }
    return channel(true, "sent");
  } catch (err) {
    console.error("support-intake resend", err?.message || "network");
    return channel(false, "failed", "network");
  }
}

async function sendViaBinding(binding, { subject, text, replyTo }) {
  const message = {
    to: NOTIFY_EMAIL,
    from: { email: FROM_EMAIL, name: "Future Automation LLC" },
    subject,
    text,
  };
  if (replyTo) message.replyTo = replyTo;

  const result = await binding.send(message);
  if (result && typeof result.messageId === "string" && result.messageId.length > 0) {
    return channel(true, "sent");
  }
  return channel(false, "failed", "no_message_id");
}

async function sendViaRest(env, { subject, text, replyTo }, fetchImpl) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_EMAIL_API_TOKEN;
  if (!account || !token) return null;

  const payload = {
    to: NOTIFY_EMAIL,
    from: FROM_EMAIL,
    subject,
    text,
  };
  if (replyTo) payload.reply_to = replyTo;

  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/email/sending/send`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.success !== true) {
    return channel(false, "failed", `http_${response.status}`);
  }

  const delivered = Array.isArray(json.result?.delivered) ? json.result.delivered : [];
  const queued = Array.isArray(json.result?.queued) ? json.result.queued : [];
  const bounced = Array.isArray(json.result?.permanent_bounces) ? json.result.permanent_bounces : [];
  if (bounced.includes(NOTIFY_EMAIL)) return channel(false, "failed", "bounced");
  if (delivered.includes(NOTIFY_EMAIL) || queued.includes(NOTIFY_EMAIL)) {
    return channel(true, "sent");
  }
  return channel(false, "failed", "not_accepted");
}

export async function sendSupportEmail(env, record, fetchImpl = fetch) {
  const note = buildNotification(record);
  const replyTo = record.email;
  const subject = note.subject;
  const text = note.text;
  let resendFailure = null;

  if (String(env?.RESEND_API_KEY || "").trim()) {
    const sent = await sendViaResend(env, record, fetchImpl);
    if (sent.ok) return sent;
    resendFailure = sent;
  }

  const binding = env?.SUPPORT_EMAIL;
  if (binding && typeof binding.send === "function") {
    try {
      const sent = await sendViaBinding(binding, { subject, text, replyTo });
      if (sent.ok) return sent;
    } catch {
      // Binding failed. Try the REST API when those secrets exist.
    }
  }

  if (env?.CLOUDFLARE_ACCOUNT_ID && env?.CLOUDFLARE_EMAIL_API_TOKEN) {
    try {
      const sent = await sendViaRest(env, { subject, text, replyTo }, fetchImpl);
      if (sent) return sent;
    } catch {
      return channel(false, "failed", "network");
    }
  }

  if (binding && typeof binding.send === "function") {
    return channel(false, "failed", "binding_failed");
  }
  if (resendFailure) return resendFailure;
  return channel(false, "skipped", "not_configured");
}

export async function deliverRequest(env, record, fetchImpl = fetch) {
  const note = buildNotification(record);
  const [pushover, store, email] = await Promise.all([
    sendPushover(
      env,
      { message: `${note.subject}\n${note.text}`, priority: record.plantDown ? 1 : 0 },
      fetchImpl
    ),
    storeRequest(env, record),
    sendSupportEmail(env, record, fetchImpl),
  ]);

  const channels = { pushover, store, email };
  const delivered = Boolean(pushover.ok || store.ok || email.ok);
  return { delivered, channels };
}
