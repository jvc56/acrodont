import { test, expect, devices, type Page } from '@playwright/test';
import { createCascade, login, newUser, openPlayerSettings, playerSetting } from './support';

// PLAN.md § End-to-end tests → Touch zones (mobile viewport emulation,
// portrait and landscape): in the columns layout, the default, each column
// fires its action wherever it is tapped and by its button along the bottom;
// in the rows layout each row of buttons under the question does; a drag scrolls without acting, a quick
// double tap advances once per tap, and the menu (with Settings in it) is the
// desktop's. The status bar is the desktop's in landscape; held upright it is the
// phone's one line, which opens the quiz status sheet.

/** The status bar shows the card out of the level, on a phone as on the desktop. */
async function at(page: Page, n: number) {
	await expect(page.locator('footer').getByText(`${n} / 18`, { exact: true })).toBeVisible({ timeout: 20_000 });
}

async function drag(page: Page, x: number, y0: number, y1: number) {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
	for (let i = 1; i <= 5; i++) {
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + ((y1 - y0) * i) / 5 }] });
	}
	await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const graded = (page: Page) => page.locator('[data-grade="correct"], [data-grade="missed"]');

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
		// The status bar, sync status included: on a phone held upright it is one line of figures,
		// and an everyday sync status is its dot, its word a tap away, floating above the bar.
		const footer = page.locator('footer');
		// Held upright the line has no name: only a screen reader reads it there.
		if (orientation === 'portrait') {
			await expect(footer.getByText(/^Level/)).toHaveCount(1);
			await expect(footer.getByText('Level 1 of 1,', { exact: true })).toHaveClass(/sr-only/);
		} else await expect(footer.getByText('Level 1 of 1', { exact: true })).toBeVisible();
		await expect(footer.getByRole('status')).toBeVisible();
		if (orientation === 'portrait') {
			const show = footer.getByRole('button', { name: 'Show the sync status' });
			await expect(show).toBeVisible({ timeout: 30_000 });
			const word = footer.getByRole('status').getByText(/^(Synced|Syncing…|Waiting to sync)$/);
			expect((await word.boundingBox())!.width).toBeLessThan(3);
			const bar = (await footer.boundingBox())!;
			await show.tap();
			const shown = (await word.boundingBox())!;
			expect(shown.width).toBeGreaterThan(30);
			expect(shown.y + shown.height).toBeLessThanOrEqual(bar.y + bar.height);
			expect(shown.x + shown.width).toBeLessThanOrEqual(viewport.width);
			await footer.getByRole('button', { name: 'Hide the sync status' }).tap();

			// A tap on the line opens the quiz status sheet. With the numbers on the bar off, the line
			// keeps its place with only its way back to the sheet; a tap above the sheet closes it.
			const line = footer.locator('[data-played-row]');
			const height = (await footer.boundingBox())!.height;
			await line.tap();
			const sheet = page.getByRole('dialog', { name: 'Level 1 of 1' });
			await expect(sheet.locator('dl[aria-label="Level"] dd').first()).toHaveText('1');
			await sheet.getByLabel('Numbers on the bar').uncheck();
			await sheet.getByRole('button', { name: 'Hide the quiz status' }).tap();
			await expect(sheet).toHaveCount(0);
			await expect(line).toHaveText('Quiz status');
			expect((await footer.boundingBox())!.height).toBe(height);
			await line.tap();
			await sheet.getByLabel('Numbers on the bar').check();
			await page.touchscreen.tap(viewport.width / 2, 20);
			await expect(sheet).toHaveCount(0);
		}

		// Columns, the default: Previous, Toggle and Show / Next, a third of the quiz area each.
		const area = page.locator('[data-zone="columns"]');
		const box = (await area.boundingBox())!;
		const tapThird = (i: number) => area.tap({ position: { x: (box.width * (i + 0.5)) / 3, y: box.height / 2 } });
		await tapThird(2);
		await expect(page.locator('[data-grade="correct"]')).toBeVisible();
		await page.waitForTimeout(150);
		await tapThird(1);
		await expect(page.locator('[data-grade="missed"]')).toBeVisible();
		await page.waitForTimeout(150);
		await tapThird(2);
		await at(page, 2);
		// The share correct has its decimals on the phone's line too.
		if (orientation === 'portrait') await expect(footer.getByText('0.00%', { exact: true })).toBeVisible();
		await page.waitForTimeout(150);
		await tapThird(0);
		await at(page, 1);
		// The buttons along the bottom do the same.
		await page.waitForTimeout(150);
		await page.getByRole('button', { name: /Show \/ Next/ }).tap();
		await at(page, 2);
		await page.waitForTimeout(150);
		await page.getByRole('button', { name: /Previous/ }).tap();
		await at(page, 1);
		// A drag in the quiz area scrolls and does not act.
		await drag(page, box.x + (box.width * 5) / 6, box.y + box.height * 0.7, box.y + box.height * 0.2);
		await page.waitForTimeout(300);
		await at(page, 1);
		// The repeat guard is off by default, so both taps of a quick double tap on a
		// revealed card count (back on card 1, its saved grade is shown): it moves on,
		// then shows card 2's answer.
		await expect(graded(page)).toBeVisible();
		await page.waitForTimeout(150);
		await tapThird(2);
		await tapThird(2);
		await at(page, 2);
		await expect(graded(page)).toBeVisible();

		// Rows, from the menu's Settings: the question, then Previous, Toggle and Show / Next,
		// top to bottom, each as tall as the row height setting.
		await playerSetting(page, 'Tap zones on a phone', 'rows');
		await openPlayerSettings(page);
		const height = page.getByRole('dialog', { name: 'Settings' }).getByLabel('Row height on a phone', { exact: true });
		await height.fill('80');
		await height.blur();
		await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).click();
		const rows = page.locator('[data-zone="rows"] button');
		await expect(rows).toHaveText(['↶ Previous', '✓ ⇄ ✗ Toggle', 'Show / Next ▸']);
		expect((await rows.last().boundingBox())!.height).toBeCloseTo(80, 0);
		const show = page.getByRole('button', { name: /Show \/ Next/ });
		await page.waitForTimeout(150);
		await show.tap();
		await at(page, 3);
		await page.waitForTimeout(150);
		await show.tap();
		await expect(page.locator('[data-grade="correct"]')).toBeVisible();
		await page.waitForTimeout(150);
		await page.getByRole('button', { name: /Toggle/ }).tap();
		await expect(page.locator('[data-grade="missed"]')).toBeVisible();
		await page.waitForTimeout(150);
		await page.getByRole('button', { name: /Previous/ }).tap();
		await at(page, 2);

		// Typed mode: while the input has the focus the bar holds Previous and Show / Next
		// above the keyboard, and no Toggle, since Show / Next there already gives the card up.
		await page.waitForTimeout(150);
		await show.tap();
		await at(page, 3);
		await playerSetting(page, 'Answer mode', 'typed');
		await page.getByLabel('Type an answer').focus();
		await expect(page.locator('[data-typed-actions] button')).toHaveText(['Previous', 'Show / Next']);
		await ctx.close();
	});
}
