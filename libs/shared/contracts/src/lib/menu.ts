import { z } from 'zod';

/** Money crosses the wire as a decimal string ("1250.00"), never a float. */
export const moneySchema = z.string().regex(/^\d{1,10}(\.\d{1,2})?$/);

export const dietaryTagSchema = z.enum([
  'veg',
  'vegan',
  'spicy',
  'gluten_free',
  'contains_nuts',
  'chef_pick',
  'new',
]);
export type DietaryTag = z.infer<typeof dietaryTagSchema>;

export const menuVariantSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: moneySchema,
});

export const addOnOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: moneySchema,
});

export const addOnGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  minSelect: z.number().int().min(0),
  maxSelect: z.number().int().min(1),
  options: z.array(addOnOptionSchema),
});

export const publicMenuItemSchema = z.object({
  id: z.string(),
  categoryId: z.string(),
  name: z.string(),
  description: z.string(),
  imageUrl: z.string().nullable(),
  /** Optional glTF/GLB model for the 3D / AR viewer. */
  modelUrl: z.string().nullable(),
  basePrice: moneySchema,
  tags: z.array(dietaryTagSchema),
  prepMinutes: z.number().int().nullable(),
  calories: z.number().int().nullable(),
  variants: z.array(menuVariantSchema),
  addOnGroups: z.array(addOnGroupSchema),
  available: z.boolean(),
});
export type PublicMenuItem = z.infer<typeof publicMenuItemSchema>;

export const publicMenuCategorySchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
});
export type PublicMenuCategory = z.infer<typeof publicMenuCategorySchema>;

export const publicMenuSchema = z.object({
  restaurant: z.object({
    name: z.string(),
    tagline: z.string().nullable(),
    currency: z.string(),
    locale: z.string(),
    brandColor: z.string().nullable(),
    logoUrl: z.string().nullable(),
  }),
  table: z.object({ label: z.string(), branchName: z.string() }),
  categories: z.array(publicMenuCategorySchema),
  items: z.array(publicMenuItemSchema),
});
export type PublicMenu = z.infer<typeof publicMenuSchema>;
