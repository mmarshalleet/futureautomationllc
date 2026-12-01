import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { onRequestPost } from "./support-intake.js";
import { NOTIFY_EMAIL, PUSHOVER_MESSAGE_LIMIT, splitPushoverMessages } from "./support-delivery.js";

const valid = {
  name: "Ada Lovelace",
  email: "ada@plant.example",
  requestType: "PLC / HMI Troubleshooting",
  issue: "Line 2 stopped after a VFD fault.",
  pricingTier: "standard",
  paymentPreference: "paypal",
  skipPayment: true,
};

function post(body, headers = { "content-type": "application/json" }) {
  return new Request("https://futureautomationllc.com/api/support-intake", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function memoryKv(fail = false) {
  const saved = new Map();
  return {
    saved,
    async put(key, value) {
      if (fail) throw new Error("kv down");
      saved.set(key, value);
    },
  };
}

function pushoverResponse(status, http = 200) {
  return new Response(JSON.stringify({ status, request: "req" }), {
    status: http,
    headers: { "content-type": "application/json" },
  });
}

function emailResponse(body, http = 200) {
  return new Response(JSON.stringify(body), {
    status: http,
    headers: { "content-type": "application/json" },
  });
}

function router(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.includes("api.pushover.net")) return routes.pushover(init);
    if (u.includes("api.resend.com")) {
      if (typeof routes.resend !== "function") throw new Error(`unexpected resend fetch ${u}`);
      return routes.resend(init);
    }
    if (u.includes("/email/sending/send")) return routes.email(init);
    if (u.includes("paypal.com")) return routes.paypal(init);
    throw new Error(`unexpected fetch ${u}`);
  };
  return { fetchImpl, calls };
}

async function submit(env, fetchImpl, body = valid) {
  return withFetch(fetchImpl, () => onRequestPost({ request: post(body), env }));
}

test("missing config is not a successful delivery", async () => {
  const { fetchImpl, calls } = router({
    pushover: () => {
      throw new Error("pushover should not be called without keys");
    },
    email: () => {
      throw new Error("email should not be called without secrets");
    },
    paypal: () => {
      throw new Error("paypal should not be called");
    },
  });

  const res = await submit({}, fetchImpl);
  const body = await res.json();

  assert.equal(res.status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.delivered, false);
  assert.equal(body.ticketId, undefined);
  assert.equal(body.fallback.phoneDisplay, "(870) 806-2555");
  assert.equal(body.fallback.phoneTel, "tel:+18708062555");
  assert.equal(body.fallback.email, "contact@futureautomationllc.com");
  assert.deepEqual(body.channels, { pushover: "skipped", store: "skipped", email: "skipped" });
  assert.equal(calls.length, 0);
});

test("a Pushover HTTP error is not success when nothing else is delivered", async () => {
  const env = { PUSHOVER_APP_TOKEN: "app", PUSHOVER_USER_KEY: "user" };
  const { fetchImpl } = router({
    pushover: () => pushoverResponse(0, 200),
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();

  assert.equal(res.status, 503);
  assert.equal(body.delivered, false);
  assert.equal(body.ok, false);
  assert.equal(body.channels.pushover, "failed");
});

test("Pushover network failure is not success", async () => {
  const env = { PUSHOVER_APP_TOKEN: "app", PUSHOVER_USER_KEY: "user" };
  const { fetchImpl } = router({
    pushover: () => {
      throw new Error("socket hang up");
    },
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.delivered, false);
  assert.equal(body.channels.pushover, "failed");
});

test("success only when Pushover actually accepts the message", async () => {
  const env = { PUSHOVER_APP_TOKEN: "app-token", PUSHOVER_USER_KEY: "user-key" };
  let sent;
  const { fetchImpl } = router({
    pushover: (init) => {
      sent = new URLSearchParams(init.body);
      return pushoverResponse(1, 200);
    },
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.delivered, true);
  assert.match(body.ticketId, /^FA-\d{8}-\d{4}-\d{4}$/);
  assert.equal(body.channels.pushover, "sent");
  assert.equal(body.channels.store, "skipped");
  assert.equal(body.channels.email, "skipped");
  assert.equal(sent.get("token"), "app-token");
  assert.equal(sent.get("user"), "user-key");
  assert.match(sent.get("message"), /Line 2 stopped/);
  assert.match(sent.get("message"), new RegExp(body.ticketId));
});

test("a long issue is delivered in full when Pushover is the only channel", async () => {
  const issue = `HEAD-${"alpha ".repeat(200)}TAIL-END-OF-ISSUE`;
  assert.ok(issue.length > PUSHOVER_MESSAGE_LIMIT);
  const env = { PUSHOVER_APP_TOKEN: "app-token", PUSHOVER_USER_KEY: "user-key" };
  const messages = [];
  const { fetchImpl } = router({
    pushover: (init) => {
      messages.push(new URLSearchParams(init.body).get("message"));
      return pushoverResponse(1, 200);
    },
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl, { ...valid, issue });
  const body = await res.json();
  const restored = messages.map((part) => part.replace(/^\(\d+\/\d+\) /, "")).join("");

  assert.equal(res.status, 200);
  assert.equal(body.delivered, true);
  assert.ok(messages.length > 1);
  assert.ok(messages.every((part) => part.length <= PUSHOVER_MESSAGE_LIMIT));
  assert.match(restored, /HEAD-/);
  assert.match(restored, /TAIL-END-OF-ISSUE/);
  assert.equal(splitPushoverMessages(issue).map((part) => part.replace(/^\(\d+\/\d+\) /, "")).join(""), issue);
});

test("a partial Pushover push is not success when the rest of the issue was not stored", async () => {
  const issue = `START-${"detail ".repeat(300)}UNSENT-TAIL`;
  assert.ok(issue.length > PUSHOVER_MESSAGE_LIMIT);
  const env = { PUSHOVER_APP_TOKEN: "app", PUSHOVER_USER_KEY: "user" };
  let calls = 0;
  const { fetchImpl } = router({
    pushover: () => {
      calls += 1;
      return calls === 1 ? pushoverResponse(1, 200) : pushoverResponse(0, 400);
    },
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl, { ...valid, issue });
  const body = await res.json();

  assert.ok(calls >= 2);
  assert.equal(res.status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.delivered, false);
  assert.equal(body.ticketId, undefined);
  assert.equal(body.channels.pushover, "failed");
  assert.equal(body.fallback.phoneDisplay, "(870) 806-2555");
});

test("a stored copy keeps the full issue when a later Pushover part fails", async () => {
  const issue = `START-${"detail ".repeat(300)}KEPT-TAIL`;
  const kv = memoryKv();
  const env = {
    PUSHOVER_APP_TOKEN: "app",
    PUSHOVER_USER_KEY: "user",
    SUPPORT_REQUESTS: kv,
  };
  let calls = 0;
  const { fetchImpl } = router({
    pushover: () => {
      calls += 1;
      return calls === 1 ? pushoverResponse(1, 200) : pushoverResponse(0, 500);
    },
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl, { ...valid, issue });
  const body = await res.json();
  const stored = JSON.parse(kv.saved.get(`support-request:${body.ticketId}`));

  assert.equal(res.status, 200);
  assert.equal(body.delivered, true);
  assert.equal(body.channels.pushover, "failed");
  assert.equal(body.channels.store, "stored");
  assert.equal(stored.issue, issue);
});

test("Pushover parts stay within the limit and round-trip the full text", () => {
  for (const length of [1, 1024, 1025, 2048, 4096]) {
    const message = "x".repeat(length);
    const parts = splitPushoverMessages(message);
    assert.ok(parts.every((part) => part.length <= PUSHOVER_MESSAGE_LIMIT));
    const restored = parts.map((part) => part.replace(/^\(\d+\/\d+\) /, "")).join("");
    assert.equal(restored, message);
  }
});

test("KV store alone is a real delivery and keeps the request", async () => {
  const kv = memoryKv();
  const { fetchImpl, calls } = router({
    pushover: () => {
      throw new Error("no keys, no call");
    },
    email: () => {
      throw new Error("no email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit({ SUPPORT_REQUESTS: kv }, fetchImpl, {
    ...valid,
    company: "",
    paymentPreference: "po-net30",
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.delivered, true);
  assert.equal(body.paymentPreference, "po-net30");
  assert.equal(body.channels.store, "stored");
  assert.equal(body.channels.pushover, "skipped");
  assert.equal(calls.length, 0);

  const stored = JSON.parse(kv.saved.get(`support-request:${body.ticketId}`));
  assert.equal(stored.email, valid.email);
  assert.equal(stored.company, "");
  assert.equal(stored.issue, valid.issue);
  assert.equal(stored.paymentPreference, "po-net30");
  assert.equal(stored.amount, "495.00");
  assert.equal(stored.plantDown, false);
});

test("company is optional and a missing name is a field error, not a fallback", async () => {
  let fetches = 0;
  const res = await withFetch(
    async () => {
      fetches += 1;
      throw new Error("should not deliver an invalid form");
    },
    () =>
      onRequestPost({
        request: post({ ...valid, name: "  ", company: "" }),
        env: { SUPPORT_REQUESTS: memoryKv() },
      })
  );
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.ok, false);
  assert.equal(body.delivered, false);
  assert.equal(body.fields.name, "Contact name is required.");
  assert.equal(body.fields.company, undefined);
  assert.equal(fetches, 0);
});

test("invalid email is rejected before any delivery", async () => {
  const res = await onRequestPost({
    request: post({ ...valid, email: "not-an-email" }),
    env: {},
  });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.fields.email, "Enter a valid email.");
});

test("one successful channel is enough when the others fail", async () => {
  const kv = memoryKv(true);
  const env = {
    PUSHOVER_APP_TOKEN: "app",
    PUSHOVER_USER_KEY: "user",
    SUPPORT_REQUESTS: kv,
    SUPPORT_EMAIL: {
      async send() {
        return { messageId: "<delivered@futureautomationllc.com>" };
      },
    },
  };
  let priority;
  const { fetchImpl, calls } = router({
    pushover: (init) => {
      priority = new URLSearchParams(init.body).get("priority");
      return pushoverResponse(0, 400);
    },
    email: () => {
      throw new Error("rest should not run after the binding succeeds");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl, { ...valid, pricingTier: "emergency", plantDown: "true" });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.delivered, true);
  assert.equal(body.plantDown, true);
  assert.equal(body.channels.pushover, "failed");
  assert.equal(body.channels.store, "failed");
  assert.equal(body.channels.email, "sent");
  assert.equal(priority, "1");
  assert.equal(calls.length, 1);
  assert.equal(kv.saved.size, 0);
});

test("email binding without a message id does not count, REST delivery does", async () => {
  let bindingCalls = 0;
  const env = {
    SUPPORT_EMAIL: {
      async send() {
        bindingCalls += 1;
        throw new Error("binding down");
      },
    },
    CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_EMAIL_API_TOKEN: "token",
  };
  const { fetchImpl, calls } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    email: (init) => {
      assert.equal(init.headers.authorization, "Bearer token");
      const payload = JSON.parse(init.body);
      assert.equal(payload.to, NOTIFY_EMAIL);
      assert.equal(payload.from, "support-intake@futureautomationllc.com");
      assert.equal(payload.reply_to, valid.email);
      return emailResponse({
        success: true,
        result: {
          message_id: "<id@futureautomationllc.com>",
          delivered: [NOTIFY_EMAIL],
          permanent_bounces: [],
          queued: [],
        },
      });
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();
  assert.equal(bindingCalls, 1);
  assert.equal(calls.length, 1);
  assert.equal(body.delivered, true);
  assert.equal(body.channels.email, "sent");
});

test("REST success without an accepted recipient is not delivery", async () => {
  const env = {
    CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_EMAIL_API_TOKEN: "token",
  };
  const { fetchImpl } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    email: () =>
      emailResponse({
        success: true,
        result: { message_id: "<id>", delivered: [], queued: [], permanent_bounces: [] },
      }),
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.delivered, false);
  assert.equal(body.channels.email, "failed");
  assert.equal(body.fallback.email, NOTIFY_EMAIL);
});

test("a queued REST recipient counts as delivery", async () => {
  const env = {
    CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_EMAIL_API_TOKEN: "token",
  };
  const { fetchImpl } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    email: () =>
      emailResponse({
        success: true,
        result: { message_id: "<id>", delivered: [], queued: [NOTIFY_EMAIL], permanent_bounces: [] },
      }),
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.channels.email, "sent");
});

function resendResponse(body, http = 200) {
  return emailResponse(body, http);
}

test("Resend alone delivers the request with the submitted fields", async () => {
  let payload;
  let headers;
  const env = { RESEND_API_KEY: "re_test_key" };
  const { fetchImpl, calls } = router({
    pushover: () => {
      throw new Error("no pushover keys");
    },
    resend: (init) => {
      headers = init.headers;
      payload = JSON.parse(init.body);
      return resendResponse({ id: "email_123" });
    },
    email: () => {
      throw new Error("cloudflare email should not run");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl, {
    ...valid,
    company: "Acme Plant",
    phone: "555-0100",
    plcPlatform: "ControlLogix",
    hmiType: "PanelView",
    paymentPreference: "po-net30",
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.delivered, true);
  assert.equal(body.channels.email, "sent");
  assert.equal(body.channels.pushover, "skipped");
  assert.equal(body.channels.store, "skipped");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(headers.authorization, "Bearer re_test_key");
  assert.equal(payload.from, "onboarding@resend.dev");
  assert.equal(payload.to, NOTIFY_EMAIL);
  assert.equal(payload.reply_to, valid.email);
  assert.equal(payload.subject, "New support request: PLC / HMI Troubleshooting from Ada Lovelace / Acme Plant");
  assert.match(payload.text, /Name: Ada Lovelace/);
  assert.match(payload.text, /Company: Acme Plant/);
  assert.match(payload.text, /Phone: 555-0100/);
  assert.match(payload.text, /Email: ada@plant\.example/);
  assert.match(payload.text, /Support type: PLC \/ HMI Troubleshooting/);
  assert.match(payload.text, /PLC platform: ControlLogix/);
  assert.match(payload.text, /HMI type: PanelView/);
  assert.match(payload.text, /PO \/ net-30: PO \/ net-30 quote requested/);
  assert.match(payload.text, /Message: Line 2 stopped after a VFD fault\./);
  assert.match(payload.text, /Submitted: \d{4}-\d{2}-\d{2}T/);
  assert.match(payload.text, new RegExp(`Ticket: ${body.ticketId}`));
  assert.match(payload.html, /Acme Plant/);
  assert.equal(payload.html.includes(env.RESEND_API_KEY), false);
  assert.equal(payload.text.includes(env.RESEND_API_KEY), false);
});

test("Resend from and to are configurable, and HTML is escaped", async () => {
  let payload;
  const env = {
    RESEND_API_KEY: "re_test_key",
    RESEND_FROM: "Future Automation LLC <support-intake@futureautomationllc.com>",
    SUPPORT_EMAIL_TO: "contact@futureautomationllc.com",
  };
  const { fetchImpl } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    resend: (init) => {
      payload = JSON.parse(init.body);
      return resendResponse({ id: "email_456" });
    },
    email: () => {
      throw new Error("no cloudflare email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl, {
    ...valid,
    name: `Ada <script>alert(1)</script> & "O'Hare"`,
    company: "",
    phone: "",
    issue: "Line\n<script>down</script>",
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.channels.email, "sent");
  assert.equal(payload.from, env.RESEND_FROM);
  assert.equal(payload.to, "contact@futureautomationllc.com");
  assert.equal(payload.reply_to, valid.email);
  assert.equal(
    payload.subject,
    `New support request: PLC / HMI Troubleshooting from Ada <script>alert(1)</script> & "O'Hare"`
  );
  assert.match(payload.text, /Company: \(not provided\)/);
  assert.match(payload.text, /Phone: \(not provided\)/);
  assert.match(payload.text, /PO \/ net-30: PayPal prepay/);
  assert.match(payload.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(payload.html, /&amp;/);
  assert.match(payload.html, /&quot;O&#39;Hare&quot;/);
  assert.match(payload.html, /Line\n&lt;script&gt;down&lt;\/script&gt;/);
  assert.equal(payload.html.includes("<script>"), false);
  assert.equal(payload.html.includes("<b>"), false);
});

test("a Resend failure is logged and does not undo a stored request", async () => {
  const kv = memoryKv();
  const env = { RESEND_API_KEY: "re_test_key", SUPPORT_REQUESTS: kv };
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.map((part) => String(part)).join(" "));
  };
  try {
    const { fetchImpl } = router({
      pushover: () => {
        throw new Error("no pushover");
      },
      resend: () =>
        resendResponse({ name: "validation_error", message: "The domain is not verified." }, 422),
      email: () => {
        throw new Error("no cloudflare email");
      },
      paypal: () => {
        throw new Error("no paypal");
      },
    });

    const res = await submit(env, fetchImpl);
    const body = await res.json();
    const logged = errors.join("\n");

    assert.equal(res.status, 200);
    assert.equal(body.delivered, true);
    assert.equal(body.channels.email, "failed");
    assert.equal(body.channels.store, "stored");
    assert.match(logged, /support-intake resend/);
    assert.match(logged, /http_422/);
    assert.match(logged, /validation_error/);
    assert.equal(logged.includes("re_test_key"), false);
    assert.equal(kv.saved.size, 1);
  } finally {
    console.error = original;
  }
});

test("a Resend network error is logged and is not success on its own", async () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.map((part) => String(part)).join(" "));
  };
  try {
    const { fetchImpl } = router({
      pushover: () => {
        throw new Error("no pushover");
      },
      resend: () => {
        throw new Error("socket hang up");
      },
      email: () => {
        throw new Error("no cloudflare email");
      },
      paypal: () => {
        throw new Error("no paypal");
      },
    });

    const res = await submit({ RESEND_API_KEY: "re_test_key" }, fetchImpl);
    const body = await res.json();

    assert.equal(res.status, 503);
    assert.equal(body.delivered, false);
    assert.equal(body.channels.email, "failed");
    assert.match(errors.join("\n"), /socket hang up/);
  } finally {
    console.error = original;
  }
});

test("Resend success without an id is not delivery", async () => {
  const { fetchImpl } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    resend: () => resendResponse({ ok: true }),
    email: () => {
      throw new Error("no cloudflare email");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit({ RESEND_API_KEY: "re_test_key" }, fetchImpl);
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.delivered, false);
  assert.equal(body.channels.email, "failed");
});

test("Resend is skipped when another email path already can send and the key is absent", async () => {
  let bindingCalls = 0;
  const env = {
    SUPPORT_EMAIL: {
      async send() {
        bindingCalls += 1;
        return { messageId: "<bound@futureautomationllc.com>" };
      },
    },
  };
  const { fetchImpl, calls } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    resend: () => {
      throw new Error("resend should not be called without a key");
    },
    email: () => {
      throw new Error("rest should not run");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.channels.email, "sent");
  assert.equal(bindingCalls, 1);
  assert.equal(calls.length, 0);
});

test("a failed Resend send still allows the email binding to deliver", async () => {
  let bindingCalls = 0;
  const env = {
    RESEND_API_KEY: "re_test_key",
    SUPPORT_EMAIL: {
      async send(message) {
        bindingCalls += 1;
        assert.equal(message.replyTo, valid.email);
        assert.equal(message.to, NOTIFY_EMAIL);
        return { messageId: "<bound@futureautomationllc.com>" };
      },
    },
  };
  const { fetchImpl } = router({
    pushover: () => {
      throw new Error("no pushover");
    },
    resend: () => resendResponse({ message: "blocked" }, 403),
    email: () => {
      throw new Error("rest should not run");
    },
    paypal: () => {
      throw new Error("no paypal");
    },
  });

  const res = await submit(env, fetchImpl);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.channels.email, "sent");
  assert.equal(bindingCalls, 1);
});

test("PayPal failure after a real delivery still reports the request as received", async () => {
  const kv = memoryKv();
  const res = await onRequestPost({
    request: post({ ...valid, skipPayment: false }),
    env: { SUPPORT_REQUESTS: kv },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.delivered, true);
  assert.equal(body.paypalUrl, undefined);
  assert.match(body.paymentError, /request was still received/i);
});

test("PayPal is not started when no channel delivered the request", async () => {
  const res = await withFetch(
    async () => {
      throw new Error("paypal must not be called");
    },
    () =>
      onRequestPost({
        request: post({ ...valid, skipPayment: false }),
        env: {
          PUSHOVER_APP_TOKEN: "app",
          PUSHOVER_USER_KEY: "user",
          PAYPAL_CLIENT_ID: "id",
          PAYPAL_CLIENT_SECRET: "secret",
        },
      })
  );
  // Pushover fetch throws inside the router-less fetch, so delivery fails
  // before PayPal. The thrown fetch is caught per channel.
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.delivered, false);
  assert.equal(body.ticketId, undefined);
});

test("the form defaults to Standard, keeps PayPal, and only claims success after delivery", () => {
  const html = readFileSync(new URL("../../request-support.html", import.meta.url), "utf8");
  const button = html.match(/<button id="submitBtn"[^>]*>/)[0];
  const company = html.match(/<input id="company"[^>]*>/)[0];
  const standard = html.match(/<input id="tier-standard"[^>]*>/)[0];

  assert.equal(button.includes("disabled"), false);
  assert.equal(company.includes("required"), false);
  assert.match(html, /Company \/ Plant \(optional\)/);
  assert.equal(standard.includes("checked"), true);
  assert.match(html, /We reply within 1 business day; plant-down calls same day\./);
  assert.match(html, /\$495 standard, \$795 plant-down/);
  assert.match(html, /Payment is required before support begins/);
  assert.match(html, /Prepay with PayPal/);
  assert.match(
    html,
    /Purchase orders \/ net-30 available for established businesses - request a quote/
  );
  assert.match(html, /tel:\+18708062555/);
  assert.match(html, /contact@futureautomationllc\.com/);

  const gate = html.indexOf("if (!r.ok || !j.ok || j.delivered !== true || !j.ticketId)");
  const success = html.indexOf("Request submitted. Ticket:");
  assert.ok(gate > -1 && success > gate, "success copy must be behind a real delivery check");
  assert.match(html, /function showFallback\(\)/);
  assert.match(html, /showFieldError\(id, message\)/);
});

test("plant-down and checkout pages keep PayPal and offer purchase orders", () => {
  const emergency = readFileSync(new URL("../../emergency-support.html", import.meta.url), "utf8");
  const checkout = readFileSync(new URL("../../support-checkout.html", import.meta.url), "utf8");
  assert.match(emergency, /Payment is required before support begins/);
  assert.match(emergency, /Purchase orders \/ net-30 available for established businesses - request a quote/);
  assert.match(checkout, /Pay with PayPal/);
  assert.match(checkout, /\$495 standard, \$795 plant-down/);
  assert.match(checkout, /Purchase orders \/ net-30 available for established businesses - request a quote/);
  assert.match(checkout, /tel:\+18708062555/);
});
