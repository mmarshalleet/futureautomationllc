// Shared Turnstile siteverify for public request handlers.
// Call this after the body is parsed and before any side effect
// (Pushover, KV, Resend, PayPal, Sheets, or similar).
//
// TURNSTILE_SECRET is set on the Pages project. When it is missing entirely,
// log a warning and allow the request so a config gap cannot take the form down.
// Any other failure is closed: the visitor gets a 403 and nothing is delivered.

export const SUPPORT_TURNSTILE_ACTION = "support";
export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const SITEVERIFY_TIMEOUT_MS = 10_000;
export const TURNSTILE_MAX_TOKEN_LENGTH = 2048;
export const TURNSTILE_FAILURE_MESSAGE =
  "We could not verify this submission. Refresh the page and try again, or call (870) 806-2555.";

const PRODUCTION_HOSTS = new Set([
  "futureautomationllc.com",
  "www.futureautomationllc.com",
]);
const PREVIEW_SUFFIX = ".futureautomation.pages.dev";

export function isAllowedTurnstileHostname(hostname) {
  if (typeof hostname !== "string") return false;
  const host = hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
  if (PRODUCTION_HOSTS.has(host)) return true;
  return host.endsWith(PREVIEW_SUFFIX);
}

function secretValue(env) {
  const secret = env?.TURNSTILE_SECRET;
  if (typeof secret !== "string" || secret.length === 0) return "";
  return secret;
}

function tokenValue(body) {
  if (!body || typeof body !== "object") return undefined;
  return body["cf-turnstile-response"];
}

function prefersHtml(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) return false;
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html");
}

export function turnstileFailure(request) {
  if (prefersHtml(request)) {
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Please try again</title>
</head>
<body>
  <p>We could not verify this submission. Refresh the page and try again, or call <a href="tel:+18708062555">(870) 806-2555</a>.</p>
</body>
</html>
`;
    return new Response(html, {
      status: 403,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  return new Response(
    JSON.stringify({
      ok: false,
      delivered: false,
      error: TURNSTILE_FAILURE_MESSAGE,
    }),
    {
      status: 403,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    }
  );
}

function safeErrorCodes(result) {
  const codes = result && Array.isArray(result["error-codes"]) ? result["error-codes"] : [];
  return codes.filter((code) => typeof code === "string" && /^[a-z0-9-]+$/.test(code)).join(",");
}

async function verifyTurnstileInner(request, env, options) {
  const action = options?.action;
  const secret = secretValue(env);
  if (!secret) {
    console.warn("TURNSTILE_SECRET is not set; skipping Turnstile verification");
    return null;
  }

  const token = tokenValue(options?.body);
  if (typeof token !== "string" || token.length === 0 || token.length > TURNSTILE_MAX_TOKEN_LENGTH) {
    const reason =
      typeof token === "string" && token.length > TURNSTILE_MAX_TOKEN_LENGTH
        ? "oversized-token"
        : "missing-token";
    console.error("turnstile rejected", action || "", reason);
    return turnstileFailure(request);
  }

  const remoteip = request.headers.get("CF-Connecting-IP") || "";
  let result;
  try {
    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip,
      }),
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error("turnstile rejected", action || "", `siteverify-http-${response.status}`);
      return turnstileFailure(request);
    }
    result = await response.json();
  } catch {
    console.error("turnstile rejected", action || "", "siteverify-unreachable");
    return turnstileFailure(request);
  }

  if (result?.success !== true) {
    console.error("turnstile rejected", action || "", safeErrorCodes(result) || "rejected");
    return turnstileFailure(request);
  }
  if (result.action !== action) {
    console.error("turnstile rejected", action || "", "action");
    return turnstileFailure(request);
  }
  if (!isAllowedTurnstileHostname(result.hostname)) {
    console.error("turnstile rejected", action || "", "hostname");
    return turnstileFailure(request);
  }

  return null;
}

// Returns null when the handler may continue. Returns a 403 Response when the
// visitor must be stopped. Does not throw.
export async function verifyTurnstile(request, env, options = {}) {
  try {
    return await verifyTurnstileInner(request, env, options);
  } catch {
    console.error("turnstile rejected", options?.action || "", "siteverify-unreachable");
    return turnstileFailure(request);
  }
}
