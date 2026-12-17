import { test, expect, devices, type Page } from '@playwright/test';
import { createCascade, login, newUser } from './support';

// PLAN.md § End-to-end tests → Touch zones (mobile viewport emulation,
// portrait and landscape): each zone fires its action, a drag in the Show /
// Next zone scrolls without advancing, and a quick double tap advances once.

const bar = (page: Page) => page.locator('[data-status-bar]');

async function at(page: Page, n: number) {
	await expect(bar(page).locator('[data-card-count]')).toHaveText(`${n} / 18`, { timeout: 20_000 });
}

async function drag(page: Page, x: number, y0: number, y1: number) {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
	for (let i = 1; i <= 5; i++) {
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + ((y1 - y0) * i) / 5 }] });
	}
	await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

for (const orientation of ['portrait', 'landscape'] as const) {
	test(`touch zones, ${orientation}`, async ({ browser, baseURL }) => {
		test.setTimeout(180_000);
		const phone = devices['Pixel 5'];
		const viewport = orientation === 'portrait' ? phone.viewport : { width: phone.viewport.height, height: phone.viewport.width };
		const setup = await browser.newContext({ baseURL });
		const sp = await setup.newPage();
		const { username } = await newUser(sp, `touch${orientation[0]}`);
		const player = await createCascade(sp, { name: 'Touch' });
		await setup.close();
		const ctx = await browser.newContext({ ...phone, viewport, baseURL });
		const page = await ctx.newPage();
		await login(page, username);
		await page.goto(player);
		await at(page, 1);
		const show = page.locator('[role="button"][tabindex="0"]').first();
		// Show / Next reveals, Toggle flips, Show / Next advances, Previous goes back.
		await show.tap();
		await expect(page.locator('[data-grade="correct"]')).toBeVisible();
		await page.waitForTimeout(150);
		await page.getByRole('button', { name: /Toggle/ }).tap();
		await expect(page.locator('[data-grade="missed"]')).toBeVisible();
		await page.waitForTimeout(150);
		await show.tap();
		await at(page, 2);
		await page.waitForTimeout(150);
		await page.getByRole('button', { name: /Previous/ }).tap();
		await at(page, 1);
		// A drag in the Show / Next zone scrolls and does not act.
		const box = (await show.boundingBox())!;
		await drag(page, box.x + box.width / 2, box.y + box.height * 0.7, box.y + box.height * 0.2);
		await page.waitForTimeout(300);
		await at(page, 1);
		// The repeat guard is off by default, so both taps of a quick double tap on a
		// revealed card count (back on card 1, its saved grade is shown): it moves on,
		// then shows card 2's answer.
		await expect(page.locator('[data-grade="correct"], [data-grade="missed"]')).toBeVisible();
		await page.waitForTimeout(150);
		await show.tap();
		await show.tap();
		await at(page, 2);
		await expect(page.locator('[data-grade="correct"], [data-grade="missed"]')).toBeVisible();
		await ctx.close();
	});
}

// PLAN.md § Touch zones → the status bar: the level, the card and the score at
// the bottom; a tap opens the sheet with the rest; hidden, the bar keeps its
// place and still opens the sheet.
test('the phone status bar opens the quiz status', async ({ browser, baseURL }) => {
	test.setTimeout(180_000);
	const setup = await browser.newContext({ baseURL });
	const sp = await setup.newPage();
	const { username } = await newUser(sp, 'touchbar');
	const player = await createCascade(sp, { name: 'Bar' });
	await setup.close();
	const ctx = await browser.newContext({ ...devices['Pixel 5'], baseURL });
	const page = await ctx.newPage();
	await login(page, username);
	await page.goto(player);
	await at(page, 1);
	// The header names the cascade; the status is at the bottom.
	await expect(page.getByRole('banner')).toContainText('Bar');
	await expect(bar(page).locator('[data-level]')).toHaveText('L1');
	const show = page.locator('[role="button"][tabindex="0"]').first();
	await show.tap();
	await expect(page.locator('[data-grade="correct"]')).toBeVisible();
	await page.waitForTimeout(150);
	await show.tap();
	await at(page, 2);
	await expect(bar(page)).toContainText('100.00%');
	const zones = await show.boundingBox();
	// The sheet: everything the desktop bar shows, and the clear threshold.
	await bar(page).tap();
	const sheet = page.getByRole('dialog', { name: 'Level 1 of 1' });
	await expect(sheet).toBeVisible();
	for (const [label, value] of [
		['Pass', '1'],
		['Card', '2 of 18 · 5.56% graded'],
		['Score', '1 ✓ 0 ✗ · 100.00%'],
		['Clears at', '80%']
	]) {
		await expect(sheet.locator('div', { has: page.locator('dt', { hasText: label }) }).locator('dd')).toHaveText(value);
	}
	await expect(sheet.getByRole('status')).toContainText(/Synced|Waiting to sync|Syncing…/);
	// Closing it acts on nothing under it: still card 2.
	await page.getByRole('button', { name: 'Hide the quiz status' }).tap();
	await expect(sheet).toBeHidden();
	await at(page, 2);
	// Ladder opens Preferences at this cascade's ladder.
	await bar(page).tap();
	await sheet.getByRole('button', { name: 'Ladder' }).tap();
	await expect(page.getByRole('dialog', { name: 'Preferences' })).toBeVisible();
	await expect(page.getByRole('table', { name: 'Ladder' })).toBeInViewport();
	// Hidden: the numbers go, the bar keeps its place and still opens the sheet.
	await page.getByLabel('Show the status bar below the quiz').uncheck();
	await page.getByRole('dialog', { name: 'Preferences' }).getByRole('button', { name: 'Close' }).tap();
	await expect(bar(page).locator('[data-card-count]')).toHaveCount(0);
	expect(await show.boundingBox()).toEqual(zones);
	await bar(page).tap();
	await expect(sheet).toBeVisible();
	await ctx.close();
});
