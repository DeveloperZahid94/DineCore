import { dishList, renderAnnouncement } from './voice';

describe('kitchen voice', () => {
  const a = { order: 12, table: '5', station: 'Grill', dishes: [{ name: 'Garlic Naan', quantity: 2 }, { name: 'Seekh Kebab', quantity: 1 }] };

  it('fills the restaurant message', () => {
    expect(renderAnnouncement('New order {order} for table {table}. {items}.', a))
      .toBe('New order 12 for table 5. 2 Garlic Naan and 1 Seekh Kebab.');
    expect(renderAnnouncement('{station}: {count} dishes for table {table}', a)).toBe('Grill: 3 dishes for table 5');
    expect(renderAnnouncement('Naya order {order}, table {table}', a)).toBe('Naya order 12, table 5');
  });

  it('tidies up empty placeholders', () => {
    expect(renderAnnouncement('{station} order {order}.', { ...a, station: null })).toBe('order 12.');
    expect(renderAnnouncement('Table {table}. {items}.', { ...a, dishes: [] })).toBe('Table 5.');
  });

  it('reads at most four dishes', () => {
    const many = ['A', 'B', 'C', 'D', 'E', 'F'].map((name) => ({ name, quantity: 1 }));
    expect(dishList(many)).toBe('1 A, 1 B, 1 C, 1 D and 2 more dishes');
    expect(dishList([{ name: 'Lassi', quantity: 4 }])).toBe('4 Lassi');
  });
});
