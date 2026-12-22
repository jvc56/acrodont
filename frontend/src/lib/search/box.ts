// The Search page's one box and its filters (PLAN.md § Search page). The box
// is an Anagram Match row of its own, kept apart from the filters in the sheet;
// a search, a saved one and the builder's all have the one tree the two make.
import { newGroup, newKey, newRow, type GroupState, type RowState } from '$lib/builder/form';

export const newBox = (): RowState => newRow('anagram_match', 'definition', null);

export const boxBlank = (box: RowState) => box.pattern.trim() === '';

/** The joined group's key, the same each time it is made: errors are found by key. */
const JOINED = newKey();

/**
 * The tree the box and the filters make: words matching the box and the
 * filters. A blank box asks for nothing, so it leaves the filters alone.
 * An OR of filters stays a group of its own beside the box; with fewer than
 * two filters there is nothing to OR, and the sheet shows no AND / OR.
 */
export function joinSearch(box: RowState, filters: GroupState): GroupState {
	if (boxBlank(box)) return filters;
	const own = filters.op === 'or' && filters.children.length > 1;
	return { kind: 'group', key: JOINED, op: 'and', children: [box, ...(own ? [filters] : filters.children)] };
}

/**
 * A tree back into the box and the filters: the first Anagram Match at the top
 * of an AND fills the box, and the rest are the filters. Any other tree is all
 * filters, the box blank. Only an OR group is lifted out of the AND it stands
 * alone in: a limit ranks the words of the group it is in, so lifting an AND
 * out would change what one inside it keeps.
 */
export function splitSearch(root: GroupState): { box: RowState; filters: GroupState } {
	if (root.op !== 'and') return { box: newBox(), filters: root };
	const at = root.children.findIndex((c) => c.kind === 'row' && c.type === 'anagram_match' && !c.negated);
	const box = at < 0 ? newBox() : (root.children[at] as RowState);
	const rest = root.children.filter((_, i) => i !== at);
	const only = rest.length === 1 ? rest[0] : null;
	if (only?.kind === 'group' && only.op === 'or' && only.children.length > 1) return { box, filters: only };
	return { box, filters: newGroup('and', rest) };
}
