import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import nodemailer from "nodemailer";
import { deliver, mailProvider, mailWorks, missingMailSetup, senderAddress, type MailSettings } from "./mailer.js";

// No network: fake DNS, fake SMTP transports and a fake Resend API
interface FakeOptions { host: string; port: number; secure: boolean; requireTLS?: boolean; auth?: { user: string; pass: string }; tls?: { servername?: string } }
let transports: FakeOptions[] = [];
let sent: Array<{ port: number; mail: Record<string, unknown> }> = [];
let verifyError: (port: number) => Error | undefined = () => undefined;
let sendError: Error | undefined;

dns.promises.resolve4 = (async () => ["192.0.2.10"]) as unknown as typeof dns.promises.resolve4;
nodemailer.createTransport = ((options: FakeOptions) => {
  transports.push(options);
  return {
    verify: async () => {
      const error = verifyError(options.port);
      if (error) throw error;
      return true;
    },
    sendMail: async (mail: Record<string, unknown>) => {
      if (sendError) throw sendError;
      sent.push({ port: options.port, mail });
    },
    close: () => undefined,
  };
}) as unknown as typeof nodemailer.createTransport;

let account = 0;
/** Gmail settings with a login no other test used, so each test connects afresh. */
const gmail = (overrides: Partial<MailSettings> = {}): MailSettings => ({
  provider: "",
  resendApiKey: "",
  resendFrom: "",
  host: "smtp.gmail.com",
  port: 587,
  user: `sender${++account}@gmail.com`,
  pass: "abcd efgh ijkl mnop",
  from: "AI CV Builder BD <noreply@example.com>",
  fromIsSet: false,
  ...overrides,
});
const mail = { to: "user@example.com", subject: "Hi", html: "<p>Hi</p>" };

beforeEach(() => {
  transports = [];
  sent = [];
  verifyError = () => undefined;
  sendError = undefined;
});

test("the provider is the chosen one, else Resend when it has a key, else SMTP", () => {
  assert.equal(mailProvider(gmail()), "smtp");
  assert.equal(mailProvider(gmail({ resendApiKey: "key" })), "resend");
  assert.equal(mailProvider(gmail({ resendApiKey: "key", provider: "SMTP" })), "smtp");
  assert.equal(mailProvider(gmail({ provider: "resend" })), "resend");
});

test("says what is missing", () => {
  assert.equal(missingMailSetup(gmail()), "");
  assert.match(missingMailSetup(gmail({ user: "" })), /username/);
  assert.match(missingMailSetup(gmail({ pass: "" })), /password/);
  assert.match(missingMailSetup(gmail({ provider: "resend" })), /Resend API key/);
  assert.equal(missingMailSetup(gmail({ host: "localhost", port: 25, user: "", pass: "" })), "");
});

test("sends from the login's address until a From address is saved", () => {
  const settings = gmail({ user: "me@gmail.com" });
  assert.equal(senderAddress(settings), '"AI CV Builder BD" <me@gmail.com>');
  assert.equal(senderAddress({ ...settings, fromIsSet: true }), settings.from);
  assert.equal(senderAddress({ ...settings, user: "apikey" }), settings.from);
  assert.equal(senderAddress({ ...settings, provider: "resend", resendFrom: "hi@example.com" }), '"AI CV Builder BD" <hi@example.com>');
  assert.equal(senderAddress({ ...settings, provider: "resend" }), settings.from);
});

test("Gmail: connects over IPv4, requires TLS for the real host name, and drops app-password spaces", async () => {
  const result = await deliver(gmail(), mail);
  assert.equal(result.port, 587);
  const [options] = transports;
  assert.equal(options.host, "192.0.2.10");
  assert.equal(options.tls?.servername, "smtp.gmail.com");
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  assert.equal(options.auth?.pass, "abcdefghijklmnop");
});

test("falls back to the other port, and keeps using it for later emails", async () => {
  verifyError = (port) => (port === 587 ? new Error("connect ETIMEDOUT") : undefined);
  const settings = gmail();
  assert.equal((await deliver(settings, mail)).port, 465);
  assert.equal((await deliver(settings, mail)).port, 465);
  assert.deepEqual(transports.map((t) => [t.port, t.secure]), [[587, false], [465, true]]);
  assert.equal(sent.length, 2);
});

test("a refused login is reported without trying the other port", async () => {
  verifyError = () => Object.assign(new Error("Invalid login"), { code: "EAUTH" });
  await assert.rejects(deliver(gmail(), mail), /smtp\.gmail\.com:587: Invalid login/);
  assert.equal(transports.length, 1);
});

test("reports every port that failed, then connects afresh next time", async () => {
  const settings = gmail({ port: 465 });
  verifyError = (port) => new Error(`no route to ${port}`);
  await assert.rejects(deliver(settings, mail), /465: no route to 465 \| smtp\.gmail\.com:587: no route to 587/);
  verifyError = () => undefined;
  assert.equal((await deliver(settings, mail)).port, 465);
});

test("reconnects after a failed send and when the settings change", async () => {
  const settings = gmail();
  await deliver(settings, mail);
  sendError = new Error("connection reset");
  await assert.rejects(deliver(settings, mail), /connection reset/);
  sendError = undefined;
  await deliver(settings, mail);
  assert.equal(transports.length, 2);
  await deliver({ ...settings, pass: "another" }, mail);
  assert.equal(transports.length, 3);
});

test("email counts as working only once the server has accepted the login, and a failure is remembered", async () => {
  assert.equal(await mailWorks(gmail({ pass: "" })), false);
  assert.equal(transports.length, 0);

  const blocked = gmail();
  verifyError = (port) => new Error(`no route to ${port}`);
  assert.equal(await mailWorks(blocked), false);
  assert.equal(transports.length, 2);
  // The next visitor isn't kept waiting for the same failure, but corrected settings are tried at once
  assert.equal(await mailWorks(blocked), false);
  assert.equal(transports.length, 2);
  verifyError = () => undefined;
  assert.equal(await mailWorks({ ...blocked, pass: "corrected" }), true);
  // The email then goes over the connection that was checked
  await deliver({ ...blocked, pass: "corrected" }, mail);
  assert.equal(transports.length, 3);
});

test("localhost uses only its own port and needs no login", async () => {
  verifyError = () => new Error("connect ECONNREFUSED");
  await assert.rejects(deliver(gmail({ host: "localhost", port: 25, user: "", pass: "" }), mail), /localhost:25/);
  assert.equal(transports.length, 1);
  assert.equal(transports[0].auth, undefined);
});

test("Resend gets each recipient and the reply address, and its errors are passed on", async (t) => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let reply = new Response(JSON.stringify({ id: "1" }));
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return reply;
  });
  const settings = gmail({ resendApiKey: "key" });
  await deliver(settings, { ...mail, to: "a@example.com, b@example.com", replyTo: "c@example.com" });
  assert.equal(requests[0].url, "https://api.resend.com/emails");
  assert.deepEqual(requests[0].body.to, ["a@example.com", "b@example.com"]);
  assert.equal(requests[0].body.reply_to, "c@example.com");
  assert.equal(transports.length, 0);

  reply = new Response(JSON.stringify({ message: "The domain is not verified" }), { status: 403 });
  await assert.rejects(deliver(settings, mail), /HTTP 403.*The domain is not verified/);
});
