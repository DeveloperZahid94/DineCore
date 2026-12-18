import { z } from 'zod';

/**
 * Restaurant themes: the owner picks one in Settings → Restaurant and the guest
 * menu, sign-in, staff app and kitchen display all take it on. The CSS for each
 * lives in libs/web/ui/src/styles/_palettes.scss (keep the colours here in step:
 * the picker draws its swatches from them). "ember" is the default look.
 */
export const RESTAURANT_THEMES = [
  { id: 'ember', name: 'Ember', mood: 'Warm orange glow: grills, BBQ, everyday dining', brand: '#ff7a2f', accent: '#7c5cff', accent2: '#22d3ee', ink: '#08070a', paper: '#f2f0ec' },
  { id: 'garden', name: 'Garden', mood: 'Fresh greens: cafés, salads, healthy kitchens', brand: '#36c77f', accent: '#17927f', accent2: '#f2d24b', ink: '#050a08', paper: '#edf2ee' },
  { id: 'ocean', name: 'Ocean', mood: 'Cool blues: seafood, coastal, juice bars', brand: '#3a9dff', accent: '#6366f1', accent2: '#2ee6c5', ink: '#04080e', paper: '#edf1f6' },
  { id: 'blossom', name: 'Blossom', mood: 'Soft pinks: desserts, bakeries, brunch', brand: '#ff5c93', accent: '#9b5cf6', accent2: '#ffc98a', ink: '#0c0609', paper: '#f6eff2' },
  { id: 'royal', name: 'Royal', mood: 'Rich purple: lounges, shisha, late nights', brand: '#a27bff', accent: '#d9468f', accent2: '#4cc9f0', ink: '#08060e', paper: '#f1eef7' },
  { id: 'bistro', name: 'Bistro', mood: 'Deep reds: steakhouses, Italian, karahi', brand: '#f2545b', accent: '#c4488a', accent2: '#ffd166', ink: '#0c0606', paper: '#f5efed' },
  { id: 'gold', name: 'Noir & Gold', mood: 'Black and gold: fine dining, hotels', brand: '#d6b26a', accent: '#9a7a4a', accent2: '#e8e1d2', ink: '#090807', paper: '#f4f1ea' },
] as const;

export type RestaurantThemeId = (typeof RESTAURANT_THEMES)[number]['id'];
export type RestaurantTheme = (typeof RESTAURANT_THEMES)[number];
export const DEFAULT_THEME: RestaurantThemeId = 'ember';

export const restaurantThemeSchema = z.enum(RESTAURANT_THEMES.map((t) => t.id) as [RestaurantThemeId, ...RestaurantThemeId[]]);

/** The theme to use for a stored value: unknown or missing → the default. */
export function themeOf(id: string | null | undefined): RestaurantTheme {
  return RESTAURANT_THEMES.find((t) => t.id === id) ?? RESTAURANT_THEMES[0];
}

/** What the apps need to dress a page in a restaurant's colours. */
export interface RestaurantLook {
  theme?: string | null;
  /** The owner's own accent colour, over the theme's (null = the theme's). */
  brandColor?: string | null;
}
