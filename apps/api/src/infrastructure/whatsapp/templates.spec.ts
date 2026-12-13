import { renderText, templateValues, TEMPLATE_VARIABLES } from './templates';

describe('WhatsApp messages', () => {
  it('gives each template exactly its listed variables', () => {
    const p = { restaurant: 'Spice Route', orderNumber: 12, table: '5', minutes: 15, reason: 'Out of stock', billNumber: 'B-1',
      total: '1218.00', currency: 'PKR', date: '13 Dec 2026, 19:30', name: 'Sana', when: 'Sun 14 Dec, 20:00', partySize: 4 };
    for (const [kind, def] of Object.entries(TEMPLATE_VARIABLES)) {
      const values = templateValues(kind as keyof typeof TEMPLATE_VARIABLES, p);
      expect(values).toHaveLength(def.vars.length);
      expect(values.every((v) => v.length > 0)).toBe(true);
    }
  });

  it('renders a readable receipt with the stop link', () => {
    const text = renderText('receipt', {
      restaurant: 'Spice Route', billNumber: 'B2026-00001', table: '5', date: '13 Dec 2026, 19:30', currency: 'PKR', total: '1218.00',
      items: [{ d: 'Karahi', q: 1, t: '1000.00' }], charges: [{ n: 'GST', a: '160.00' }],
    }, 'https://x.test/wa/stop/abc');
    expect(text).toContain('receipt B2026-00001');
    expect(text).toContain('1× Karahi');
    expect(text).toContain('GST');
    expect(text).toMatch(/Total paid: .*1,218/);
    expect(text.endsWith('Stop these messages: https://x.test/wa/stop/abc')).toBe(true);
  });

  it('confirms an order with the estimate', () => {
    expect(renderText('order_confirmed', { restaurant: 'R', orderNumber: 3, table: 'T1', minutes: 12 }, null))
      .toBe("✅ R: we've got your order #3 for table T1. It should be ready in about 12 min.");
  });
});
