import { CONFIG } from "./_config.js";
import { SUPPORT_TURNSTILE_ACTION, verifyTurnstile } from "./_turnstile.js";
import {
  deliverRequest,
  fallbackContact,
  validateIntake,
} from "./support-delivery.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

function paypalBase(env) {
  const mode = (env.PAYPAL_ENV || "live").toLowerCase();
  return mode === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
}

function makeTicketId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const rand = new Uint32Array(1);
  crypto.getRandomValues(rand);
  const suf = (rand[0] % 10000).toString().padStart(4, "0");
  return `FA-${y}${m}${day}-${hh}${mm}-${suf}`;
}

async function readBody(request) {
  const ct = request.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    return await request.json().catch(() => ({}));
  }
  if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
    const fd = await request.formData();
    return Object.fromEntries(fd.entries());
  }
  return {};
}

function wantsSkipPayment(body) {
  return (
    body.skipPayment === true ||
    body.skipPayment === "true" ||
    body.skipPayment === "1" ||
    body.skipPayment === "on"
  );
}

async function getAccessToken(env) {
  const secret = env.PAYPAL_CLIENT_SECRET || env.PAYPAL_SECRET;
  if (!env.PAYPAL_CLIENT_ID || !secret) {
    throw new Error("Missing PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET");
  }

  const auth = btoa(`${env.PAYPAL_CLIENT_ID}:${secret}`);
  const r = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const msg = j?.error_description || j?.error || "PayPal token error";
    throw new Error(msg);
  }
  return j.access_token;
}

async function createOrder(env, { amount, itemName, ticketId, requestUrl }) {
  const token = await getAccessToken(env);
  const baseUrl = (env.SITE_URL || `${new URL(requestUrl).origin}`).replace(/\/$/, "");

  const r = await fetch(`${paypalBase(env)}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: ticketId,
          description: itemName,
          amount: {
            currency_code: CONFIG.currency,
            value: String(amount),
          },
        },
      ],
      application_context: {
        brand_name: CONFIG.brandName,
        user_action: "PAY_NOW",
        return_url: `${baseUrl}${CONFIG.returnPath}?ticket=${encodeURIComponent(ticketId)}`,
        cancel_url: `${baseUrl}${CONFIG.cancelPath}`,
      },
    }),
  });

  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j?.message || j?.name || "Could not create PayPal order";
    throw new Error(msg);
  }

  const approve = Array.isArray(j?.links) ? j.links.find((l) => l.rel === "approve") : null;
  if (!approve?.href) {
    throw new Error("PayPal approval link missing.");
  }

  return { paypalUrl: approve.href };
}

function channelSummary(channels) {
  return {
    pushover: channels.pushover.status,
    store: channels.store.status,
    email: channels.email.status,
  };
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    },
  });
}

export async function onRequestPost({ request, env }) {
  try {
    const body = await readBody(request);
    const turnstile = await verifyTurnstile(request, env, {
      action: SUPPORT_TURNSTILE_ACTION,
      body,
    });
    if (turnstile) return turnstile;

    const validated = validateIntake(body, {
      standardFee: CONFIG.standardFee,
      emergencyFee: CONFIG.emergencyFee,
    });

    if (!validated.ok) {
      return json(
        { ok: false, delivered: false, error: "Missing required fields", fields: validated.fields },
        400
      );
    }

    const record = {
      ...validated.record,
      ticketId: makeTicketId(),
      receivedAt: new Date().toISOString(),
    };

    const delivery = await deliverRequest(env, record);
    if (!delivery.delivered) {
      console.error(
        "support-intake undelivered",
        record.ticketId,
        channelSummary(delivery.channels)
      );
      return json(
        {
          ok: false,
          delivered: false,
          error: "We could not deliver this request.",
          channels: channelSummary(delivery.channels),
          fallback: fallbackContact(),
        },
        503
      );
    }

    const result = {
      ok: true,
      delivered: true,
      ticketId: record.ticketId,
      plantDown: record.plantDown,
      paymentPreference: record.paymentPreference,
      channels: channelSummary(delivery.channels),
    };

    if (!wantsSkipPayment(body)) {
      try {
        const itemName = record.plantDown
          ? "Emergency Plant-Down Support (Initial Incident)"
          : "Remote Automation Support (Initial Incident)";
        const { paypalUrl } = await createOrder(env, {
          amount: record.amount,
          itemName,
          ticketId: record.ticketId,
          requestUrl: request.url,
        });
        result.paypalUrl = paypalUrl;
      } catch (err) {
        console.error("support-intake paypal", record.ticketId, err?.message || err);
        result.paymentError = "PayPal checkout could not be started. The request was still received.";
      }
    }

    return json(result);
  } catch (err) {
    console.error("support-intake", err?.message || err);
    return json(
      {
        ok: false,
        delivered: false,
        error: "We could not deliver this request.",
        fallback: fallbackContact(),
      },
      500
    );
  }
}
