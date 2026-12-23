import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { AEINRST, AEINRST_WORDS, apiCascade, newUser, playerSetting, press } from './support';

// PLAN.md § Search page: one box for letters to anagram, listing the words
// they make on this device, with the builder's filters in a sheet and the rest
// in the ⋯ menu; downloading the list; searching offline once the lexicon is here; and going to it from a
// quiz with Q (Alt+Q while typing) and back, the quiz as it was left.

const box = (page: Page) => page.getByRole('textbox', { name: 'Letters to anagram' });
const sheet = (page: Page) => page.getByRole('dialog', { name: 'Filters' });
/** The ⋯ menu, opened. */
async function menu(page: Page) {
	await page.getByRole('button', { name: 'More' }).click();
	return page.locator('[data-search-menu]');
}
/** Chooses in one of the ⋯ menu's selects, and closes it. */
async function choose(page: Page, label: 'Lexicon' | 'Order', value: string) {
	const m = await menu(page);
	await m.getByLabel(label).selectOption(value);
	await page.keyboard.press('Escape');
	await expect(m).toBeHidden();
}
const count = (page: Page) => page.locator('[data-search-count]');
const words = (page: Page) => page.locator('[data-result-word]');
/** The words listed, without the inner-hook dots drawn (hidden or not) either side. */
const listed = (page: Page) => words(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-result-word')));

test('signed out, Search is the login page, and the lexicon packs are refused', async ({ page }) => {
	await page.goto('/search');
	await expect(page).toHaveURL(/\/login$/);
	const r = await page.request.get('/api/lexicons/EN-FIX/pack');
	expect(r.status()).toBe(401);
	expect((await page.request.get('/api/lexicons/EN-FIX/pack/definitions')).status()).toBe(401);
});

test('Search lists the words that match, sorted and downloadable, and searches on offline', async ({ page, context }) => {
	test.setTimeout(120_000);
	await newUser(page, 'search');
	await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Search' }).click();
	await expect(page).toHaveURL(/\/search$/);
	// One empty box, focused, and no filter rows, AND / OR or add buttons on the page.
	await expect(box(page)).toBeFocused({ timeout: 30_000 });
	await expect(page.locator('[data-row-key], [data-group-key]')).toHaveCount(0);
	await expect(page.locator('[data-search]').getByText('Type letters to see the words they make.')).toBeVisible();
	// The first lexicon by name is chosen at first, as in the builder: CA-FIX on this stack.
	await choose(page, 'Lexicon', 'EN-FIX');
	await expect(count(page)).toHaveText('Searching EN-FIX');
	await box(page).fill('aeinrst');
	await expect(count(page)).toContainText('9 words in EN-FIX', { timeout: 60_000 });
	// Alphagram order: one set of anagrams, alphabetical within it.
	await expect.poll(() => listed(page)).toEqual(AEINRST_WORDS);
	// Hooks and definitions, as an answer row has them.
	const retains = page.locator('[data-result-row]').filter({ has: page.locator('[data-result-word="RETAINS"]') });
	await expect(retains.locator('[data-result-definition]')).not.toBeEmpty({ timeout: 60_000 });
	// The list is centred as one block of shared columns: every word starts at the same place.
	const spread = async () => {
		const [list, row, starts] = await Promise.all([
			page.locator('[data-results]').boundingBox(),
			retains.evaluate((e) => [e.firstElementChild!, e.lastElementChild!].map((c) => c.getBoundingClientRect()).map((r) => [r.left, r.right])),
			words(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left))
		]);
		return { off: Math.abs((row[0][0] + row[1][1]) / 2 - (list!.x + list!.width / 2)), ragged: Math.max(...starts) - Math.min(...starts) };
	};
	await expect(async () => {
		const s = await spread();
		expect(s.ragged).toBeLessThan(1);
		expect(s.off).toBeLessThan(10);
	}).toPass({ timeout: 10_000 });
	// Another order keeps the words.
	await choose(page, 'Order', 'probability');
	await expect(words(page)).toHaveCount(9);
	await choose(page, 'Order', 'alphagram');

	// The whole list as CSV, with the columns chosen.
	await (await menu(page)).getByRole('button', { name: 'Download…' }).click();
	const dialog = page.getByRole('dialog', { name: 'Download' });
	await dialog.getByLabel('CSV').check();
	const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download' }).click()]);
	expect(download.suggestedFilename()).toMatch(/^EN-FIX.*\.csv$/);
	const csv = readFileSync((await download.path())!, 'utf8');
	const lines = csv.trimEnd().split('\r\n');
	expect(lines[0]).toBe('word,probability_order,front_hooks,back_hooks,definition');
	expect(lines.slice(1).map((l) => l.split(',')[0])).toEqual(AEINRST_WORDS);
	await expect(dialog).toBeHidden();

	// The lexicon is kept on the device: Account lists it, definitions and all.
	await expect(async () => {
		const kept = await page.evaluate(async () => {
			const dbs = await indexedDB.databases();
			const name = dbs.find((d) => d.name?.startsWith('acrodont-user-'))?.name;
			if (!name) return null;
			return new Promise<string[]>((resolve) => {
				const req = indexedDB.open(name);
				req.onsuccess = () => {
					const all = req.result.transaction('lexicon_packs').objectStore('lexicon_packs').getAllKeys();
					all.onsuccess = () => resolve(all.result as string[]);
				};
			});
		});
		expect(kept).toEqual(['EN-FIX']);
	}).toPass({ timeout: 30_000 });

	// Enter searches at once and selects the letters, so the next search is typed straight over it.
	await box(page).press('Enter');
	await expect(box(page)).toBeFocused();
	expect(await box(page).evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd, el.value.length])).toEqual([0, 7, 7]);
	await page.keyboard.type('aet');
	await expect(box(page)).toHaveValue('aet');
	await expect(count(page)).toContainText('4 words');

	// Offline, the next search still runs: the search is on this device.
	await context.setOffline(true);
	await box(page).fill('aet');
	await expect(count(page)).toContainText('4 words');
	await expect.poll(() => listed(page)).toEqual(['ATE', 'EAT', 'ETA', 'TEA']);
	// ? is any single tile too, as Zyzzyva and a rack write the blank: the same words as with a dot.
	for (const any of ['ae.', 'ae?']) {
		await box(page).fill(any);
		await expect(count(page)).toContainText('7 words');
		await expect.poll(() => listed(page)).toEqual(['SEA', 'ATE', 'EAT', 'ETA', 'TEA', 'EAU', 'ZEA']);
	}
	await box(page).fill('aet');
	await expect(count(page)).toContainText('4 words');
	await context.setOffline(false);

	// The search is remembered across a reload, once it is kept.
	await expect
		.poll(() =>
			page.evaluate(async () => {
				const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('acrodont-user-'))?.name;
				return new Promise<string>((resolve) => {
					const req = indexedDB.open(name!);
					req.onsuccess = () => {
						const get = req.result.transaction('meta').objectStore('meta').get('search_state');
						get.onsuccess = () => resolve(JSON.stringify(get.result ?? null));
					};
				});
			})
		)
		.toContain('"pattern":"aet"');
	await page.reload();
	await expect(box(page)).toHaveValue(/aet/i, { timeout: 30_000 });
	await expect(count(page)).toContainText('4 words', { timeout: 30_000 });
	// New cascade from this search: the builder, with this lexicon and these filters, under Definition.
	await (await menu(page)).getByRole('button', { name: 'New cascade from this search' }).click();
	await expect(page).toHaveURL(/\/cascades\/new$/);
	await expect(page.getByRole('radio', { name: 'Definition' })).toBeChecked({ timeout: 30_000 });
	await expect(page.locator('#lexicon')).toHaveValue('EN-FIX');
	await expect(page.getByLabel('Pattern')).toHaveValue(/aet/i);
	await page.goto('/account');
	await expect(page.locator('[data-lexicon-packs]')).toContainText('EN-FIX');
	await expect(page.locator('[data-lexicon-packs]')).toContainText('with definitions');
});

test('from a quiz, Q opens the Search page with its lexicon, and Alt+Q, its button or Back return to the card as it was', async ({ page }) => {
	test.setTimeout(120_000);
	await newUser(page, 'searchq');
	const player = await apiCascade(page, { name: 'Retains', filters: AEINRST });
	await page.goto(player);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	// The tab is titled with the cascade, Search's own over it, and the cascade's again back on the quiz.
	await expect(page).toHaveTitle('Retains · Acrodont');
	// Shown, not yet moved past: only the screen holds that, until Show / Next saves it.
	await press(page, 'Space');
	const answers = page.locator('[data-answer]');
	await expect(answers).toHaveCount(9);

	await press(page, 'q');
	// The one Search page, as the header's link opens it, told which quiz it came from.
	await expect(page).toHaveURL(/\/search\?from=/);
	await expect(page).toHaveTitle('Search · Acrodont');
	await expect(count(page)).toHaveText('Searching EN-FIX', { timeout: 30_000 });
	// Straight to typing: a plain Q in the box is a letter, not the way back.
	await expect(box(page)).toBeFocused({ timeout: 30_000 });
	await page.keyboard.type('aetq');
	await expect(box(page)).toHaveValue('aetq');
	await box(page).fill('aet');
	await expect(count(page)).toContainText('4 words', { timeout: 60_000 });
	// Alt+Q goes back from inside a box: the card as it was left, its answer still shown.
	await page.keyboard.press('Alt+q');
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await expect(page).toHaveTitle('Retains · Acrodont');
	await expect(answers).toHaveCount(9, { timeout: 30_000 });
	await expect(page.getByText('1 / 1')).toBeVisible();
	// Again: the search as it was left; its button goes back too.
	await press(page, 'q');
	await expect(page.locator('[data-search-layer]')).toBeVisible();
	await expect(count(page)).toContainText('4 words', { timeout: 30_000 });
	await page.getByRole('button', { name: 'Back to the quiz' }).click();
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await expect(answers).toHaveCount(9, { timeout: 30_000 });
	// And the browser's Back.
	await press(page, 'q');
	await expect(page).toHaveURL(/\/search\?from=/);
	await page.goBack();
	await expect(answers).toHaveCount(9, { timeout: 30_000 });
	await expect(page).toHaveTitle('Retains · Acrodont');
	// Keys pressed in Search never reached the quiz.
	await expect(page.locator('[data-grade="missed"]')).toHaveCount(0);
	// From the header there is no quiz to go back to.
	await page.goto('/search');
	await expect(box(page)).toBeFocused({ timeout: 30_000 });
	await expect(page.getByRole('button', { name: 'Back to the quiz' })).toHaveCount(0);
	await expect(page).toHaveTitle('Search · Acrodont');
	// Left for another page in the app, the tab is Acrodont's again.
	await page.getByRole('link', { name: 'Acrodont', exact: true }).click();
	await expect(page).toHaveURL(/\/$/);
	await expect(page).toHaveTitle('Acrodont');
});

test('in typed mode, Alt+Q goes to Search and back with the words typed so far kept', async ({ page }) => {
	test.setTimeout(120_000);
	await newUser(page, 'searcht');
	const player = await apiCascade(page, { name: 'Retains', filters: AEINRST });
	await page.goto(player);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await playerSetting(page, 'Answer mode', 'typed');
	const input = page.getByLabel('Type an answer');
	await input.focus();
	await page.keyboard.type('retains');
	await page.keyboard.press('Enter');
	await expect(page.locator('[data-answer]').filter({ hasText: 'RETAINS' })).toBeVisible();
	// A plain Q is the answer's letter.
	await page.keyboard.press('q');
	await expect(input).toHaveValue('q');
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await input.fill('');
	await page.keyboard.press('Alt+q');
	await expect(page).toHaveURL(/\/search\?from=/);
	await expect(box(page)).toBeFocused({ timeout: 30_000 });
	await page.keyboard.press('Alt+q');
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await expect(page.locator('[data-answer]').filter({ hasText: 'RETAINS' })).toBeVisible({ timeout: 30_000 });
	await expect(page.locator('[data-answer]')).toHaveCount(1);
});

test('filters are in a sheet: AND / OR once there are two, counted on the icon, and kept with the box', async ({ page }) => {
	test.setTimeout(120_000);
	await newUser(page, 'searchf');
	const player = await apiCascade(page, { name: 'Retains', filters: AEINRST });
	await page.goto(player);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await press(page, 'q');
	await expect(box(page)).toBeFocused({ timeout: 30_000 });
	await box(page).fill('aet');
	await expect(count(page)).toContainText('4 words', { timeout: 60_000 });

	await page.getByRole('button', { name: 'Filters' }).click();
	const and = sheet(page).getByRole('radio', { name: 'AND' });
	await expect(sheet(page).getByRole('button', { name: 'Add group' })).toHaveCount(0);
	await sheet(page).getByRole('button', { name: 'Add filter' }).click();
	await sheet(page).getByLabel('Filter type').selectOption('pattern_match');
	await sheet(page).getByLabel('Pattern').fill('e*');
	await expect(sheet(page).locator('[data-search-show]')).toHaveText('Show 2 words');
	await expect(and).toHaveCount(0);
	// A second one brings AND / OR: no word starts with both, three with either.
	await sheet(page).getByRole('button', { name: 'Add filter' }).click();
	await sheet(page).getByLabel('Filter type').nth(1).selectOption('pattern_match');
	await sheet(page).getByLabel('Pattern').nth(1).fill('a*');
	await expect(and).toBeChecked();
	await expect(sheet(page).locator('[data-search-show]')).toHaveText('Show 0 words');
	await sheet(page).getByRole('radio', { name: 'OR' }).click();
	await expect(sheet(page).locator('[data-search-show]')).toHaveText('Show 3 words');
	await sheet(page).locator('[data-search-show]').click();
	await expect(sheet(page)).toBeHidden();
	await expect.poll(() => listed(page)).toEqual(['ATE', 'EAT', 'ETA']);
	// Clearing the letters leaves the filters.
	await page.getByRole('button', { name: 'Clear the letters' }).click();
	await expect(box(page)).toBeFocused();
	await box(page).fill('aet');
	await expect(count(page)).toContainText('3 words');

	// The search keys go back to the quiz from the sheet too, which does not stay over it.
	await page.getByRole('button', { name: 'Filters, 2 on' }).click();
	await expect(sheet(page)).toBeVisible();
	await page.keyboard.press('Alt+q');
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await expect(sheet(page)).toBeHidden();
	// Kept across a reload, box and filters apart as they were.
	await page.goto('/search');
	await expect(count(page)).toContainText('3 words', { timeout: 30_000 });
	await expect(box(page)).toHaveValue('aet');
	await page.getByRole('button', { name: 'Filters, 2 on' }).click();
	await expect(sheet(page).getByRole('radio', { name: 'OR' })).toBeChecked();
	await sheet(page).getByRole('button', { name: 'Clear filters' }).click();
	await expect(sheet(page).locator('[data-search-show]')).toHaveText('Show 4 words');
});

test('on a phone, Search is in the menu and behind a button, and Back returns to the quiz', async ({ page }) => {
	test.setTimeout(120_000);
	await newUser(page, 'searchp');
	const player = await apiCascade(page, { name: 'Retains', filters: AEINRST });
	await page.setViewportSize({ width: 360, height: 740 });
	await page.goto(player);
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	await page.getByRole('button', { name: 'Show menu' }).click();
	await page.getByRole('navigation', { name: 'Player menu' }).getByRole('button', { name: 'Search' }).click();
	await expect(page).toHaveURL(/\/search\?from=/);
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
	// The 🔍 button opens it too, and its button comes back.
	await page.locator('[data-open-search]').click();
	await expect(page).toHaveURL(/\/search\?from=/);
	// The words are on the screen, not below it or squeezed to nothing: a phone's page under its browser's bars.
	await page.setViewportSize({ width: 360, height: 669 });
	await box(page).fill('aeinrst');
	await expect(count(page)).toContainText('9 words', { timeout: 60_000 });
	for (const w of AEINRST_WORDS.slice(0, 5)) await expect(page.locator(`[data-result-word="${w}"]`)).toBeInViewport({ ratio: 1 });
	expect((await page.locator('[data-results]').boundingBox())!.height).toBeGreaterThan(400);
	// Every word is in the middle of the screen, whatever its hooks and orders.
	const offCentre = await words(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => Math.abs(r.left + r.width / 2 - innerWidth / 2)));
	expect(Math.max(...offCentre)).toBeLessThan(2);
	await page.getByRole('button', { name: 'Back to the quiz' }).click();
	await expect(page).toHaveURL(new RegExp(`${player}$`));
	await expect(page.getByText('1 / 1')).toBeVisible({ timeout: 30_000 });
});
