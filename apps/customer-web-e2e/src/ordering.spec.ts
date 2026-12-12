import { test, expect } from '@playwright/test';

test.describe('customer ordering (demo menu)', () => {
  test('shows the menu with categories', async ({ page }) => {
    await page.goto('/demo');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
      'craving',
    );
    await expect(
      page
        .getByRole('navigation', { name: 'Menu categories' })
        .getByRole('button'),
    ).toHaveCount(6);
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
