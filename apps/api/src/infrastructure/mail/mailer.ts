import type { Logger } from 'pino';
import { formatMoney, toMinor } from '@dinecore/domain';
import type { Database } from '../database/db';
import { decryptSecret } from '../../common/security/mfa';
import { SmtpSender, createSender, type MailMessage, type MailSender, type ProviderConfig } from './providers';

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const money = (amount: string, currency: string) => formatMoney(toMinor(amount), currency);
const day = (iso: string | Date) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Minimal branded HTML email. All interpolated values are escaped by the callers. */
function layout(title: string, body: string, cta?: { label: string; url: string }, footer = 'Sent by DineCore.') {
  return `<!doctype html><html><body style="margin:0;background:#0c0b0a;font-family:Segoe UI,Arial,sans-serif;color:#f7f1e8">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
  <table width="520" cellpadding="0" cellspacing="0" style="background:#14120f;border:1px solid #2a2520;border-radius:20px;padding:32px">
  <tr><td style="font-size:22px;font-weight:700;padding-bottom:16px">${escape(title)}</td></tr>
  <tr><td style="font-size:15px;line-height:1.6;color:#d8cfc3">${body}</td></tr>
  ${cta ? `<tr><td style="padding-top:24px"><a href="${escape(cta.url)}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#ff8a3d;color:#1a0f06;font-weight:700;text-decoration:none">${escape(cta.label)}</a></td></tr>` : ''}
  <tr><td style="padding-top:28px;font-size:12px;color:#8a8174">${escape(footer)} If you did not expect this email you can ignore it.</td></tr>
  </table></td></tr></table></body></html>`;
}

const box = (rows: [string, string][]) =>
  `<table cellpadding="0" cellspacing="0" style="margin:16px 0;width:100%;background:#1c1915;border:1px solid #2a2520;border-radius:14px">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:10px 16px;color:#8a8174;font-size:13px">${escape(k)}</td><td style="padding:10px 16px;font-weight:600;text-align:right;font-family:Consolas,monospace">${escape(v)}</td></tr>`,
    )
    .join('')}</table>`;

interface CachedSender {
  sender: MailSender | null;
  at: number;
}

export interface TemporaryCredentials {
  name: string;
  restaurant: string;
  email: string;
  tempPassword: string;
  loginUrl: string;
  expiresAt: Date;
}

export interface InvoiceEmail {
  name: string;
  restaurant: string;
  number: string;
  description: string;
  amount: string;
  currency: string;
  dueDate: string;
  daysOverdue?: number;
}

/**
 * Sends email. Restaurant emails (staff invitations) go through the
 * restaurant's own provider when one is configured and enabled; if that
 * provider fails, the platform mail server is used so the email still arrives.
 * Platform emails (credentials, invoices, reminders) always use the platform
 * server, because they come from DineCore, not from the restaurant.
 */
export class Mailer {
  private readonly platform: MailSender;
  private readonly cache = new Map<string, CachedSender>();

  constructor(
    smtpUrl: string,
    from: string,
    private readonly logger: Logger,
    private readonly tenantSettings?: { db: Database; secretsKey: string },
  ) {
    this.platform = new SmtpSender(smtpUrl, from);
  }

  /** Call after a restaurant's email settings change. */
  forget(tenantId: string) {
    this.cache.delete(tenantId);
  }

  /** Decrypts a stored provider configuration. The secret never leaves this process. */
  decryptConfig(row: TenantEmailRow): ProviderConfig {
    if (!this.tenantSettings) throw new Error('Email provider secrets need PLATFORM_MFA_KEY to be configured');
    return {
      provider: row.provider,
      fromEmail: row.from_email,
      fromName: row.from_name,
      replyTo: row.reply_to,
      secret: decryptSecret(row.secret_enc, this.tenantSettings.secretsKey),
      smtpHost: row.smtp_host,
      smtpPort: row.smtp_port,
      smtpSecure: row.smtp_secure,
      smtpUser: row.smtp_user,
    };
  }

  private async senderFor(tenantId: string): Promise<MailSender | null> {
    if (!this.tenantSettings) return null;
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < 60_000) return hit.sender;
    let sender: MailSender | null = null;
    try {
      const [row] = await this.tenantSettings.db.system({ requestId: 'mailer' }, (q) =>
        q<TenantEmailRow>('SELECT * FROM sys.tenant_email_config($1)', [tenantId]),
      );
      sender = row ? createSender(this.decryptConfig(row)) : null;
    } catch (err) {
      this.logger.error({ err: (err as Error).message, tenantId }, 'Could not load restaurant email settings');
    }
    this.cache.set(tenantId, { sender, at: Date.now() });
    return sender;
  }

  /** Never throws: a mail outage must not break the business action. Returns whether it was handed off. */
  private async send(msg: MailMessage, tenantId?: string): Promise<boolean> {
    if (tenantId) {
      const sender = await this.senderFor(tenantId);
      if (sender) {
        try {
          await sender.send(msg);
          return true;
        } catch (err) {
          this.logger.warn(
            { tenantId, provider: sender.provider, reason: (err as Error).message },
            'Restaurant email provider failed; using the platform mail server',
          );
        }
      }
    }
    try {
      await this.platform.send(msg);
      return true;
    } catch (err) {
      this.logger.error({ reason: (err as Error).message, subject: msg.subject }, 'Failed to send email');
      return false;
    }
  }

  /** Sends a test message through a specific provider. Throws with a readable reason on failure. */
  async sendTest(cfg: ProviderConfig, to: string, restaurant: string) {
    await createSender(cfg).send({
      to,
      subject: `Test email from ${restaurant} via DineCore`,
      html: layout(
        'Your email settings work',
        `This test was sent by <b>${escape(restaurant)}</b> through <b>${escape(cfg.provider)}</b> from <b>${escape(cfg.fromEmail)}</b>.<br><br>Staff invitations for this restaurant will now be sent the same way.`,
      ),
    });
  }

  invite(to: string, p: { name: string; inviter: string; restaurant: string; role: string; url: string }, tenantId?: string) {
    return this.send(
      {
        to,
        toName: p.name,
        subject: `You're invited to ${p.restaurant} on DineCore`,
        html: layout(
          `Join ${p.restaurant}`,
          `Hi ${escape(p.name)},<br><br>${escape(p.inviter)} invited you to join <b>${escape(p.restaurant)}</b> as <b>${escape(p.role)}</b>. The link expires in 72 hours.`,
          { label: 'Accept invitation', url: p.url },
          `Sent by ${p.restaurant} using DineCore.`,
        ),
      },
      tenantId,
    );
  }

  passwordReset(to: string, p: { name: string; url: string }) {
    return this.send({
      to,
      toName: p.name,
      subject: 'Reset your DineCore password',
      html: layout(
        'Reset your password',
        `Hi ${escape(p.name)},<br><br>Use the button below to choose a new password. The link expires in 30 minutes and can be used once.`,
        { label: 'Choose a new password', url: p.url },
      ),
    });
  }

  /** New restaurant created by DineCore, or a password reset requested through support. */
  /**
   * welcome: a new restaurant (platform); staff: added by a manager with a temporary
   * password; reset: a new temporary password. tenantId sends through the restaurant's own email.
   */
  temporaryPassword(to: string, p: TemporaryCredentials, kind: 'welcome' | 'staff' | 'reset', tenantId?: string) {
    const intro =
      kind === 'welcome'
        ? `Welcome to DineCore! Your restaurant <b>${escape(p.restaurant)}</b> is ready. Sign in with the details below.`
        : kind === 'staff'
          ? `You have been added to the team at <b>${escape(p.restaurant)}</b>. Sign in with the details below.`
          : `As requested, here is a temporary password for your <b>${escape(p.restaurant)}</b> account.`;
    return this.send({
      to,
      toName: p.name,
      subject: kind === 'welcome' ? `Your DineCore account for ${p.restaurant}`
        : kind === 'staff' ? `Your sign-in for ${p.restaurant}` : 'Your temporary DineCore password',
      html: layout(
        kind === 'reset' ? 'Temporary password' : `Welcome, ${p.name}`,
        `Hi ${escape(p.name)},<br><br>${intro}${box([
          ['Email', p.email],
          ['Temporary password', p.tempPassword],
          ['Valid until', `${day(p.expiresAt)} (UTC)`],
        ])}You will be asked to choose your own password the first time you sign in. Never share it with anyone, including DineCore staff.`,
        { label: 'Sign in', url: p.loginUrl },
      ),
    }, tenantId);
  }

  invoiceIssued(to: string, p: InvoiceEmail) {
    return this.send({
      to,
      toName: p.name,
      subject: `DineCore invoice ${p.number} · ${money(p.amount, p.currency)} due ${day(p.dueDate)}`,
      html: layout(
        `Invoice ${p.number}`,
        `Hi ${escape(p.name)},<br><br>Here is your DineCore membership invoice for <b>${escape(p.restaurant)}</b>.${box([
          ['For', p.description],
          ['Amount', money(p.amount, p.currency)],
          ['Due date', day(p.dueDate)],
        ])}Please pay by the due date to keep your membership active. Reply to this email if you have any questions.`,
        undefined,
        'Sent by DineCore billing.',
      ),
    });
  }

  invoiceReminder(to: string, p: InvoiceEmail) {
    const overdue = (p.daysOverdue ?? 0) > 0;
    return this.send({
      to,
      toName: p.name,
      subject: overdue
        ? `Payment overdue: DineCore invoice ${p.number} (${money(p.amount, p.currency)})`
        : `Reminder: DineCore invoice ${p.number} is due ${day(p.dueDate)}`,
      html: layout(
        overdue ? 'Your payment is overdue' : 'Payment reminder',
        `Hi ${escape(p.name)},<br><br>${
          overdue
            ? `We have not yet received payment for invoice <b>${escape(p.number)}</b>, which was due ${p.daysOverdue} day${p.daysOverdue === 1 ? '' : 's'} ago.`
            : `This is a friendly reminder that invoice <b>${escape(p.number)}</b> is due soon.`
        }${box([
          ['Restaurant', p.restaurant],
          ['For', p.description],
          ['Amount due', money(p.amount, p.currency)],
          ['Due date', day(p.dueDate)],
        ])}${overdue ? 'To avoid any interruption to your service, please pay as soon as possible. ' : ''}If you have already paid, please reply with your payment reference and ignore this reminder.`,
        undefined,
        'Sent by DineCore billing.',
      ),
    });
  }
}

export interface TenantEmailRow {
  provider: 'brevo' | 'sendgrid' | 'smtp';
  from_email: string;
  from_name: string;
  reply_to: string | null;
  secret_enc: string;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_secure: boolean;
  smtp_user: string | null;
}
