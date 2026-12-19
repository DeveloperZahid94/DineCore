import { z } from 'zod';

/** Money crosses the wire as a decimal string ("1250.00"), never a float. */
export const MONEY_PATTERN = /^\d{1,10}(\.\d{1,2})?$/;
/** The same, signed (opening balances can be negative). */
export const SIGNED_MONEY_PATTERN = /^-?\d{1,10}(\.\d{1,2})?$/;
export const moneySchema = z.string().regex(MONEY_PATTERN);

export const dietaryTagSchema = z.enum([
  'veg',
  'vegan',
  'egg',
  'non_veg',
  'spicy',
  'gluten_free',
  'contains_nuts',
  'chef_pick',
  'new',
]);
export type DietaryTag = z.infer<typeof dietaryTagSchema>;

/** The 14 major food allergens (EU / UK labelling list). */
export const ALLERGENS = [
  'gluten', 'crustaceans', 'eggs', 'fish', 'peanuts', 'soy', 'milk',
  'tree_nuts', 'celery', 'mustard', 'sesame', 'sulphites', 'lupin', 'molluscs',
] as const;
export const allergenSchema = z.enum(ALLERGENS);
export type Allergen = z.infer<typeof allergenSchema>;
export const ALLERGEN_LABELS: Record<Allergen, string> = {
  gluten: 'Gluten', crustaceans: 'Crustaceans', eggs: 'Eggs', fish: 'Fish', peanuts: 'Peanuts', soy: 'Soy',
  milk: 'Milk', tree_nuts: 'Tree nuts', celery: 'Celery', mustard: 'Mustard', sesame: 'Sesame',
  sulphites: 'Sulphites', lupin: 'Lupin', molluscs: 'Molluscs',
};

/** Guest-side "often ordered together" suggestion (aggregate counts only). */
export const guestSuggestionSchema = z.object({ itemId: z.string(), tables: z.number().int() });
export type GuestSuggestion = z.infer<typeof guestSuggestionSchema>;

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
  allergens: z.array(allergenSchema).default([]),
  /** 1 = best seller at this branch over the last 30 days; absent when not in the top sellers. */
  popularRank: z.number().int().nullish(),
  /** Add-on option ids other guests most often choose with this dish. */
  popularAddOnIds: z.array(z.string()).default([]),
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
    /** Restaurant theme id (RESTAURANT_THEMES); missing or null = the default. */
    theme: z.string().nullish(),
  }),
  table: z.object({ label: z.string(), branchName: z.string() }),
  /** Optional guest features of the restaurant's plan (modules). Missing = on. */
  features: z.object({ ai: z.boolean(), games: z.boolean(), whatsapp: z.boolean() }).partial().optional(),
  categories: z.array(publicMenuCategorySchema),
  items: z.array(publicMenuItemSchema),
});
export type PublicMenu = z.infer<typeof publicMenuSchema>;
