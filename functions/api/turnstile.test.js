import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { onRequestPost as notify } from "./notify.js";
import { onRequestPost as intake } from "./support-intake.js";
import {
  isAllowedTurnstileHostname,
  SITEVERIFY_TIMEOUT_MS,
  SITEVERIFY_URL,
  SUPPORT_TURNSTILE_ACTION,
  TURNSTILE_FAILURE_MESSAGE,
  TURNSTILE_MAX_TOKEN_LENGTH,
  verifyTurnstile,
} from "./_turnstile.js";

const valid = {
  name: "Ada Lovelace",
  email: "ada@plant.example",
  requestType: "PLC / HMI Troubleshooting",
  issue: "Line 2 stopped after a VFD fault.",
  pricingTier: "standard",
  paymentPreference: "paypal",
  skipPayment: true,
};

const TOKEN = "turnstile-token-value";
const SECRET = "turnstile-test-secret";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

async function quiet(fn) {
  const warn = console.warn;
  const error = console.error;
  const warnings = [];
  const errors = [];
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  console.error = (...args) => errors.push(args.map(String).join(" "));
  try {
    return { result: await fn(), warnings, errors };
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

function intakeRequest(body, headers = {}) {
  return new Request("https://futureautomationllc.com/api/support-intake", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "CF-Connecting-IP": "203.0.113.8",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function siteverifyOk(hostname = "futureautomationllc.com", action = SUPPORT_TURNSTILE_ACTION) {
  return jsonResponse({ success: true, action, hostname });
}

test("hostname allowlist is production plus Pages previews", () => {
  const allowed = [
    "futureautomationllc.com",
    "www.futureautomationllc.com",
    "FUTUREAUTOMATIONLLC.COM",
    "WWW.FutureAutomationLLC.com",
    "preview.futureautomation.pages.dev",
    "a.b.futureautomation.pages.dev",
    "ABC.FutureAutomation.Pages.Dev",
  ];
  const denied = [
    "",
    "localhost",
    "127.0.0.1",
    "futureautomation.pages.dev",
    "notfutureautomation.pages.dev",
    "futureautomationllc.com.evil.com",
    "evil.futureautomationllc.com",
    "www.futureautomationllc.com.attacker.com",
    "futureautomation.pages.dev.evil.com",
    "evil.com/.futureautomation.pages.dev",
    "https://futureautomationllc.com",
    "futureautomationllc.com:443",
    "futureautomationllc.com.",
    ".futureautomation.pages.dev",
    "foo..futureautomation.pages.dev",
    null,
    undefined,
  ];

  for (const hostname of allowed) {
    assert.equal(isAllowedTurnstileHostname(hostname), true, hostname);
  }
  for (const hostname of denied) {
    assert.equal(isAllowedTurnstileHostname(hostname), false, String(hostname));
  }
  assert.equal(SITEVERIFY_TIMEOUT_MS, 10_000);
  assert.equal(TURNSTILE_MAX_TOKEN_LENGTH, 2048);
  assert.equal(SUPPORT_TURNSTILE_ACTION, "support");
});

test("a missing secret skips verification and does not call siteverify", async () => {
  let called = false;
  const request = intakeRequest(valid);
  const { result, warnings } = await quiet(() =>
    withFetch(
      async () => {
        called = true;
        throw new Error("siteverify should not be called");
      },
      () => verifyTurnstile(request, {}, { action: "support", body: valid })
    )
  );

  assert.equal(result, null);
  assert.equal(called, false);
  assert.match(warnings.join("\n"), /TURNSTILE_SECRET is not set/);
});

test("siteverify gets the secret, token, connecting IP, and a 10s timeout", async () => {
  const originalTimeout = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };

  let seen;
  try {
    const request = intakeRequest(
      { ...valid, "cf-turnstile-response": TOKEN },
      { "X-Forwarded-For": "198.51.100.20" }
    );
    const result = await withFetch(async (url, init) => {
      seen = { url: String(url), init };
      return siteverifyOk();
    }, () =>
      verifyTurnstile(request, { TURNSTILE_SECRET: SECRET }, {
        action: "support",
        body: { ...valid, "cf-turnstile-response": TOKEN },
      })
    );

    assert.equal(result, null);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }

  assert.equal(seen.url, SITEVERIFY_URL);
  assert.equal(seen.init.method, "POST");
  assert.equal(new Headers(seen.init.headers).get("content-type"), "application/x-www-form-urlencoded");
  const params = new URLSearchParams(seen.init.body);
  assert.equal(params.get("secret"), SECRET);
  assert.equal(params.get("response"), TOKEN);
  assert.equal(params.get("remoteip"), "203.0.113.8");
  assert.deepEqual(timeouts, [10_000]);
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test("missing, empty, non-string, and oversized tokens are rejected before siteverify", async () => {
  const cases = [
    {},
    { "cf-turnstile-response": "" },
    { "cf-turnstile-response": 12345 },
    { "cf-turnstile-response": "x".repeat(TURNSTILE_MAX_TOKEN_LENGTH + 1) },
  ];

  for (const body of cases) {
    let called = false;
    const request = intakeRequest(body);
    const { result, errors } = await quiet(() =>
      withFetch(
        async () => {
          called = true;
          throw new Error("siteverify should not be called");
        },
        () => verifyTurnstile(request, { TURNSTILE_SECRET: SECRET }, { action: "support", body })
      )
    );
    assert.equal(called, false, JSON.stringify(body));
    assert.equal(result.status, 403);
    const json = await result.json();
    assert.equal(json.ok, false);
    assert.equal(json.delivered, false);
    assert.equal(json.error, TURNSTILE_FAILURE_MESSAGE);
    assert.equal(JSON.stringify(json).includes(SECRET), false);
    assert.equal(errors.join("\n").includes(SECRET), false);
    const token = body["cf-turnstile-response"];
    if (typeof token === "string" && token.length > 20) {
      assert.equal(errors.join("\n").includes(token.slice(0, 32)), false);
    }
  }
});

test("a token of the maximum length is sent to siteverify", async () => {
  const token = "y".repeat(TURNSTILE_MAX_TOKEN_LENGTH);
  let sent = "";
  const result = await quiet(() =>
    withFetch(async (_url, init) => {
      sent = new URLSearchParams(init.body).get("response");
      return siteverifyOk();
    }, () =>
      verifyTurnstile(intakeRequest({}), { TURNSTILE_SECRET: SECRET }, {
        action: "support",
        body: { "cf-turnstile-response": token },
      })
    )
  );
  assert.equal(result.result, null);
  assert.equal(sent, token);
});

test("siteverify failures and mismatched action or hostname are closed", async () => {
  const failures = [
    async () => {
      throw new Error("network down");
    },
    async () => jsonResponse({ success: true, action: "support", hostname: "futureautomationllc.com" }, 500),
    async () => new Response("not-json", { status: 200 }),
    async () => jsonResponse({ success: false, "error-codes": ["invalid-input-response"] }),
    async () => jsonResponse({ success: "true", action: "support", hostname: "futureautomationllc.com" }),
    async () => jsonResponse({ success: true, action: "notify", hostname: "futureautomationllc.com" }),
    async () => jsonResponse({ success: true, action: "support", hostname: "evil.example" }),
    async () => jsonResponse({ success: true, action: "support", hostname: "localhost" }),
    async () => jsonResponse({ success: true, action: "support", hostname: "futureautomation.pages.dev" }),
    async () => jsonResponse(null),
  ];

  for (const fetchImpl of failures) {
    const { result, errors } = await quiet(() =>
      withFetch(fetchImpl, () =>
        verifyTurnstile(intakeRequest({}), { TURNSTILE_SECRET: SECRET }, {
          action: "support",
          body: { "cf-turnstile-response": TOKEN },
        })
      )
    );
    assert.equal(result.status, 403);
    const json = await result.json();
    assert.match(json.error, /Refresh the page and try again/);
    assert.match(json.error, /\(870\) 806-2555/);
    assert.equal(JSON.stringify(json).includes(SECRET), false);
    assert.equal(JSON.stringify(json).includes(TOKEN), false);
    assert.equal(errors.join("\n").includes(SECRET), false);
    assert.equal(errors.join("\n").includes(TOKEN), false);
  }
});

test("an HTML form post gets an HTML 403", async () => {
  const request = new Request("https://futureautomationllc.com/api/notify", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/html",
    },
    body: new URLSearchParams({ name: "Ada" }),
  });
  const { result } = await quiet(() =>
    verifyTurnstile(request, { TURNSTILE_SECRET: SECRET }, { action: "support", body: { name: "Ada" } })
  );
  assert.equal(result.status, 403);
  assert.match(result.headers.get("content-type"), /text\/html/);
  const html = await result.text();
  assert.match(html, /Refresh the page and try again/);
  assert.match(html, /\(870\) 806-2555/);
  assert.match(html, /tel:\+18708062555/);
  assert.equal(html.includes(SECRET), false);
});

test("allowed preview and www hostnames pass", async () => {
  for (const hostname of ["www.futureautomationllc.com", "abc123.futureautomation.pages.dev"]) {
    const result = await withFetch(
      async () => siteverifyOk(hostname),
      () =>
        verifyTurnstile(intakeRequest({}), { TURNSTILE_SECRET: SECRET }, {
          action: "support",
          body: { "cf-turnstile-response": TOKEN },
        })
    );
    assert.equal(result, null, hostname);
  }
});

test("support intake rejects a missing token before Pushover, KV, or email", async () => {
  const calls = [];
  const { result } = await quiet(() =>
    withFetch(
      async (url) => {
        calls.push(String(url));
        throw new Error("no side effects");
      },
      () =>
        intake({
          request: intakeRequest(valid),
          env: {
            TURNSTILE_SECRET: SECRET,
            PUSHOVER_APP_TOKEN: "app",
            PUSHOVER_USER_KEY: "user",
            RESEND_API_KEY: "re_test",
            SUPPORT_REQUESTS: { async put() { throw new Error("kv"); } },
          },
        })
    )
  );
  assert.equal(result.status, 403);
  const body = await result.json();
  assert.equal(body.error, TURNSTILE_FAILURE_MESSAGE);
  assert.deepEqual(calls, []);
});

test("support intake still validates fields after a real token, and does not deliver them", async () => {
  const calls = [];
  const { result } = await quiet(() =>
    withFetch(async (url) => {
      calls.push(String(url));
      return siteverifyOk();
    }, () =>
      intake({
        request: intakeRequest({
          email: "not-an-email",
          "cf-turnstile-response": TOKEN,
        }),
        env: {
          TURNSTILE_SECRET: SECRET,
          PUSHOVER_APP_TOKEN: "app",
          PUSHOVER_USER_KEY: "user",
        },
      })
    )
  );
  assert.equal(result.status, 400);
  const body = await result.json();
  assert.equal(body.fields.email, "Enter a valid email.");
  assert.deepEqual(calls, [SITEVERIFY_URL]);
});

test("support intake verifies Turnstile before delivery and keeps the ticket path", async () => {
  const calls = [];
  let pushoverMessage = "";
  const saved = new Map();
  const { result } = await quiet(() =>
    withFetch(async (url, init) => {
      const u = String(url);
      calls.push(u);
      if (u === SITEVERIFY_URL) return siteverifyOk();
      if (u.includes("api.pushover.net")) {
        pushoverMessage = new URLSearchParams(init.body).get("message");
        return jsonResponse({ status: 1, request: "req" });
      }
      throw new Error(`unexpected fetch ${u}`);
    }, () =>
      intake({
        request: intakeRequest({ ...valid, "cf-turnstile-response": TOKEN }),
        env: {
          TURNSTILE_SECRET: SECRET,
          PUSHOVER_APP_TOKEN: "app-token",
          PUSHOVER_USER_KEY: "user-key",
          SUPPORT_REQUESTS: {
            async put(key, value) {
              saved.set(key, value);
            },
          },
        },
      })
    )
  );

  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.ok, true);
  assert.equal(body.delivered, true);
  assert.match(body.ticketId, /^FA-\d{8}-\d{4}-\d{4}$/);
  assert.equal(calls[0], SITEVERIFY_URL);
  assert.ok(calls[1].includes("api.pushover.net"));
  assert.match(pushoverMessage, /Line 2 stopped after a VFD fault/);
  assert.equal(pushoverMessage.includes(TOKEN), false);
  assert.equal(pushoverMessage.includes(SECRET), false);
  const stored = [...saved.values()].join("\n");
  assert.match(stored, /Line 2 stopped after a VFD fault/);
  assert.equal(stored.includes(TOKEN), false);
  assert.equal(stored.includes(SECRET), false);
});

test("a missing secret still lets support intake deliver", async () => {
  let siteverify = false;
  const { result, warnings } = await quiet(() =>
    withFetch(async (url) => {
      const u = String(url);
      if (u === SITEVERIFY_URL) {
        siteverify = true;
        throw new Error("siteverify should not run");
      }
      if (u.includes("api.pushover.net")) return jsonResponse({ status: 1, request: "req" });
      throw new Error(`unexpected fetch ${u}`);
    }, () =>
      intake({
        request: intakeRequest(valid),
        env: { PUSHOVER_APP_TOKEN: "app", PUSHOVER_USER_KEY: "user" },
      })
    )
  );
  assert.equal(siteverify, false);
  assert.equal(result.status, 200);
  assert.match(warnings.join("\n"), /TURNSTILE_SECRET is not set/);
});

test("notify rejects a direct post before Pushover", async () => {
  const calls = [];
  const { result } = await quiet(() =>
    withFetch(
      async (url) => {
        calls.push(String(url));
        return jsonResponse({ status: 1 });
      },
      () =>
        notify({
          request: new Request("https://futureautomationllc.com/api/notify", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "CF-Connecting-IP": "203.0.113.8",
            },
            body: JSON.stringify({
              name: "Spam",
              type: "plant down",
              issue: "PLANT DOWN",
            }),
          }),
          env: {
            TURNSTILE_SECRET: SECRET,
            PUSHOVER_APP_TOKEN: "app",
            PUSHOVER_USER_KEY: "user",
          },
        })
    )
  );
  assert.equal(result.status, 403);
  assert.deepEqual(calls, []);
});

test("notify still sends a plant-down Pushover after a valid support token", async () => {
  let message = "";
  let priority = "";
  const { result } = await quiet(() =>
    withFetch(async (url, init) => {
      const u = String(url);
      if (u === SITEVERIFY_URL) {
        const params = new URLSearchParams(init.body);
        assert.equal(params.get("response"), TOKEN);
        assert.equal(params.get("remoteip"), "203.0.113.9");
        return siteverifyOk("branch.futureautomation.pages.dev");
      }
      if (u.includes("api.pushover.net")) {
        const params = new URLSearchParams(init.body);
        message = params.get("message");
        priority = params.get("priority");
        return jsonResponse({ status: 1 });
      }
      throw new Error(`unexpected fetch ${u}`);
    }, () =>
      notify({
        request: new Request("https://www.futureautomationllc.com/api/notify", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "CF-Connecting-IP": "203.0.113.9",
          },
          body: new URLSearchParams({
            name: "Ada Lovelace",
            type: "plant-down",
            issue: "Line 2 is down",
            "cf-turnstile-response": TOKEN,
          }),
        }),
        env: {
          TURNSTILE_SECRET: SECRET,
          PUSHOVER_APP_TOKEN: "app",
          PUSHOVER_USER_KEY: "user",
        },
      })
    )
  );

  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.ok, true);
  assert.match(message, /PLANT DOWN — Support Request/);
  assert.match(message, /Line 2 is down/);
  assert.equal(priority, "1");
  assert.equal(message.includes(TOKEN), false);
});

test("the support form embeds an explicit dark Turnstile widget and sends the token", () => {
  const root = new URL("../../", import.meta.url);
  const htmlFiles = readdirSync(root).filter((name) => name.endsWith(".html"));
  const forms = htmlFiles.filter((name) => /<form\b/i.test(readFileSync(new URL(name, root), "utf8")));
  assert.deepEqual(forms, ["request-support.html"]);

  const html = readFileSync(new URL("../../request-support.html", import.meta.url), "utf8");
  assert.match(html, /class="cf-turnstile"/);
  assert.match(html, /data-sitekey="0x4AAAAAAGv4SwQbkIX8bmvR"/);
  assert.match(html, /data-action="support"/);
  assert.match(html, /data-theme="dark"/);
  assert.match(
    html,
    /https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?onload=onSupportTurnstileLoad&render=explicit/
  );
  assert.match(html, /async defer/);
  assert.match(html, /action:\s*'support'/);
  assert.match(html, /theme:\s*'dark'/);
  assert.match(html, /sitekey:\s*'0x4AAAAAAGv4SwQbkIX8bmvR'/);
  assert.match(html, /'cf-turnstile-response':\s*supportTurnstileToken\(\)/);
  assert.match(html, /finally \{\s*resetSupportTurnstile\(\);\s*\}/);
  assert.match(html, /turnstile\.reset\(supportWidgetId\)/);
  assert.match(html, /tel:\+18708062555/);
  assert.match(html, /contact@futureautomationllc\.com/);
  assert.match(html, /Batesville, Arkansas/);

  const validation = html.indexOf("if (firstInvalid)");
  const token = html.indexOf("'cf-turnstile-response'");
  const resetCall = html.indexOf("finally {");
  assert.ok(validation > -1 && validation < token && token < resetCall);
});
