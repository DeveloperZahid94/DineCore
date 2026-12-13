export interface AdminVariant { id?: string; name: string; price: string; sortOrder: number }
export interface AdminOption { id?: string; name: string; price: string; isAvailable: boolean; sortOrder: number }
export interface AdminGroup { id?: string; name: string; minSelect: number; maxSelect: number; sortOrder: number; options: AdminOption[] }
export interface AdminItem {
  id: string;
  categoryId: string;
  stationId: string | null;
  name: string;
  description: string;
  imageUrl: string | null;
  modelUrl: string | null;
  basePrice: string;
  tags: string[];
  allergens: string[];
  prepMinutes: number | null;
  calories: number | null;
  isAvailable: boolean;
  sortOrder: number;
  version: number;
  soldOutBranchIds: string[];
  variants: AdminVariant[];
  addOnGroups: AdminGroup[];
}
export interface AdminCategory { id: string; name: string; icon: string | null; sortOrder: number; isActive: boolean; version: number }
export interface Station { id: string; name: string; color: string; sortOrder: number; version: number }
export interface AdminMenu { categories: AdminCategory[]; stations: Station[]; items: AdminItem[] }

export const TAG_LABELS: Record<string, string> = {
  veg: 'Vegetarian', vegan: 'Vegan', egg: 'Contains egg', non_veg: 'Non-veg', spicy: 'Spicy', gluten_free: 'Gluten-free',
  contains_nuts: 'Contains nuts', chef_pick: "Chef's pick", new: 'New',
};
/** Diet marks are mutually exclusive: one choice per dish (or none). */
export const DIET_TAGS = ['veg', 'vegan', 'egg', 'non_veg'] as const;
