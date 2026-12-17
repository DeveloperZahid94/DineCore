import { z } from 'zod';

const pem = z
  .string()
  .min(1)
  .transform((s) => s.replace(/\\n/g, '\n'));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url(),
  /**
   * Optional: the dinecore_owner connection. Only with it can the platform console apply
   * migrations. Leave it out where a pipeline applies them, so this server cannot change tables.
   */
  DATABASE_MIGRATION_URL: z.url().optional(),
  CORS_ORIGINS: z
    .string()
    .min(1)
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  JWT_PRIVATE_KEY: pem,
  JWT_PUBLIC_KEY: pem,
  /** Number of reverse proxies in front of the API (for correct client IPs). */
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  /** Customer ordering app, used to build QR links: {PUBLIC_ORDER_URL}/t/{token} */
  PUBLIC_ORDER_URL: z.url().default('http://localhost:4200'),
  /** Staff app, used in invitation / password-reset emails. */
  STAFF_APP_URL: z.url().default('http://localhost:4201'),
  SMTP_URL: z.string().default('smtp://localhost:1026'),
  MAIL_FROM: z.string().default('DineCore <no-reply@dinecore.local>'),
  MEDIA_DIR: z.string().default('var/media'),

  /**
   * 32-byte key (base64). Restaurants' email and WhatsApp secrets are encrypted with keys derived
   * from it. Platform API is off without it. (The name is historical: sign-in no longer uses MFA.)
   */
  PLATFORM_MFA_KEY: z
    .string()
    .optional()
    .refine((v) => !v || Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),

  /** AI features run only when credentials are configured (ANTHROPIC_API_KEY or `ant auth login`). */
  AI_ENABLED: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MODEL: z.string().default('claude-opus-5-5'),
});

export type Env = z.infer<typeof envSchema> & { aiEnabled: boolean };

/** Validates configuration at startup. Never prints secret values. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Hosting dashboards store an optional setting left empty as "": treat that as not set.
  const given = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const parsed = envSchema.safeParse(given);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const env = parsed.data;
  return { ...env, aiEnabled: env.AI_ENABLED || !!env.ANTHROPIC_API_KEY };
}
