// Support-request delivery for /api/support-intake.
//
// A request is delivered only when at least one channel truly succeeds:
//   - Pushover (secrets PUSHOVER_APP_TOKEN + PUSHOVER_USER_KEY)
//   - Workers KV binding SUPPORT_REQUESTS (Pages-supported durable copy)
//   - Email to contact@futureautomationllc.com
//       1. send_email binding SUPPORT_EMAIL, when the project can attach it
//       2. otherwise Email Sending REST, when CLOUDFLARE_ACCOUNT_ID and
//          CLOUDFLARE_EMAIL_API_TOKEN are set
// Missing config skips that channel. A skipped or failed channel is not success.
// See wrangler.example.jsonc for the bindings Mitch has to create.

export const SUPPORT_CONTACT = {
  phoneDisplay: "(870) 806-2555",
  phoneTel: "+18708062555",
  email: "contact@futureautomationllc.com",
};

export const NOTIFY_EMAIL = SUPPORT_CONTACT.email;
export const FROM_EMAIL = "support-intake@futureautomationllc.com";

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

export async function sendSupportEmail(env, { subject, text, replyTo }, fetchImpl = fetch) {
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
    sendSupportEmail(
      env,
      { subject: note.subject, text: note.text, replyTo: record.email },
      fetchImpl
    ),
  ]);

  const channels = { pushover, store, email };
  const delivered = Boolean(pushover.ok || store.ok || email.ok);
  return { delivered, channels };
}
