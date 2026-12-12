import { CartStore, unitPriceMinor } from './cart.store';
import { DEMO_MENU } from '../data/demo-menu';

const karahi = DEMO_MENU.items.find((i) => i.id === 'i-karahi')!;

describe('CartStore', () => {
  beforeEach(() => sessionStorage.clear());

  it('prices variant + add-ons in minor units', () => {
    expect(unitPriceMinor(karahi, 'v-full', ['o-garlic', 'o-raita'])).toBe(
      340000 + 18000 + 12000,
    );
  });

  it('merges identical configurations and keeps different ones apart', () => {
    const cart = new CartStore();
    cart.add(karahi, {
      variantId: 'v-half',
      addOnIds: ['o-naan'],
      note: '',
      quantity: 1,
    });
    cart.add(karahi, {
      variantId: 'v-half',
      addOnIds: ['o-naan'],
      note: '',
      quantity: 2,
    });
    cart.add(karahi, {
      variantId: 'v-full',
      addOnIds: [],
      note: '',
      quantity: 1,
    });
    expect(cart.lines()).toHaveLength(2);
    expect(cart.count()).toBe(4);
    expect(cart.totalMinor()).toBe(3 * (185000 + 12000) + 340000);
  });

  it('removes a line when quantity reaches zero and caps quantity', () => {
    const cart = new CartStore();
    cart.add(karahi, {
      variantId: 'v-half',
      addOnIds: [],
      note: '',
      quantity: 1,
    });
    const key = cart.lines()[0].key;
    cart.setQuantity(key, 999);
    expect(cart.lines()[0].quantity).toBe(50);
    cart.setQuantity(key, 0);
    expect(cart.lines()).toHaveLength(0);
  });

  it('survives a page reload within the table session', () => {
    new CartStore().add(karahi, {
      variantId: 'v-half',
      addOnIds: [],
      note: 'no onions',
      quantity: 2,
    });
    const restored = new CartStore();
    expect(restored.count()).toBe(2);
    expect(restored.lines()[0].note).toBe('no onions');
  });
});
