import { test, expect, chromium, type Locator, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apiCascade, confirm, createCascade, idb, login, newUser, openPlayerSettings, playLevel, playerSetting, press } from './support';

// PLAN.md § End-to-end tests: the shorter journeys.

async function ready(page: Page) {
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
}

test('leave decimals at 3 render a leave answer to three places, with no plus sign', async ({ page }) => {
	await newUser(page, 'leave');
	const player = await apiCascade(page, {
		name: 'Leaves',
		quiz_type: 'leave_value',
		filters: { op: 'and', children: [{ type: 'leave_value', negated: false, min: 30.0, max: null }] }
	});
	await page.goto(player);
	await expect(page.getByText(/^1 \/ \d+$/)).toBeVisible({ timeout: 30_000 });
	await playerSetting(page, 'Round leave values to (decimal places)', '3');
	await press(page, 'Space');
	// A positive value has no '+'.
	await expect(page.getByText(/^\d+\.\d{3}$/)).toBeVisible();
});

test('hooks read Zyzzyva-style in lower case, and a Catalan multi-character hook reads NY', async ({ page }) => {
	await newUser(page, 'hooks');
	const port = await apiCascade(page, { name: 'Port', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'O P R T' }] } });
	await page.goto(port);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await playerSetting(page, 'Show hooks', true);
	await playerSetting(page, 'Show definitions', true);
	await press(page, 'Space');
	await expect(page.getByText('a harbour')).toBeVisible({ timeout: 30_000 });
	const li = page.getByRole('listitem').filter({ hasText: /PORT/ });
	await expect(li).toContainText('s');
	await expect(li).not.toContainText('SPORT');
	const catalan = await apiCascade(page, {
		name: 'Catalan',
		lexicon: 'CA-FIX',
		filters: { op: 'and', children: [{ type: 'length', negated: false, min: 1, max: 1 }] }
	});
	await page.goto(catalan);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	// In the hook cell itself: the fixture's definition of A also says "NY".
	const hook = page
		.getByRole('listitem')
		.filter({ has: page.locator('[data-answer]').filter({ hasText: /^\W*A\W*$/ }) })
		.locator('[data-hooks="back"]');
	await expect(hook).toContainText('NY', { timeout: 30_000 });
	await expect(hook).not.toContainText('ny');
});

test('a word row is probability, front hooks, word, back hooks, definition; the cascade chooses what shows', async ({ page }) => {
	await newUser(page, 'columns');
	const port = await apiCascade(page, { name: 'Port', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'O P R T' }] } });
	await page.goto(port);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	const word = page.locator('[data-answer]').filter({ hasText: /^\W*PORT\W*$/ });
	const definition = page.locator('[data-definition]').filter({ hasText: 'a harbour' });
	const probability = page.getByRole('listitem').filter({ hasText: /PORT/ }).locator('[data-probability]');
	const backHooks = page.getByRole('listitem').filter({ hasText: /PORT/ }).locator('[data-hooks="back"]');
	const frontHooks = page.getByRole('listitem').filter({ hasText: /PORT/ }).locator('[data-hooks="front"]');
	await expect(definition).toBeVisible({ timeout: 30_000 });
	const box = async (l: typeof word) => (await l.boundingBox())!;
	// By default the definition is a column of its own, after the back hooks on the word's line.
	let [w, d, b] = [await box(word), await box(definition), await box(backHooks)];
	expect(d.x).toBeGreaterThanOrEqual(b.x + b.width);
	// The back hooks' column is as wide as the hooks, so the definition starts soon after them, centred on the word's line.
	expect(d.x - (b.x + b.width)).toBeLessThan(40);
	expect(b.width).toBeLessThan(w.width);
	// The hooks read as the word's: nearer its letters (past the room its inner-hook dot keeps) than the definition.
	const letters = word.locator(':scope > span').nth(1);
	expect(b.x - ((await box(letters)).x + (await box(letters)).width)).toBeLessThan(d.x - (b.x + b.width));
	expect(Math.abs(d.y + d.height / 2 - (w.y + w.height / 2))).toBeLessThan(3);
	// The word stays in the middle of the quiz area, whatever sits either side of it.
	// (Measured afresh each time: opening Settings shows the menu, which narrows the area.)
	const offCentre = async () => {
		const [word_, area] = [await box(word), (await page.locator('[data-fit-area]').first().boundingBox())!];
		return Math.abs(word_.x + word_.width / 2 - (area.x + area.width / 2));
	};
	expect(await offCentre()).toBeLessThan(3);
	// No probability order until the cascade asks for it; then it sits before the front hooks.
	await expect(probability).toHaveText('');
	await playerSetting(page, 'Show each word’s probability order', true);
	await expect(probability).toHaveText(/^\s*\d+\s*$/);
	const [p, f] = [await box(probability), await box(frontHooks)];
	expect(p.x + p.width).toBeLessThanOrEqual(f.x);
	// The front hooks too are nearer the word's letters than the probability order.
	const first = await box(word.locator(':scope > span').nth(1));
	expect(first.x - (f.x + f.width)).toBeLessThan(f.x - (p.x + p.width));
	expect(await offCentre()).toBeLessThan(3);
	// Turned off, the definition is centred under the word.
	await playerSetting(page, 'Definitions in their own column', false);
	[w, d] = [await box(word), await box(definition)];
	expect(d.y).toBeGreaterThanOrEqual(w.y + w.height - 1);
	expect(Math.abs(d.x + d.width / 2 - (w.x + w.width / 2))).toBeLessThan(3);
	// The definition width limits a definition under its word too.
	await openPlayerSettings(page);
	const widthBox = page.getByRole('dialog', { name: 'Settings' }).getByLabel('Definition width', { exact: true });
	await widthBox.fill('60');
	await widthBox.press('Tab');
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).click();
	expect((await box(definition)).width).toBeLessThanOrEqual(61);
	await openPlayerSettings(page);
	await widthBox.fill('0');
	await widthBox.press('Tab');
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).click();
	// At 0 it has no limit under its word: it may use the page's whole width.
	await expect.poll(() => definition.evaluate((e) => getComputedStyle(e).maxWidth)).toBe('none');
	await playerSetting(page, 'Definitions in their own column', true);
	// Both are the cascade's settings: another cascade has its own, at their defaults.
	// Its definition has a line for each part of speech, centred as a whole on the word's line.
	const exit = await apiCascade(page, { name: 'Exit', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'E I T X' }] } });
	await page.goto(exit);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	const parts = page.getByRole('listitem').filter({ hasText: /EXIT/ }).locator('[data-definition]');
	await expect(parts.locator('[data-line]')).toHaveText(['a way out [n -\u2060S]', 'to go out [v -\u2060ED, -\u2060ING, -\u2060S]'], { timeout: 30_000 });
	await expect(page.getByRole('listitem').filter({ hasText: /EXIT/ }).locator('[data-probability]')).toHaveText('');
	const [x, lines] = [await box(page.locator('[data-answer]').filter({ hasText: /EXIT/ })), await box(parts)];
	expect(Math.abs(lines.y + lines.height / 2 - (x.y + x.height / 2))).toBeLessThan(3);
	// In a window too narrow for the second line it wraps, and the word is still centred on the taller definition.
	const wide = page.viewportSize()!;
	await page.setViewportSize({ width: 660, height: wide.height });
	// (The narrower window lays the player out afresh: for a moment the definition is not there to measure.)
	// Measured together and retried: the layout can be replaced between two readings.
	await expect(async () => {
		const [x2, wrapped] = await Promise.all([page.locator('[data-answer]').filter({ hasText: /EXIT/ }), parts].map((l) => l.boundingBox({ timeout: 1_000 })));
		if (!x2 || !wrapped) throw new Error('the word or its definition has no box yet');
		expect(wrapped.height).toBeGreaterThan(lines.height + 10);
		expect(Math.abs(wrapped.y + wrapped.height / 2 - (x2.y + x2.height / 2))).toBeLessThan(3);
	}).toPass({ timeout: 10_000 });
	await page.setViewportSize(wide);
	// Each hook column is as wide as its own widest hooks, the same for every row, and the two differ:
	// AT has front hooks enopqrv and back hook e, TA front hook e and back hooks noprx.
	const at = await apiCascade(page, { name: 'At', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'A T' }] } });
	await page.goto(at);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	const cell = (w: RegExp, side: string) => box(page.getByRole('listitem').filter({ has: page.locator('[data-answer]').filter({ hasText: w }) }).locator(`[data-hooks="${side}"]`));
	await expect(page.locator('[data-answer]')).toHaveCount(2, { timeout: 30_000 });
	const [atFront, taFront, atBack, taBack] = [await cell(/^\W*AT\W*$/, 'front'), await cell(/^\W*TA\W*$/, 'front'), await cell(/^\W*AT\W*$/, 'back'), await cell(/^\W*TA\W*$/, 'back')];
	expect(Math.abs(atFront.width - taFront.width)).toBeLessThan(1);
	expect(Math.abs(atBack.width - taBack.width)).toBeLessThan(1);
	expect(Math.abs(atBack.x - taBack.x)).toBeLessThan(1);
	expect(atFront.width).toBeGreaterThan(atBack.width + 10);
	// The hooks, smaller than the word, are centred on it, not sat on its baseline.
	const atWord = await box(page.locator('[data-answer]').filter({ hasText: /^\W*AT\W*$/ }));
	for (const h of [atFront, atBack]) expect(Math.abs(h.y + h.height / 2 - (atWord.y + atWord.height / 2))).toBeLessThan(1.5);
	expect(atFront.height).toBeLessThan(atWord.height - 5);
	// The words are still in the middle, though the hooks either side are not equally wide.
	const [ta, area] = [await box(page.locator('[data-answer]').filter({ hasText: /^\W*TA\W*$/ })), (await page.locator('[data-fit-area]').first().boundingBox())!];
	expect(Math.abs(ta.x + ta.width / 2 - (area.x + area.width / 2))).toBeLessThan(3);

	// The sections of Settings carry no "Synced" / "Not synced" badge.
	await openPlayerSettings(page);
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	await expect(dialog.getByRole('heading', { name: 'Display' })).toBeVisible();
	await expect(dialog.getByText('Not synced', { exact: true })).toHaveCount(0);
	await expect(dialog.getByText('Synced', { exact: true })).toHaveCount(0);
	await dialog.getByRole('button', { name: 'Close' }).click();
	// The sync status shows by default; hiding the status bar hides it too, and it has a setting of its own.
	const synced = page.getByText('Synced', { exact: true });
	await expect(synced).toBeVisible({ timeout: 30_000 });
	await page.getByRole('button', { name: 'Hide status bar' }).click();
	await expect(synced).toHaveCount(0);
	await page.getByRole('button', { name: 'Show status bar' }).click();
	await expect(synced).toBeVisible();
	await playerSetting(page, 'Show the sync status', false);
	await expect(synced).toHaveCount(0);
	await expect(page.getByText('1 / 1')).toBeVisible();
});

test('on a phone the header is one line, and a setting\'s name is not squeezed beside its control', async ({ page }) => {
	await newUser(page, 'narrow');
	const port = await apiCascade(page, { name: 'Port', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'O P R T' }] } });
	await page.setViewportSize({ width: 360, height: 740 });
	await page.goto('/cascades');
	const header = page.locator('header');
	await expect(header.getByRole('button', { name: 'Show the sync status' })).toBeVisible({ timeout: 30_000 });
	const box = async (l: ReturnType<typeof page.locator>) => (await l.boundingBox())!;
	// One line: the name at the left and the account at the right share it.
	const [name, account] = [await box(header.getByRole('link', { name: 'Acrodont' })), await box(header.getByRole('link', { name: /^narrow/ }))];
	expect(Math.abs(name.y + name.height / 2 - (account.y + account.height / 2))).toBeLessThan(4);
	// The sync status is its dot; a tap shows the word, another hides it.
	const word = header.getByRole('status').getByText(/^(Synced|Syncing…|Waiting to sync)$/);
	expect((await box(word)).width).toBeLessThan(3);
	await header.getByRole('button', { name: 'Show the sync status' }).click();
	expect((await box(word)).width).toBeGreaterThan(30);
	// The word floats under the dot: the header is still one line, the account where it was.
	const [name2, account2] = [await box(header.getByRole('link', { name: 'Acrodont' })), await box(header.getByRole('link', { name: /^narrow/ }))];
	expect(Math.abs(name2.y + name2.height / 2 - (account2.y + account2.height / 2))).toBeLessThan(4);
	expect(Math.abs(account2.x - account.x)).toBeLessThan(1);
	expect((await box(word)).y).toBeGreaterThan(account2.y + account2.height / 2);
	await header.getByRole('button', { name: 'Hide the sync status' }).click();

	// In Settings a number goes under its name, and a checkbox stays at the end of its name's line: each name is one line.
	await page.goto(port);
	await openPlayerSettings(page);
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	for (const label of ['Show the status bar', 'Definition width', 'Grade border width']) {
		const text = dialog.locator('label', { hasText: new RegExp(`^${label}$`) });
		await text.scrollIntoViewIfNeeded();
		expect((await box(text)).height, label).toBeLessThan(30);
	}
	const [label, field, tick] = [
		await box(dialog.locator('label', { hasText: /^Grade border width$/ })),
		await box(dialog.getByLabel('Grade border width', { exact: true })),
		await box(dialog.getByLabel('Show the status bar', { exact: true }))
	];
	expect(field.y).toBeGreaterThanOrEqual(label.y + label.height - 1);
	const shown = await box(dialog.locator('label', { hasText: /^Show the status bar$/ }));
	expect(Math.abs(tick.y + tick.height / 2 - (shown.y + shown.height / 2))).toBeLessThan(6);
});

// Deleting a level (PLAN.md § Deleting a level): any level but Level 1, from
// the ladder in Settings; the levels below move up one; the Trash lists it
// as deleted, and Restore brings it back as the deepest level.
test('a level deleted from the ladder moves the deeper ones up and restores from the Trash', async ({ page }) => {
	await newUser(page, 'dellevel');
	const player = await createCascade(page, { name: 'Delete a level' });
	expect(await playLevel(page, (i) => i < 5)).toMatch(/^Level 1/); // 5 missed: Level 2
	expect(await playLevel(page, (i) => i < 2)).toMatch(/^Level 2/); // 2 missed: Level 3
	await expect(page.getByText('Level 3 of 3')).toBeVisible({ timeout: 15_000 });
	await openPlayerSettings(page);
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	await expect(dialog.getByRole('button', { name: 'Delete Level 2' })).toBeVisible();
	await expect(dialog.getByRole('button', { name: 'Delete Level 1' })).toHaveCount(0);
	await dialog.getByRole('button', { name: 'Delete Level 2' }).click();
	await expect(page.getByRole('alertdialog')).toContainText('The level below it moves up one.');
	await confirm(page, 'Delete level');
	await expect(dialog.locator('[data-level="3"]')).toHaveCount(0);
	await dialog.getByRole('button', { name: 'Close' }).click();
	await expect(page.getByText('Level 2 of 2')).toBeVisible({ timeout: 15_000 });
	await page.goto('/trash');
	// One entry: its group is open already.
	const entry = page.getByRole('listitem').filter({ hasText: /^Level 2 · 5/ });
	await expect(entry.getByText('deleted', { exact: true })).toBeVisible({ timeout: 15_000 });
	await entry.getByRole('button', { name: 'Restore' }).click();
	await expect(page.getByText('The Trash is empty.')).toBeVisible({ timeout: 15_000 });
	await page.goto(player);
	await expect(page.getByText('Level 3 of 3')).toBeVisible({ timeout: 30_000 });
});

test('a cascade trashed offline is listed in the Trash with "deleted forever 30 days after this syncs"', async ({ page, context }) => {
	await newUser(page, 'trashoff');
	await createCascade(page, { name: 'Offline trash' });
	await page.goto('/cascades');
	await expect(page.getByText('Available offline')).toBeVisible({ timeout: 60_000 });
	await ready(page);
	await context.setOffline(true);
	await page.getByRole('button', { name: 'Move to Trash' }).click();
	await confirm(page, 'Move to Trash');
	await expect(page.getByRole('link', { name: 'Offline trash' })).toHaveCount(0);
	await page.goto('/trash');
	await expect(page.getByText('Offline trash (cascade in the Trash)')).toBeVisible();
	await expect(page.getByText('deleted forever 30 days after this syncs')).toBeVisible();
	await context.setOffline(false);
	await page.goto('/trash');
	await expect(page.getByText(/^deleted forever on \d/).first()).toBeVisible({ timeout: 30_000 });
});

test('Delete forever is on a trashed cascade, not on the quizzes listed under it', async ({ page }) => {
	test.setTimeout(180_000);
	await newUser(page, 'delfor');
	await createCascade(page, { name: 'Delete forever' });
	expect(await playLevel(page, (i) => i < 2)).toMatch(/^Level 1/);
	expect(await playLevel(page, () => false)).toMatch(/^Level 2 cleared/);
	await page.goto('/cascades');
	await page.getByRole('button', { name: 'Move to Trash' }).click();
	await confirm(page, 'Move to Trash');
	await expect(page.getByRole('button', { name: 'Move to Trash' })).toHaveCount(0);
	await page.goto('/trash');
	await page.getByRole('button', { name: /Delete forever \(cascade in the Trash\)/ }).click();
	const cascadeEntry = page.getByRole('listitem').filter({ hasText: /^The whole cascade/ });
	const quizEntry = page.getByRole('listitem').filter({ hasText: /^Level 2/ });
	await expect(cascadeEntry.getByRole('button', { name: 'Delete forever' })).toBeVisible();
	await expect(quizEntry.getByRole('button', { name: 'Delete forever' })).toHaveCount(0);
	await expect(quizEntry.getByRole('button', { name: 'Restore' })).toBeVisible();
});

test('offline, restoring a quiz of a cascade never opened here downloads when online, without opening it', async ({ page, browser, baseURL }) => {
	test.setTimeout(180_000);
	const { username } = await newUser(page, 'restore');
	await createCascade(page, { name: 'Never opened' });
	expect(await playLevel(page, (i) => i < 2)).toMatch(/^Level 1/);
	expect(await playLevel(page, () => false)).toMatch(/^Level 2 cleared/);
	await page.goto('/cascades');
	await expect(page.getByText('Synced')).toBeVisible({ timeout: 30_000 });
	const other = await browser.newContext({ baseURL });
	const p2 = await other.newPage();
	await login(p2, username);
	await expect(p2.getByText('Not downloaded on this device, open to download')).toBeVisible({ timeout: 30_000 });
	await ready(p2);
	await other.setOffline(true);
	await p2.goto('/trash');
	// A group of one entry is rendered expanded.
	await expect(p2.getByText('Downloads when online.')).toBeVisible();
	await p2.getByRole('button', { name: 'Restore' }).first().click();
	await expect(p2.getByText('The Trash is empty.')).toBeVisible();
	await other.setOffline(false);
	await p2.goto('/cascades');
	await expect(p2.getByText('Available offline')).toBeVisible({ timeout: 60_000 });
	await other.close();
});

test('keys before answers: three cascades, offline before their answers arrive, every question playable', async ({ page, context }) => {
	test.setTimeout(180_000);
	await newUser(page, 'keys');
	const players: string[] = [];
	for (const [n, len] of [['K1', 5], ['K2', 6], ['K3', 7]] as const) players.push(await createCascade(page, { name: n, min: len, max: len }));
	await ready(page);
	// Every question has arrived — the keys, first — while the answers may still be on their way.
	await expect
		.poll(() => idb<number>(page, `return (await req(db.transaction('questions').objectStore('questions').getAll())).length;`), { timeout: 60_000 })
		.toBeGreaterThanOrEqual(3);
	await expect.poll(async () => {
		let missing = 0;
		for (const p of players) {
			const id = p.split('/').pop();
			missing += await idb<number>(page, `const c = await req(db.transaction('cascades').objectStore('cascades').get(arg)); const k = await req(db.transaction('questions').objectStore('questions').index('cascade_id').count(arg)); return c.question_count - k;`, id);
		}
		return missing;
	}, { timeout: 60_000 }).toBe(0);
	await context.setOffline(true);
	for (const p of players) {
		await page.goto(p);
		await expect(page.getByText(/^1 \/ \d+$/)).toBeVisible({ timeout: 30_000 });
		await expect(page.getByText('This question needs a connection.')).toHaveCount(0);
		await press(page, 'Space');
		await expect(page.locator('[data-grade="correct"]')).toBeVisible();
	}
	await context.setOffline(false);
});

test('a browser restarted with a live session syncs rather than failing CSRF', async ({ baseURL }) => {
	test.setTimeout(120_000);
	const dir = mkdtempSync(path.join(tmpdir(), 'acrodont-restart-'));
	try {
		let ctx = await chromium.launchPersistentContext(dir, { baseURL });
		let page = ctx.pages()[0] ?? (await ctx.newPage());
		await newUser(page, 'restart');
		const player = await createCascade(page, { name: 'Restart' });
		await press(page, 'Space');
		await press(page, 'Space');
		await ctx.close();
		ctx = await chromium.launchPersistentContext(dir, { baseURL });
		page = ctx.pages()[0] ?? (await ctx.newPage());
		await page.goto(player);
		await press(page, 'Space');
		await press(page, 'Space');
		await page.goto('/cascades');
		await expect(page.getByText('Synced')).toBeVisible({ timeout: 30_000 });
		await ctx.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a reveal marks the card correct by default, or missed when set; settings explain themselves', async ({ page }) => {
	await newUser(page, 'reveal');
	await createCascade(page, { name: 'Reveal' });
	await expect(page.getByText('1 / 18')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	await expect(page.locator('[data-grade="correct"]')).toBeVisible();
	await playerSetting(page, 'When an answer is revealed, mark it', 'missed');
	await press(page, 'Space');
	await expect(page.getByText('2 / 18')).toBeVisible();
	await press(page, 'Space');
	await expect(page.locator('[data-grade="missed"]')).toBeVisible();
	// Each setting says what it does behind an ⓘ beside its name: hovering shows it,
	// leaving hides it, and a click keeps it open until a click elsewhere.
	await openPlayerSettings(page);
	const settings = page.getByRole('dialog', { name: 'Settings' });
	const text = 'The score a pass needs to clear a level of this cascade';
	await expect(settings.getByText(text, { exact: false })).toHaveCount(0);
	const tip = settings.locator(`[data-info^="${text}"]`);
	await tip.hover();
	await expect(page.getByRole('tooltip')).toContainText(text);
	await settings.getByRole('heading', { name: 'Settings', exact: true }).hover();
	await expect(page.getByRole('tooltip')).toHaveCount(0);
	await tip.click();
	await settings.getByRole('heading', { name: 'Settings', exact: true }).hover();
	await expect(page.getByRole('tooltip')).toContainText(text);
	// Nothing else is written under a setting or a heading: the rest is behind ⓘs too.
	for (const more of ['drill what you missed before going on', 'come back up to clear it', 'the one you are studying included']) {
		await expect(settings.getByText(more, { exact: false })).toHaveCount(0);
		await expect(settings.locator(`[data-info*="${more}"]`).first()).toBeAttached();
	}
});


// PLAN.md § Settings: a Definition cascade can show its word once, in the
// question with its hooks and inner hooks once revealed, the answer being the
// definition alone.
test('a Definition cascade can show its word once, with its hooks, in the question', async ({ page }) => {
	await newUser(page, 'defonce');
	const port = await apiCascade(page, {
		name: 'Port definitions',
		quiz_type: 'definition',
		filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'O P R T' }] }
	});
	await page.goto(port);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	const question = page.locator('[data-question]');
	// By default the answer shows the word again, with its hooks, over the definition.
	await expect(page.locator('[data-definition]').filter({ hasText: 'a harbour' })).toBeVisible({ timeout: 30_000 });
	await expect(page.locator('[data-answer]').filter({ hasText: /PORT/ })).toBeVisible();
	await expect(question.locator('[data-hooks]')).toHaveCount(0);
	/** The front hooks' colour, and the gap from them to the word's first letter (past its inner-hook dot's room). */
	const hookLook = (hooks: Locator, word: Locator) =>
		Promise.all([hooks.boundingBox(), word.locator(':scope > span').nth(1).boundingBox(), hooks.evaluate((h) => getComputedStyle(h).color), word.evaluate((w) => getComputedStyle(w).color)]).then(
			([h, letters, color, wordColor]) => ({ gap: Math.round(letters!.x - (h!.x + h!.width)), color, wordColor })
		);
	const inAnswer = await hookLook(page.locator('[data-answer-rows] [data-hooks="front"]'), page.locator('[data-answer]'));
	expect(inAnswer.color).toBe(inAnswer.wordColor);
	await playerSetting(page, 'Show the word once, with its hooks, in the question', true);
	// The word once: in the question, with its hooks; the answer is the definition alone.
	await expect(page.locator('[data-answer]')).toHaveCount(0);
	await expect(page.locator('[data-definition]').filter({ hasText: 'a harbour' })).toBeVisible();
	await expect(question.locator('[data-hooks="front"]')).toContainText('s');
	await expect(question).toContainText('PORT');
	// Its hooks look as the answer's do: in the word's colour, as close to it.
	const inQuestion = await hookLook(question.locator('[data-hooks="front"]'), question.locator('[data-hooks="front"] + span'));
	expect(inQuestion).toEqual(inAnswer);
});

// PLAN.md § Answers: a word is centred whatever its hooks, which would be given
// away if it moved for them; hooks are always on one line, and on a phone, those
// too wide for their half of a row are drawn smaller, and nothing else is. A
// Definition card's word in the question does the same: centred before the
// reveal and after, never moving.
test('on a phone, long hooks shrink to stay on one line and never move the word off centre', async ({ page }) => {
	test.setTimeout(180_000);
	await newUser(page, 'hookfit');
	await page.setViewportSize({ width: 360, height: 740 });
	const hookSize = async (px: number) => {
		await openPlayerSettings(page);
		const input = page.getByRole('dialog', { name: 'Settings' }).getByLabel('Hook size', { exact: true });
		await input.fill(String(px));
		await input.press('Tab');
		await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).click();
	};
	const fontPx = (l: Locator) => l.evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
	/** The quiz area inside its border and any scrollbar: where a row's hooks have to stay, 2 px clear. */
	const content = () =>
		page.locator('[data-fit-area]').evaluate((e) => {
			const r = e.getBoundingClientRect();
			const left = r.left + e.clientLeft + 2;
			const right = r.left + e.clientLeft + e.clientWidth - 2;
			return { left, right, centre: (left + right) / 2 };
		});
	/** A word's hooks, inside the screen and clear of its letters; how far off centre the letters are, and the hooks' size. */
	async function row(front: Locator, letters: Locator, back: Locator) {
		const [f, w, b] = await Promise.all([front, letters, back].map((l) => l.boundingBox({ timeout: 1_000 })));
		if (!f || !w || !b) throw new Error('a row has no box yet');
		const c = await content();
		// Within a pixel.
		expect(f.x).toBeGreaterThanOrEqual(c.left - 1);
		expect(b.x + b.width).toBeLessThanOrEqual(c.right + 1);
		expect(f.x + f.width).toBeLessThanOrEqual(w.x + 0.5);
		expect(b.x).toBeGreaterThanOrEqual(w.x + w.width - 0.5);
		const px = await fontPx(front);
		expect(await fontPx(back)).toBe(px);
		// One line, all of it inside its cell.
		for (const [h, at] of [[front, f], [back, b]] as const) {
			expect(at.height).toBeLessThan(1.6 * px);
			expect(await h.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
		}
		return { offCentre: Math.abs(w.x + w.width / 2 - c.centre), hooks: px };
	}

	// An answer: AT has front hooks enopqrv and back hook e, TA front hook e and back hooks noprx.
	await page.goto(await apiCascade(page, { name: 'At', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'A T' }] } }));
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'Space');
	await expect(page.locator('[data-answer]')).toHaveCount(2, { timeout: 30_000 });
	const at = page.getByRole('listitem').filter({ has: page.locator('[data-answer]').filter({ hasText: /^\W*AT\W*$/ }) });
	const atRow = () => row(at.locator('[data-hooks="front"]'), at.locator('[data-answer] > span').nth(1), at.locator('[data-hooks="back"]'));
	const answerPx = () => fontPx(at.locator('[data-answer]'));
	// Room for every hook beside its word: the word in the middle, the hooks at their size.
	await expect(async () => {
		const r = await atRow();
		expect(r.offCentre).toBeLessThan(1.5);
		expect(r.hooks).toBe(27);
		expect(await answerPx()).toBe(36);
	}).toPass({ timeout: 10_000 });
	// Front hooks far wider than half: they shrink to fit it on one line, and the word stays in the middle at its size.
	await hookSize(64);
	await expect(async () => {
		const r = await atRow();
		expect(r.offCentre).toBeLessThan(1.5);
		expect(r.hooks).toBeLessThan(40);
		// As large as fits, not merely small enough.
		expect(r.hooks).toBeGreaterThan(24);
		expect(await answerPx()).toBe(36);
		expect(await fontPx(page.locator('[data-definition]').first())).toBe(20);
	}).toPass({ timeout: 10_000 });

	// A Definition card with its word in the question: centred before the reveal, whatever
	// hooks it is about to show, and still there after; the hooks alone shrink.
	await page.goto(
		await apiCascade(page, {
			name: 'At definitions',
			quiz_type: 'definition',
			filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'A T' }] }
		})
	);
	await expect(page.getByText('1 / 2')).toBeVisible({ timeout: 30_000 });
	await playerSetting(page, 'Show the word once, with its hooks, in the question', true);
	await hookSize(80);
	const question = page.locator('[data-question]');
	const word = question.locator('[data-hooks="front"] + span');
	const letters = word.locator(':scope > span').nth(1);
	await expect(letters).toBeVisible();
	await expect(question.locator('[data-hooks="front"] > span')).toBeHidden();
	/** The word's box, its inner-hook dots' room included, off the area's centre. */
	const centreOff = async () => {
		const b = (await word.boundingBox())!;
		return Math.abs(b.x + b.width / 2 - (await content()).centre);
	};
	await expect(async () => expect(await centreOff()).toBeLessThan(1)).toPass({ timeout: 10_000 });
	const before = await letters.boundingBox();
	await press(page, 'Space');
	await expect(page.locator('[data-definition]')).toBeVisible({ timeout: 30_000 });
	await expect(async () => {
		const r = await row(question.locator('[data-hooks="front"]'), letters, question.locator('[data-hooks="back"]'));
		expect(r.hooks).toBeLessThan(80);
		expect(await centreOff()).toBeLessThan(1);
		expect(Math.abs((await letters.boundingBox())!.x - before!.x)).toBeLessThan(1);
		expect(await fontPx(question)).toBe(36);
		expect(await fontPx(page.locator('[data-definition]'))).toBe(20);
	}).toPass({ timeout: 10_000 });
});

// PLAN.md § Desktop layout: the Previous, Toggle and Show / Next buttons show
// on a touch screen and in a window narrower than a setting's width, or always.
test('the player\'s buttons show in a narrow window, at a width the user sets, or always', async ({ page }) => {
	await newUser(page, 'buttons');
	const port = await apiCascade(page, { name: 'Port', filters: { op: 'and', children: [{ type: 'anagram_match', negated: false, pattern: 'O P R T' }] } });
	await page.goto(port);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	const next = page.getByRole('button', { name: /^Show \/ Next ▸$/ });
	const quizArea = page.getByRole('application', { name: 'Quiz area' });
	// A mouse in a wide window: the desktop layout, no buttons.
	await expect(quizArea).toBeVisible();
	await expect(next).toHaveCount(0);
	// Always: the buttons, with a mouse in a wide window.
	await playerSetting(page, 'Show the Previous, Toggle and Show / Next buttons', 'always');
	await expect(next).toBeVisible();
	await expect(quizArea).toHaveCount(0);
	await next.click();
	await expect(page.locator('[data-grade="correct"]')).toBeVisible();
	// Automatically, below a width the user sets: wider than this window, then narrower.
	await playerSetting(page, 'Show the Previous, Toggle and Show / Next buttons', 'auto');
	await expect(quizArea).toBeVisible();
	await openPlayerSettings(page);
	const width = page.getByRole('dialog', { name: 'Settings' }).getByLabel('A window is narrow below', { exact: true });
	await width.fill('5000');
	await width.press('Tab');
	await expect(next).toBeVisible();
	await width.fill('600');
	await width.press('Tab');
	await expect(quizArea).toBeVisible();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).click();
});
