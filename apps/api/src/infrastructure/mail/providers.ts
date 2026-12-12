import nodemailer, { type Transporter } from 'nodemailer';

export interface MailMessage {
  to: string;
  toName?: string;
  subject: string;
  html: string;
}

/** Sends one message or throws an Error whose message is safe to show to a platform admin. */
export interface MailSender {
  readonly provider: string;
  send(msg: MailMessage): Promise<void>;
}

export interface SenderIdentity {
  fromEmail: string;
  fromName: string;
  replyTo?: string | null;
}

export interface ProviderConfig extends SenderIdentity {
  provider: 'brevo' | 'sendgrid' | 'smtp';
  /** Decrypted API key (Brevo / SendGrid) or SMTP password. Never logged. */
  secret: string;
  smtpHost?: string | null;
  smtpPort?: number | null;
  smtpSecure?: boolean | null;
  smtpUser?: string | null;
}

const TIMEOUT_MS = 10_000;

/** Pull a human message out of a provider's JSON error without echoing request data. */
async function providerError(name: string, res: Response): Promise<Error> {
  let detail = '';
  try {
    const body = (await res.json()) as { message?: string; errors?: { message?: string }[] };
    detail = body.message ?? body.errors?.[0]?.message ?? '';
  } catch {
    /* not JSON */
  }
  const hint =
    res.status === 401 || res.status === 403
      ? 'the API key was rejected'
      : res.status === 400
        ? 'the sender address may not be verified with the provider'
        : `HTTP ${res.status}`;
  return new Error(`${name}: ${hint}${detail ? ` (${detail.slice(0, 200)})` : ''}`);
}

/** Brevo (formerly Sendinblue) transactional email API. Free tier: 300 emails/day. */
export class BrevoSender implements MailSender {
  readonly provider = 'brevo';
  constructor(
    private readonly apiKey: string,
    private readonly from: SenderIdentity,
  ) {}

  async send(msg: MailMessage) {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: this.from.fromEmail, name: this.from.fromName },
        to: [{ email: msg.to, ...(msg.toName ? { name: msg.toName } : {}) }],
        ...(this.from.replyTo ? { replyTo: { email: this.from.replyTo } } : {}),
        subject: msg.subject,
        htmlContent: msg.html,
      }),
    });
    if (!res.ok) throw await providerError('Brevo', res);
  }
}

/** Twilio SendGrid v3 mail API. */
export class SendGridSender implements MailSender {
  readonly provider = 'sendgrid';
  constructor(
    private readonly apiKey: string,
    private readonly from: SenderIdentity,
  ) {}

  async send(msg: MailMessage) {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: msg.to, ...(msg.toName ? { name: msg.toName } : {}) }] }],
        from: { email: this.from.fromEmail, name: this.from.fromName },
        ...(this.from.replyTo ? { reply_to: { email: this.from.replyTo } } : {}),
        subject: msg.subject,
        content: [{ type: 'text/html', value: msg.html }],
      }),
    });
    if (!res.ok) throw await providerError('SendGrid', res);
  }
}

/** Any SMTP server: Gmail / Outlook / Zoho (free with an app password), Mailtrap, Mailpit, your own. */
export class SmtpSender implements MailSender {
  readonly provider = 'smtp';
  private readonly transport: Transporter;

  constructor(
    target: string | { host: string; port: number; secure: boolean; user?: string | null; pass?: string | null },
    private readonly from: SenderIdentity | string,
  ) {
    this.transport =
      typeof target === 'string'
        ? nodemailer.createTransport(target)
        : nodemailer.createTransport({
            host: target.host,
            port: target.port,
            secure: target.secure,
            // 465 = implicit TLS ("secure"); 587 = submission, which must upgrade with STARTTLS.
            requireTLS: !target.secure && target.port === 587,
            connectionTimeout: TIMEOUT_MS,
            greetingTimeout: TIMEOUT_MS,
            socketTimeout: TIMEOUT_MS,
            ...(target.user ? { auth: { user: target.user, pass: target.pass ?? '' } } : {}),
          });
  }

  async send(msg: MailMessage) {
    const from =
      typeof this.from === 'string' ? this.from : { name: this.from.fromName, address: this.from.fromEmail };
    const replyTo = typeof this.from === 'string' ? undefined : (this.from.replyTo ?? undefined);
    try {
      await this.transport.sendMail({
        from,
        to: msg.toName ? { name: msg.toName, address: msg.to } : msg.to,
        replyTo,
        subject: msg.subject,
        html: msg.html,
      });
    } catch (err) {
      const e = err as { code?: string; responseCode?: number; message?: string };
      const hint =
        e.code === 'EAUTH'
          ? 'the username or password was rejected'
          : e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT' || e.code === 'ESOCKET' || e.code === 'EDNS'
            ? 'could not connect to the server (check host, port and SSL)'
            : (e.message ?? 'sending failed').slice(0, 200);
      throw new Error(`SMTP: ${hint}`, { cause: err });
    }
  }
}

export function createSender(cfg: ProviderConfig): MailSender {
  const from: SenderIdentity = { fromEmail: cfg.fromEmail, fromName: cfg.fromName, replyTo: cfg.replyTo };
  switch (cfg.provider) {
    case 'brevo':
      return new BrevoSender(cfg.secret, from);
    case 'sendgrid':
      return new SendGridSender(cfg.secret, from);
    case 'smtp':
      if (!cfg.smtpHost || !cfg.smtpPort) throw new Error('SMTP: host and port are required');
      return new SmtpSender(
        { host: cfg.smtpHost, port: cfg.smtpPort, secure: !!cfg.smtpSecure, user: cfg.smtpUser, pass: cfg.secret },
        from,
      );
  }
}
