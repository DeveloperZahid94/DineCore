import type { Allergen, DietaryTag, PublicMenu, PublicMenuItem } from '@dinecore/contracts';

type DemoItem = Omit<PublicMenuItem, 'allergens' | 'popularRank' | 'popularAddOnIds'>;

/** Diet marks, allergens and "popular" data for the demo (live menus get these from the server). */
const EXTRA: Record<string, { diet: DietaryTag; allergens: Allergen[]; popularRank?: number; popularAddOnIds?: string[] }> = {
  'i-karahi': { diet: 'non_veg', allergens: ['milk'], popularRank: 1, popularAddOnIds: ['o-garlic'] },
  'i-boti': { diet: 'non_veg', allergens: ['milk', 'mustard'], popularRank: 2 },
  'i-steak': { diet: 'non_veg', allergens: ['milk'], popularRank: 4 },
  'i-pulao': { diet: 'non_veg', allergens: [] },
  'i-avocado': { diet: 'vegan', allergens: ['sesame'] },
  'i-poke': { diet: 'non_veg', allergens: ['fish', 'soy', 'sesame'] },
  'i-linguine': { diet: 'non_veg', allergens: ['crustaceans', 'gluten', 'milk'] },
  'i-smash': { diet: 'non_veg', allergens: ['gluten', 'milk', 'eggs', 'sesame'], popularRank: 3, popularAddOnIds: ['o-cheese'] },
  'i-classic': { diet: 'non_veg', allergens: ['gluten', 'milk', 'sesame'] },
  'i-pizza': { diet: 'non_veg', allergens: ['gluten', 'milk'] },
  'i-donut': { diet: 'egg', allergens: ['gluten', 'milk', 'eggs'], popularRank: 5 },
  'i-mocktail': { diet: 'vegan', allergens: [] },
};

/**
 * DEMO DATA — replaced by GET /api/v1/public/menu in Phase 3.
 * Photos: Unsplash (demo only; real images come from restaurant uploads).
 * 3D model: Khronos glTF sample "Avocado" (CC0-1.0).
 */
const img = (id: string) =>
  `https://images.unsplash.com/photo-${id}?auto=format&fit=crop&w=900&q=70`;
const AVOCADO_3D =
  'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Avocado/glTF-Binary/Avocado.glb';

const naan = {
  id: 'g-bread',
  name: 'Add bread',
  minSelect: 0,
  maxSelect: 3,
  options: [
    { id: 'o-naan', name: 'Butter naan', price: '120' },
    { id: 'o-garlic', name: 'Garlic naan', price: '180' },
    { id: 'o-roti', name: 'Tandoori roti', price: '60' },
  ],
};

const RAW: Omit<PublicMenu, 'items'> & { items: DemoItem[] } = {
  restaurant: {
    name: 'Spice Route',
    tagline: 'Fire, smoke & slow-cooked stories',
    currency: 'PKR',
    locale: 'en-PK',
    brandColor: '#ff8a3d',
    logoUrl: null,
  },
  table: { label: 'Table 7', branchName: 'Gulberg' },
  categories: [
    { id: 'c-grill', name: 'BBQ & Grill', icon: '🔥' },
    { id: 'c-mains', name: 'Mains', icon: '🍛' },
    { id: 'c-bowls', name: 'Bowls', icon: '🥗' },
    { id: 'c-burgers', name: 'Burgers & Pizza', icon: '🍔' },
    { id: 'c-desserts', name: 'Desserts', icon: '🍩' },
    { id: 'c-drinks', name: 'Drinks', icon: '🍹' },
  ],
  items: [
    {
      id: 'i-karahi',
      categoryId: 'c-mains',
      name: 'Butter Chicken Karahi',
      description:
        'Charcoal-kissed chicken simmered in a velvety tomato, butter and fenugreek gravy. Served with saffron rice.',
      imageUrl: img('1585937421612-70a008356fbe'),
      modelUrl: null,
      basePrice: '1850',
      tags: ['spicy', 'chef_pick'],
      prepMinutes: 20,
      calories: 780,
      variants: [
        { id: 'v-half', name: 'Half', price: '1850' },
        { id: 'v-full', name: 'Full', price: '3400' },
      ],
      addOnGroups: [
        naan,
        {
          id: 'g-extra',
          name: 'Extras',
          minSelect: 0,
          maxSelect: 2,
          options: [
            { id: 'o-gravy', name: 'Extra gravy', price: '150' },
            { id: 'o-raita', name: 'Mint raita', price: '120' },
          ],
        },
      ],
      available: true,
    },
    {
      id: 'i-boti',
      categoryId: 'c-grill',
      name: 'Chicken Tikka Boti',
      description:
        'Yoghurt and red-chilli marinated chicken, flame-grilled on skewers until smoky and juicy.',
      imageUrl: img('1599487488170-d11ec9c172f0'),
      modelUrl: null,
      basePrice: '1450',
      tags: ['spicy', 'gluten_free'],
      prepMinutes: 18,
      calories: 520,
      variants: [
        { id: 'v-6', name: '6 pieces', price: '1450' },
        { id: 'v-12', name: '12 pieces', price: '2650' },
      ],
      addOnGroups: [naan],
      available: true,
    },
    {
      id: 'i-steak',
      categoryId: 'c-grill',
      name: 'Ribeye Steak Frites',
      description:
        '300 g grain-fed ribeye, rosemary-garlic butter, hand-cut fries and peppercorn jus.',
      imageUrl: img('1600891964092-4316c288032e'),
      modelUrl: null,
      basePrice: '4950',
      tags: ['chef_pick', 'gluten_free'],
      prepMinutes: 25,
      calories: 1120,
      variants: [],
      addOnGroups: [
        {
          id: 'g-done',
          name: 'How would you like it?',
          minSelect: 1,
          maxSelect: 1,
          options: [
            { id: 'o-mr', name: 'Medium rare', price: '0' },
            { id: 'o-m', name: 'Medium', price: '0' },
            { id: 'o-wd', name: 'Well done', price: '0' },
          ],
        },
      ],
      available: true,
    },
    {
      id: 'i-pulao',
      categoryId: 'c-mains',
      name: 'Peshawari Chicken Pulao',
      description:
        'Fragrant long-grain rice slow-cooked in bone broth with whole spices, carrots and tender chicken.',
      imageUrl: img('1603133872878-684f208fb84b'),
      modelUrl: null,
      basePrice: '1350',
      tags: ['gluten_free'],
      prepMinutes: 15,
      calories: 690,
      variants: [],
      addOnGroups: [],
      available: true,
    },
    {
      id: 'i-avocado',
      categoryId: 'c-bowls',
      name: 'Avocado Garden Bowl',
      description:
        'Whole Hass avocado, roasted sweet potato, chickpeas, heirloom tomatoes and tahini-lime dressing.',
      imageUrl: img('1512621776951-a57141f2eefd'),
      modelUrl: AVOCADO_3D,
      basePrice: '1650',
      tags: ['vegan', 'gluten_free', 'new'],
      prepMinutes: 10,
      calories: 540,
      variants: [],
      addOnGroups: [
        {
          id: 'g-protein',
          name: 'Add protein',
          minSelect: 0,
          maxSelect: 1,
          options: [
            { id: 'o-tofu', name: 'Grilled tofu', price: '350' },
            { id: 'o-halloumi', name: 'Halloumi', price: '450' },
          ],
        },
      ],
      available: true,
    },
    {
      id: 'i-poke',
      categoryId: 'c-bowls',
      name: 'Salmon Poke Bowl',
      description:
        'Seared salmon, sushi rice, edamame, sweetcorn, pickled cabbage and sesame-soy glaze.',
      imageUrl: img('1546069901-ba9599a7e63c'),
      modelUrl: null,
      basePrice: '2850',
      tags: ['new'],
      prepMinutes: 12,
      calories: 610,
      variants: [],
      addOnGroups: [],
      available: true,
    },
    {
      id: 'i-linguine',
      categoryId: 'c-mains',
      name: 'Chilli Prawn Linguine',
      description:
        'Tiger prawns, cherry tomatoes, garlic, chilli flakes and parsley tossed through bronze-cut linguine.',
      imageUrl: img('1563379926898-05f4575a45d8'),
      modelUrl: null,
      basePrice: '2450',
      tags: ['spicy'],
      prepMinutes: 16,
      calories: 820,
      variants: [],
      addOnGroups: [],
      available: true,
    },
    {
      id: 'i-smash',
      categoryId: 'c-burgers',
      name: 'Double Smash Burger',
      description:
        'Two crispy-edged beef patties, aged cheddar, caramelised onion and house sauce on a toasted brioche.',
      imageUrl: img('1568901346375-23c9450c58cd'),
      modelUrl: null,
      basePrice: '1750',
      tags: ['chef_pick'],
      prepMinutes: 14,
      calories: 980,
      variants: [],
      addOnGroups: [
        {
          id: 'g-burger',
          name: 'Make it yours',
          minSelect: 0,
          maxSelect: 3,
          options: [
            { id: 'o-cheese', name: 'Extra cheese', price: '150' },
            { id: 'o-jal', name: 'Jalapeños', price: '80' },
            { id: 'o-fries', name: 'Loaded fries', price: '450' },
          ],
        },
      ],
      available: true,
    },
    {
      id: 'i-classic',
      categoryId: 'c-burgers',
      name: 'Classic Beef Burger',
      description:
        'Flame-grilled beef, crisp lettuce, tomato, red onion and pickles. Simple and perfect.',
      imageUrl: img('1571091718767-18b5b1457add'),
      modelUrl: null,
      basePrice: '1290',
      tags: [],
      prepMinutes: 12,
      calories: 760,
      variants: [],
      addOnGroups: [],
      available: true,
    },
    {
      id: 'i-pizza',
      categoryId: 'c-burgers',
      name: 'Tikka Fire Pizza',
      description:
        'Wood-fired base, chicken tikka, bell peppers, red onion, mozzarella and coriander drizzle.',
      imageUrl: img('1565299624946-b28f40a0ae38'),
      modelUrl: null,
      basePrice: '1990',
      tags: ['spicy'],
      prepMinutes: 18,
      calories: 1240,
      variants: [
        { id: 'v-8', name: '8 inch', price: '1990' },
        { id: 'v-12', name: '12 inch', price: '2890' },
      ],
      addOnGroups: [],
      available: true,
    },
    {
      id: 'i-donut',
      categoryId: 'c-desserts',
      name: 'Sprinkle Donut Stack',
      description:
        'Three warm brioche donuts, dark chocolate glaze and rainbow sprinkles.',
      imageUrl: img('1551024601-bec78aea704b'),
      modelUrl: null,
      basePrice: '690',
      tags: ['veg'],
      prepMinutes: 6,
      calories: 720,
      variants: [],
      addOnGroups: [],
      available: true,
    },
    {
      id: 'i-mocktail',
      categoryId: 'c-drinks',
      name: 'Signature Mocktail Flight',
      description:
        'Three alcohol-free signatures: mint-lime mojito, pomegranate fizz and kiwi cooler.',
      imageUrl: img('1544145945-f90425340c7e'),
      modelUrl: null,
      basePrice: '1190',
      tags: ['vegan'],
      prepMinutes: 5,
      calories: 260,
      variants: [],
      addOnGroups: [],
      available: true,
    },
  ],
};

export const DEMO_MENU: PublicMenu = {
  ...RAW,
  items: RAW.items.map((i) => {
    const x = EXTRA[i.id];
    return {
      ...i,
      // One diet mark per dish: drop any other diet tag before adding the demo's.
      tags: x ? [x.diet, ...i.tags.filter((t) => !['veg', 'vegan', 'egg', 'non_veg'].includes(t))] : i.tags,
      allergens: x?.allergens ?? [],
      popularRank: x?.popularRank ?? null,
      popularAddOnIds: x?.popularAddOnIds ?? [],
    };
  }),
};
