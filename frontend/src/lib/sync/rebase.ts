// Applying a pull on the device, once its last page has arrived (PLAN.md
// § The sync cycle → Applying a pull on the device, steps 1–5 and the fast
// path, and § The sync cycle → Pull, 3, for a full pull's deletions).
// Steps 2 to 4 run in one IndexedDB transaction per cascade that includes the
// outbox, so the player never observes an empty overlay and an `applyLocally`
// from another tab waits for the rebase and lands on the rebuilt overlay.
import { questionsHash, shuffle } from '$lib/cascade/order';
import { Rejected } from '$lib/cascade/rules';
import { applyOp } from '$lib/local/apply';
import { BASE, OVERLAY, STAGING, type StoreName, type UserDb } from '$lib/local/db';
import { readMeta, writeMeta } from '$lib/local/meta';
import { deleteCascadeKeyed, deleteListed, deleteQuizKeyed, prefixRange } from '$lib/local/ranges';
import { CREATING, type OutboxEntry, type QuestionRow, type QuizRow } from '$lib/local/rows';
import type { RwTx } from '$lib/local/view';
import { noticesFor, type Notice, type Settled } from './notices';
import type { SyncResult } from './protocol';
import { mergeQuiz, type PullState } from './pull';

export interface Acked {
	entry: OutboxEntry;
	result: SyncResult;
}

export interface RebaseOutcome {
	notices: Notice[];
	/** Cascades whose rows changed: the player refreshes if it shows one (step 5). */
	changed: Set<string>;
	/** Active quizzes whose index list must be fetched before they can be played. */
	needsIndexList: Set<string>;
}

export const newOutcome = (): RebaseOutcome => ({ notices: [], changed: new Set(), needsIndexList: new Set() });

const REBASE_STORES: StoreName[] = [...BASE, ...STAGING, ...OVERLAY, 'outbox', 'meta', 'questions', 'cards'];

/**
 * Operations whose overlay rows are only their own quiz row, question row and
 * cascade row, so the fast path can clear by key (`clearTouched`); any other
 * acknowledged type falls back to reading the cascade's whole overlay.
 */
const KEYED = new Set(['grade', 'move_cursor']);

// ---------------------------------------------------------------------------
// Deletions
// ---------------------------------------------------------------------------

async function deleteQuizRows(tx: RwTx, quizId: string) {
	await tx.objectStore('quiz_questions').delete(prefixRange(quizId));
	await tx.objectStore('quiz_attempts').delete(prefixRange(quizId));
}

/**
 * Removes a cascade from this device: its base rows, its `questions` and
 * `cards` entries, and its `meta` entries (last-open time, sizes,
 * budget-dropped mark), as a tombstone does.
 */
export async function deleteCascadeHere(tx: RwTx, cascadeId: string) {
	await tx.objectStore('cascades').delete(cascadeId);
	await deleteQuizKeyed(tx.objectStore('quiz_questions'), cascadeId);
	await deleteQuizKeyed(tx.objectStore('quiz_attempts'), cascadeId);
	await deleteListed(tx.objectStore('quizzes'), cascadeId);
	await deleteCascadeKeyed(tx.objectStore('questions'), cascadeId);
	await deleteCascadeKeyed(tx.objectStore('cards'), cascadeId);
	const opens = await readMeta(tx, 'opens');
	if (cascadeId in opens) {
		delete opens[cascadeId];
		await writeMeta(tx, 'opens', opens);
	}
	const sizes = await readMeta(tx, 'sizes');
	if (cascadeId in sizes) {
		delete sizes[cascadeId];
		await writeMeta(tx, 'sizes', sizes);
	}
	const dropped = await readMeta(tx, 'budget_dropped');
	if (dropped.includes(cascadeId)) {
		await writeMeta(
			tx,
			'budget_dropped',
			dropped.filter((id) => id !== cascadeId)
		);
	}
}

/**
 * The fast path's clearing, asked of the outbox's `touches` index key by key:
 * the cascade row goes when nothing of the cascade is pending; a quiz row, its
 * attempts and a question row the acknowledged operations touched go unless a
 * pending operation touches them too, or creates or resets the quiz whole.
 */
async function clearTouched(tx: RwTx, C: string, acked: Acked[], pendingHere: boolean) {
	const touches = tx.objectStore('outbox').index('touches');
	// Whether any pending operation holds the key: the first match, not a count,
	// which IndexedDB can only answer by walking the whole range.
	const held = async (key: string) => (await touches.getKey(key)) !== undefined;
	if (!pendingHere) await tx.objectStore('overlay_cascades').delete(C);
	const whole = new Map<string, boolean>();
	for (const quiz of new Set(acked.map((a) => a.entry.op.quiz_id as string).filter(Boolean))) {
		const w = await held(`w:${quiz}`);
		whole.set(quiz, w);
		if (!(await held(`q:${quiz}`))) await tx.objectStore('overlay_quizzes').delete(quiz);
		if (!w) {
			await tx.objectStore('overlay_quiz_attempts').delete(prefixRange(quiz));
		}
	}
	// The question rows, asked and cleared together (IndexedDB pipelines them).
	const oq = tx.objectStore('overlay_quiz_questions');
	const grades = acked.map((a) => a.entry.op).filter((op) => op.type === 'grade' && !whole.get(op.quiz_id as string));
	const stillHeld = await Promise.all(grades.map((op) => held(`qq:${op.quiz_id}:${op.question_idx}`)));
	await Promise.all(grades.map((op, i) => (stillHeld[i] ? undefined : oq.delete([op.quiz_id as string, op.question_idx as number]))));
}

async function clearOverlay(tx: RwTx, cascadeId: string, keep?: (store: string, row: unknown) => boolean) {
	const oc = tx.objectStore('overlay_cascades');
	const row = await oc.get(cascadeId);
	if (row && !keep?.('cascades', row)) await oc.delete(cascadeId);
	if (!keep) {
		// Everything goes: each quiz's question and attempt rows as one key range
		// (a quiz is one cascade's), not a request per row — a level a finish
		// created is 150,000 of them.
		await deleteQuizKeyed(tx.objectStore('overlay_quiz_questions'), cascadeId);
		await deleteQuizKeyed(tx.objectStore('overlay_quiz_attempts'), cascadeId);
		await deleteListed(tx.objectStore('overlay_quizzes'), cascadeId);
		return;
	}
	for (const store of ['overlay_quizzes', 'overlay_quiz_questions', 'overlay_quiz_attempts'] as const) {
		const s = tx.objectStore(store);
		let cursor = await s.index('cascade_id').openCursor(cascadeId);
		while (cursor) {
			if (!keep?.(store, cursor.value)) await cursor.delete();
			cursor = await cursor.continue();
		}
	}
}

// ---------------------------------------------------------------------------
// Question rows
// ---------------------------------------------------------------------------

/** Positions for every row from the seed; grades untouched (a materialisation). */
export function withPositions(rows: QuestionRow[], seed: string): QuestionRow[] {
	const idx = rows.map((r) => r.question_idx).sort((a, b) => a - b);
	const pos = new Map<number, number>();
	shuffle(idx, BigInt(seed)).forEach((i, p) => pos.set(i, p));
	return rows.map((r) => ({ ...r, position: pos.get(r.question_idx)! }));
}

// ---------------------------------------------------------------------------
// The rebase
// ---------------------------------------------------------------------------

interface CascadeWork {
	acked: Acked[];
	/** Quizzes an applied operation of this batch created (id → its op). */
	created: Map<string, Acked>;
	/** Quizzes an applied operation reset or restored. */
	reset: Set<string>;
}

function workFor(acked: Acked[]): CascadeWork {
	const w: CascadeWork = { acked, created: new Map(), reset: new Set() };
	for (const a of acked) {
		if (a.result.status !== 'applied') continue;
		const op = a.entry.op;
		const out = a.result.outcome;
		if (op.type === 'finish') {
			if (out === 'descended' || out === 'completed' || out === 'reshuffled') w.reset.add(op.quiz_id as string);
			if ((out === 'descended' || out === 'cleared' || out === 'replaced') && a.result.new_quiz_question_count !== undefined) {
				w.created.set(op.new_quiz_id as string, a);
			}
		} else if (op.type === 'finish_segment' && out === 'drilled') {
			w.created.set(op.new_quiz_id as string, a);
		} else if (op.type === 'restore_quiz') {
			w.reset.add(op.quiz_id as string);
		}
	}
	return w;
}

export interface RebaseCtx {
	device_id: string;
	max_quiz_questions: number;
	now: () => Date;
}

/**
 * Steps 1–5 for everything the pull and the acknowledged operations touched.
 * The cursor advances only once every cascade's transaction has committed, so
 * an interrupted rebase leaves it unadvanced and the next pull converges.
 */
export async function rebase(
	db: UserDb,
	st: PullState,
	acked: Acked[],
	ctx: RebaseCtx,
	// The caller's own, when it wants what the cascades already committed
	// produced (their notices) from a rebase that then failed.
	out: RebaseOutcome = newOutcome()
): Promise<RebaseOutcome> {

	// Step 1 is done cascade by cascade, inside each one's transaction: an
	// acknowledged operation leaves the outbox together with the rows its
	// acknowledgement promotes. Dropped on their own first, a tab closed before
	// a cascade's transaction would forget that a finish of this batch made a
	// level, and the operations queued on that level would be refused in the
	// next replay and lost.
	const byCascade = new Map<string, Acked[]>();
	const loose: Acked[] = [];
	for (const a of acked) {
		if (!a.entry.cascade_id) {
			loose.push(a);
			continue;
		}
		const list = byCascade.get(a.entry.cascade_id) ?? [];
		list.push(a);
		byCascade.set(a.entry.cascade_id, list);
	}
	const cascades = new Set<string>([...st.touched, ...byCascade.keys()]);
	if (st.full) for (const id of await db.getAllKeys('cascades')) cascades.add(id);

	for (const id of [...cascades].sort()) {
		await rebaseCascade(db, st, id, workFor(byCascade.get(id) ?? []), ctx, out);
	}

	const tx = db.transaction(['meta', 'outbox'], 'readwrite');
	// An acknowledged operation that names no cascade goes with the cursor.
	await dropAcked(tx as unknown as RwTx, loose);
	await writeMeta(tx as unknown as RwTx, 'sync', {
		cursor: st.seq,
		last_sync_at: ctx.now().toISOString(),
		upgrade_required: false
	});
	await tx.done;
	return out;
}

/**
 * Step 1: the acknowledged operations, applied or rejected, leave the outbox.
 * Returns the `device_seq`s of those that were still in it.
 */
async function dropAcked(tx: RwTx, acked: Acked[]): Promise<Set<number>> {
	if (!acked.length) return new Set();
	const outbox = tx.objectStore('outbox');
	// A batch is the outbox's first entries, and device_seq only grows, so
	// when the range from its first to its last holds exactly the acknowledged
	// entries it goes in one request rather than one per entry. Exactly, by
	// key and not by count: these are one cascade's, and another cascade's
	// acknowledged entry can lie between them while one of these has since
	// been replaced (a newer move_cursor takes a new device_seq). The counts
	// then agree, and the range would take the other cascade's entry before
	// the transaction that applies its rows.
	const seqs = new Set(acked.map((a) => a.entry.device_seq));
	const range = IDBKeyRange.bound(Math.min(...seqs), Math.max(...seqs));
	const held = (await outbox.getAllKeys(range)) as number[];
	if (held.length === seqs.size && held.every((k) => seqs.has(k))) await outbox.delete(range);
	else await Promise.all([...seqs].map((k) => outbox.delete(k)));
	return new Set(held.filter((k) => seqs.has(k)));
}

/**
 * The grades the server holds for a quiz an applied operation of this batch
 * created or reset: those of the batch's own applied `grade` operations on
 * the pulled attempt, in order, under whatever the pull itself carried for
 * the quiz. Another device may have graded the attempt as well (a batch
 * answered from the server's records, after a lost response, can be behind
 * it): those grades are here only because the pull carries them, from the old
 * cursor, and they are written last so that they stand.
 */
async function serverGrades(tx: RwTx, pq: QuizRow, work: CascadeWork, S: number) {
	const grades = new Map<number, Pick<QuestionRow, 'grade' | 'graded_at'>>();
	for (const a of work.acked) {
		const op = a.entry.op;
		if (a.result.status !== 'applied' || op.type !== 'grade' || op.quiz_id !== pq.id) continue;
		if (op.attempt !== pq.attempt || BigInt(op.attempt_seed as string) !== BigInt(pq.shuffle_seed)) continue;
		grades.set(op.question_idx as number, { grade: op.grade as QuestionRow['grade'], graded_at: op.at });
	}
	const pulled = await tx.objectStore('staging_quiz_questions').index('quiz_id').getAll(pq.id);
	// A quiz new to the base had its pulled rows written there as they came.
	if (work.created.has(pq.id)) {
		for (const r of await tx.objectStore('quiz_questions').index('quiz_id').getAll(pq.id)) if (r.seq === S) pulled.push(r);
	}
	for (const r of pulled) if (r.grade !== null) grades.set(r.question_idx, { grade: r.grade, graded_at: r.graded_at });
	return grades;
}

async function rebaseCascade(db: UserDb, st: PullState, C: string, work: CascadeWork, ctx: RebaseCtx, out: RebaseOutcome) {
	const tx = db.transaction(REBASE_STORES, 'readwrite') as unknown as RwTx;
	tx.done.catch(() => undefined);
	try {
		await rebaseCascadeIn(tx, st, C, work, ctx, out);
	} catch (e) {
		// A transaction aborted for want of room says so itself; the request in
		// flight at that moment reports only the abort. Nothing of it was kept:
		// this cascade's acknowledged operations are still in the outbox.
		const cause = tx.error ?? e;
		// An error that is not IndexedDB's leaves the transaction open, and it
		// would commit what it had done so far: the acknowledged operations gone
		// from the outbox with their rows half applied and the replay cut short.
		// Aborted, as `applyLocally` aborts, the cascade is as it was.
		try {
			tx.abort();
		} catch {
			// Already aborted.
		}
		throw cause;
	}
}

async function rebaseCascadeIn(tx: RwTx, st: PullState, C: string, work: CascadeWork, ctx: RebaseCtx, out: RebaseOutcome) {
	const S = st.seq;
	const queued = await dropAcked(tx, work.acked);
	// What is still pending here is counted, and read in full only by the paths
	// that need every entry: on the fast path the work stays proportional to
	// the acknowledged batch, whatever an offline session left queued behind it.
	const pendingHere = (await tx.objectStore('outbox').index('cascade_id').getKey(C)) !== undefined;
	let remainingRows: OutboxEntry[] | null = null;
	const remaining = async () => (remainingRows ??= await tx.objectStore('outbox').index('cascade_id').getAll(C));
	const fast =
		!st.full &&
		!st.foreign.has(C) &&
		work.acked.every((a) => a.result.status === 'applied' && !CREATING.has(a.entry.op.type));
	let gone = false;
	// Whether step 4 ran, and the quiz it held operations back for, if any.
	let replayed = false;
	let awaited: string | null = null;
	// A rejection of an operation that had already left the outbox while the
	// request was out is not settled a second time: a replay on this device
	// refused it meanwhile (`replayHeld`, made by the tab the player is in, or
	// another tab's rebase of the same answer where every tab syncs), and its
	// notice has been given.
	const settled: Settled[] = work.acked
		.filter((a) => a.result.status !== 'rejected' || queued.has(a.entry.device_seq))
		.map((a) => ({
			entry: a.entry,
			status: a.result.status,
			reason: a.result.reason
		}));

	// Tombstones for this cascade.
	for (const t of st.tombstones.filter((t) => t.cascade_id === C)) {
		if (t.entity === 'cascade') {
			await deleteCascadeHere(tx, C);
			gone = true;
		} else {
			await tx.objectStore('quizzes').delete(t.entity_id);
			await deleteQuizRows(tx, t.entity_id);
		}
	}

	// A full pull removes what it did not carry and an earlier response wrote
	// (§ The sync cycle → Pull, 3): never a cascade with pending operations, and
	// never one a creation in flight wrote with a later sequence.
	const baseCascade = await tx.objectStore('cascades').get(C);
	if (st.full && !st.touched.has(C) && !pendingHere && baseCascade && baseCascade.seq <= S) {
		await deleteCascadeHere(tx, C);
		gone = true;
	}

	// Step 2: the server's rows into the base.
	const promote = new Set<string>();
	if (!gone) {
		const staged = await tx.objectStore('staging_cascades').get(C);
		if (staged) await tx.objectStore('cascades').put(staged);
		for (const pq of await tx.objectStore('staging_quizzes').index('cascade_id').getAll(C)) {
			await settleQuiz(tx, st, C, pq, work, promote, out);
			out.changed.add(C);
		}
		for (const a of await tx.objectStore('staging_quiz_attempts').index('cascade_id').getAll(C)) {
			await tx.objectStore('quiz_attempts').put(a);
		}
		if (st.full && st.touched.has(C) && !pendingHere) {
			for (const q of await tx.objectStore('quizzes').index('cascade_id').getAll(C)) {
				if (q.seq < S) {
					await tx.objectStore('quizzes').delete(q.id);
					await deleteQuizRows(tx, q.id);
				} else if (q.status === 'active' && st.qrf.has(C)) {
					const qs = tx.objectStore('quiz_questions');
					let removed = false;
					for (const r of await qs.index('quiz_id').getAll(q.id)) {
						if (r.grade !== null && r.seq < S) {
							await qs.delete([r.quiz_id, r.question_idx]);
							removed = true;
						}
					}
					// Its rows are no longer whole: pending, so the download manager
					// fetches them back (and settleQuiz's witness stays honest).
					if (removed) await tx.objectStore('quizzes').put({ ...q, pending: true });
				}
			}
			const qa = tx.objectStore('quiz_attempts');
			for (const a of await qa.index('cascade_id').getAll(C)) {
				if (a.seq < S) await qa.delete([a.quiz_id, a.attempt]);
			}
		}
		if (staged || st.touched.has(C)) out.changed.add(C);
	}
	if (!(await tx.objectStore('cascades').getKey(C))) gone = true;

	// Mismatches: an applied finish whose outcome differs from what this device computed.
	for (const s of settled) {
		const local = s.entry.local;
		const res = work.acked.find((a) => a.entry === s.entry)?.result;
		if (s.status !== 'applied' || !local || !res || !CREATING.has(s.entry.op.type)) continue;
		if (s.entry.op.type === 'restore_quiz') continue;
		if (res.outcome !== local.outcome) s.mismatch = true;
		else if (
			work.created.has(s.entry.op.new_quiz_id as string) &&
			res.new_quiz_question_count === local.new_quiz_question_count &&
			res.new_quiz_questions_hash !== local.new_quiz_questions_hash
		) {
			// The same count but a different set: refused promotion, with the notice.
			// When only the count differs, nothing is said (§ Conflicts).
			s.mismatch = true;
		}
	}

	if (fast && work.acked.every((a) => KEYED.has(a.entry.op.type))) {
		// The fast path, by key: of the rows the acknowledged operations touched,
		// delete those no pending operation still holds.
		await clearTouched(tx, C, work.acked, pendingHere);
	} else if (fast) {
		// The fast path: delete the overlay rows no remaining operation touches.
		const quizzes = new Set<string>();
		const questions = new Set<string>();
		const whole = new Set<string>();
		for (const e of await remaining()) {
			const op = e.op;
			if (op.quiz_id) quizzes.add(op.quiz_id as string);
			if (op.new_quiz_id) {
				quizzes.add(op.new_quiz_id as string);
				whole.add(op.new_quiz_id as string);
			}
			if (op.type === 'grade') questions.add(`${op.quiz_id}:${op.question_idx}`);
			if (CREATING.has(op.type)) whole.add(op.quiz_id as string);
		}
		await clearOverlay(tx, C, (store, row) => {
			const r = row as { id?: string; quiz_id?: string; question_idx?: number };
			if (store === 'cascades') return pendingHere;
			if (store === 'overlay_quizzes') return quizzes.has(r.id!);
			if (store === 'overlay_quiz_attempts') return whole.has(r.quiz_id!);
			return whole.has(r.quiz_id!) || questions.has(`${r.quiz_id}:${r.question_idx}`);
		});
	} else {
		// Step 3: promote the rows this device built for a quiz an applied
		// operation created or reset, then delete the rest of the overlay.
		// The overlay's rows also show what the operations still waiting did to
		// the quiz (their grades; a later finish's new order), and the base is
		// the server's: a promoted row takes the device's question and the
		// server's grade and place. The replay below then puts each waiting
		// grade back and counts it. Promoted with a waiting grade already on it,
		// the row would add nothing to the quiz's count in the replay, and the
		// level's own finish, queued behind, would be refused `ungraded` and
		// dropped with everything studied after it.
		const oq = tx.objectStore('overlay_quiz_questions');
		const qs = tx.objectStore('quiz_questions');
		for (const quizId of promote) {
			const pq = (await tx.objectStore('quizzes').get(quizId))!;
			const ovq = await tx.objectStore('overlay_quizzes').get(quizId);
			const grades = await serverGrades(tx, pq, work, S);
			let rows = await oq.index('quiz_id').getAll(quizId);
			if (!ovq || ovq.attempt !== pq.attempt || ovq.shuffle_seed !== pq.shuffle_seed) rows = withPositions(rows, pq.shuffle_seed);
			await Promise.all(
				rows.map((r) => {
					const g = grades.get(r.question_idx);
					return qs.put({ ...r, grade: g?.grade ?? null, graded_at: g?.graded_at ?? null, seq: S });
				})
			);
		}
		await clearOverlay(tx, C);
		// Step 4: replay the outbox, in device_seq order, with the same rules.
		awaited = await replay(tx, await remaining(), ctx, settled);
		replayed = true;
	}

	// Staging rows of this cascade are done with: question and attempt rows as
	// one key range per quiz (a quiz is one cascade's), not a request per row —
	// a pulled level can stage 300,000 of them.
	await deleteQuizKeyed(tx.objectStore('staging_quiz_questions'), C);
	await deleteQuizKeyed(tx.objectStore('staging_quiz_attempts'), C);
	await deleteListed(tx.objectStore('staging_quizzes'), C);
	await tx.objectStore('staging_cascades').delete(C);

	// On the fast path nothing was replayed: what an earlier replay held back is
	// still held while any operation of the cascade waits.
	await setHeld(tx, C, gone ? null : replayed ? awaited : pendingHere ? undefined : null);
	const say = await noticeContext(tx, C, gone, settled);
	await tx.done;
	out.notices.push(...noticesFor(C, settled, say));
}

/** What the notices ask of the base once a cascade's rows are settled. */
async function noticeContext(tx: RwTx, C: string, gone: boolean, settled: Settled[]) {
	const serverQuizzes = new Map<string, QuizRow>();
	for (const q of await tx.objectStore('quizzes').index('cascade_id').getAll(C)) serverQuizzes.set(q.id, q);
	// A level deleted rather than finished: in the Trash with no attempt row for
	// its attempt. Asked only of the quizzes a `not_active` named, since one
	// segmented attempt can leave tens of thousands of cleared quizzes.
	const deleted = new Set<string>();
	for (const s of settled) {
		const id = s.entry.op.quiz_id as string | undefined;
		const q = id === undefined || s.reason !== 'not_active' ? undefined : serverQuizzes.get(id);
		if (q && q.status === 'cleared' && !deleted.has(q.id) && !(await tx.objectStore('quiz_attempts').getKey([q.id, q.attempt]))) {
			deleted.add(q.id);
		}
	}
	return {
		cascadeGone: gone,
		quizExists: (id: string) => serverQuizzes.has(id),
		deleted: (id: string) => deleted.has(id),
		passedRun: (e: OutboxEntry) => {
			const q = serverQuizzes.get(e.op.quiz_id as string);
			return !!q && q.attempt === (e.op.attempt as number) && q.cursor >= (e.op.segment_end as number);
		}
	};
}

// ---------------------------------------------------------------------------
// The replay, and the operations it holds back
// ---------------------------------------------------------------------------

/**
 * Whether a quiz is on the server, active, and its question rows are not all
 * on this device: a level the server built from another set than the one this
 * device computed (it was not promoted), until its index list is fetched. An
 * operation on it cannot be judged here: which of its answers are to questions
 * the server's level holds is not known. The row at the last position is the
 * whole set's witness, as in `settleQuiz`.
 */
async function awaitsList(tx: RwTx, quizId: string): Promise<boolean> {
	const q = await tx.objectStore('quizzes').get(quizId);
	if (!q || q.status !== 'active' || q.question_count === 0) return false;
	return (await tx.objectStore('quiz_questions').index('quiz_position').getKey([quizId, q.question_count - 1])) === undefined;
}

/**
 * The operations that read a quiz's question rows, and so cannot be judged
 * while they are missing. A cursor move or a change of a level's options
 * reads only the quiz row: one made from the ladder for a level this device
 * has not downloaded is applied as before.
 */
const READS_ROWS = new Set(['grade', 'finish', 'finish_segment']);

/**
 * Step 4: one cascade's pending operations applied to the overlay again, in
 * `device_seq` order, with the same rules. One the rules refuse leaves the
 * outbox and is `settled` as rejected.
 *
 * The first answer, finish or run finish (READS_ROWS) on a quiz whose rows are
 * still to come (`awaitsList`) is held back, and so is every operation of the cascade after
 * it, whatever it names: each stays in the outbox, untouched and out of the
 * overlay, and is neither applied nor refused here. Held from that point on
 * and not one by one, the operations are applied later in the order they were
 * made, which is the only order the rules were checked in. They are sent to
 * the server in their turn like any other, and the server judges them; if the
 * quiz's rows arrive first, `replayHeld` applies them here. Returns the quiz
 * waited for, or null when nothing was held.
 */
async function replay(tx: RwTx, entries: OutboxEntry[], ctx: RebaseCtx, settled: Settled[]): Promise<string | null> {
	const device = await readMeta(tx, 'device');
	const waits = new Map<string, boolean>();
	for (const e of entries) {
		const quiz = e.op.quiz_id as string | undefined;
		if (quiz && READS_ROWS.has(e.op.type)) {
			if (!waits.has(quiz)) waits.set(quiz, await awaitsList(tx, quiz));
			if (waits.get(quiz)) return quiz;
		}
		try {
			await applyOp(tx, e.op, {
				device_id: device.device_id,
				now: ctx.now().toISOString(),
				max_quiz_questions: ctx.max_quiz_questions
			});
		} catch (err) {
			if (!(err instanceof Rejected)) throw err;
			await tx.objectStore('outbox').delete(e.device_seq);
			settled.push({ entry: e, status: 'rejected', reason: err.reason });
		}
	}
	return null;
}

/** Records the quiz a cascade's operations are held for; null clears it, undefined leaves it. */
async function setHeld(tx: RwTx, C: string, quiz: string | null | undefined) {
	if (quiz === undefined) return;
	const held = await readMeta(tx, 'held');
	if ((held[C] ?? null) === quiz) return;
	if (quiz) held[C] = quiz;
	else delete held[C];
	await writeMeta(tx, 'held', held);
}

/** Whether the rows a cascade's held operations waited for are here now (or their quiz is no longer one to wait for). */
export async function heldReady(db: UserDb): Promise<boolean> {
	const tx = db.transaction(['meta', 'quizzes', 'quiz_questions']) as unknown as RwTx;
	for (const quiz of Object.values(await readMeta(tx, 'held'))) if (!(await awaitsList(tx, quiz))) return true;
	return false;
}

/**
 * The replay made again for a cascade whose operations an earlier one held
 * back, once the rows they waited for are on the device: with no pull, the
 * overlay is cleared and every pending operation of the cascade applied in
 * order, as step 4 does. An answer to a question the server's level holds is
 * kept; one to a question it lacks is refused `not_found`, leaves the outbox
 * and is counted in the notice, as the server would refuse it. Nothing is done
 * while the rows are still missing. Returns whether the replay was made.
 */
export async function replayHeld(db: UserDb, C: string, ctx: RebaseCtx, out: RebaseOutcome): Promise<boolean> {
	const tx = db.transaction(REBASE_STORES, 'readwrite') as unknown as RwTx;
	tx.done.catch(() => undefined);
	try {
		const quiz = (await readMeta(tx, 'held'))[C];
		const entries = quiz ? await tx.objectStore('outbox').index('cascade_id').getAll(C) : [];
		if (!quiz || (entries.length > 0 && (await awaitsList(tx, quiz)))) {
			await tx.done;
			return false;
		}
		const settled: Settled[] = [];
		await clearOverlay(tx, C);
		await setHeld(tx, C, await replay(tx, entries, ctx, settled));
		const say = await noticeContext(tx, C, !(await tx.objectStore('cascades').getKey(C)), settled);
		await tx.done;
		out.notices.push(...noticesFor(C, settled, say));
		out.changed.add(C);
		return true;
	} catch (e) {
		// As in `rebaseCascade`: the transaction's own error, and nothing half done.
		const cause = tx.error ?? e;
		try {
			tx.abort();
		} catch {
			// Already aborted.
		}
		throw cause;
	}
}

/** Above this many pulled grades for one quiz, its rows are read in one request. */
const KEYED_GRADES = 2_000;

/**
 * Step 2 for one pulled quiz: promotion, a rebuild when its attempt or seed
 * differs from the base's (or the base lacks it), a materialisation when its
 * rows have just become complete, or the pending flag.
 */
async function settleQuiz(
	tx: RwTx,
	st: PullState,
	C: string,
	pq: QuizRow,
	work: CascadeWork,
	promote: Set<string>,
	out: RebaseOutcome
) {
	const S = st.seq;
	const base = tx.objectStore('quizzes');
	const qs = tx.objectStore('quiz_questions');
	const staged = await tx.objectStore('staging_quiz_questions').index('quiz_id').getAll(pq.id);
	const bq = await base.get(pq.id);
	const n = pq.question_count;
	const graded = pq.correct_count + pq.missed_count;

	const ovq = await tx.objectStore('overlay_quizzes').get(pq.id);

	// A quiz the pull reports cleared: its rows and positions stay as they are.
	// One this batch both made and cleared has none in the base yet, and a
	// cleared quiz's rows never travel: the device's own are promoted, on their
	// hash, like any created quiz's. Left in the overlay they would be deleted
	// with it, and a restore of the level still waiting in the outbox would
	// find no rows, mark it pending, and have every answer given after it
	// refused `not_found` in the replay.
	if (pq.status === 'cleared') {
		await base.put(mergeQuiz(pq, false));
		if (work.created.has(pq.id) && ovq && !ovq.pending && ovq.questions_hash === pq.questions_hash) promote.add(pq.id);
		return;
	}

	// Promotion: the device's rows for a quiz an applied operation created or
	// reset. A created quiz's rows are promoted when their question hash equals
	// the pulled row's: its questions are fixed for life, so they are the right
	// rows even when a finish still waiting in the outbox has since given the
	// overlay a later attempt of it (step 3 places them by the pulled seed). A
	// reset quiz's are promoted when the pulled row's attempt and seed equal
	// those of the rows the device built; otherwise the base's own rows are
	// rebuilt below.
	if (ovq && !ovq.pending) {
		const created = work.created.has(pq.id);
		const same = ovq.attempt === pq.attempt && ovq.shuffle_seed === pq.shuffle_seed;
		if ((created && ovq.questions_hash === pq.questions_hash) || (!created && same && work.reset.has(pq.id))) {
			await base.put(mergeQuiz(pq, false));
			promote.add(pq.id);
			return;
		}
	}

	const seedChanged = !!bq && (bq.attempt !== pq.attempt || bq.shuffle_seed !== pq.shuffle_seed);
	if (bq?.pending) {
		// A pending quiz stays pending whatever rows the base holds; pulled
		// grade rows are never used to rebuild it.
		await base.put(mergeQuiz(pq, true));
		return;
	}
	const inQrf = st.qrf.has(C);
	if (bq && !seedChanged) {
		// The usual case: an unchanged attempt whose rows are all here with
		// positions needs nothing but its pulled grades, however large the quiz.
		// Positions are written for a quiz's whole set in one transaction, and the
		// one path that removes single rows marks the quiz pending, so the row at
		// the last position is the whole set's witness — one key lookup, where
		// counting the rows would walk all of them on every batch.
		const last = n > 0 ? await qs.index('quiz_position').getKey([pq.id, n - 1]) : undefined;
		if (n > 0 && last !== undefined) {
			// The grades (often this device's own, coming back) go onto their rows
			// by key. The rows are the same set with the same positions, which is
			// all the full path below would rebuild, so rewriting every row of a
			// 100,000-question quiz on each sync would only stall the player.
			// A few grades are looked up by key; a page of them reads the quiz's
			// rows in one request, which is far cheaper than thousands of lookups.
			let have: (QuestionRow | undefined)[];
			if (staged.length <= KEYED_GRADES) {
				have = await Promise.all(staged.map((g) => qs.get([pq.id, g.question_idx])));
			} else {
				const byIdx = new Map((await qs.index('quiz_id').getAll(pq.id)).map((r) => [r.question_idx, r]));
				have = staged.map((g) => byIdx.get(g.question_idx));
			}
			if (have.every((r) => r !== undefined)) {
				await Promise.all(staged.map((g, i) => qs.put({ ...have[i]!, grade: g.grade, graded_at: g.graded_at, seq: S })));
				await base.put(mergeQuiz(pq, false));
				return;
			}
		}
	}
	let rows = await qs.index('quiz_id').getAll(pq.id);
	let idx: number[] | null = null;
	if (pq.origin === 'source' && (inQrf || rows.length > 0)) idx = Array.from({ length: n }, (_, i) => i);
	else if (rows.length === n) idx = rows.map((r) => r.question_idx).sort((a, b) => a - b);

	if (seedChanged) {
		// A rebuild: rows reset, grades cleared, then the pulled grades on top.
		await qs.delete(prefixRange(pq.id));
		rows = idx
			? idx.map((i) => ({ quiz_id: pq.id, question_idx: i, cascade_id: C, position: null, grade: null, graded_at: null, seq: S }))
			: [];
	} else if (idx && rows.length < n) {
		// A Source quiz new to this device: its rows are idx 0 … count − 1, made here.
		const have = new Map(rows.map((r) => [r.question_idx, r]));
		rows = idx.map(
			(i) => have.get(i) ?? { quiz_id: pq.id, question_idx: i, cascade_id: C, position: null, grade: null, graded_at: null, seq: S }
		);
	}
	const byIdx = new Map(rows.map((r) => [r.question_idx, r]));
	for (const g of staged) {
		const r = byIdx.get(g.question_idx);
		byIdx.set(g.question_idx, { ...(r ?? g), grade: g.grade, graded_at: g.graded_at, seq: S });
	}
	rows = [...byIdx.values()];
	if (!idx && rows.length === n && n > 0) idx = rows.map((r) => r.question_idx).sort((a, b) => a - b);

	let complete = false;
	if (idx) {
		// A rebuild or a materialisation runs only once the rows are complete,
		// then hashes them against the quiz row.
		if (questionsHash(idx).toString() === pq.questions_hash) {
			rows = withPositions(rows, pq.shuffle_seed).map((r) => ({ ...r, seq: S }));
			complete = true;
		} else {
			await qs.delete(prefixRange(pq.id));
			rows = [];
			out.needsIndexList.add(pq.id);
		}
	}
	await Promise.all(rows.map((r) => qs.put(r)));
	if (!complete && inQrf) out.needsIndexList.add(pq.id);
	const gradedHere = rows.filter((r) => r.grade !== null).length;
	await base.put(mergeQuiz(pq, graded > 0 && gradedHere < graded));
}
