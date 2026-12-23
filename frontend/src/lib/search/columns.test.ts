import { describe, expect, it } from 'vitest';
import { NO_WIDTHS, widen } from './columns';
import type { ResultRow } from './protocol';

const row = (word: string, front_hooks = '', back_hooks = '') => ({ word, front_hooks, back_hooks }) as ResultRow;
/** 10 px a character, so a width says what was measured. */
const measure = (t: string) => t.length * 10;

describe('the Search list\'s shared columns', () => {
	it('are as wide as the widest text of each', () => {
		const w = widen(NO_WIDTHS, [row('ARE', 'BCDFGH', 'S'), row('EUDAEMON', '', 'SY')], measure);
		expect(w.front).toBe(61);
		expect(w.word).toBeGreaterThanOrEqual(100);
		expect(w.back).toBe(NO_WIDTHS.back);
	});
	it('never narrow as more rows arrive', () => {
		const wide = widen(NO_WIDTHS, [row('EUDAEMON', 'BCDFGH', 'DLNRST')], measure);
		expect(widen(wide, [row('AA', 'B', 'H')], measure)).toEqual(wide);
	});
	it('measure a multi-character tile as it is drawn: no brackets, with its padding', () => {
		expect(widen(NO_WIDTHS, [row('A', '[NY][NY]')], measure).front).toBe(53);
	});
});
