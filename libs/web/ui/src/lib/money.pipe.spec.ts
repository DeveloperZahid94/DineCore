import { MoneyPipe } from './money.pipe';

describe('MoneyPipe', () => {
  const pipe = new MoneyPipe();

  it('formats minor units with the currency', () => {
    expect(pipe.transform(125000, 'USD', 'en-US')).toBe('$1,250');
    expect(pipe.transform(125050, 'USD', 'en-US')).toBe('$1,250.50');
  });

  it('renders nothing for missing values', () => {
    expect(pipe.transform(null, 'USD')).toBe('');
    expect(pipe.transform(undefined, 'USD')).toBe('');
  });
});
