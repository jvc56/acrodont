// The Search list's shared columns on a wide screen (PLAN.md § Search page):
// every row's hooks and word sit in columns as wide as the widest of them, so
// the words line up and the list can be centred as one block. Rows are fetched
// a page at a time, so the columns widen as wider ones arrive and never narrow
// while a result shows.
import type { ResultRow } from './protocol';

/** Column widths in px. */
export interface Widths {
	front: number;
	word: number;
	back: number;
}

export const NO_WIDTHS: Widths = { front: 28, word: 28, back: 28 };

/** A text's width in px at a font weight, at the list's size. */
export type Measure = (text: string, weight: number) => number;

/** A multi-character tile's padding and margins, as TileText draws it. */
const TILE_PX = 6;
/** The word's letter spacing (tracking-wide at 14 px). */
const SPACING_PX = 0.35;

/** Text as TileText draws it, without brackets, and how many multi-character tiles it has. */
function drawn(text: string, lower: boolean): { text: string; tiles: number } {
	let tiles = 0;
	const out = text.replace(/\[([^\]]+)\]|[A-Z]/g, (m, tile?: string) => {
		if (tile === undefined) return lower ? m.toLowerCase() : m;
		tiles++;
		return tile;
	});
	return { text: out, tiles };
}

/** `widths`, widened to hold every one of `rows`. */
export function widen(widths: Widths, rows: readonly ResultRow[], measure: Measure): Widths {
	const hooks = (t: string) => {
		const d = drawn(t, true);
		return Math.ceil(measure(d.text, 400) + d.tiles * TILE_PX) + 1;
	};
	let { front, word, back } = widths;
	for (const r of rows) {
		// The word's inner-hook dots take their room whether or not they are drawn.
		const d = drawn(`·${r.word}·`, false);
		word = Math.max(word, Math.ceil(measure(d.text, 600) + d.tiles * TILE_PX + d.text.length * SPACING_PX) + 1);
		if (r.front_hooks) front = Math.max(front, hooks(r.front_hooks));
		if (r.back_hooks) back = Math.max(back, hooks(r.back_hooks));
	}
	return { front, word, back };
}
