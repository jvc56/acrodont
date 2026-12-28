// PLAN.md § Unit tests → Frontend: "The rebase tests cover: …" — the sync
// engine, pull and rebase against an in-memory server (testing/fake-server.ts)
// that applies operations through the shared rules.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSeed } from '$lib/cascade/order';
import { applyLocally, APPLY_STORES, type NewOp } from '$lib/local/apply';
import { openUserDb, type UserDb } from '$lib/local/db';
import { getMeta, initMeta, recordOpen } from '$lib/local/meta';
import type { QuizRow } from '$lib/local/rows';
import { storeCreated, type Created } from '$lib/local/created';
import * as view from '$lib/local/view';
import type { RwTx } from '$lib/local/view';
import { bindUser, USER_HEADER } from '$lib/api';
import { DownloadManager, type DownloadApi } from './downloads';
import { electLeader, LEADER_CHECK_MS, listenForChanges, REFUSED_RETRY_MS, STREAM_REOPEN_MS, SyncEngine, transportFor, type EngineHooks, type SyncStatus } from './engine';
import type { Notice } from './notices';
import type { Reply, SyncRequest, SyncResponse } from './protocol';
import { newOutcome, replayHeld } from './rebase';
import { FakeServer, type NewCascade } from './testing/fake-server';

const USER = '11111111-1111-4111-8111-111111111111';
const C1 = 'c1000000-0000-4000-8000-000000000000';
const Q1 = 'a1000000-0000-4000-8000-000000000000';

class Dev {
	db!: UserDb;
	engine!: SyncEngine;
	notices: Notice[] = [];
	statuses: SyncStatus[] = [];
	requests: SyncRequest[] = [];
	/** Stands between the engine and the server: may rewrite the request or the reply. */
	tamper: ((req: SyncRequest, send: (r: SyncRequest) => Reply) => Reply | Promise<Reply>) | null = null;
	online = true;
	/** A new engine on the same database, as after a reload or in the tab that leads next. */
	start!: () => void;

	/** `through` stands between the engine and the device's database; `hooks` are the engine's. */
	static async make(server: FakeServer, through: (db: UserDb) => UserDb = (db) => db, hooks: EngineHooks = {}): Promise<Dev> {
		const d = new Dev();
		globalThis.indexedDB = new IDBFactory();
		d.db = await openUserDb(USER);
		await initMeta(d.db, USER, 'alice');
		d.start = () => {
			d.engine = new SyncEngine(
				through(d.db),
				{ onNotices: (n) => d.notices.push(...n), onStatus: (s) => d.statuses.push(s), ...hooks },
				{
					transport: async (req) => {
						if (!d.online) throw new TypeError('offline');
						d.requests.push(req);
						const send = (r: SyncRequest) => server.sync(JSON.parse(JSON.stringify(r)));
						return d.tamper ? await d.tamper(req, send) : send(req);
					},
					wait: async () => undefined
				}
			);
		};
		d.start();
		return d;
	}

	async open(cascadeId: string) {
		const tx = this.db.transaction(['meta'], 'readwrite');
		await recordOpen(tx as unknown as RwTx, cascadeId, new Date().toISOString());
		await tx.done;
	}

	private tx() {
		return this.db.transaction(APPLY_STORES) as unknown as RwTx;
	}

	quiz(id: string) {
		return view.quiz(this.tx(), id);
	}

	quizzes(cascadeId: string) {
		return view.quizzesOf(this.tx(), cascadeId);
	}

	rows(quizId: string) {
		return view.questionsOf(this.tx(), quizId);
	}

	apply(op: NewOp, at?: Date) {
		return applyLocally(this.db, op, at ? () => at : undefined);
	}

	/** Grades the quiz's cards from `from` in position order. */
	async play(quizId: string, marks: string, from = 0) {
		const q = (await this.quiz(quizId))!;
		const byPos = (await this.rows(quizId)).sort((a, b) => a.position! - b.position!);
		for (let i = 0; i < marks.length; i++) {
			await this.apply({
				type: 'grade',
				quiz_id: quizId,
				attempt: q.attempt,
				attempt_seed: q.shuffle_seed,
				question_idx: byPos[from + i].question_idx,
				grade: marks[i] === 'C' ? 'correct' : 'missed'
			});
		}
	}

	async finish(quizId: string, seed = '101', newId = crypto.randomUUID()) {
		const q = (await this.quiz(quizId))!;
		const r = await this.apply({
			type: 'finish',
			quiz_id: quizId,
			attempt: q.attempt,
			attempt_seed: q.shuffle_seed,
			shuffle_seed: seed,
			new_quiz_id: newId
		});
		return { newId, result: r.result };
	}

	async finishSegment(quizId: string, end: number, seed = '202', newId = crypto.randomUUID()) {
		const q = (await this.quiz(quizId))!;
		const r = await this.apply({
			type: 'finish_segment',
			quiz_id: quizId,
			attempt: q.attempt,
			attempt_seed: q.shuffle_seed,
			segment_end: end,
			shuffle_seed: seed,
			new_quiz_id: newId
		});
		return { newId, result: r.result };
	}

	sync() {
		return this.engine.sync();
	}

	async outbox() {
		return this.db.getAll('outbox');
	}
}

/** A server with one cascade, and a device that has opened and pulled it. */
async function setup(c: Partial<NewCascade> = {}) {
	const server = new FakeServer();
	server.create({ id: C1, source_id: Q1, count: 5, ...c });
	const a = await Dev.make(server);
	await a.open(C1);
	await a.sync();
	return { server, a };
}

async function second(server: FakeServer, open = true) {
	const b = await Dev.make(server);
	if (open) await b.open(C1);
	await b.sync();
	return b;
}

const texts = (d: Dev) => d.notices.map((n) => n.text);

let remoteSeq = 1;
/** Another device's operations, sent straight to the server (that device's own rows don't matter here). */
function remote(server: FakeServer, ops: Record<string, unknown>[]) {
	const r = server.sync({
		device_id: 'remote-device',
		app_version: 0,
		cursor: server.seq,
		question_rows_for: [],
		ops: ops.map((o) => ({ id: crypto.randomUUID(), device_seq: remoteSeq++, seen_seq: 0, at: new Date(Date.now() + 1000).toISOString(), ...o }))
	});
	return (r.body as SyncResponse).results;
}

describe('the sync engine', () => {
	it('sends cursor: null on a first sync and builds the Source quiz from a pull that carries no question rows', async () => {
		const { a } = await setup();
		expect(a.requests[0].cursor).toBeNull();
		const rows = await a.rows(Q1);
		expect(rows.map((r) => r.question_idx)).toEqual([0, 1, 2, 3, 4]);
		expect(rows.every((r) => r.position !== null)).toBe(true);
		expect((await getMeta(a.db, 'sync')).cursor).toBeGreaterThan(0);
	});

	it('a pull that only echoes the device’s own operations empties the overlay, and its grades are then read from the base', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCM');
		expect(await a.db.count('overlay_quiz_questions')).toBe(3);
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		expect(await a.db.count('overlay_quizzes')).toBe(0);
		const q = (await a.quiz(Q1))!;
		expect([q.correct_count, q.missed_count]).toEqual([2, 1]);
		expect((await a.rows(Q1)).filter((r) => r.grade !== null)).toHaveLength(3);
	});

	it('the fast path keeps the overlay rows of grades still queued behind the batch', async () => {
		const { a } = await setup({ count: 20 });
		await a.play(Q1, 'CCCCCCCCCC');
		// Send only the first five: the rest stay pending.
		const all = await a.outbox();
		a.tamper = null;
		// The server receives only the first five, as if the batch limit fell there.
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, 5) });
		await a.sync();
		a.tamper = null;
		expect(all).toHaveLength(10);
		expect(await a.db.count('outbox')).toBe(5);
		expect(await a.db.count('overlay_quiz_questions')).toBe(5);
	});

	// PLAN.md § The sync cycle → The fast path: "from each question group's
	// `min_updated_seq`, folded across every page of the pull". Another device's
	// grade is the one row of the pull this push did not stamp: the quiz row and
	// the cascade row were written again by this device's own grade. The fast
	// path would keep the overlay's quiz row, counted before that grade arrived.
	it('a question group whose min_updated_seq is below the response’s sequence takes the full path, on whichever page it came', async () => {
		const { server, a } = await setup();
		const q = (await a.quiz(Q1))!;
		const grade = (idx: number, g: 'correct' | 'missed') => ({ type: 'grade' as const, quiz_id: Q1, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: idx, grade: g });
		// This device answers the last question, then one more that stays queued.
		await a.apply(grade(4, 'correct'));
		await a.apply(grade(3, 'correct'));
		// Another device answers the first.
		expect(remote(server, [grade(0, 'missed')])[0].status).toBe('applied');
		const theirs = server.seq;
		// A row a page: the other device's is on an earlier page than this device's own, which is the last.
		server.pageRows = 1;
		const groups: [number[], string, string][] = [];
		a.tamper = (req, send) => {
			const r = send(req.ops ? { ...req, ops: req.ops.slice(0, 1) } : req);
			const body = r.body as SyncResponse;
			for (const g of body.changes?.quiz_questions ?? []) groups.push([g.question_idx, g.min_updated_seq, body.sync_seq]);
			return r;
		};
		await a.sync();
		a.tamper = null;
		// What the pull carried: the other device's row under its own sequence, then this push's.
		expect(groups).toEqual([
			[[0], String(theirs), String(theirs + 1)],
			[[4], String(theirs + 1), String(theirs + 1)]
		]);
		expect((await a.outbox()).map((e) => e.op.question_idx)).toEqual([3]);
		// The full path ran: the overlay was rebuilt on the server's rows, so the
		// quiz counts the other device's answer with the one still queued.
		const now = (await a.quiz(Q1))!;
		expect([now.correct_count, now.missed_count]).toEqual([2, 1]);
		const ov = (await a.db.get('overlay_quizzes', Q1))!;
		expect([ov.correct_count, ov.missed_count]).toEqual([2, 1]);
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		const base = (await a.db.get('quizzes', Q1))!;
		expect([base.correct_count, base.missed_count]).toEqual([2, 1]);
	});

	// PLAN.md § The sync cycle: "the rebase's fast path … keeps each
	// acknowledgement's work proportional to its own batch".
	it('acknowledging a batch reads none of the cascade’s other pending operations or overlay rows', async () => {
		const { a } = await setup({ count: 20 });
		await a.play(Q1, 'CCCCCCCCCCMMMMMMMMMM');
		const scans: string[] = [];
		const proto = (globalThis as unknown as { IDBIndex: { prototype: Record<string, (...x: unknown[]) => unknown> } }).IDBIndex.prototype;
		const saved: Record<string, (...x: unknown[]) => unknown> = {};
		for (const m of ['getAll', 'getAllKeys', 'openCursor', 'openKeyCursor']) {
			saved[m] = proto[m];
			proto[m] = function (this: IDBIndex, ...x: unknown[]) {
				const store = this.objectStore.name;
				if (this.name === 'cascade_id' && (store === 'outbox' || store.startsWith('overlay_'))) scans.push(`${store}.${m}`);
				return saved[m].apply(this, x);
			};
		}
		try {
			a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, 5) });
			await a.sync();
		} finally {
			for (const m of Object.keys(saved)) proto[m] = saved[m];
			a.tamper = null;
		}
		expect(scans).toEqual([]);
		expect(await a.db.count('outbox')).toBe(15);
		expect(await a.db.count('overlay_quiz_questions')).toBe(15);
		expect(await a.db.get('overlay_quizzes', Q1)).toBeDefined();
	});

	it('the fast path keeps a question’s overlay row while a later grade of it is still queued', async () => {
		const { a } = await setup({ count: 5 });
		await a.play(Q1, 'C');
		// Previous, then the same card graded missed: two grades of one question.
		await a.play(Q1, 'M');
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, 1) });
		await a.sync();
		a.tamper = null;
		expect(await a.db.count('outbox')).toBe(1);
		const rows = await a.rows(Q1);
		expect(rows.filter((r) => r.grade !== null).map((r) => r.grade)).toEqual(['missed']);
	});

	it('an acknowledged offline finish leaves its new level playable with no index-list fetch', async () => {
		const server = new FakeServer();
		server.create({ id: C1, source_id: Q1, count: 5 });
		const needs: string[] = [];
		const a = await Dev.make(server, undefined, { onSynced: (o) => void needs.push(...o.needsIndexList) });
		await a.open(C1);
		await a.sync();
		await a.play(Q1, 'CCCMM');
		const { newId } = await a.finish(Q1);
		const before = a.requests.length;
		await a.sync();
		// One request, and no list asked for: the rows the device built are the level's.
		expect(a.requests.length - before).toBe(1);
		expect(needs).toEqual([]);
		const rows = await a.rows(newId);
		expect(rows).toHaveLength(2);
		expect(rows.every((r) => r.position !== null)).toBe(true);
		expect(await a.db.get('quiz_questions', [newId, rows[0].question_idx])).toBeDefined();
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		expect(a.notices).toEqual([]);
	});

	it('a rejected finish removes the quiz it created from the overlay, with one notice counting what followed', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		// Device B finishes Level 1 first.
		await b.play(Q1, 'CCCMM');
		await b.finish(Q1, '303');
		await b.sync();
		// Device A, offline meanwhile, finished it too and graded its own Level 2.
		await a.play(Q1, 'CCCCM');
		const { newId } = await a.finish(Q1, '404');
		await a.play(newId, 'C');
		await a.sync();
		expect(await a.quiz(newId)).toBeUndefined();
		expect(await a.db.count('outbox')).toBe(0);
		expect(texts(a)).toEqual(['Level 1 was finished on another device. 6 answers from this device weren’t kept.']);
	});

	it('a finish refused for storage leaves the level graded and unfinished with one notice, is not sent again, and applies once there is room', async () => {
		const { server, a } = await setup();
		// Far past five times the limit.
		server.storageLimit = 1;
		await a.play(Q1, 'CCCMM');
		const { newId } = await a.finish(Q1, '404');
		await a.play(newId, 'C');
		// On the device the finish has reset Level 1 for its next attempt.
		expect((await a.quiz(Q1))!.attempt).toBe(2);
		await a.sync();
		// The level it made on the device is gone with the answer given on it;
		// Level 1 is as the server has it, every answer kept, the same attempt.
		expect(await a.quiz(newId)).toBeUndefined();
		const q = (await a.quiz(Q1))!;
		expect([q.status, q.attempt, q.correct_count, q.missed_count]).toEqual(['active', 1, 3, 2]);
		expect(server.attempts).toHaveLength(0);
		expect(texts(a)).toEqual([
			'Level 1 wasn’t finished: your storage is more than five times its limit. Empty the Trash or delete cascades to make room, then finish it again. 1 answer from this device wasn’t kept.'
		]);
		// Nothing is left to send: the refusal is not retried.
		expect(await a.db.count('outbox')).toBe(0);
		await a.sync();
		expect((a.requests.at(-1)!.ops ?? []).length).toBe(0);
		// With room made, the same level finishes.
		server.storageLimit = 10_000_000;
		const again = await a.finish(Q1, '405');
		await a.sync();
		expect((await a.quiz(again.newId))?.level).toBe(2);
		expect(server.attempts).toHaveLength(1);
		expect(a.notices).toHaveLength(1);
	});

	it('rejected grades on a trashed cascade disappear from the overlay although no server row changed', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		await b.apply({ type: 'trash_cascade', cascade_id: C1 });
		await b.sync();
		await a.play(Q1, 'CC');
		// The pull carries the trashed cascade row; the grades' own rows never changed.
		await a.sync();
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		expect((await a.rows(Q1)).every((r) => r.grade === null)).toBe(true);
		expect(texts(a)).toEqual(['This cascade was moved to the Trash on another device. 2 answers from this device weren’t kept.']);
	});

	it('a pulled quiz with a new seed is rebuilt, and a reset with no graded rows completes at the last page', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		await b.play(Q1, 'MMMMM');
		await b.finish(Q1, '555'); // reshuffled: a reset with no graded rows
		await b.sync();
		const before = (await a.quiz(Q1))!;
		await a.sync();
		const after = (await a.quiz(Q1))!;
		expect(after.attempt).toBe(before.attempt + 1);
		expect(after.shuffle_seed).toBe(resetSeed(555n).toString());
		const rows = await a.rows(Q1);
		expect(rows).toHaveLength(5);
		expect(rows.every((r) => r.grade === null && r.position !== null)).toBe(true);
	});

	it('an applied finish with a different outcome kind shows the notice and no completion', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		await a.play(Q1, 'CCCCM');
		const byPos = (await a.rows(Q1)).sort((x, y) => x.position! - y.position!);
		const q = (await b.quiz(Q1))!;
		// B, later and unseen by A, turns A's one miss into correct.
		await b.apply({ type: 'grade', quiz_id: Q1, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: byPos[4].question_idx, grade: 'correct' });
		await b.sync();
		const { newId, result } = await a.finish(Q1);
		expect(result.outcome).toBe('descended');
		await a.sync();
		// The server completed the cascade: the device's Level 2 is gone.
		expect(await a.quiz(newId)).toBeUndefined();
		expect((await a.db.get('cascades', C1))!.completed_at).not.toBeNull();
		expect(texts(a)).toContain('Level 1 came out differently on the server because of changes made on another device.');
	});

	it('an applied finish differing only in the new quiz’s question count says nothing about it', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		await a.play(Q1, 'CCCCM');
		const byPos = (await a.rows(Q1)).sort((x, y) => x.position! - y.position!);
		const q = (await b.quiz(Q1))!;
		await b.apply({ type: 'grade', quiz_id: Q1, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: byPos[0].question_idx, grade: 'missed' });
		await b.sync();
		const { newId } = await a.finish(Q1);
		await a.sync();
		// Descended on both sides; the server's Level 2 has two questions, the device's one.
		expect((await a.quiz(newId))!.question_count).toBe(2);
		expect(texts(a).some((t) => t.includes('came out differently'))).toBe(false);
	});

	it('a finish_segment the device computed as drilled but the server applied as continued drops the drill quiz with no request', async () => {
		const { server, a } = await setup({ count: 10, segment_size: 5 });
		const b = await second(server);
		// B regrades A's miss as correct before A's run finish arrives.
		await a.play(Q1, 'CCCCM');
		const byPos = (await a.rows(Q1)).sort((x, y) => x.position! - y.position!);
		const missed = byPos[4].question_idx;
		const { newId } = await a.finishSegment(Q1, 5);
		const q = (await b.quiz(Q1))!;
		await b.apply({ type: 'grade', quiz_id: Q1, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: missed, grade: 'correct' });
		// B's grade is later and unseen by A: A's own grade on it is stale; the
		// run then missed nothing on the server.
		await b.sync();
		await a.sync();
		expect(await a.quiz(newId)).toBeUndefined();
		expect(a.requests.every((r) => r.page_token === undefined)).toBe(true);
		expect(texts(a)[0]).toMatch(/^Level 1 came out differently on the server because of changes made on another device\./);
	});

	it("two devices' changes to a cascade's settings both stand, per setting, the later winning", async () => {
		const { server, a } = await setup();
		const b = await second(server);
		const t = Date.now();
		await a.apply({ type: 'set_cascade_settings', cascade_id: C1, settings: { show_hooks: false, leave_value_decimals: 1 } }, new Date(t));
		await b.apply({ type: 'set_cascade_settings', cascade_id: C1, settings: { leave_value_decimals: 3 } }, new Date(t + 1000));
		await b.sync();
		// A's change is older and unseen, and still applied: its other setting is kept,
		// and B's later change to the same one wins.
		await a.sync();
		const c = (await a.db.get('cascades', C1))!;
		const values = Object.fromEntries(Object.entries(c.settings).map(([k, e]) => [k, (e as { value: unknown }).value]));
		expect(values).toEqual({ show_hooks: false, leave_value_decimals: 3 });
		expect(await a.db.get('overlay_cascades', C1)).toBeUndefined();
	});

	it('every sync response’s storage is kept, and each cascade carries its own figure', async () => {
		const { server, a } = await setup();
		const before = await getMeta(a.db, 'server');
		expect(before.storage_bytes).toBe(server.storage().used);
		expect(before.max_storage_bytes).toBe(10_000_000);
		expect((await a.db.get('cascades', C1))!.storage_bytes).toBe(server.storage().used);
		// A finish with misses makes a level: the server's figure grows, and the device follows.
		await a.play(Q1, 'XXCCC');
		await a.finish(Q1);
		await a.sync();
		const after = await getMeta(a.db, 'server');
		expect(after.storage_bytes).toBeGreaterThan(before.storage_bytes!);
		expect(after.storage_bytes).toBe(server.storage().used);
		expect((await a.db.get('cascades', C1))!.storage_bytes).toBe(after.storage_bytes);
	});

	it('a cascade outside the window holds no question rows, and its played quizzes are pending', async () => {
		const server = new FakeServer();
		server.create({ id: C1, source_id: Q1, count: 5 });
		const a = await Dev.make(server);
		await a.open(C1);
		await a.sync();
		await a.play(Q1, 'CC');
		await a.sync();
		const b = await second(server, false);
		expect(await b.db.countFromIndex('quiz_questions', 'cascade_id', C1)).toBe(0);
		expect((await b.db.get('quizzes', Q1))!.pending).toBe(true);
		expect(b.requests[0].question_rows_for).toEqual([]);
	});

	it('an outbox of more than one batch with its finish dropped in replay shows one stale_attempt notice', async () => {
		// The shape of the 1,200-operation vector: the finish lies past the first
		// batch, so the server rejects the grades before it and the replay drops
		// the finish and everything built on it.
		const { server, a } = await setup({ count: 600 });
		const b = await second(server);
		await b.play(Q1, 'C'.repeat(599) + 'M');
		await b.finish(Q1, '9');
		await b.sync();
		await a.play(Q1, 'C'.repeat(200) + 'M'.repeat(400));
		const { newId } = await a.finish(Q1, '10');
		await a.play(newId, 'C'.repeat(400));
		await a.finish(newId, '11');
		expect(await a.db.count('outbox')).toBe(1002);
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		expect(texts(a)).toEqual(['Level 1 was finished on another device. 1000 answers from this device weren’t kept.']);
	}, 300_000);

	it('two offline finishes in one batch make one not_deepest notice counting both levels', async () => {
		const { server, a } = await setup({ count: 10, segment_size: 5 });
		const b = await second(server);
		// B finishes a run of Level 1 with a miss: Level 2 appears below it.
		await b.play(Q1, 'CCCCM');
		await b.finishSegment(Q1, 5, '1');
		await b.sync();
		// A, offline, grades Level 1 through and finishes it, then plays and
		// finishes the Level 2 that made.
		await a.play(Q1, 'CCCCCCCMMM');
		const l2 = await a.finish(Q1, '2');
		await a.play(l2.newId, 'CCM');
		await a.finish(l2.newId, '3');
		await a.sync();
		expect(texts(a)).toEqual([
			'Another level was added below Level 1 on another device. Finish it first. 3 answers from this device weren’t kept.'
		]);
	});

	it('503 resends the same batch after Retry-After; 429 backs off; the outbox stays intact', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'C');
		server.forced.push({ status: 503, body: {}, retryAfter: 1 }, { status: 429, body: {}, retryAfter: 2 });
		await a.sync();
		const sent = a.requests.slice(-3).map((r) => r.ops!.length);
		expect(sent).toEqual([1, 1, 1]);
		expect(await a.db.count('outbox')).toBe(0);
	});

	it('a 426 acknowledges its operations, takes their pull and says reload to keep syncing until a sync succeeds', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CC');
		a.tamper = (req, send) => {
			const r = send(req);
			return req.ops?.length ? { ...r, status: 426 } : r;
		};
		await a.sync();
		expect(a.engine.status).toBe('reload');
		expect(await a.db.count('outbox')).toBe(0);
		expect((await getMeta(a.db, 'sync')).upgrade_required).toBe(true);
		// The grades it pushed are in the base as the server has them, not only
		// in an overlay the acknowledgement cleared.
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
		expect((await a.quiz(Q1))!.correct_count).toBe(2);
		// After a reload (a new engine on the same database) it still says so
		// from its first moment, never "Syncing…", while the server answers 426.
		const said: SyncStatus[] = [];
		const reloaded = new SyncEngine(
			a.db,
			{ onStatus: (st) => said.push(st) },
			{ transport: async (req) => ({ ...server.sync(JSON.parse(JSON.stringify(req))), status: 426 }), wait: async () => undefined }
		);
		await reloaded.sync();
		expect(said).toEqual(['reload', 'reload']);
		a.tamper = null;
		await a.play(Q1, 'C', 2);
		await a.sync();
		expect((await getMeta(a.db, 'sync')).upgrade_required).toBe(false);
		expect(a.engine.status).toBe('idle');
	});

	it('a 426 that acknowledges a finish keeps the level it made and the operations queued on it', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCMMM');
		const { newId } = await a.finish(Q1, '7');
		await a.play(newId, 'C');
		// One more answer on the new level while the batch is in flight.
		let late = false;
		a.tamper = async (req, send) => {
			const r = send(req);
			if (!req.ops?.length) return r;
			if (!late) {
				late = true;
				await a.play(newId, 'C', 1);
			}
			return { ...r, status: 426 };
		};
		await a.sync();
		expect(a.engine.status).toBe('reload');
		expect(texts(a)).toEqual([]);
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['grade']);
		expect((await a.rows(newId)).map((r) => r.grade).sort()).toEqual(['correct', 'correct', null]);
		expect((await a.db.get('quizzes', newId))!.pending).toBeUndefined();
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.db.get('quizzes', newId))!.correct_count).toBe(2);
	});

	it('resync_required sends the batch again with a full pull, replaces the base and loses nothing', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		await b.play(Q1, 'CCCCC');
		await b.finish(Q1, '7');
		await b.sync();
		// Tombstones are pruned past the device's cursor.
		server.create({ id: 'c2000000-0000-4000-8000-000000000000', source_id: 'a2000000-0000-4000-8000-000000000000', count: 3 });
		server.floor = server.seq + 1;
		const before = (await a.rows(Q1)).map((r) => r.position);
		await a.play(Q1, 'C');
		await a.sync();
		const nulls = a.requests.filter((r) => r.cursor === null);
		expect(nulls.length).toBe(2); // the first sync and the resync
		expect(nulls[1].ops!.length).toBe(1); // the batch, answered from the server's record
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.rows(Q1)).map((r) => r.position)).not.toEqual(before); // B's finish reset it
		expect(await a.db.get('cascades', 'c2000000-0000-4000-8000-000000000000')).toBeDefined();
	});

	it('resync_required on a batch holding a finish keeps the level it made and the operations queued on it', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const { newId } = await a.finish(Q1, '7');
		await a.play(newId, 'C');
		const built = (await a.rows(newId)).map((r) => [r.question_idx, r.position]).sort();
		server.floor = server.seq + 1;
		// One more answer on the new level while the refused batch is in flight.
		// Each request carries the batch's seven operations and no more, so that
		// answer is still in the outbox, behind the batch, when the full pull is
		// applied: the rest of the outbox, replayed.
		let late = false;
		a.tamper = async (req, send) => {
			const r = send({ ...req, ops: req.ops?.slice(0, 7) });
			if (!late && req.ops?.length) {
				late = true;
				await a.play(newId, 'C', 1);
			}
			return r;
		};
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['grade']);
		// The device's own rows for the level were promoted by the full pull's
		// response: all three, where the device had placed them, with the one
		// grade the server holds. No index list was needed.
		const base = await a.db.getAllFromIndex('quiz_questions', 'quiz_id', newId);
		expect(base.map((r) => [r.question_idx, r.position]).sort()).toEqual(built);
		expect(base.filter((r) => r.grade === 'correct')).toHaveLength(1);
		expect((await a.db.get('quizzes', newId))!.pending).toBeUndefined();
		expect((await a.db.get('quizzes', newId))!.correct_count).toBe(1);
		// The answer still waiting was replayed onto them.
		expect((await a.quiz(newId))!.correct_count).toBe(2);
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.db.get('quizzes', newId))!.correct_count).toBe(2);
		expect((await a.rows(newId)).filter((r) => r.grade === 'correct').length).toBe(2);
	});

	// PLAN.md § The sync cycle → Applying a pull on the device: a full pull's
	// pages are written as they come, and the level's quiz row and its graded
	// rows arrive on different pages. The other device's answer reaches this
	// device only as a pulled row of a later page: the batch does not hold it.
	it('a full pull of several pages promotes the level a finish of the batch made, with the grades its later pages carry', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const { newId } = await a.finish(Q1, '7');
		await a.play(newId, 'C');
		const built = (await a.rows(newId)).sort((x, y) => x.position! - y.position!);
		const level = (await a.quiz(newId))!;
		server.floor = server.seq + 1;
		server.pageRows = 1;
		let pages = 0;
		let theirs = false;
		a.tamper = (req, send) => {
			if (req.page_token) pages++;
			const r = send(req);
			// The batch is applied and a full pull asked for. Before it is made,
			// another device misses the level's last card.
			if (!theirs && (r.body as SyncResponse).resync_required) {
				theirs = true;
				const res = remote(server, [
					{ type: 'grade', quiz_id: newId, attempt: level.attempt, attempt_seed: level.shuffle_seed, question_idx: built[2].question_idx, grade: 'missed' }
				]);
				expect(res[0].status).toBe('applied');
			}
			return r;
		};
		await a.sync();
		a.tamper = null;
		expect(theirs).toBe(true);
		expect(a.requests.filter((r) => r.cursor === null && !r.page_token)).toHaveLength(2); // the first sync and the full pull
		// The cascade, two quizzes, their attempts and the graded rows, a page each.
		expect(pages).toBeGreaterThanOrEqual(5);
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		// The device's own rows are the level's, where it placed them, with the
		// server's grades: its own answer, and the other device's from a later page.
		const base = (await a.db.getAllFromIndex('quiz_questions', 'quiz_id', newId)).sort((x, y) => x.position! - y.position!);
		expect(base.map((r) => [r.question_idx, r.position])).toEqual(built.map((r) => [r.question_idx, r.position]));
		expect(base.map((r) => r.grade)).toEqual(['correct', null, 'missed']);
		const q = (await a.db.get('quizzes', newId))!;
		expect(q.pending).toBeUndefined();
		expect([q.correct_count, q.missed_count]).toEqual([1, 1]);
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		// The level is played on from there and finished: nothing is refused.
		await a.play(newId, 'C', 1);
		await a.finish(newId, '8');
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect(server.cascades.get(C1)!.sim.quizzes.get(newId)!.state.active).toBe(true);
	});

	it('resync_required in answer to a full pull is not asked a third time', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		const before = a.requests.length;
		a.tamper = (req, send) => {
			// An engine that went on asking would never return: past a fourth
			// request the connection drops, so that it fails the count below.
			if (a.requests.length - before > 4) throw new TypeError('asked without end');
			const r = send(req);
			return { ...r, body: { sync_seq: (r.body as SyncResponse).sync_seq, results: [], resync_required: true } };
		};
		await a.sync();
		expect(a.requests.length - before).toBe(2); // the sync, then one full pull
		expect(a.engine.status).toBe('offline');
		expect(await a.db.count('outbox')).toBe(1);
	});

	it('a 200 that is not the sync endpoint’s is no connection: nothing is applied and the cursor stays', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'C');
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		// A sign-in page answered in the server's place.
		a.tamper = () => ({ status: 200, body: '<html>Sign in to this network</html>', retryAfter: null });
		await a.sync();
		expect(a.engine.status).toBe('offline');
		expect((await getMeta(a.db, 'sync')).cursor).toBe(cursor);
		expect(await a.db.count('outbox')).toBe(1);
		// The same in place of a later page: the pull is not applied short.
		server.pageRows = 1;
		await a.db.put('meta', { cursor: null, last_sync_at: null }, 'sync');
		a.tamper = (req, send) => (req.page_token ? { status: 200, body: '<html></html>', retryAfter: null } : send(req));
		await a.sync();
		expect(a.engine.status).toBe('offline');
		expect((await getMeta(a.db, 'sync')).cursor).toBeNull();
		a.tamper = null;
		await a.sync();
		expect(a.engine.status).toBe('idle');
		expect(await a.db.count('outbox')).toBe(0);
	});

	it('a full pull deletes a quiz it did not carry and spares a cascade created while it was in flight', async () => {
		const { server, a } = await setup();
		// A stale base row the server no longer has.
		await a.db.put('quizzes', { ...((await a.db.get('quizzes', Q1)) as QuizRow), id: 'dead0000-0000-4000-8000-000000000000' });
		await a.db.put('meta', { cursor: null, last_sync_at: null }, 'sync');
		// A cascade created through POST /api/cascades while the full pull is in
		// flight: its rows carry the creation's sequence, above the pull's.
		server.pageRows = 1;
		let created = false;
		a.tamper = async (req, send) => {
			if (req.page_token && !created) {
				created = true;
				const c = server.create({ id: 'c3000000-0000-4000-8000-000000000000', source_id: 'a3000000-0000-4000-8000-000000000000', count: 2 });
				await storeCreated(a.db, c as unknown as Created);
			}
			return send(req);
		};
		await a.sync();
		expect(created).toBe(true);
		expect(await a.db.get('quizzes', 'dead0000-0000-4000-8000-000000000000')).toBeUndefined();
		expect(await a.db.get('cascades', 'c3000000-0000-4000-8000-000000000000')).toBeDefined();
	});

	it('an interrupted pull leaves the cursor unadvanced and the next sync converges', async () => {
		const { server, a } = await setup({ count: 30 });
		const b = await second(server);
		await b.play(Q1, 'C'.repeat(12));
		await b.sync();
		server.pageRows = 4;
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		let n = 0;
		a.tamper = (req, send) => (req.page_token && ++n === 2 ? { status: 500, body: {}, retryAfter: null } : send(req));
		await a.sync();
		expect((await getMeta(a.db, 'sync')).cursor).toBe(cursor);
		a.tamper = null;
		await a.sync();
		expect((await a.rows(Q1)).filter((r) => r.grade === 'correct')).toHaveLength(12);
	});

	it('an applied purge_cascade takes the fast path with its tombstone applied', async () => {
		const { a } = await setup();
		await a.apply({ type: 'trash_cascade', cascade_id: C1 });
		await a.apply({ type: 'purge_cascade', cascade_id: C1 });
		await a.sync();
		expect(await a.db.get('cascades', C1)).toBeUndefined();
		expect(await a.db.countFromIndex('quiz_questions', 'cascade_id', C1)).toBe(0);
		expect(await getMeta(a.db, 'opens')).toEqual({});
	});

	// Answers cannot be given on a cascade this device has purged, so the outbox
	// never holds them behind the purge by the player's doing; the order is
	// written here by hand, as a batch limit falling between them would leave it.
	it('grades queued behind an applied purge_cascade stay in the outbox across its fast path and are dropped, with the notice, when the full path next runs', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CC');
		await a.apply({ type: 'trash_cascade', cascade_id: C1 });
		await a.apply({ type: 'purge_cascade', cascade_id: C1 });
		// The two grades, moved behind the purge.
		const entries = await a.outbox();
		expect(entries.map((e) => e.op.type)).toEqual(['grade', 'grade', 'trash_cascade', 'purge_cascade']);
		const last = entries.at(-1)!.device_seq;
		const tx = a.db.transaction('outbox', 'readwrite');
		for (const [i, e] of entries.slice(0, 2).entries()) {
			await tx.store.delete(e.device_seq);
			await tx.store.put({ ...e, device_seq: last + 1 + i, op: { ...e.op, device_seq: last + 1 + i } });
		}
		await tx.done;
		// The batch ends at the purge.
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, 2) });
		await a.sync();
		a.tamper = null;
		expect((a.requests.at(-1)!.ops as { type: string }[]).map((o) => o.type)).toEqual(['trash_cascade', 'purge_cascade', 'grade', 'grade']);
		// The purge was applied and its tombstone taken: nothing of the cascade is
		// left in the base, and the two answers still wait.
		expect(await a.db.get('cascades', C1)).toBeUndefined();
		expect(await a.db.countFromIndex('quiz_questions', 'cascade_id', C1)).toBe(0);
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['grade', 'grade']);
		expect(texts(a)).toEqual([]);
		// The next sync sends them, the server has no such cascade, and the full
		// path drops them and everything the overlay held of the cascade.
		await a.sync();
		expect(a.engine.status).toBe('idle');
		expect(await a.db.count('outbox')).toBe(0);
		expect(texts(a)).toEqual([
			'This cascade was deleted, on another device or by the Trash’s retention period. 2 answers from this device weren’t kept.'
		]);
		for (const store of ['overlay_cascades', 'overlay_quizzes', 'overlay_quiz_questions', 'overlay_quiz_attempts', 'cascades', 'quizzes', 'quiz_questions'] as const) {
			expect([store, await a.db.count(store)]).toEqual([store, 0]);
		}
		expect((await getMeta(a.db, 'held'))[C1]).toBeUndefined();
		// Nothing is left to send.
		const sent = a.requests.length;
		await a.sync();
		expect(a.requests.length).toBe(sent + 1);
		expect(a.requests.at(-1)!.ops ?? []).toEqual([]);
	});

	it('a stale grade beside an applied finish with a matching outcome shows the grade’s own sentence', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		const byPos = (await b.rows(Q1)).sort((x, y) => x.position! - y.position!);
		const q = (await b.quiz(Q1))!;
		await a.play(Q1, 'CCCCM');
		await b.apply({ type: 'grade', quiz_id: Q1, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: byPos[0].question_idx, grade: 'missed' });
		await b.sync();
		await a.finish(Q1);
		await a.sync();
		expect(texts(a)).toContain('Level 1 was also answered on another device. 1 answer from this device wasn’t kept.');
	});

	it('a restore_quiz rejected with reason error drops its overlay quiz row and shows the could-not-be-restored notice', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCCCM');
		const { newId } = await a.finish(Q1);
		await a.play(newId, 'C');
		await a.finish(newId);
		await a.sync();
		await a.apply({ type: 'restore_quiz', quiz_id: newId, shuffle_seed: '77' });
		// The server rolls the restore's savepoint back and records it as `error`.
		a.tamper = (req, send) => {
			if (!req.ops?.length) return send(req);
			const r = send({ ...req, ops: [] });
			const body = r.body as SyncResponse;
			const results = req.ops.map((o) => ({ op_id: (o as { id: string }).id, status: 'rejected' as const, reason: 'error' }));
			return { ...r, body: { ...body, results } };
		};
		await a.sync();
		expect((await a.quiz(newId))!.status).toBe('cleared');
		expect(texts(a)).toEqual(['This quiz could not be restored on the server.']);
	});
});


describe('the rebase, continued', () => {
	// A batch boundary between the finish that made a level and that level's own
	// finish: the first acknowledgement promotes the level while its answers
	// are still waiting. `through` sends only the batch's first operations.
	const through = (a: Dev, n: number) => {
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, n) });
	};

	it('a level’s finish queued behind the batch that made the level is applied, with everything studied after it', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'CCC');
		await a.finish(l2.newId, '8');
		// Level 2 cleared; Level 1's second attempt is studied on.
		await a.play(Q1, 'CC');
		expect(await a.db.count('outbox')).toBe(12);
		through(a, 6); // the five grades and the finish that made Level 2
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['grade', 'grade', 'grade', 'finish', 'grade', 'grade']);
		// The base holds the server's Level 2, with no answer yet; the view counts all three.
		expect((await a.db.getAllFromIndex('quiz_questions', 'quiz_id', l2.newId)).map((r) => r.grade)).toEqual([null, null, null]);
		expect((await a.db.get('quizzes', l2.newId))!.correct_count).toBe(0);
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect(server.cascades.get(C1)!.sim.quizzes.get(l2.newId)!.state.active).toBe(false);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
		expect((await a.rows(Q1)).filter((r) => r.grade === 'correct')).toHaveLength(2);
	});

	it('a level’s finish that descends, queued behind the batch that made the level, keeps the level below it', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'CMM');
		const l3 = await a.finish(l2.newId, '8');
		expect(l3.result.outcome).toBe('descended');
		await a.play(l3.newId, 'C');
		through(a, 6);
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(5);
		// Level 2's promoted rows are in the order of the attempt the server has.
		const base = await a.db.get('quizzes', l2.newId);
		expect(base!.attempt).toBe(1);
		expect((await a.db.getAllFromIndex('quiz_questions', 'quiz_id', l2.newId)).map((r) => r.position).sort()).toEqual([0, 1, 2]);
		expect(base!.pending).toBeUndefined();
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect(server.cascades.get(C1)!.sim.quizzes.has(l3.newId)).toBe(true);
		expect((await a.db.get('quizzes', l3.newId))!.correct_count).toBe(1);
		expect((await a.db.get('quizzes', l2.newId))!.attempt).toBe(2);
	});

	it('answers queued behind the finish that reset their quiz are counted once it is acknowledged, and the quiz can be finished', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCMMM');
		await a.finish(Q1, '7');
		await a.play(Q1, 'CC');
		through(a, 6);
		await a.sync();
		expect((await a.quiz(Q1))!.correct_count).toBe(2);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(0);
		expect((await a.rows(Q1)).filter((r) => r.grade === 'correct')).toHaveLength(2);
		a.tamper = null;
		await a.sync();
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
		expect(await a.db.count('outbox')).toBe(0);
		expect(texts(a)).toEqual([]);
	});

	it('an answer regraded behind the finish that made its level is promoted as the server has it', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'CM');
		// The first card again, the other way, past the batch.
		await a.play(l2.newId, 'M');
		through(a, 8);
		await a.sync();
		const row = (await a.rows(l2.newId)).find((r) => r.position === 0)!;
		expect((await a.db.get('quiz_questions', [l2.newId, row.question_idx]))!.grade).toBe('correct');
		expect(row.grade).toBe('missed');
		const q = (await a.quiz(l2.newId))!;
		expect([q.correct_count, q.missed_count]).toEqual([0, 2]);
		a.tamper = null;
		await a.sync();
		const s = (await a.db.get('quizzes', l2.newId))!;
		expect([s.correct_count, s.missed_count]).toEqual([0, 2]);
		expect(texts(a)).toEqual([]);
	});

	it('a level made and cleared inside one batch keeps its rows, so a restore of it queued behind keeps the answers given after', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'CCC');
		await a.finish(l2.newId, '8');
		expect((await a.quiz(l2.newId))!.status).toBe('cleared');
		// Out of the Trash and studied again, past the batch.
		await a.apply({ type: 'restore_quiz', quiz_id: l2.newId, shuffle_seed: '9' });
		await a.play(l2.newId, 'CC');
		through(a, 10); // five grades, the finish that made Level 2, its three grades and its finish
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['restore_quiz', 'grade', 'grade']);
		// The base holds the cleared level as the server has it: every question, in the finished attempt's order, graded.
		const base = (await a.db.get('quizzes', l2.newId))!;
		expect([base.status, base.attempt, base.pending]).toEqual(['cleared', 1, undefined]);
		const rows = await a.db.getAllFromIndex('quiz_questions', 'quiz_id', l2.newId);
		expect(rows.map((r) => r.position).sort()).toEqual([0, 1, 2]);
		expect(rows.map((r) => r.grade)).toEqual(['correct', 'correct', 'correct']);
		// The restored attempt is still there to study, with its two answers.
		const shown = (await a.quiz(l2.newId))!;
		expect([shown.status, shown.attempt, shown.pending, shown.correct_count]).toEqual(['active', 2, undefined, 2]);
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		const sq = server.cascades.get(C1)!.sim.quizzes.get(l2.newId)!;
		expect(sq.state.active).toBe(true);
		expect((await a.db.get('quizzes', l2.newId))!.correct_count).toBe(2);
		expect((await a.rows(l2.newId)).filter((r) => r.grade === 'correct')).toHaveLength(2);
	});

	it('a finish acknowledged on its second send, after a lost response, promotes its rows with no notice', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCCMM');
		const { newId } = await a.finish(Q1);
		// The server applies the batch but the response is lost.
		a.tamper = (req, send) => {
			send(req);
			throw new TypeError('connection reset');
		};
		await a.sync();
		expect(a.engine.status).toBe('offline');
		a.tamper = null;
		await a.sync();
		expect((await a.rows(newId)).every((r) => r.position !== null)).toBe(true);
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		expect(a.notices).toEqual([]);
	});

	it('a finish the device computed as cleared but the server descended leaves the quiz rebuilt from the server’s seed', async () => {
		const { server, a } = await setup({ count: 5 });
		// Level 2 of three questions on both devices.
		await a.play(Q1, 'CCMMM');
		const { newId: l2 } = await a.finish(Q1);
		await a.sync();
		const byPos = (await a.rows(l2)).sort((x, y) => x.position! - y.position!);
		await a.play(l2, 'CCC');
		const q = (await a.quiz(l2))!;
		// Another device, later, marks two of them missed: the server's score is 1/3 and it descends.
		remote(
			server,
			byPos.slice(0, 2).map((r) => ({ type: 'grade', quiz_id: l2, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: r.question_idx, grade: 'missed' }))
		);
		const { result } = await a.finish(l2, '808');
		expect(result.outcome).toBe('cleared');
		await a.sync();
		const after = (await a.quiz(l2))!;
		expect(after.status).toBe('active');
		expect(after.shuffle_seed).toBe(resetSeed(808n).toString());
		expect((await a.rows(l2)).every((r) => r.grade === null && r.position !== null)).toBe(true);
		expect(texts(a)).toContain('Level 2 came out differently on the server because of changes made on another device.');
	});

	it('the reverse leaves the base’s graded rows of the cleared quiz untouched, with no fetch', async () => {
		const { server, a } = await setup({ count: 5 });
		await a.play(Q1, 'CCMMM');
		const { newId: l2 } = await a.finish(Q1);
		await a.sync();
		const byPos = (await a.rows(l2)).sort((x, y) => x.position! - y.position!);
		await a.play(l2, 'CMM');
		await a.sync();
		const q = (await a.quiz(l2))!;
		remote(
			server,
			byPos.slice(1).map((r) => ({ type: 'grade', quiz_id: l2, attempt: 1, attempt_seed: q.shuffle_seed, question_idx: r.question_idx, grade: 'correct' }))
		);
		const { result } = await a.finish(l2, '909');
		expect(result.outcome).toBe('descended');
		const pages = a.requests.length;
		await a.sync();
		expect((await a.quiz(l2))!.status).toBe('cleared');
		// Its rows and positions stay in the base, for a Trash export offline.
		const rows = await a.rows(l2);
		expect(rows).toHaveLength(3);
		expect(rows.every((r) => r.position !== null && r.grade !== null)).toBe(true);
		expect(a.requests.length - pages).toBe(1);
	});

	it('grade rows pulled for a pending quiz are written nowhere, and a pull that reports it cleared clears the flag', async () => {
		const { server, a } = await setup({ count: 5 });
		const b = await second(server, false);
		await a.play(Q1, 'CCMMM');
		const { newId: l2 } = await a.finish(Q1);
		await a.play(l2, 'C');
		await a.sync();
		await b.sync();
		expect((await b.db.get('quizzes', l2))!.pending).toBe(true);
		// B opens the cascade: it is now in question_rows_for, but Level 2 stays pending.
		await b.open(C1);
		await a.play(l2, 'C', 1);
		await a.sync();
		await b.sync();
		expect(b.requests.at(-1)!.question_rows_for).toEqual([C1]);
		expect(await b.db.countFromIndex('quiz_questions', 'quiz_id', l2)).toBe(0);
		expect((await b.db.get('quizzes', l2))!.pending).toBe(true);
		await a.play(l2, 'C', 2);
		await a.finish(l2);
		await a.sync();
		await b.sync();
		const row = (await b.db.get('quizzes', l2))!;
		expect(row.status).toBe('cleared');
		expect(row.pending).toBeUndefined();
	});

	it('a full pull deletes no base row of a cascade with pending operations', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'C');
		// The server loses the cascade (another device purged it); A still has an operation queued.
		server.cascades.delete(C1);
		a.tamper = (req, send) => send({ ...req, ops: [] });
		await a.db.put('meta', { cursor: null, last_sync_at: null }, 'sync');
		await a.sync();
		expect(await a.db.get('cascades', C1)).toBeDefined();
		expect(await a.db.count('outbox')).toBe(1);
	});

	it('a full pull that carries a cascade with pending operations deletes no quiz of it that the pull did not carry', async () => {
		const { a } = await setup();
		// A base quiz the server does not have, older than the pull, in a cascade the pull does carry.
		const stale = 'dead0000-0000-4000-8000-000000000000';
		await a.db.put('quizzes', { ...((await a.db.get('quizzes', Q1)) as QuizRow), id: stale });
		await a.play(Q1, 'C');
		a.tamper = (req, send) => send({ ...req, ops: [] });
		await a.db.put('meta', { cursor: null, last_sync_at: null }, 'sync');
		await a.sync();
		expect(a.requests.at(-1)!.cursor).toBeNull();
		expect(await a.db.count('outbox')).toBe(1);
		expect(await a.db.get('quizzes', stale)).toBeDefined();
		// Once nothing is pending, the next full pull removes it.
		a.tamper = null;
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		await a.db.put('meta', { ...(await getMeta(a.db, 'sync')), cursor: null }, 'sync');
		await a.sync();
		expect(await a.db.get('quizzes', stale)).toBeUndefined();
	});

	it('a finish rejected not_active, and grades rejected stale_attempt with no finish behind them, say it was finished elsewhere', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const { newId: l2 } = await a.finish(Q1);
		await a.sync();
		const b = await second(server);
		const q2 = (await a.quiz(l2))!;
		const idx = (await a.rows(l2)).map((r) => r.question_idx);
		// Another device grades Level 2 through and clears it.
		remote(server, [
			...idx.map((i) => ({ type: 'grade', quiz_id: l2, attempt: 1, attempt_seed: q2.shuffle_seed, question_idx: i, grade: 'correct' })),
			{ type: 'finish', quiz_id: l2, attempt: 1, attempt_seed: q2.shuffle_seed, shuffle_seed: '31', new_quiz_id: crypto.randomUUID() }
		]);
		await a.play(l2, 'CCC');
		await a.finish(l2);
		await a.sync();
		expect(texts(a)).toEqual(['Level 2 was finished on another device. 3 answers from this device weren’t kept.']);
		// Grades alone, on a quiz another device has since reset.
		await b.sync();
		await b.play(Q1, 'MMMMM');
		await b.finish(Q1, '5');
		await b.sync();
		a.notices = [];
		await a.play(Q1, 'CC');
		await a.sync();
		expect(texts(a)).toEqual(['Level 1 was finished on another device. 2 answers from this device weren’t kept.']);
	});

	it('a level deleted here moves the deeper levels up, and the server agrees', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CCMMM');
		const { newId: l2 } = await a.finish(Q1);
		await a.play(l2, 'CMM');
		const { newId: l3 } = await a.finish(l2);
		await a.apply({ type: 'trash_quiz', quiz_id: l2 });
		expect((await a.quiz(l2))!.status).toBe('cleared');
		expect((await a.quiz(l3))!.level).toBe(2);
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect((await a.db.get('quizzes', l2))!.status).toBe('cleared');
		expect((await a.db.get('quizzes', l2))!.level).toBe(2);
		expect((await a.db.get('quizzes', l3))!.level).toBe(2);
		expect((await a.db.get('cascades', C1))!.depth).toBe(2);
	});

	it('grades on a level another device deleted say it was deleted there', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CCMMM');
		const { newId: l2 } = await a.finish(Q1);
		await a.sync();
		remote(server, [{ type: 'trash_quiz', quiz_id: l2 }]);
		await a.play(l2, 'CC');
		await a.sync();
		expect(texts(a)).toEqual(['Level 2 was deleted on another device. 2 answers from this device weren’t kept.']);
		expect((await a.quiz(l2))!.status).toBe('cleared');
		expect((await a.db.get('cascades', C1))!.depth).toBe(1);
	});

	it('not_found on a purged cascade says it was deleted', async () => {
		const { server, a } = await setup();
		const b = await second(server);
		await b.apply({ type: 'trash_cascade', cascade_id: C1 });
		await b.apply({ type: 'purge_cascade', cascade_id: C1 });
		await b.sync();
		await a.play(Q1, 'CC');
		await a.sync();
		expect(texts(a)).toEqual([
			'This cascade was deleted, on another device or by the Trash’s retention period. 2 answers from this device weren’t kept.'
		]);
		expect(await a.db.get('cascades', C1)).toBeUndefined();
	});

	it('a level the server built from a different set of the same size is not promoted: its list is fetched, the notice shown, and its finish refused ungraded after a not_found grade', async () => {
		const server = new FakeServer();
		server.create({ id: C1, source_id: Q1, count: 5 });
		const needs: string[] = [];
		const a = await Dev.make(server, undefined, { onSynced: (o) => void needs.push(...o.needsIndexList) });
		await a.open(C1);
		await a.sync();
		const byPos = (await a.rows(Q1)).sort((x, y) => x.position! - y.position!);
		const q1 = (await a.quiz(Q1))!;
		// A, offline: misses the last three, finishes, answers all of its Level 2 and finishes that.
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'CCC');
		await a.finish(l2.newId, '8');
		// Another device, a second later, misses the first card and gets the third.
		const grade = (pos: number, g: string) => ({
			type: 'grade',
			quiz_id: Q1,
			attempt: q1.attempt,
			attempt_seed: q1.shuffle_seed,
			question_idx: byPos[pos].question_idx,
			grade: g
		});
		remote(server, [grade(0, 'missed'), grade(2, 'correct')]);
		const refused: string[] = [];
		a.tamper = (req, send) => {
			const r = send(req);
			const types = new Map(((req.ops ?? []) as { id: string; type: string }[]).map((o) => [o.id, o.type]));
			for (const x of (r.body as SyncResponse).results ?? []) if (x.status === 'rejected') refused.push(`${types.get(x.op_id)} ${x.reason}`);
			return r;
		};
		await a.sync();
		// A's two answers the other device changed, its answer to the question the
		// server's Level 2 lacks, and then the finish of that level.
		expect(refused).toEqual(['grade stale', 'grade stale', 'grade not_found', 'finish ungraded']);
		// The server's Level 2 holds three questions too, but not the same three.
		const theirs = server.cascades.get(C1)!.sim.quizzes.get(l2.newId)!;
		const want = [byPos[0], byPos[3], byPos[4]].map((r) => r.question_idx).sort((x, y) => x - y);
		expect([...theirs.questions].sort((x, y) => x - y)).toEqual(want);
		expect(theirs.state.active).toBe(true);
		// A's finish of it was refused: one of the server's three has no answer.
		expect(await a.db.count('outbox')).toBe(0);
		expect(texts(a)).toEqual([
			'Level 1 came out differently on the server because of changes made on another device. 1 answer from this device wasn’t kept.',
			'Level 1 was also answered on another device. 2 answers from this device weren’t kept.'
		]);
		// The device's own rows for it are gone and its list is to be fetched;
		// the two answers the server kept are there, the third is still to give.
		expect(needs).toContain(l2.newId);
		const base = (await a.db.get('quizzes', l2.newId))!;
		expect(base.status).toBe('active');
		expect([base.question_count, base.correct_count + base.missed_count]).toEqual([3, 2]);
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		const kept = await a.db.getAllFromIndex('quiz_questions', 'quiz_id', l2.newId);
		expect(kept.map((r) => r.question_idx).sort((x, y) => x - y)).toEqual([byPos[3], byPos[4]].map((r) => r.question_idx).sort((x, y) => x - y));
	});

	it('a full segmented attempt pushed as the device emits it has no bad_cursor or bad_segment and its finish applies', async () => {
		const { server, a } = await setup({ count: 12, segment_size: 5 });
		/** Plays a quiz as the player emits it: Show / Next saves the grade and
		 * moves the cursor, except at the last card of a run (finish_segment) or of
		 * the attempt (finish); a drilled run's level is played before its parent goes on. */
		const playOut = async (quizId: string, miss: (p: number) => boolean): Promise<void> => {
			for (;;) {
				const q = (await a.quiz(quizId))!;
				if (q.status !== 'active') return;
				const byPos = (await a.rows(quizId)).sort((x, y) => x.position! - y.position!);
				const p = q.cursor;
				await a.apply({
					type: 'grade',
					quiz_id: quizId,
					attempt: q.attempt,
					attempt_seed: q.shuffle_seed,
					question_idx: byPos[p].question_idx,
					grade: miss(p) && q.level === 1 ? 'missed' : 'correct'
				});
				// The cascade's segment size, 5, which every level reads; a drill is never segmented.
				const size = q.segment_chain ? 0 : 5;
				if (p + 1 === q.question_count) {
					await a.finish(quizId, String(p) + q.level);
					return;
				}
				if (size && (p + 1) % size === 0) {
					const r = await a.finishSegment(quizId, p + 1, String(p));
					if (r.result.outcome === 'drilled') await playOut(r.newId, () => false);
					continue;
				}
				await a.apply({ type: 'move_cursor', quiz_id: quizId, attempt: q.attempt, attempt_seed: q.shuffle_seed, position: p + 1 });
			}
		};
		await playOut(Q1, (p) => p % 3 === 0);
		await a.sync();
		const reasons = [...server.records.values()].filter((r) => r.status === 'rejected').map((r) => r.reason);
		expect(reasons).toEqual([]);
		expect(a.notices).toEqual([]);
	});

	// A large quiz's every sync must not rewrite its rows: grades pulled for an
	// unchanged attempt whose rows are all here go onto those rows by key.
	it('grades pulled for an unchanged, complete attempt touch only their own rows', async () => {
		const { server, a } = await setup({ count: 20 });
		const before = new Map((await a.rows(Q1)).map((r) => [r.question_idx, r]));
		const q = (await a.quiz(Q1))!;
		const grade = (idx: number, g: string) => ({
			type: 'grade',
			quiz_id: Q1,
			attempt: q.attempt,
			attempt_seed: q.shuffle_seed,
			question_idx: idx,
			grade: g
		});
		remote(server, [grade(3, 'correct'), grade(7, 'missed'), grade(11, 'correct')]);
		await a.sync();
		const cursor = (await getMeta(a.db, 'sync')).cursor!;
		const after = await a.rows(Q1);
		expect(after).toHaveLength(20);
		for (const r of after) {
			const was = before.get(r.question_idx)!;
			expect(r.position).toBe(was.position);
			if ([3, 7, 11].includes(r.question_idx)) {
				expect(r.grade).toBe(r.question_idx === 7 ? 'missed' : 'correct');
				expect(r.seq).toBe(cursor);
			} else {
				expect(r).toEqual(was);
			}
		}
		const q2 = (await a.quiz(Q1))!;
		expect([q2.correct_count, q2.missed_count, !!q2.pending]).toEqual([2, 1, false]);
	});

	it('every base row carries the sequence of the response that wrote it', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		await a.sync();
		const cursor = (await getMeta(a.db, 'sync')).cursor!;
		const graded = (await a.db.getAll('quiz_questions')).filter((r) => r.grade !== null);
		expect(graded.map((r) => r.seq)).toEqual([cursor]);
		expect((await a.db.get('quizzes', Q1))!.seq).toBe(cursor);
	});

	it('the engine drains a 600-batch outbox back to back', async () => {
		const { server, a } = await setup();
		const entries = [];
		for (let i = 1; i <= 600 * 500; i++) {
			entries.push({ device_seq: i, op: { id: `op-${i}`, device_seq: i, seen_seq: 0, at: '2026-01-02T00:00:00.000Z', type: 'set_cascade_options', cascade_id: C1, show_hooks: i % 2 === 0 } });
		}
		const tx = a.db.transaction(['outbox', 'meta'], 'readwrite');
		for (const e of entries) void tx.objectStore('outbox').put(e);
		await tx.done;
		const before = a.requests.length;
		await a.sync();
		expect(a.requests.length - before).toBe(600);
		expect(await a.db.count('outbox')).toBe(0);
		void server;
	}, 600_000);
});

const C2 = 'c2000000-0000-4000-8000-000000000000';
const Q2 = 'a2000000-0000-4000-8000-000000000000';

/**
 * A database whose n-th rebase transaction (the one per cascade, which holds
 * the outbox and the staging stores) cannot be opened, with the error given:
 * no room on the device, or the tab going away.
 */
function failing(which: (n: number) => boolean, error: () => unknown) {
	let n = 0;
	return (db: UserDb): UserDb =>
		new Proxy(db, {
			get(target, prop) {
				if (prop === 'transaction') {
					return (stores: string | string[], mode?: IDBTransactionMode) => {
						if (Array.isArray(stores) && stores.includes('outbox') && stores.includes('staging_cascades') && which(++n)) throw error();
						return (target.transaction as (s: unknown, m?: IDBTransactionMode) => unknown)(stores, mode);
					};
				}
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
}
const noRoom = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');

type AnyFn = (...args: unknown[]) => unknown;
const bound = (target: object, prop: string | symbol) => {
	const v = Reflect.get(target, prop);
	return typeof v === 'function' ? (v as AnyFn).bind(target) : v;
};

/**
 * A database on which a write fails part way through a transaction that has
 * already written: the n-th transaction of a kind — `rebase`, the one per
 * cascade, or `page`, the one that writes a pull's page — fails at its first
 * `put` to `store`.
 *
 * `quota` fails it as a browser out of room does: the transaction is aborted,
 * for real, so everything it wrote is rolled back; its `error` names the
 * quota; and the write's own promise reports only the abort. `bug` throws an
 * error that is not IndexedDB's and leaves the transaction open.
 */
function failingWrite(kind: 'rebase' | 'page', store: string, how: 'quota' | 'bug', which: (n: number) => boolean) {
	let n = 0;
	return (db: UserDb): UserDb =>
		new Proxy(db, {
			get(target, prop) {
				if (prop !== 'transaction') return bound(target, prop);
				return (stores: string | string[], mode?: IDBTransactionMode) => {
					const tx = (target.transaction as AnyFn)(stores, mode) as object & { abort(): void; objectStore(name: string): object };
					const has = (name: string) => Array.isArray(stores) && stores.includes(name);
					const mine = kind === 'rebase' ? has('outbox') && has('staging_cascades') : !has('outbox') && has('quizzes') && has('staging_quizzes');
					if (!mine || !which(++n)) return tx;
					let failed = false;
					return new Proxy(tx, {
						get(t, p) {
							if (p === 'error' && failed) return noRoom();
							if (p !== 'objectStore') return bound(t, p);
							return (name: string) => {
								const st = t.objectStore(name);
								if (name !== store) return st;
								return new Proxy(st, {
									get(inner, sp) {
										if (sp !== 'put') return bound(inner, sp);
										return () => {
											if (how === 'bug') throw new Error('a bug in the rebase');
											failed = true;
											t.abort();
											return Promise.reject(new DOMException('The transaction was aborted.', 'AbortError'));
										};
									}
								});
							};
						}
					});
				};
			}
		});
}

/** Two cascades, and a device that has opened and pulled both. */
async function two(through?: (db: UserDb) => UserDb, hooks?: EngineHooks) {
	const server = new FakeServer();
	server.create({ id: C1, source_id: Q1, count: 5 });
	server.create({ id: C2, source_id: Q2, count: 5 });
	const a = await Dev.make(server, through, hooks);
	await a.open(C1);
	await a.open(C2);
	return { server, a };
}

describe('operations held for a level the server built from another set', () => {
	/**
	 * A, offline, misses the last three of Level 1, finishes it (F1 makes its
	 * Level 2 of those three), answers all of Level 2, finishes that (F2, which
	 * clears it) and answers two cards of Level 1's next attempt. Another device
	 * has meanwhile answered Level 1 otherwise (`theirs`: position → grade), so
	 * the server's Level 2 is another set. A's first request carries only the
	 * five answers and F1: the six operations after them wait behind it.
	 */
	async function scene(theirs: Record<number, string> = { 0: 'missed', 2: 'correct' }, hooks: EngineHooks = {}) {
		const server = new FakeServer();
		server.create({ id: C1, source_id: Q1, count: 5 });
		const a = await Dev.make(server, undefined, hooks);
		await a.open(C1);
		await a.sync();
		const byPos = (await a.rows(Q1)).sort((x, y) => x.position! - y.position!);
		const q1 = (await a.quiz(Q1))!;
		await a.play(Q1, 'CCMMM');
		const l2 = (await a.finish(Q1, '7')).newId;
		await a.play(l2, 'CCC');
		await a.finish(l2, '8');
		await a.play(Q1, 'CC');
		remote(
			server,
			Object.entries(theirs).map(([pos, grade]) => ({
				type: 'grade',
				quiz_id: Q1,
				attempt: q1.attempt,
				attempt_seed: q1.shuffle_seed,
				question_idx: byPos[Number(pos)].question_idx,
				grade
			}))
		);
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, 6) });
		await a.sync();
		a.tamper = null;
		const serverL2 = () => server.cascades.get(C1)!.sim.quizzes.get(l2)!;
		return { server, a, l2, byPos, serverL2 };
	}

	/** The download manager's fetch of the cascade's index lists, as a first open makes it. */
	function lists(a: Dev, server: FakeServer, fail = false) {
		const no = async (): Promise<never> => {
			throw new Error('not asked for here');
		};
		const api: DownloadApi = {
			questions: async (_c, quiz, from, limit) => {
				if (fail) throw new TypeError('offline');
				return server.questions(quiz, from, limit)!;
			},
			grades: async (_c, quiz, from, limit) => server.grades(quiz, from, limit)!,
			keys: no,
			cards: no,
			distribution: async (name) => ({ name, tiles: [] })
		};
		return new DownloadManager(a.db, { api, wait: async () => undefined }).ensureLevel(C1);
	}

	const types = async (a: Dev) => (await a.outbox()).map((e) => e.op.type);
	const DIFFERENT = 'Level 1 came out differently on the server because of changes made on another device.';
	const AGAIN = 'Level 2 has answers the server did not get. Finish it again. 1 answer from this device wasn’t kept.';

	it('they stay in the outbox, counted as unsent, out of the overlay and with no answer dropped, until the level’s list is here', async () => {
		const { a, l2 } = await scene();
		expect(await types(a)).toEqual(['grade', 'grade', 'grade', 'finish', 'grade', 'grade']);
		expect(await a.db.count('outbox')).toBe(6);
		expect(await getMeta(a.db, 'held')).toEqual({ [C1]: l2 });
		// The notice counts nothing as lost: nothing was.
		expect(texts(a).filter((t) => t.startsWith('Level 1 came out'))).toEqual([DIFFERENT]);
		expect(texts(a).some((t) => t.startsWith('Level 2'))).toBe(false);
		// The level is the server's, its rows still to come; nothing of the six shows.
		expect((await a.quiz(l2))!.status).toBe('active');
		expect(await a.rows(l2)).toEqual([]);
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		expect((await a.quiz(Q1))!.correct_count).toBe(0);
	});

	it('once the list is fetched they are replayed: answers to questions the server’s level holds are kept, the one it lacks is dropped with the notice', async () => {
		const { server, a, l2, byPos, serverL2 } = await scene();
		a.notices = [];
		await lists(a, server);
		// The replay is the device's own: made with no connection.
		a.online = false;
		await a.engine.releaseHeld();
		expect(await getMeta(a.db, 'held')).toEqual({});
		// Two answers on Level 2 and the two on Level 1 wait to be sent; the answer
		// to the question the server's level lacks went, and Level 2's finish with
		// it (one of the server's three has no answer).
		expect(await types(a)).toEqual(['grade', 'grade', 'grade', 'grade']);
		expect(texts(a)).toEqual([AGAIN]);
		const kept = (await a.rows(l2)).filter((r) => r.grade !== null).map((r) => r.question_idx);
		expect(kept.sort((x, y) => x - y)).toEqual([byPos[3], byPos[4]].map((r) => r.question_idx).sort((x, y) => x - y));
		const shown = (await a.quiz(l2))!;
		expect([shown.status, shown.question_count, shown.correct_count]).toEqual(['active', 3, 2]);
		expect((await a.quiz(Q1))!.correct_count).toBe(2);
		a.online = true;
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		expect(texts(a)).toEqual([AGAIN]);
		expect(serverL2().grades.size).toBe(2);
		expect((await a.db.get('quizzes', l2))!.correct_count).toBe(2);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
	});

	// The player's tab makes the replay itself when it opens the level
	// (runtime.svelte.ts, `ensureCascade`), whatever the leading tab's engine is
	// doing: here its request, carrying some or all of the held operations, is out.
	for (const sent of [2, 3, 6]) {
		it(`replayed by the player’s tab while a request carrying ${sent} of them is out: its answer loses nothing and counts nothing twice`, async () => {
			const { server, a, l2, serverL2 } = await scene();
			a.notices = [];
			const { device_id } = await getMeta(a.db, 'device');
			const { max_quiz_questions } = await getMeta(a.db, 'server');
			const o = newOutcome();
			let first = true;
			a.tamper = async (req, send) => {
				if (!first) return send(req);
				first = false;
				const reply = send({ ...req, ops: req.ops!.slice(0, sent) });
				await lists(a, server);
				expect(await replayHeld(a.db, C1, { device_id, max_quiz_questions, now: () => new Date() }, o)).toBe(true);
				return reply;
			};
			await a.sync();
			a.tamper = null;
			await a.sync();
			expect(await a.db.count('outbox')).toBe(0);
			expect(await getMeta(a.db, 'held')).toEqual({});
			expect(await a.db.count('overlay_quiz_questions')).toBe(0);
			expect(serverL2().grades.size).toBe(2);
			expect((await a.db.get('quizzes', l2))!.correct_count).toBe(2);
			expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
			expect((await a.quiz(Q1))!.correct_count).toBe(2);
			const said = [...o.notices.map((n) => n.text), ...texts(a)];
			expect(said).toEqual([AGAIN]);
		});
	}

	it('sent before the list is fetched, the server judges them the same way and nothing else is lost', async () => {
		const { a, l2, serverL2 } = await scene();
		a.notices = [];
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		expect(await getMeta(a.db, 'held')).toEqual({});
		expect(texts(a)).toEqual([AGAIN]);
		expect(serverL2().grades.size).toBe(2);
		expect((await a.db.get('quizzes', l2))!.correct_count).toBe(2);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
	});

	it('held across a batch boundary: a batch that acknowledges some of them leaves the rest held, in order', async () => {
		const { a, l2, serverL2 } = await scene();
		a.notices = [];
		// The next request carries only the first two held answers.
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, 2) });
		await a.sync();
		expect(await types(a)).toEqual(['grade', 'finish', 'grade', 'grade']);
		expect(await getMeta(a.db, 'held')).toEqual({ [C1]: l2 });
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
		a.tamper = null;
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		expect(await getMeta(a.db, 'held')).toEqual({});
		expect(serverL2().grades.size).toBe(2);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
		expect(texts(a).join(' ')).toContain('1 answer from this device wasn’t kept.');
		expect(texts(a).join(' ')).not.toContain('2 answers');
	});

	it('a reload while they are held loses nothing: the next engine on the database replays them from what the database says', async () => {
		const { server, a, l2 } = await scene();
		a.notices = [];
		// The tab is closed with the six held, and opened again.
		a.engine.stop();
		a.start();
		await lists(a, server);
		a.online = false;
		await a.sync();
		expect(await types(a)).toEqual(['grade', 'grade', 'grade', 'grade']);
		expect((await a.quiz(l2))!.correct_count).toBe(2);
		expect(texts(a)).toEqual([AGAIN]);
	});

	it('a list that cannot be fetched, or no connection, leaves them held; a change made meanwhile goes behind them', async () => {
		const { server, a, l2, serverL2 } = await scene();
		a.notices = [];
		const sent = a.requests.length;
		await expect(lists(a, server, true)).rejects.toThrow();
		await a.engine.releaseHeld();
		// Nothing to replay, so nothing is asked of the server either.
		expect(a.requests.length).toBe(sent);
		a.online = false;
		await a.sync();
		expect(await a.db.count('outbox')).toBe(6);
		expect(await getMeta(a.db, 'held')).toEqual({ [C1]: l2 });
		// The user, or another tab, changes a setting of the cascade meanwhile.
		await a.apply({ type: 'set_cascade_options', cascade_id: C1, clear_threshold: 80 });
		expect(await types(a)).toEqual(['grade', 'grade', 'grade', 'finish', 'grade', 'grade', 'set_cascade_options']);
		a.online = true;
		await lists(a, server);
		a.online = false;
		await a.engine.releaseHeld();
		expect(await types(a)).toEqual(['grade', 'grade', 'grade', 'grade', 'set_cascade_options']);
		expect((await a.quiz(l2))!.correct_count).toBe(2);
		expect((await view.cascade(a.db.transaction(APPLY_STORES) as unknown as RwTx, C1))!.clear_threshold).toBe(80);
		a.online = true;
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		expect(serverL2().grades.size).toBe(2);
		expect(texts(a)).toEqual([AGAIN]);
	});

	it('a change of the cascade’s options made where its levels are not downloaded is replayed, not held: it reads no question row', async () => {
		const { server, a } = await setup();
		const b = await second(server, false);
		expect(await b.db.countFromIndex('quiz_questions', 'quiz_id', Q1)).toBe(0);
		await b.apply({ type: 'set_cascade_options', cascade_id: C1, segment_size: 5 });
		// Another device answers a card; B's next pull carries it, with B's own change still unsent.
		await a.play(Q1, 'C');
		await a.sync();
		b.tamper = (req, send) => send({ ...req, ops: [] });
		await b.sync();
		expect(await b.db.count('outbox')).toBe(1);
		expect(await getMeta(b.db, 'held')).toEqual({});
		expect((await view.cascade(b.db.transaction(APPLY_STORES) as unknown as RwTx, C1))!.segment_size).toBe(5);
	});

	it('an engine stopped by a change of account replays nothing; they wait in that account’s database', async () => {
		const { server, a, l2 } = await scene();
		await lists(a, server);
		a.engine.stop();
		await a.engine.releaseHeld();
		await a.sync();
		expect(await a.db.count('outbox')).toBe(6);
		expect(await getMeta(a.db, 'held')).toEqual({ [C1]: l2 });
		expect(await a.db.count('overlay_quiz_questions')).toBe(0);
	});

	it('a level finished again while its first finish was held: the held finish is applied first, and the second is refused with its answers counted', async () => {
		// The other device got the third card right: the server's Level 2 is the
		// last two questions, a part of the three this device answered.
		const { server, a, l2, serverL2 } = await scene({ 2: 'correct' });
		expect(await getMeta(a.db, 'held')).toEqual({ [C1]: l2 });
		a.notices = [];
		await lists(a, server);
		// Before the replay is made, the level is shown unanswered, and is answered and finished again.
		expect((await a.rows(l2)).map((r) => r.grade)).toEqual([null, null]);
		await a.play(l2, 'CC');
		await a.finish(l2, '9');
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
		// The server holds the level finished once, by the first finish, with both answers.
		expect(serverL2().state.active).toBe(false);
		expect(serverL2().grades.size).toBe(2);
		expect((await a.db.get('quizzes', l2))!.status).toBe('cleared');
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
		// Its two answers given twice, and the answer to the question the server's level lacks.
		expect(texts(a)).toEqual(['Level 2 was finished on another device. 3 answers from this device weren’t kept.']);
	});
});

describe('a sync the server refuses', () => {
	afterEach(() => vi.restoreAllMocks());

	it('a 4xx of the server’s own other than 401, 426 and 429 says can’t sync, keeps the whole batch, and is not asked again for five minutes whatever asks', async () => {
		const { server, a } = await setup();
		await a.play(Q1, 'CC');
		let refuse: number | null = 400;
		a.tamper = (req, send) => (refuse ? { status: refuse, body: { error: refuse === 403 ? 'csrf' : 'invalid_request', message: 'ops' }, retryAfter: null } : send(req));
		const t0 = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
		await a.sync();
		expect(a.engine.status).toBe('refused');
		expect(await a.db.count('outbox')).toBe(2);
		const sent = a.requests.length;
		// An answer, the 30-second sync, a change on another device: nothing is sent.
		await a.play(Q1, 'C', 2);
		await a.sync();
		now.mockReturnValue(t0 + REFUSED_RETRY_MS - 1);
		await a.sync();
		expect(a.requests.length).toBe(sent);
		expect(a.engine.status).toBe('refused');
		expect(a.statuses).not.toContain('offline');
		// Studying went on meanwhile: the answer is shown and queued.
		expect((await a.quiz(Q1))!.correct_count).toBe(3);
		// Five minutes on, the same batch is asked once more, and refused again (a 403 this time).
		refuse = 403;
		now.mockReturnValue(t0 + REFUSED_RETRY_MS);
		await a.sync();
		expect(a.requests.length).toBe(sent + 1);
		expect((a.requests.at(-1)!.ops ?? []).length).toBe(3);
		expect(a.engine.status).toBe('refused');
		await a.sync();
		expect(a.requests.length).toBe(sent + 1);
		expect(await a.db.count('outbox')).toBe(3);
		// A reload starts a new engine, which asks at once; the server takes it now.
		refuse = null;
		a.engine.stop();
		a.start();
		await a.sync();
		expect(a.engine.status).toBe('idle');
		expect(await a.db.count('outbox')).toBe(0);
		expect(server.cascades.get(C1)!.sim.quizzes.get(Q1)!.grades.size).toBe(3);
	});

	it('a refusal that passes clears itself at the next request that is answered', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		a.tamper = () => ({ status: 415, body: { error: 'unsupported_media_type' }, retryAfter: null });
		const t0 = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
		await a.sync();
		expect(a.engine.status).toBe('refused');
		a.tamper = null;
		now.mockReturnValue(t0 + REFUSED_RETRY_MS);
		await a.sync();
		expect(a.engine.status).toBe('idle');
		expect(await a.db.count('outbox')).toBe(0);
		// And the next sync is made when asked, with no wait.
		await a.play(Q1, 'C', 1);
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
	});

	it('a 500 or a 502 is still no connection, asked again at the next sync', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		a.tamper = () => ({ status: 502, body: '<html>', retryAfter: null });
		await a.sync();
		expect(a.engine.status).toBe('offline');
		const sent = a.requests.length;
		await a.sync();
		expect(a.requests.length).toBe(sent + 1);
	});

	it('a 4xx that is not the server’s own answer (a proxy’s 408, a sign-in page’s 403 or 407) is no connection, asked again at the next sync', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		// What stands between the device and the server answers in its own words, never in the API's.
		const theirs: Reply[] = [
			{ status: 408, body: '<html><body><h1>408 Request Time-out</h1></body></html>', retryAfter: null },
			{ status: 403, body: '<html>Sign in to the hotel network</html>', retryAfter: null },
			{ status: 407, body: null, retryAfter: null },
			{ status: 400, body: { message: 'Bad Request' }, retryAfter: null },
			{ status: 413, body: ['too large'], retryAfter: null }
		];
		for (const reply of theirs) {
			a.tamper = () => reply;
			const sent = a.requests.length;
			await a.sync();
			expect(a.engine.status).toBe('offline');
			expect(a.requests.length).toBe(sent + 1);
		}
		expect(a.statuses).not.toContain('refused');
		expect(await a.db.count('outbox')).toBe(1);
		// The connection is back: the same batch is taken at the next sync, with no five-minute wait.
		a.tamper = null;
		await a.sync();
		expect(a.engine.status).toBe('idle');
		expect(await a.db.count('outbox')).toBe(0);
	});

	it('a later page of a pull answered by something else is no connection either, and applies nothing', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		a.tamper = (req, send) => {
			if (req.page_token) return { status: 408, body: '<html>', retryAfter: null };
			const r = send(req);
			return { ...r, body: { ...(r.body as SyncResponse), next_page_token: 'more' } };
		};
		await a.sync();
		expect(a.engine.status).toBe('offline');
		expect(await a.db.count('outbox')).toBe(1);
	});

	it('a later page of a pull refused the same way says can’t sync and applies nothing', async () => {
		const { a } = await setup();
		await a.play(Q1, 'C');
		a.tamper = (req, send) => {
			if (req.page_token) return { status: 400, body: { error: 'invalid_request', message: 'page_token' }, retryAfter: null };
			const r = send(req);
			return { ...r, body: { ...(r.body as SyncResponse), next_page_token: 'more' } };
		};
		await a.sync();
		expect(a.engine.status).toBe('refused');
		expect(await a.db.count('outbox')).toBe(1);
	});
});

describe('a pull that cannot be applied', () => {
	it('a tab closed between two cascades’ transactions keeps the second cascade’s acknowledged finish, and the next sync loses nothing', async () => {
		// The first sync's two cascades are transactions 1 and 2; the batch's are 3 and 4.
		const { server, a } = await two(
			failing((n) => n === 4, () => new Error('the tab is gone'))
		);
		await a.sync();
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		await a.play(Q1, 'C');
		await a.play(Q2, 'CCMMM');
		const l2 = await a.finish(Q2, '7');
		await a.play(l2.newId, 'CC');
		// The batch ends at the finish; the two answers on the level it made wait.
		a.tamper = (req, send) => send({ ...req, ops: req.ops!.slice(0, -2) });
		await expect(a.sync()).rejects.toThrow('the tab is gone');
		// Not left reading "Syncing…".
		expect(a.engine.status).toBe('offline');
		expect((await getMeta(a.db, 'sync')).cursor).toBe(cursor);
		// The first cascade's operation went with its rows; the second's are all still queued.
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['grade', 'grade', 'grade', 'grade', 'grade', 'finish', 'grade', 'grade']);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(1);
		// The next sync's batch again stops short of the level's answers.
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect((await a.outbox()).map((e) => e.op.type)).toEqual(['grade', 'grade']);
		expect((await a.rows(l2.newId)).filter((r) => r.grade === 'correct')).toHaveLength(2);
		expect((await a.db.get('quizzes', l2.newId))!.pending).toBeUndefined();
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect(server.cascades.get(C2)!.sim.quizzes.get(l2.newId)!.state.active).toBe(true);
		expect((await a.db.get('quizzes', l2.newId))!.correct_count).toBe(2);
	});

	it('a quota error in a cascade’s transaction makes room and pulls once more, with the outbox untouched', async () => {
		let made = 0;
		const full: string[] = [];
		// The batch's cascade is the third rebase transaction. It fails at its
		// first base quiz row, after it has taken the acknowledged operations out
		// of the outbox: the abort is what puts them back.
		const { a } = await two(
			failingWrite('rebase', 'quizzes', 'quota', (n) => n === 3),
			{ makeRoom: () => void made++, onNoRoom: () => full.push('no room') }
		);
		await a.sync();
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'C');
		await a.sync();
		expect(made).toBe(1);
		expect(full).toEqual([]);
		expect(a.engine.status).toBe('idle');
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.db.get('quizzes', l2.newId))!.correct_count).toBe(1);
		// The same batch went twice; the server answered the second from its records.
		const sent = a.requests.filter((r) => r.ops?.length);
		expect(sent.map((r) => r.ops!.length)).toEqual([7, 7]);
		expect(sent[1].cursor).toBe(sent[0].cursor);
	});

	it('a second quota error says not enough room, leaves the cursor and the outbox, and stops reading Syncing…', async () => {
		let made = 0;
		const full: string[] = [];
		let stuck = true;
		const { a } = await two(
			failingWrite('rebase', 'quizzes', 'quota', (n) => n > 2 && stuck),
			{ makeRoom: () => void made++, onNoRoom: () => full.push('no room') }
		);
		await a.sync();
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'C');
		await a.sync();
		expect(made).toBe(1);
		expect(full).toEqual(['no room']);
		expect(a.statuses.at(-1)).toBe('idle');
		expect((await getMeta(a.db, 'sync')).cursor).toBe(cursor);
		expect(await a.db.count('outbox')).toBe(7);
		expect(await a.db.count('staging_quizzes')).toBeGreaterThan(0); // the next pull's to discard
		// Studying goes on with what is local, and once there is room the sync loses nothing.
		await a.play(l2.newId, 'C', 1);
		stuck = false;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect(await a.db.count('staging_quizzes')).toBe(0);
		expect((await a.db.get('quizzes', l2.newId))!.correct_count).toBe(2);
	});
});

describe('a pull that cannot be applied, continued', () => {
	it('a quota error while a page of the pull is written makes room and pulls once more, with the outbox untouched', async () => {
		let made = 0;
		const full: string[] = [];
		// The first sync writes one page; the batch's pull is the second.
		const { a } = await two(
			failingWrite('page', 'staging_quizzes', 'quota', (n) => n === 2),
			{ makeRoom: () => void made++, onNoRoom: () => full.push('no room') }
		);
		await a.sync();
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		await a.play(Q1, 'CC');
		await a.sync();
		expect(made).toBe(1);
		expect(full).toEqual([]);
		expect(a.engine.status).toBe('idle');
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.db.get('quizzes', Q1))!.correct_count).toBe(2);
		const sent = a.requests.filter((r) => r.ops?.length);
		expect(sent.map((r) => r.ops!.length)).toEqual([2, 2]);
		expect(sent.map((r) => r.cursor)).toEqual([cursor, cursor]);
	});

	it('an error that is not IndexedDB’s, part way through a cascade, rolls that cascade back: its acknowledged operations stay queued', async () => {
		let broken = true;
		const { a } = await two(failingWrite('rebase', 'quizzes', 'bug', (n) => n > 2 && broken));
		await a.sync();
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		await a.play(Q1, 'CCMMM');
		const l2 = await a.finish(Q1, '7');
		await a.play(l2.newId, 'C');
		await expect(a.sync()).rejects.toThrow('a bug in the rebase');
		expect((await getMeta(a.db, 'sync')).cursor).toBe(cursor);
		// Nothing of the cascade's transaction was kept: not the outbox without
		// its seven operations, not a base without the level they made.
		expect(await a.db.count('outbox')).toBe(7);
		expect(await a.db.get('quizzes', l2.newId)).toBeUndefined();
		expect((await a.quiz(l2.newId))!.correct_count).toBe(1);
		broken = false;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.db.get('quizzes', l2.newId))!.correct_count).toBe(1);
	});

	it('an acknowledged operation of another cascade, lying between this cascade’s, stays queued until its own cascade’s transaction', async () => {
		// The batch's cascades are transactions 3 and 4: the tab goes before the second.
		const { a } = await two(failing((n) => n === 4, () => new Error('the tab is gone')));
		await a.sync();
		const q = (await a.quiz(Q1))!;
		const move = (position: number) =>
			a.apply({ type: 'move_cursor', quiz_id: Q1, attempt: q.attempt, attempt_seed: q.shuffle_seed, position });
		await a.play(Q1, 'C');
		await move(1);
		await a.play(Q2, 'C');
		await a.play(Q1, 'C', 1);
		// While the batch is out the cursor moves again: the queued move is
		// replaced by one with a new device_seq, so the first cascade's three
		// acknowledged entries span a range that holds three entries, one of
		// them the second cascade's.
		let moved = false;
		a.tamper = async (req, send) => {
			const r = send(req);
			if (!moved && req.ops?.length) {
				moved = true;
				await move(2);
			}
			return r;
		};
		await expect(a.sync()).rejects.toThrow('the tab is gone');
		const left = await a.outbox();
		expect(left.map((e) => [e.cascade_id, e.op.type])).toEqual([
			[C2, 'grade'],
			[C1, 'move_cursor']
		]);
		a.tamper = null;
		await a.sync();
		expect(texts(a)).toEqual([]);
		expect(await a.db.count('outbox')).toBe(0);
		expect((await a.db.get('quizzes', Q2))!.correct_count).toBe(1);
		expect((await a.db.get('quizzes', Q1))!.cursor).toBe(2);
	});
});

describe('the change stream', () => {
	class Stream {
		static made: Stream[] = [];
		readyState = 0;
		onopen: (() => void) | null = null;
		onerror: (() => void) | null = null;
		closed = false;
		constructor(public url: string) {
			Stream.made.push(this);
		}
		addEventListener() {}
		close() {
			this.closed = true;
			this.readyState = 2;
		}
		/** The server's answer was not a stream: the browser gives up. */
		refuse() {
			this.readyState = 2;
			this.onerror?.();
		}
		/** The connection dropped: the browser is opening it again itself. */
		drop() {
			this.readyState = 0;
			this.onerror?.();
		}
	}
	const engineSaying = (status: SyncStatus) => ({ status, schedule: () => undefined }) as unknown as SyncEngine;

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		Stream.made = [];
	});

	it('a stream the browser gave up is opened again after a wait that doubles; a dropped one is left to the browser', () => {
		vi.useFakeTimers();
		vi.stubGlobal('EventSource', Stream);
		const stop = listenForChanges(engineSaying('idle'), USER, 'device-1');
		expect(Stream.made).toHaveLength(1);
		Stream.made[0].drop();
		vi.advanceTimersByTime(STREAM_REOPEN_MS * 10);
		expect(Stream.made).toHaveLength(1);
		Stream.made[0].refuse(); // a 502 while the server is replaced
		vi.advanceTimersByTime(STREAM_REOPEN_MS - 1);
		expect(Stream.made).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(Stream.made).toHaveLength(2);
		expect(Stream.made[1].url).toBe(Stream.made[0].url);
		Stream.made[1].refuse();
		vi.advanceTimersByTime(STREAM_REOPEN_MS * 2 - 1);
		expect(Stream.made).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(Stream.made).toHaveLength(3);
		// Opened: the next wait is the first one again.
		Stream.made[2].readyState = 1;
		Stream.made[2].onopen?.();
		Stream.made[2].refuse();
		vi.advanceTimersByTime(STREAM_REOPEN_MS);
		expect(Stream.made).toHaveLength(4);
		// Stopped while waiting: nothing more is opened.
		Stream.made[3].refuse();
		stop();
		vi.advanceTimersByTime(STREAM_REOPEN_MS * 100);
		expect(Stream.made).toHaveLength(4);
	});

	it('a stream refused while the account is signed out stays closed', () => {
		vi.useFakeTimers();
		vi.stubGlobal('EventSource', Stream);
		listenForChanges(engineSaying('needs_login'), USER, 'device-1');
		Stream.made[0].refuse();
		vi.advanceTimersByTime(STREAM_REOPEN_MS * 100);
		expect(Stream.made).toHaveLength(1);
	});
});

describe('authentication while offline', () => {
	it('a 401 keeps the data and the outbox and says log in to sync; studying continues', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CC');
		a.tamper = () => ({ status: 401, body: { error: 'unauthorized' }, retryAfter: null });
		await a.sync();
		expect(a.engine.status).toBe('needs_login');
		expect(await a.db.count('outbox')).toBe(2);
		await a.play(Q1, 'C', 2);
		expect(await a.db.count('outbox')).toBe(3);
		a.tamper = null;
		await a.sync();
		expect(await a.db.count('outbox')).toBe(0);
	});

	// A same-tab change of account while a sync is under way. The engine goes
	// over the real client (`transportFor`) to a stand-in `fetch` that checks
	// the account binding as the server does: a header that is not the session
	// cookie's user is a 401 with nothing applied.
	const OTHER = '22222222-2222-4222-8222-222222222222';
	const switching = async (onSwitch: (engine: SyncEngine) => void) => {
		const { server, a } = await setup();
		await a.play(Q1, 'CC');
		let cookie = USER;
		const sent: { user: string | null; ops: number }[] = [];
		const applied: number[] = [];
		vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string>; body: string }) => {
			const user = init.headers[USER_HEADER] ?? null;
			const req = JSON.parse(init.body) as SyncRequest;
			sent.push({ user, ops: req.ops?.length ?? 0 });
			if (user !== cookie) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
			applied.push(req.ops?.length ?? 0);
			const r = server.sync(req);
			return new Response(JSON.stringify(r.body), { status: r.status });
		});
		bindUser(USER);
		const statuses: SyncStatus[] = [];
		let switched = false;
		const engine: SyncEngine = new SyncEngine(
			a.db,
			{ onStatus: (s) => statuses.push(s) },
			{
				transport: transportFor(USER),
				wait: async () => undefined,
				// The engine asks the time between reading its batch and sending it:
				// the other account logs in at that moment.
				now: () => {
					if (!switched) {
						switched = true;
						cookie = OTHER;
						bindUser(OTHER);
						onSwitch(engine);
					}
					return new Date();
				}
			}
		);
		await engine.sync();
		return { a, engine, sent, applied, statuses };
	};

	afterEach(() => {
		vi.unstubAllGlobals();
		bindUser(null);
	});

	it('a batch read before another account logged in here is sent under its own account, refused 401, and stays in the outbox', async () => {
		const { a, engine, sent, applied, statuses } = await switching(() => undefined);
		// The request named the account the engine was started for, not the tab's new one.
		expect(sent).toEqual([{ user: USER, ops: 2 }]);
		expect(applied).toEqual([]);
		expect(engine.status).toBe('needs_login');
		expect(statuses).toEqual(['syncing', 'needs_login']);
		expect(await a.db.count('outbox')).toBe(2);
		expect((await a.quiz(Q1))!.correct_count).toBe(2);
	});

	it('an engine stopped by the change of account sends nothing and tells the tab nothing more', async () => {
		const { a, engine, sent, statuses } = await switching((e) => e.stop());
		expect(sent).toEqual([]);
		expect(statuses).toEqual(['syncing']);
		expect(await a.db.count('outbox')).toBe(2);
		// Stopped for good: a later trigger does not send either.
		await engine.sync();
		expect(sent).toEqual([]);
	});

	it('an answer that arrives after the engine was stopped is not used, and a 401 among them is not reported', async () => {
		const { a } = await setup();
		await a.play(Q1, 'CC');
		const cursor = (await getMeta(a.db, 'sync')).cursor;
		const said = a.statuses.length;
		a.tamper = (req, send) => {
			const r = send(req);
			a.engine.stop();
			return r;
		};
		await a.sync();
		expect(a.statuses.slice(said)).toEqual(['syncing']);
		expect(texts(a)).toEqual([]);
		// Applied on the server, still queued here: acknowledged from its records at the account's next sync.
		expect(await a.db.count('outbox')).toBe(2);
		expect((await getMeta(a.db, 'sync')).cursor).toBe(cursor);
	});
});

/** Web Locks as far as the election uses them: one holder a name, the rest queued in order. */
class FakeLocks {
	/** Each name's holder, by how its request is refused when the lock is taken from it. */
	private held = new Map<string, (e: unknown) => void>();
	private queue: { name: string; grant: () => void; signal?: AbortSignal }[] = [];

	request(name: string, options: { signal?: AbortSignal; steal?: boolean }, callback: () => Promise<void> | void): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const grant = () => {
				this.held.set(name, reject);
				void Promise.resolve(callback()).then(() => {
					if (this.held.get(name) !== reject) return;
					this.held.delete(name);
					resolve();
					this.next(name);
				});
			};
			options.signal?.addEventListener('abort', () => {
				const i = this.queue.findIndex((q) => q.grant === grant);
				if (i < 0) return;
				this.queue.splice(i, 1);
				reject(new DOMException('The request was aborted.', 'AbortError'));
			});
			if (options.steal) {
				this.held.get(name)?.(new DOMException('The lock was taken.', 'AbortError'));
				grant();
			} else if (this.held.has(name)) this.queue.push({ name, grant, signal: options.signal });
			else grant();
		});
	}

	private next(name: string) {
		const i = this.queue.findIndex((q) => q.name === name);
		if (i >= 0) this.queue.splice(i, 1)[0].grant();
	}
}

describe('the leader election', () => {
	const tick = () => new Promise<void>((r) => setTimeout(r, 0));
	const withLocks = async (run: () => Promise<void>) => {
		const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
		Object.defineProperty(globalThis, 'navigator', { value: { locks: new FakeLocks() }, configurable: true });
		try {
			await run();
		} finally {
			if (before) Object.defineProperty(globalThis, 'navigator', before);
		}
	};

	it('a tab that stops waiting for the lock never leads, and the next tab in line does', async () => {
		await withLocks(async () => {
			const leading: string[] = [];
			const tab = (name: string) =>
				electLeader(USER, () => {
					leading.push(name);
					return () => leading.splice(leading.indexOf(name), 1);
				});
			const first = tab('first');
			const second = tab('second');
			const third = tab('third');
			await tick();
			expect(leading).toEqual(['first']);
			// The second tab logs out while it waits; then the leader goes.
			second();
			first();
			await tick();
			expect(leading).toEqual(['third']);
			third();
			await tick();
			expect(leading).toEqual([]);
		});
	});

	/** A tab with a document of its own, which the test freezes, resumes and hides. */
	const tabs = () => {
		const leading: string[] = [];
		const stops: (() => void)[] = [];
		const open = (name: string) => {
			const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
			// electLeader reads its document once, as it starts.
			vi.stubGlobal('document', doc);
			const stop = electLeader(USER, () => {
				leading.push(name);
				return () => leading.splice(leading.indexOf(name), 1);
			});
			stops.push(stop);
			return { doc, stop, fire: (type: string) => doc.dispatchEvent(new Event(type)) };
		};
		const close = () => {
			for (const stop of stops) stop();
			vi.unstubAllGlobals();
			vi.useRealTimers();
		};
		return { leading, open, close };
	};
	const realTimeout = globalThis.setTimeout;
	/** `n` of the waiting tab's checks, each with the time a channel's message takes. */
	const checks = async (n: number) => {
		for (let i = 0; i < n; i++) {
			vi.advanceTimersByTime(LEADER_CHECK_MS);
			await new Promise<void>((r) => realTimeout(r, 20));
		}
	};

	it('a tab being frozen gives the lead up, or its place in the queue, and waits its turn once it runs again', async () => {
		await withLocks(async () => {
			const t = tabs();
			try {
				const first = t.open('first');
				const second = t.open('second');
				const third = t.open('third');
				await tick();
				expect(t.leading).toEqual(['first']);
				// The waiting tab too: the lock granted to it now would be as lost.
				second.fire('freeze');
				first.fire('freeze');
				await tick();
				expect(t.leading).toEqual(['third']);
				first.fire('resume');
				await tick();
				expect(t.leading).toEqual(['third']);
				third.stop();
				await tick();
				expect(t.leading).toEqual(['first']);
				// Stopped, a tab asks for nothing when it is resumed.
				first.stop();
				first.fire('resume');
				await tick();
				expect(t.leading).toEqual([]);
			} finally {
				t.close();
			}
		});
	});

	it('the tab in view takes the lead from a tab that no longer answers, never from one that does, and never while hidden', async () => {
		await withLocks(async () => {
			vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
			const t = tabs();
			try {
				// A tab suspended with no word of it: it holds the lock, and answers nothing.
				let told = false;
				navigator.locks.request(`acrodont-sync-${USER}`, { signal: new AbortController().signal }, () => new Promise<void>(() => undefined)).catch(() => (told = true));
				const waiting = t.open('waiting');
				waiting.doc.visibilityState = 'hidden';
				await checks(5);
				expect(t.leading).toEqual([]);
				waiting.doc.visibilityState = 'visible';
				await checks(2);
				expect(t.leading).toEqual([]);
				await checks(1);
				expect(t.leading).toEqual(['waiting']);
				expect(told).toBe(true);
				// It answers, so the next tab leaves the lead with it.
				t.open('next');
				await checks(6);
				expect(t.leading).toEqual(['waiting']);
			} finally {
				t.close();
			}
		});
	});

	it('a leader that is handed its messages but runs no timer, as a frozen tab, does not count as there', async () => {
		await withLocks(async () => {
			vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
			const t = tabs();
			try {
				t.open('first');
				t.open('second');
				await checks(4);
				expect(t.leading).toEqual(['first']);
				vi.stubGlobal('setTimeout', () => 0);
				await checks(4);
				expect(t.leading).toEqual(['second']);
			} finally {
				t.close();
			}
		});
	});

	it('a tab whose lock was taken stops leading and waits its turn', async () => {
		await withLocks(async () => {
			const t = tabs();
			try {
				t.open('first');
				await tick();
				expect(t.leading).toEqual(['first']);
				let release = () => {};
				void navigator.locks.request(`acrodont-sync-${USER}`, { steal: true }, () => new Promise<void>((r) => (release = r)));
				await tick();
				expect(t.leading).toEqual([]);
				release();
				await tick();
				expect(t.leading).toEqual(['first']);
			} finally {
				t.close();
			}
		});
	});
});
