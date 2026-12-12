import { z } from 'zod';

export const branchWriteSchema = z.object({
  name: z.string().trim().min(2).max(120),
  timezone: z.string().min(1).max(64),
  phone: z.string().trim().max(30).nullish(),
  addressLine: z.string().trim().max(200).nullish(),
  city: z.string().trim().max(80).nullish(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullish(),
  taxInclusive: z.boolean().default(false),
  openingHours: z.record(z.string(), z.unknown()).default({}),
});
export type BranchWrite = z.infer<typeof branchWriteSchema>;

export const branchUpdateSchema = branchWriteSchema.extend({
  version: z.number().int().positive(),
  isActive: z.boolean(),
  /** Omit to keep the current opening hours. */
  openingHours: z.record(z.string(), z.unknown()).optional(),
});
export type BranchUpdate = z.infer<typeof branchUpdateSchema>;

export const branchSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  phone: z.string().nullable(),
  addressLine: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string().nullable(),
  timezone: z.string(),
  taxInclusive: z.boolean(),
  isActive: z.boolean(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  version: z.number().int(),
  taxRate: z.string(),
  serviceChargeRate: z.string(),
  requireOrderConfirmation: z.boolean(),
  receiptFooter: z.string().nullable(),
});
export type Branch = z.infer<typeof branchSchema>;
