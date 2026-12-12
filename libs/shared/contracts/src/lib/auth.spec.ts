import { describe, expect, it } from 'vitest';
import { registerRequestSchema } from './auth';

const valid = {
  restaurantName: 'Spice Route',
  slug: 'Spice-Route',
  currency: 'PKR',
  ownerName: 'Owner',
  email: '  Owner@Example.com ',
  password: 'correct-horse-battery',
  branchName: 'Gulberg',
  timezone: 'Asia/Karachi',
};

describe('registerRequestSchema', () => {
  it('normalises email and slug', () => {
    const r = registerRequestSchema.parse(valid);
    expect(r.email).toBe('owner@example.com');
    expect(r.slug).toBe('spice-route');
  });

  it('rejects short passwords', () => {
    expect(
      registerRequestSchema.safeParse({ ...valid, password: 'short' }).success,
    ).toBe(false);
  });

  it('rejects unsafe slugs', () => {
    for (const slug of ['-bad', 'a', 'has space', 'x'.repeat(60), '../etc']) {
      expect(registerRequestSchema.safeParse({ ...valid, slug }).success).toBe(
        false,
      );
    }
  });

  it('strips unknown fields (no mass assignment)', () => {
    const r = registerRequestSchema.parse({
      ...valid,
      role: 'owner',
      tenantId: 'x',
    });
    expect(r).not.toHaveProperty('role');
    expect(r).not.toHaveProperty('tenantId');
  });
});
