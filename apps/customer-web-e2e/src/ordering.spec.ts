import { test, expect } from '@playwright/test';

test.describe('customer ordering (demo menu)', () => {
  test('shows the menu with categories', async ({ page }) => {
    await page.goto('/demo');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
      'craving',
    );
    const nav = page.getByRole('navigation', { name: 'Menu categories' });
    // 3 quick filters (Veg, Non-veg, Allergies) + 6 categories
    await expect(nav.getByRole('group', { name: 'Filters' }).getByRole('button')).toHaveCount(3);
    await expect(nav.getByRole('button')).toHaveCount(9);
  });

  test('veg filter and allergy filter hide dishes', async ({ page }) => {
    await page.goto('/demo');
    const cards = page.locator('section.category dc-item-card');
    await expect(cards).toHaveCount(12);
    const all = 12;
    await page.getByRole('button', { name: 'Veg', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('hidden');
    await expect.poll(() => cards.count()).toBeLessThan(all);
    await expect.poll(() => cards.count()).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(cards).toHaveCount(all);

    await page.getByRole('button', { name: /Allergies/ }).click();
    await page.getByRole('button', { name: 'Gluten' }).click();
    await page.getByRole('button', { name: /^Show \d+ dishes$/ }).click();
    await expect(page.locator('section.category dc-item-card', { hasText: 'Smash Burger' })).toHaveCount(0);
  });

  test('cart suggests a popular extra and a drink', async ({ page }) => {
    await page.goto('/demo');
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.locator('#cat-c-mains dc-item-card', { hasText: 'Karahi' }).first().click();
    await page.getByRole('button', { name: /Add to order/ }).click();
    await page.locator('.cart-bar').click();
    const upsell = page.getByRole('region', { name: 'Complete your meal' });
    await expect(upsell).toContainText('Garlic naan');
    await expect(upsell).toContainText('Add a drink');
    await page.getByRole('button', { name: 'Add Garlic naan' }).click();
    await expect(page.locator('.line .mods')).toContainText('Garlic naan');
  });

  test('required options block adding until chosen', async ({ page }) => {
    await page.goto('/demo');
    await page
      .locator('#cat-c-grill dc-item-card')
      .filter({ hasText: 'Ribeye' })
      .click();
    const cta = page
      .getByRole('dialog')
      .getByRole('button', { name: /how would you like it/i });
    await expect(cta).toBeDisabled();
    await page.getByRole('button', { name: 'Medium rare' }).click();
    await expect(
      page.getByRole('button', { name: /Add to order/ }),
    ).toBeEnabled();
  });

  test('adding a configured dish updates the cart total', async ({ page }) => {
    await page.goto('/demo');
    await page
      .locator('#cat-c-mains dc-item-card')
      .filter({ hasText: 'Butter Chicken' })
      .click();
    await page.getByText('Full', { exact: true }).click(); // Rs 3,400
    await page.getByRole('button', { name: /Garlic naan/ }).click(); // + Rs 180
    await page.getByRole('button', { name: 'Increase quantity' }).click(); // x2
    await expect(
      page.getByRole('button', { name: /Add to order/ }),
    ).toContainText('7,160');
    await page.getByRole('button', { name: /Add to order/ }).click();
    await expect(page.locator('.cart-bar')).toContainText('2');
    await expect(page.locator('.cart-bar')).toContainText('7,160');
  });

  test('AI concierge recommends matching dishes', async ({ page }) => {
    await page.goto('/demo');
    await page.locator('#ai-q').fill('something spicy under 2000');
    await page.getByRole('button', { name: 'Ask AI' }).click();
    const dialog = page.getByRole('dialog', { name: 'AI menu concierge' });
    await expect(dialog.locator('.picks li')).toHaveCount(3);
    await expect(dialog).not.toContainText('Ribeye'); // over budget, not spicy
  });
});
