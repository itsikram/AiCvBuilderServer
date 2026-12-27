/**
 * Delivers one email, the same way the Connect server does: through Resend's HTTP API or through
 * SMTP. SMTP connects over IPv4, checks the login before sending, tries the other standard port
 * when the first can't be reached (587 <-> 465), and keeps the setup that worked for later emails.
 *
 * Takes its settings as an argument (see integrations.email()), so it needs no database.
 */
import dns from "node:dns";
import net from "node:net";
import nodemailer, { type Transporter } from "nodemailer";

export interface MailSettings {
  /** "resend" or "smtp"; empty picks Resend when it has an API key, else SMTP. */
  provider: string;
  resendApiKey: string;
  resendFrom: string;
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  /** False while EMAIL_FROM is only the built-in default. */
  fromIsSet: boolean;
}

export interface Mail {
  /** One address, or several separated by commas. */
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
}

export interface Delivery {
  host: string;
  port: number;
  from: string;
}

const RESEND_HOST = "api.resend.com";
const SMTP_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };

/** The machine's own mail server, as cPanel hosting has (Exim). */
export const isLocalSmtp = (host: string) => /^(localhost|127\.0\.0\.1|::1)$/i.test(host.trim());

const isGmail = (host: string) => /^smtp\.(gmail|googlemail)\.com$/i.test(host.trim());

export const mailProvider = (settings: MailSettings): "resend" | "smtp" => {
  const chosen = settings.provider.trim().toLowerCase();
  if (chosen === "resend" || chosen === "smtp") return chosen;
  return settings.resendApiKey ? "resend" : "smtp";
};

/** What is missing before email can be sent, or "" when it is ready. */
export const missingMailSetup = (settings: MailSettings): string => {
  if (mailProvider(settings) === "resend") return settings.resendApiKey ? "" : "the Resend API key";
  if (!settings.host) return "the SMTP host";
  if (isLocalSmtp(settings.host)) return "";
  if (!settings.user) return "the SMTP username";
  return settings.pass ? "" : "the SMTP password";
};

const displayName = (from: string) => from.match(/^\s*"?([^"<]*?)"?\s*</)?.[1] ?? "";

const withName = (address: string, nameSource: string) => {
  const name = displayName(nameSource);
  return address.includes("<") || !name ? address : `"${name}" <${address}>`;
};

export const senderAddress = (settings: MailSettings): string => {
  if (mailProvider(settings) === "resend") {
    return settings.resendFrom ? withName(settings.resendFrom, settings.from) : settings.from;
  }
  // Mailboxes such as Gmail only send as themselves, so until a From address is chosen use the login
  const loginIsAddress = settings.user.includes("@") && !isLocalSmtp(settings.host);
  return !settings.fromIsSet && loginIsAddress ? withName(settings.user, settings.from) : settings.from;
};

/** The configured port first, then the other standard one. */
export const smtpPorts = (settings: Pick<MailSettings, "host" | "port">): number[] => {
  if (isLocalSmtp(settings.host)) return [settings.port];
  return [settings.port, settings.port === 465 ? 587 : 465];
};

/** An IPv4 address of the host: some hosts have IPv6 DNS answers but no IPv6 route. */
const ipv4Of = async (host: string) => {
  if (net.isIP(host)) return host;
  const [address] = await dns.promises.resolve4(host);
  return address ?? host;
};

const createTransport = async (settings: MailSettings, port: number): Promise<Transporter> => {
  const host = settings.host.trim();
  const secure = port === 465;
  if (isLocalSmtp(host)) {
    return nodemailer.createTransport({
      host,
      port,
      secure,
      // The local relay accepts mail from the account without logging in
      auth: settings.user ? { user: settings.user, pass: settings.pass } : undefined,
      // Its certificate names the server (e.g. *.secureserver.net), not "localhost"
      tls: { rejectUnauthorized: false },
      ...SMTP_TIMEOUTS,
    });
  }
  return nodemailer.createTransport({
    host: await ipv4Of(host),
    port,
    secure,
    // Never send the password over a connection the server didn't encrypt
    requireTLS: !secure,
    auth: {
      user: settings.user.trim(),
      // Google shows app passwords in groups of four; the spaces aren't part of the password
      pass: isGmail(host) ? settings.pass.replace(/\s+/g, "") : settings.pass,
    },
    // The connection goes to an IP address, so name the host the certificate is checked against
    tls: { minVersion: "TLSv1.2", ...(net.isIP(host) ? {} : { servername: host }) },
    ...SMTP_TIMEOUTS,
  });
};

const smtpErrorMessage = (error: unknown) => {
  const err = error as NodeJS.ErrnoException;
  // EACCES/EPERM on connect: the hosting's firewall blocks outbound SMTP to that port
  return err.syscall === "connect" && /EACCES|EPERM/.test(err.message)
    ? `${err.message} (blocked by this hosting's firewall)`
    : err.message;
};

interface Connection {
  transport: Transporter;
  port: number;
}

const connect = async (settings: MailSettings): Promise<Connection> => {
  const failures: string[] = [];
  for (const port of smtpPorts(settings)) {
    let transport: Transporter | undefined;
    try {
      transport = await createTransport(settings, port);
      await transport.verify();
      return { transport, port };
    } catch (error) {
      transport?.close();
      failures.push(`${settings.host}:${port}: ${smtpErrorMessage(error)}`);
      // The server answered and refused the login: another port would refuse it too
      if ((error as { code?: string }).code === "EAUTH") break;
    }
  }
  throw new Error(failures.join(" | "));
};

// The connection setup that last worked, reused until the settings change or a send fails
let current: { key: string; connection: Promise<Connection> } | null = null;

const connectionKey = (settings: MailSettings) => JSON.stringify([settings.host, settings.port, settings.user, settings.pass]);

const connectionFor = (settings: MailSettings): Promise<Connection> => {
  const key = connectionKey(settings);
  if (current?.key !== key) current = { key, connection: connect(settings) };
  return current.connection;
};

// A blocked port takes up to 20 seconds to fail, so the answer is remembered for a while
const RETRY_AFTER_MS = 5 * 60 * 1000;
let unreachable: { key: string; at: number } | null = null;

/** Whether email can go out now: the settings are complete and the SMTP server accepts the login. */
export const mailWorks = async (settings: MailSettings): Promise<boolean> => {
  if (missingMailSetup(settings)) return false;
  if (mailProvider(settings) === "resend") return true;
  const key = connectionKey(settings);
  if (unreachable?.key === key && Date.now() - unreachable.at < RETRY_AFTER_MS) return false;
  const pending = connectionFor(settings);
  try {
    await pending;
    unreachable = null;
    return true;
  } catch (error) {
    if (current?.connection === pending) current = null;
    unreachable = { key, at: Date.now() };
    console.error(`Email can't be sent: ${(error as Error).message}`);
    return false;
  }
};

const sendViaSmtp = async (settings: MailSettings, mail: Mail): Promise<Delivery> => {
  const from = senderAddress(settings);
  const pending = connectionFor(settings);
  try {
    const { transport, port } = await pending;
    unreachable = null;
    await transport.sendMail({ from, ...mail });
    return { host: settings.host, port, from };
  } catch (error) {
    if (current?.connection === pending) current = null;
    throw error;
  }
};

const sendViaResend = async (settings: MailSettings, mail: Mail): Promise<Delivery> => {
  const from = senderAddress(settings);
  const response = await fetch(`https://${RESEND_HOST}/emails`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.resendApiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: mail.to.split(",").map((address) => address.trim()).filter(Boolean),
      subject: mail.subject,
      html: mail.html,
      ...(mail.replyTo && { reply_to: mail.replyTo }),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
  if (!response.ok || !body.id) {
    throw new Error(`Resend refused the email (HTTP ${response.status}): ${body.message || "no details given"}`);
  }
  return { host: RESEND_HOST, port: 443, from };
};

/** Sends the email with the chosen provider, or throws an error that says what went wrong. */
export const deliver = (settings: MailSettings, mail: Mail): Promise<Delivery> =>
  mailProvider(settings) === "resend" ? sendViaResend(settings, mail) : sendViaSmtp(settings, mail);
