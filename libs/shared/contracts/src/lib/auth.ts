import { z } from 'zod';

/** Passwords: length matters more than character rules (NIST SP 800-63B). */
export const passwordSchema = z
  .string()
  .min(10, 'Use at least 10 characters')
  .max(128, 'Use at most 128 characters');

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Enter a valid email'));

export const registerRequestSchema = z.object({
  restaurantName: z.string().trim().min(2).max(120),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/,
      'Use 3–50 lowercase letters, numbers or hyphens',
    ),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code'),
  ownerName: z.string().trim().min(1).max(120),
  email: emailSchema,
  password: passwordSchema,
  branchName: z.string().trim().min(2).max(120),
  timezone: z.string().min(1).max(64),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const forgotPasswordRequestSchema = z.object({ email: emailSchema });
export const resetPasswordRequestSchema = z.object({
  token: z.string().min(20).max(200),
  password: passwordSchema,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});
export type ChangePasswordRequest = z.infer<typeof changePasswordSchema>;

export const sessionUserSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  email: z.string(),
  fullName: z.string(),
  role: z.string(),
  permissions: z.array(z.string()),
  allBranches: z.boolean(),
  branchIds: z.array(z.uuid()),
  tenantName: z.string(),
  tenantStatus: z.enum(['active', 'suspended', 'closed']),
  /** Signed in with a temporary password: must choose a new one before anything else. */
  mustChangePassword: z.boolean().default(false),
});
export type SessionUser = z.infer<typeof sessionUserSchema>;

/** Returned by login / refresh. The refresh token travels only in an httpOnly cookie. */
export const sessionResponseSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int(),
  user: sessionUserSchema,
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;
