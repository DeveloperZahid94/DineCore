import { z } from 'zod';
import { RESTAURANT_THEMES, type RestaurantThemeId } from './theme-list';

export const restaurantThemeSchema = z.enum(RESTAURANT_THEMES.map((t) => t.id) as [RestaurantThemeId, ...RestaurantThemeId[]]);
