// What the Cascades and Trash pages show, from the local view (PLAN.md
// § Cascades page, § Trash page, § On the device → Downloads). Everything
// here works offline.
import { levelBytes } from './storage';
import { APPLY_STORES, optsOf } from '$lib/local/apply';
import type { UserDb } from '$lib/local/db';
import { getMeta } from '$lib/local/meta';
import type { AttemptRow, CascadeRow, QuizRow } from '$lib/local/rows';
import * as view from '$lib/local/view';
import type { RwTx } from '$lib/local/view';
import { levelRows, type LevelRow } from '$lib/player/ladder';
import { percent } from '$lib/player/banner';
import { DownloadManager } from '$lib/sync/downloads';
import { policy } from '$lib/sync/policy';


/** `checking` until offlineStates has counted the cascade's rows, which the list does not wait for. */
export type OfflineState = 'available' | 'downloading' | 'answers_need_connection' | 'not_downloaded' | 'checking';

export interface CascadeSummary {
	cascade: CascadeRow;
	options: string;
	levels: LevelRow[];
	completedAt: string | null;
	offline: OfflineState;
	/** 0–100 while downloading. */
	progress: number;
}

/** `segments of 40 · drill`, or nothing when every option is at its default. */
export function optionsSummary(o: { segment_size: number; progression: string }): string {
	const parts: string[] = [];
	if (o.segment_size > 0) parts.push(`segments of ${o.segment_size}`);
	if (o.progression === 'drill') parts.push('drill');
	return parts.join(' · ');
}

/** `L1 · 250 (waiting, segment 3 of 7) → L2 · 38 (waiting) → L3 · 9 (4/9 done, 44.44%)`. */
export function ladderText(rows: LevelRow[]): string {
	return rows
		.map((r) => {
			const done = r.quiz.correct_count + r.quiz.missed_count;
			// The share done to two places, rounded, as the player's status bar shows it.
			const pct = ((done / Math.max(1, r.size)) * 100).toFixed(2);
			let state = r.current ? `${done}/${r.size} done, ${pct}%` : 'waiting';
			if (r.downloading) state = 'waiting for download';
			const run = r.run ? `, ${r.run}` : '';
			return `L${r.level} · ${r.size} (${state}${run})`;
		})
		.join(' → ');
}

const tx = (db: UserDb) => db.transaction(APPLY_STORES) as unknown as RwTx;

/** Every cascade this device knows, trashed ones included (they count toward the limit). */
export async function allCascades(db: UserDb): Promise<CascadeRow[]> {
	const t = tx(db);
	const ids = new Set([...(await t.objectStore('cascades').getAllKeys()), ...(await t.objectStore('overlay_cascades').getAllKeys())]);
	const out: CascadeRow[] = [];
	for (const id of ids) {
		const c = await view.cascade(t, id);
		if (c) out.push(c);
	}
	return out;
}

export async function offlineState(db: UserDb, c: CascadeRow, online: boolean): Promise<{ state: OfflineState; progress: number }> {
	const dm = new DownloadManager(db);
	if (await dm.availableOffline(c.id)) return { state: 'available', progress: 100 };
	const rows = await db.countFromIndex('quiz_questions', 'cascade_id', c.id);
	const pending = (await db.countFromIndex('outbox', 'cascade_id', c.id)) > 0;
	const pol = await policy(db);
	if (rows === 0 && !pending && !pol.wanted.has(c.id)) return { state: 'not_downloaded', progress: 0 };
	const keys = await db.countFromIndex('questions', 'cascade_id', c.id);
	const cards = await db.countFromIndex('cards', 'cascade_id', c.id);
	// With its answers gone and no connection, there is no progress to show.
	if (!online && cards < c.question_count) return { state: 'answers_need_connection', progress: 0 };
	return { state: 'downloading', progress: Math.floor(((keys + cards) * 50) / Math.max(1, c.question_count)) };
}

/**
 * The Cascades page: live cascades, newest activity first. With `offline`
 * false each one's badge is `checking`: the badge counts the cascade's
 * downloaded rows, which for a cascade of 100,000 questions takes IndexedDB
 * a second or more on a phone, so the page draws the list first and fills
 * the badges in with offlineStates.
 */
export async function cascadeSummaries(db: UserDb, online: boolean, offline = true): Promise<CascadeSummary[]> {
	const out: CascadeSummary[] = [];
	for (const c of await allCascades(db)) {
		if (c.trashed_at !== null) continue;
		const t = tx(db);
		const quizzes = await view.quizzesOf(t, c.id);
		const attempts: AttemptRow[] = [];
		for (const q of quizzes) attempts.push(...(await view.attemptsOf(t, q.id)));
		const { state, progress } = offline ? await offlineState(db, c, online) : { state: 'checking' as const, progress: 0 };
		out.push({
			cascade: c,
			options: optionsSummary(c),
			levels: levelRows(optsOf(c), quizzes, c.depth, attempts),
			completedAt: c.completed_at,
			offline: state,
			progress
		});
	}
	return out.sort((a, b) => b.cascade.last_activity_at.localeCompare(a.cascade.last_activity_at));
}

/** Each listed cascade's badge, one at a time, handed over as soon as it is known. */
export async function offlineStates(
	db: UserDb,
	list: CascadeSummary[],
	online: boolean,
	each: (id: string, s: { state: OfflineState; progress: number }) => void
): Promise<void> {
	for (const s of list) each(s.cascade.id, await offlineState(db, s.cascade, online));
}

// ---------------------------------------------------------------------------
// The Trash
// ---------------------------------------------------------------------------

export interface TrashEntry {
	kind: 'quiz' | 'cascade';
	id: string;
	cascade: CascadeRow;
	quiz?: QuizRow;
	/** The final score, and whether it cleared or was replaced; a deleted level has no score and `deleted`. */
	score: number | null;
	outcome: string | null;
	/** When it will be purged; null while the date is provisional ("deleted forever 30 days after this syncs"). */
	purgesAt: string | null;
	provisional: boolean;
	/** The storage Delete forever frees: the whole cascade's, or one level's (PLAN.md § Storage limit). */
	bytes: number;
}

export interface TrashGroup {
	cascade: CascadeRow;
	trashed: boolean;
	entries: TrashEntry[];
	earliest: string | null;
	/** The cascade's rows are not on this device: a restore "downloads when online". */
	notHere: boolean;
	/** The storage the group's entries hold: a trashed cascade's own, or its cleared levels'. */
	bytes: number;
}

const DAY = 86_400_000;
const plus = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY).toISOString();

export async function trashGroups(db: UserDb): Promise<TrashGroup[]> {
	const days = (await getMeta(db, 'server')).trash_retention_days;
	const groups: TrashGroup[] = [];
	for (const c of await allCascades(db)) {
		const t = tx(db);
		const base = await t.objectStore('cascades').get(c.id);
		const entries: TrashEntry[] = [];
		const trashed = c.trashed_at !== null;
		if (trashed) {
			// A cascade trashed offline has only the provisional `trashed_at` the overlay holds.
			const provisional = !base?.trashed_at;
			entries.push({
				kind: 'cascade',
				id: c.id,
				cascade: c,
				score: null,
				outcome: null,
				purgesAt: provisional ? null : plus(c.trashed_at!, days),
				provisional,
				bytes: c.storage_bytes ?? 0
			});
		}
		for (const q of await view.quizzesOf(t, c.id)) {
			if (q.status !== 'cleared') continue;
			const bq = await t.objectStore('quizzes').get(q.id);
			const provisional = !bq?.cleared_at;
			// A finished quiz's last attempt is the one it finished on; a deleted
			// level has none for its attempt (PLAN.md § Deleting a level).
			const last = (await view.attemptsOf(t, q.id)).at(-1);
			const finished = last && last.attempt === q.attempt ? last : null;
			entries.push({
				kind: 'quiz',
				id: q.id,
				cascade: c,
				quiz: q,
				score: finished ? percent(finished.correct_count, finished.question_count) : null,
				outcome: finished ? finished.outcome : 'deleted',
				purgesAt: provisional || trashed ? null : plus(q.cleared_at!, days),
				provisional: provisional && !trashed,
				bytes: levelBytes(q.question_count, q.origin === 'source')
			});
		}
		if (!entries.length) continue;
		const dates = entries.map((e) => e.purgesAt).filter((d): d is string => d !== null);
		groups.push({
			cascade: c,
			trashed,
			entries,
			earliest: dates.length ? dates.sort()[0] : null,
			notHere: (await db.countFromIndex('quiz_questions', 'cascade_id', c.id)) === 0,
			// A trashed cascade's figure already holds its levels.
			bytes: trashed ? (c.storage_bytes ?? 0) : entries.reduce((n, e) => n + e.bytes, 0)
		});
	}
	return groups.sort((a, b) => (a.earliest ?? '9').localeCompare(b.earliest ?? '9'));
}

/** A trashed cascade's quizzes can be restored and exported, but Delete forever is on the cascade alone. */
export function canDeleteForever(e: TrashEntry): boolean {
	return e.kind === 'cascade' || e.cascade.trashed_at === null;
}

export const PAGE = 100;
