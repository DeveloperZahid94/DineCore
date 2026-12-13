import type { Logger } from 'pino';
import { renderText, templateValues, type MessageKind, type Params } from './templates';

export interface WhatsAppMessage {
  to: string; // E.164
  kind: MessageKind;
  params: Params;
  /** Approved template (Meta template name / Twilio Content SID); text is sent when absent. */
  template: string | null;
  language: string;
  stopUrl: string | null;
}

export interface SendResult { id: string }

/** A failure. `retry` = worth trying again later (rate limit, outage); `message` is safe to show the owner. */
export class SendError extends Error {
  constructor(message: string, readonly retry: boolean) {
    super(message);
  }
}

export interface WhatsAppSender {
  readonly provider: 'meta' | 'twilio' | 'dev';
  send(msg: WhatsAppMessage): Promise<SendResult>;
}

export interface WhatsAppConfig {
  provider: 'meta' | 'twilio' | 'dev';
  senderId: string | null;
  accountId: string | null;
  /** Decrypted token. Never logged. */
  secret: string | null;
}

const TIMEOUT_MS = 10_000;

async function call(url: string, init: RequestInit, name: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new SendError(`${name}: could not reach the service`, true);
  }
}

async function failure(name: string, res: Response): Promise<SendError> {
  let detail = '';
  try {
    const b = (await res.json()) as { error?: { message?: string }; message?: string };
    detail = b.error?.message ?? b.message ?? '';
  } catch {
    /* not JSON */
  }
  const what = res.status === 401 || res.status === 403 ? 'the token was rejected' : `HTTP ${res.status}`;
  return new SendError(`${name}: ${what}${detail ? ` (${detail.slice(0, 200)})` : ''}`, res.status === 429 || res.status >= 500);
}

/** Meta WhatsApp Cloud API (graph.facebook.com). */
export class MetaSender implements WhatsAppSender {
  readonly provider = 'meta' as const;
  constructor(private readonly phoneNumberId: string, private readonly token: string) {}

  async send(m: WhatsAppMessage): Promise<SendResult> {
    const body = m.template
      ? {
          messaging_product: 'whatsapp', to: m.to.slice(1), type: 'template',
          template: {
            name: m.template, language: { code: m.language },
            components: m.kind === 'test' ? [] : [{ type: 'body', parameters: templateValues(m.kind, m.params).map((text) => ({ type: 'text', text })) }],
          },
        }
      : { messaging_product: 'whatsapp', to: m.to.slice(1), type: 'text', text: { body: renderText(m.kind, m.params, m.stopUrl), preview_url: false } };
    const res = await call(`https://graph.facebook.com/v21.0/${encodeURIComponent(this.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, 'Meta');
    if (!res.ok) throw await failure('Meta', res);
    const json = (await res.json()) as { messages?: { id: string }[] };
    return { id: json.messages?.[0]?.id ?? '' };
  }
}

/** Twilio Programmable Messaging (WhatsApp sender). */
export class TwilioSender implements WhatsAppSender {
  readonly provider = 'twilio' as const;
  constructor(private readonly accountSid: string, private readonly from: string, private readonly token: string) {}

  async send(m: WhatsAppMessage): Promise<SendResult> {
    const form = new URLSearchParams({ From: `whatsapp:${this.from.replace(/^whatsapp:/, '')}`, To: `whatsapp:${m.to}` });
    if (m.template) {
      form.set('ContentSid', m.template);
      form.set('ContentVariables', JSON.stringify(Object.fromEntries(templateValues(m.kind, m.params).map((v, i) => [String(i + 1), v]))));
    } else {
      form.set('Body', renderText(m.kind, m.params, m.stopUrl));
    }
    const res = await call(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.accountSid)}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${this.accountSid}:${this.token}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    }, 'Twilio');
    if (!res.ok) throw await failure('Twilio', res);
    return { id: ((await res.json()) as { sid?: string }).sid ?? '' };
  }
}

/** Local development: nothing leaves the machine; the text goes to the API log and the Settings message log. */
export class DevSender implements WhatsAppSender {
  readonly provider = 'dev' as const;
  constructor(private readonly logger: Logger) {}

  async send(m: WhatsAppMessage): Promise<SendResult> {
    this.logger.info({ to: `…${m.to.slice(-4)}`, kind: m.kind }, `WhatsApp (dev, not sent):\n${renderText(m.kind, m.params, m.stopUrl)}`);
    return { id: `dev-${Date.now().toString(36)}` };
  }
}

export function createWhatsAppSender(c: WhatsAppConfig, logger: Logger): WhatsAppSender {
  if (c.provider === 'dev') return new DevSender(logger);
  if (!c.secret || !c.senderId) throw new SendError('WhatsApp is missing its sender ID or token', false);
  if (c.provider === 'meta') return new MetaSender(c.senderId, c.secret);
  if (!c.accountId) throw new SendError('Twilio needs the Account SID', false);
  return new TwilioSender(c.accountId, c.senderId, c.secret);
}
