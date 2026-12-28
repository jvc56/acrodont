import { test, expect, type Page } from '@playwright/test';
import { confirm, createCascade, idb, login, newUser, openInWebKit, outboxCount, PASSWORD, press } from './support';

// PLAN.md § End-to-end tests: switching accounts in another tab, and deleting the account.

async function logOut(page: Page) {
	await page.goto('/account');
	await page.getByRole('button', { name: 'Log out' }).click();
	await expect(page).toHaveURL(/\/login$/);
}

test('switching accounts in another tab', async ({ context }, testInfo) => {
	test.setTimeout(240_000);
	const a = await context.newPage();
	const alice = await newUser(a, 'swa');
	const player = await createCascade(a, { name: 'Alice twenty', min: 6, max: 8 });
	await expect(a.getByText(/^1 \/ \d+$/).first()).toBeVisible({ timeout: 30_000 });
	await a.goto('/cascades');
	await expect(a.getByText('Available offline')).toBeVisible({ timeout: 60_000 });
	await a.goto(player);
	await expect(a.getByText(/^1 \/ \d+$/).first()).toBeVisible({ timeout: 30_000 });
	// What this tab asks of the API from here on, for the diagnosis below: asked, failed, answered.
	const api: string[] = [];
	const path = (url: string) => new URL(url).pathname;
	a.on('request', (r) => r.url().includes('/api/') && api.push(`asked ${r.method()} ${path(r.url())}`));
	a.on('requestfailed', (r) => r.url().includes('/api/') && api.push(`failed ${path(r.url())} ${r.failure()?.errorText ?? ''}`));
	a.on('response', (r) => r.url().includes('/api/') && api.push(`answered ${r.status()} ${path(r.url())}`));
	// This tab alone is offline.
	await a.route('**/api/**', (r) => r.abort('internetdisconnected'));
	// Twenty cards graded, each press once its card is ready: a press before
	// the card shows (or while it is still revealing) is dropped.
	for (let i = 0; i < 20; i++) {
		await expect(a.getByText(new RegExp(`^${i + 1} / \\d+$`)).first()).toBeVisible({ timeout: 15_000 });
		await press(a, 'Space');
		await expect(a.locator('[data-grade="correct"], [data-grade="missed"]')).toBeVisible();
		await press(a, 'Space');
	}
	// In WebKit (CI) the twenty cards were graded on the screen, each press
	// answered by its grade and the next card, and ten seconds later the outbox
	// held no grade. Which of three it is is not known: the route above does
	// not keep a tab's requests from the server in WebKit once a service worker
	// controls the page, so the grades were sent and acknowledged (the tool);
	// or they were written and then lost, or never written (IndexedDB in
	// WebKit: the app, and a loss of answers). The diagnosis tells them apart:
	// answered `/api/sync` requests and a base quiz row that counts the twenty
	// say the first; an empty outbox, an overlay and a base that count none,
	// the last.
	await openInWebKit(
		testInfo,
		'WebKit: 20 grades made offline are not in the outbox; unknown whether page.route let them through to the server or IndexedDB did not keep them',
		async () => {
			// The screen moves before the writes are saved.
			await expect.poll(() => outboxCount(a, 'grade'), { timeout: 10_000 }).toBe(20);
			const aliceId = await idb<string>(a, `return (await req(db.transaction('meta').objectStore('meta').get('identity'))).user_id;`);
			// A second tab: log out, log in as Bob.
			const b = await context.newPage();
			await b.goto('/cascades');
			await logOut(b);
			await newUser(b, 'swb');
			await createCascade(b, { name: 'Bob cascade' });
			await expect(a.getByText('Signed out in another tab')).toBeVisible({ timeout: 10_000 });
			// Reconnect: nothing from the first tab is applied as Bob.
			await a.unroute('**/api/**');
			await a.waitForTimeout(3000);
			const inAlice = await a.evaluate(async (uid) => {
				const db = await new Promise<IDBDatabase>((res) => {
					const r = indexedDB.open(`acrodont-user-${uid}`);
					r.onsuccess = () => res(r.result);
				});
				const get = <T>(store: string) =>
					new Promise<T[]>((res) => {
						const r = db.transaction(store).objectStore(store).getAll();
						r.onsuccess = () => res(r.result as T[]);
					});
				const grades = (await get<{ op: { type: string } }>('outbox')).filter((e) => e.op.type === 'grade').length;
				const bobs = (await get<{ name: string }>('cascades')).filter((c) => c.name === 'Bob cascade').length;
				db.close();
				return { grades, bobs };
			}, aliceId);
			// Alice's twenty grades are still in her outbox, and none of Bob's cascades is in her database.
			expect(inAlice).toEqual({ grades: 20, bobs: 0 });
			// Logging in as Alice again pushes the twenty grades.
			await b.close();
			await login(a, alice.username);
			await a.goto('/cascades');
			await expect(a.getByText('Synced')).toBeVisible({ timeout: 60_000 });
			expect(await outboxCount(a)).toBe(0);
			// Two tabs as Alice: one logs out and back in; the other passes through
			// "signed out in another tab" and resumes without a reload.
			const c2 = await context.newPage();
			await c2.goto('/cascades');
			await expect(c2.getByText('Synced')).toBeVisible({ timeout: 30_000 });
			await logOut(a);
			await expect(c2.getByText('Signed out in another tab')).toBeVisible({ timeout: 10_000 });
			await login(a, alice.username);
			await expect(c2.getByText('Signed out in another tab')).toHaveCount(0, { timeout: 10_000 });
			await c2.goto(player);
			await press(c2, 'Space');
			await press(c2, 'Space');
			await c2.goto('/cascades');
			await expect(c2.getByText('Synced')).toBeVisible({ timeout: 30_000 });
		},
		() =>
			idb(
				a,
				`const all = async (s) => req(db.transaction(s).objectStore(s).getAll());
				const counts = (rows) => rows.map((q) => [q.level, q.status, q.correct_count, q.missed_count, q.cursor_position]);
				const outbox = {};
				for (const e of await all('outbox')) outbox[e.op.type] = (outbox[e.op.type] ?? 0) + 1;
				return { outbox, base_quizzes: counts(await all('quizzes')), overlay_quizzes: counts(await all('overlay_quizzes')),
					overlay_questions: (await all('overlay_quiz_questions')).length, held: await req(db.transaction('meta').objectStore('meta').get('held')),
					controlled: !!navigator.serviceWorker.controller, online: navigator.onLine, api: arg };`,
				api.slice(-60)
			)
	);
	void PASSWORD;
});

test('a tab frozen while it leads the syncing hands it to the tab in use', async ({ context }) => {
	const a = await context.newPage();
	await newUser(a, 'frz');
	const player = await createCascade(a, { name: 'Frozen' });
	await a.goto('/cascades');
	await expect(a.getByText('Synced')).toBeVisible({ timeout: 30_000 });
	const b = await context.newPage();
	// Only the tab that leads sends a sync.
	let sent = 0;
	b.on('request', (r) => {
		if (new URL(r.url()).pathname === '/api/sync') sent += 1;
	});
	await b.goto(player);
	await expect(b.getByText(/^1 \/ \d+$/).first()).toBeVisible({ timeout: 30_000 });
	expect(sent).toBe(0);
	// A page here is never hidden, and a browser freezes only hidden ones: the event is given it by hand.
	await a.evaluate(() => document.dispatchEvent(new Event('freeze')));
	await expect.poll(() => sent, { timeout: 10_000 }).toBeGreaterThan(0);
	// The grade is saved as the next card comes up.
	const before = sent;
	await press(b, 'Space');
	await expect(b.locator('[data-grade="correct"]')).toBeVisible();
	await press(b, 'Space');
	await expect(b.getByText(/^2 \/ \d+$/).first()).toBeVisible();
	await expect.poll(() => sent, { timeout: 10_000 }).toBeGreaterThan(before);
	await expect.poll(() => outboxCount(b), { timeout: 30_000 }).toBe(0);
	// Running again, the first tab waits its turn, and leads once the other is closed.
	await a.evaluate(() => document.dispatchEvent(new Event('resume')));
	const leads = a.waitForRequest((r) => new URL(r.url()).pathname === '/api/sync', { timeout: 30_000 });
	await b.close();
	await leads;
	await expect(a.getByText('Synced')).toBeVisible({ timeout: 30_000 });
});

test('deleting the account', async ({ browser, baseURL }) => {
	test.setTimeout(180_000);
	const ctx = await browser.newContext({ baseURL });
	const page = await ctx.newPage();
	// A second account's data on the same browser.
	const other = await newUser(page, 'keep');
	await createCascade(page, { name: 'Kept' });
	await logOut(page);
	const doomed = await newUser(page, 'doom');
	await createCascade(page, { name: 'Doomed' });
	// A second browser still signed in as the doomed account.
	const ctx2 = await browser.newContext({ baseURL });
	const p2 = await ctx2.newPage();
	await login(p2, doomed.username);
	await expect(p2.getByText('Doomed')).toBeVisible({ timeout: 30_000 });
	// Delete it.
	await page.goto('/account');
	await page.getByLabel('Password').last().fill(PASSWORD);
	await page.getByRole('button', { name: 'Delete account' }).click();
	await confirm(page, 'Delete account');
	await expect(page).toHaveURL(/\/login$/, { timeout: 30_000 });
	const dbs = await page.evaluate(async () => {
		const open = (name: string) =>
			new Promise<IDBDatabase>((res) => {
				const r = indexedDB.open(name);
				r.onsuccess = () => res(r.result);
			});
		const u = await open('acrodont');
		const rows = await new Promise<{ username: string }[]>((res) => {
			const r = u.transaction('accounts').objectStore('accounts').getAll();
			r.onsuccess = () => res(r.result);
		});
		u.close();
		return rows.map((r) => r.username);
	});
	expect(dbs).toEqual([other.username]);
	await page.reload();
	await expect(page.getByText('Doomed')).toHaveCount(0);

	// The second browser: its next sync answers 401; Log in to sync, cascades still readable.
	await p2.reload();
	await expect(p2.getByText('Log in to sync')).toBeVisible({ timeout: 60_000 });
	await expect(p2.getByText('Doomed')).toBeVisible();
	await p2.goto('/account');
	await expect(p2.getByLabel("Remove this account's data from this device")).toBeVisible();
	await ctx.close();
	await ctx2.close();
});
