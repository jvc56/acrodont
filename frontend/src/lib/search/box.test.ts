// PLAN.md § Search page: the box and the filters are one tree to the search,
// to a saved search and to the builder, and come back out of it as they were.
import { describe, expect, it } from 'vitest';
import { newGroup, newRow, toWire, type GroupState } from '$lib/builder/form';
import type { ConditionType } from '$lib/filters';
import { boxBlank, joinSearch, newBox, splitSearch } from './box';

const row = (t: ConditionType) => newRow(t, 'definition', null);
const anagram = (pattern: string, negated = false) => ({ ...row('anagram_match'), pattern, negated });
const wire = (g: GroupState) => toWire(g, 'definition', null, null).tree;
const again = (g: GroupState) => {
	const { box, filters } = splitSearch(g);
	return wire(joinSearch(box, filters));
};

describe('joinSearch', () => {
	it('puts the box first, with the filters beside it', () => {
		const length = row('length');
		expect(joinSearch(anagram('AET'), newGroup('and', [length])).children).toMatchObject([{ pattern: 'AET' }, { key: length.key }]);
	});

	it('leaves a blank box out', () => {
		const filters = newGroup('and', [row('length')]);
		expect(joinSearch(newBox(), filters)).toBe(filters);
		expect(joinSearch(anagram('  '), filters)).toBe(filters);
	});

	it('keeps an OR of filters a group beside the box', () => {
		const filters = newGroup('or', [row('length'), row('num_vowels')]);
		const root = joinSearch(anagram('AET'), filters);
		expect(root.op).toBe('and');
		expect(root.children[1]).toBe(filters);
	});

	it('ignores an OR with a single filter, which shows no AND / OR', () => {
		const length = row('length');
		expect(joinSearch(anagram('AET'), newGroup('or', [length])).children[1]).toBe(length);
	});

	it('has the same key each time, so an error stays on it', () => {
		const filters = newGroup('and');
		expect(joinSearch(anagram('A'), filters).key).toBe(joinSearch(anagram('B'), filters).key);
	});
});

describe('splitSearch', () => {
	it('fills the box with the first Anagram Match, wherever it stands', () => {
		const { box, filters } = splitSearch(newGroup('and', [row('length'), anagram('AET'), anagram('EAT')]));
		expect(box.pattern).toBe('AET');
		expect(filters.children).toMatchObject([{ type: 'length' }, { type: 'anagram_match', pattern: 'EAT' }]);
	});

	it('leaves the box blank for a Not, an OR or no Anagram Match', () => {
		for (const root of [newGroup('and', [anagram('AET', true)]), newGroup('or', [anagram('AET'), row('length')]), newGroup('and', [row('length')])]) {
			const { box, filters } = splitSearch(root);
			expect(boxBlank(box)).toBe(true);
			expect(filters.children).toHaveLength(root.children.length);
		}
	});

	it('reads the search older builds kept, one empty Anagram Match, as nothing at all', () => {
		const { box, filters } = splitSearch(newGroup('and', [anagram('')]));
		expect(boxBlank(box)).toBe(true);
		expect(filters.children).toEqual([]);
	});

	it('gives back the tree it was given', () => {
		const or = () => newGroup('or', [row('length'), row('num_vowels')]);
		const trees = [
			newGroup('and', [anagram('AET')]),
			newGroup('and', [anagram('AET'), row('length'), or()]),
			newGroup('and', [anagram('AET'), or()]),
			newGroup('or', [anagram('AET'), row('length')]),
			// A limit ranks its own group's words: neither of these may be lifted out.
			newGroup('and', [anagram('AET'), newGroup('and', [row('limit_by_probability_order')])]),
			newGroup('and', [anagram('AET'), newGroup('or', [row('limit_by_probability_order')])])
		];
		for (const t of trees) expect(again(t)).toEqual(wire(t));
	});
});
