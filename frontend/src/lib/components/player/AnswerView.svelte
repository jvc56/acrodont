<script lang="ts">
	// The answer Show / Next reveals (PLAN.md § Taking a quiz → Answers):
	// anagrams one per line in the card's order, hooks Zyzzyva-style and
	// lower-cased only for single ASCII letters; a definition's text, a line for
	// each part of speech; a leave value at the user's decimals, '-' only for a
	// negative one. A word's row is five columns: its probability order (when
	// the cascade shows it), front hooks, the word with its inner-hook dots,
	// back hooks, and its definition, which the cascade can put centred under
	// the word instead (and a narrow screen always does). The word is in the
	// middle of the row whatever sits either side, and never moves for its
	// hooks, which would give them away: the two sides are always equally wide.
	// Each hook column is as wide as its widest hooks where its side has the
	// room; the definition takes the room that is
	// left, up to the definition width setting, which also limits a definition
	// under its word. The hooks sit close to the word, in its colour, and
	// further from the probability order and the definition, so they read as
	// the word's, not the definition's. The probability order and the hooks,
	// smaller than the word, are centred on it, not sat on its baseline, and
	// the word and the definition are centred on each other however many
	// lines the definition wraps to; a short part of
	// speech ("[n -S]") is never split. Hooks are always on one line: on a narrow
	// screen a row runs into the quiz area's side padding (--hook-bleed, the
	// player's), and hooks still wider than their half are drawn smaller, by the
	// player's --hook-fit; the word never moves for them (PLAN.md § Answers).
	// Unfound words are highlighted after a typed-mode reveal; before it, only the
	// words typed so far show, bare: no hooks, inner hooks or definitions, which
	// would give hints. The words and a leave value are drawn in the answer font
	// and size (lib/player/display), which match the question's by default. Every
	// size is scaled by the CSS variable --fit, which the player lowers to fit the
	// answer on the screen.
	import TileText from '$lib/components/TileText.svelte';
	import { definitionLines, splitTag, unbroken } from '$lib/cascade/definition';
	import { leaveValueText } from '$lib/cascade/leave';
	import { textStyle } from '$lib/player/display';
	import type { AnswerSettings } from '$lib/settings/layers';

	interface Word {
		word: string;
		front_hooks?: string;
		back_hooks?: string;
		/** Whether the word less its first (front) or last (back) tile is a word: the inner hooks. */
		front_inner?: boolean;
		back_inner?: boolean;
		definition?: string;
		/** Rank by probability among the lexicon's words of this length. */
		probability_order?: number;
	}

	let {
		quizType,
		answer,
		settings,
		found = null,
		font = 'Inter',
		size = 36,
		spacing = 0,
		definition = { font: 'Inter', size: 20, spacing: 0 },
		word = null,
		typing = null,
		entered = null,
		definitionWidth = 0,
		hookSize = 27
	}: {
		quizType: string;
		answer: unknown;
		/** What an answer shows, as this device resolves it for the cascade (lib/settings/layers). */
		settings: Pick<AnswerSettings, 'show_definitions' | 'show_hooks' | 'leave_value_decimals'> & Partial<Pick<AnswerSettings, 'show_probability' | 'definition_column'>>;
		/** Words found in typed mode; the others are highlighted. */
		found?: string[] | null;
		/** Any font name the device has. */
		font?: string;
		/** px */
		size?: number;
		/** Extra letter spacing in em; 0 is the browser's normal. */
		spacing?: number;
		/** Definitions' own typeface, size (px) and spacing: a Definition quiz's answer and the line under each anagram. */
		definition?: { font: string; size: number; spacing: number };
		/** A Definition card's word with its hooks, shown above the definition. */
		word?: Word | null;
		/** Typed mode before the reveal: the words found so far, shown bare. */
		typing?: string[] | null;
		/** Typed mode: the word found most recently, which `typing` (kept in tile order) cannot say. */
		entered?: string | null;
		/** The greatest width of a definition, in px, in its column or under its word; 0 is all the room it has. */
		definitionWidth?: number;
		/** This device's choice: the size of the hooks and the probability order, in px. */
		hookSize?: number;
	} = $props();
	/** A text style whose size follows the player's fit factor. */
	const fitted = (style: string) => style.replace(/font-size: ([\d.]+)px;/, 'font-size: calc($1px * var(--fit, 1));');
	let definitionStyle = $derived(
		fitted(textStyle(definition.font, definition.size, definition.spacing)).replace('line-height: 1.2;', 'line-height: 1.4;')
	);
	let answerStyle = $derived(fitted(textStyle(font, size, spacing)));
	let probabilityStyle = $derived(`font-size: calc(${hookSize}px * var(--fit, 1));`);
	/** The hooks' own factor on top: what they shrink by to stay on one line. */
	let hookStyle = $derived(`font-size: calc(${hookSize}px * var(--fit, 1) * var(--hook-fit, 1));`);
	/** This device's limit on a definition's width, in its column or under its word, for the rows' stylesheet. */
	let rowVars = $derived(definitionWidth > 0 ? `--definition-width: ${definitionWidth}px;` : '');

	let all = $derived(Array.isArray(answer) ? (answer as Word[]) : []);
	let words = $derived(typing ? all.filter((w) => typing.includes(w.word)) : all);
	let hooks = $derived(!typing && settings.show_hooks !== false);
	let definitions = $derived(!typing && settings.show_definitions !== false);
	/** Typed mode: the word typed last, green among the others. */
	let latest = $derived(typing ? (entered && typing.includes(entered) ? entered : (typing.at(-1) ?? null)) : null);
	/** The cascade's choice: a definition in a column of its own after the back hooks, or centred under its word. */
	let definitionColumn = $derived(settings.definition_column !== false);
	let showProbability = $derived(!typing && settings.show_probability === true);
	let missingDefinitions = $derived(quizType === 'anagram' && definitions && words.some((w) => w.definition === undefined));

	/** Hooks as TileText draws them with `lower`: single ASCII letters lower-cased, a multi-character tile as written. */
	const drawn = (h: string) => h.replace(/\[[^\]]*\]|[A-Z]/g, (m) => (m.length === 1 ? m.toLowerCase() : m));
	/**
	 * Every row's hooks on one side, a line each: drawn unseen in each row's
	 * hook cell, they make the cell as wide as the side's widest hooks, so the
	 * cells of a side are one column. (In a stylesheet's `content`, so the
	 * other rows' hooks are not part of a row's text.)
	 */
	const widest = (rows: Word[], side: 'front_hooks' | 'back_hooks') =>
		rows
			.map((w) => drawn(w[side] ?? ''))
			.filter((h) => h !== '')
			.join('\n');
</script>

{#snippet hookCell(mine: string | undefined, sizes: string, side: 'front' | 'back')}
	<span class="hooks inline-grid font-normal text-foreground" class:justify-items-end={side === 'front'} style={hookStyle} data-hooks={side}>
		<span style="grid-area: 1 / 1;">{#if mine}<TileText text={mine} lower />{/if}</span>
		{#if sizes}<span class="sizer" style="grid-area: 1 / 1;" data-sizes={sizes} aria-hidden="true"></span>{/if}
	</span>
{/snippet}

{#snippet lines(text: string)}
	<!-- A line for each part of speech; a short part of speech stays whole when its line wraps. -->
	{#each definitionLines(text) as line, i (i)}
		{@const [meaning, tag] = splitTag(line)}
		<span class="line" data-line>{unbroken(meaning)}{#if tag}<span class="whitespace-nowrap">{unbroken(tag)}</span>{/if}</span>
	{/each}
{/snippet}

{#snippet row(w: Word, hooks: boolean, peers: Word[], text: string | undefined, muted: boolean, missing = false, last = false)}
	<!-- Left of the word: the probability order, then the front hooks, right-aligned against the word. -->
	<span class="left" class:with-probability={showProbability}>
		<span class="justify-self-end font-normal text-muted-foreground tabular-nums" style={probabilityStyle} data-probability>
			{#if showProbability && w.probability_order}{w.probability_order}{/if}
		</span>
		{@render hookCell(hooks ? w.front_hooks : undefined, hooks ? widest(peers, 'front_hooks') : '', 'front')}
	</span>
	<span
		data-answer
		data-latest={last || undefined}
		class="word font-semibold whitespace-nowrap"
		class:text-destructive={missing}
		class:text-green-600={last}
	>
		<span class:invisible={!(hooks && w.front_inner)} aria-hidden={!(hooks && w.front_inner)}>·</span><TileText text={w.word} /><span
			class:invisible={!(hooks && w.back_inner)}
			aria-hidden={!(hooks && w.back_inner)}>·</span
		>
	</span>
	<!-- Right of the word: the back hooks, then the definition in its column; or (the cascade's choice,
	     and always on a narrow screen) the definition on a row of its own, centred under the word. -->
	<span class="right" class:own-column={definitionColumn}>
		{@render hookCell(hooks ? w.back_hooks : undefined, hooks ? widest(peers, 'back_hooks') : '', 'back')}
		{#if text !== undefined}
			<span class="definition font-normal" class:text-muted-foreground={muted} style={definitionStyle} data-definition>
				{@render lines(text)}
			</span>
		{/if}
	</span>
{/snippet}

{#if quizType === 'anagram'}
	<!-- A list of the anagrams; each item is `display: contents`, so its cells stay in the grid's columns. -->
	<div role="list" class="rows" data-answer-rows style={`${answerStyle} ${rowVars} row-gap: calc(0.5rem * var(--fit, 1));`} data-typing={typing ? '' : undefined}>
		{#each words as w (w.word)}
			<div role="listitem" class="contents">
				{@render row(w, hooks, words, definitions ? w.definition : undefined, true, !typing && found !== null && !found.includes(w.word), w.word === latest)}
			</div>
		{/each}
	</div>
	{#if missingDefinitions}
		<p class="mt-2 text-center text-sm text-muted-foreground">Definitions are downloading.</p>
	{/if}
{:else if quizType === 'definition'}
	<!-- The word with its hooks and inner hooks, and the definition: prose, in the definitions' own typeface and size. -->
	{#if word}
		<div class="rows" data-answer-rows style={`${answerStyle} ${rowVars} row-gap: 1rem;`}>
			{@render row(word, true, [word], String(answer), false)}
		</div>
	{:else}
		<p class="mx-auto text-center" style={`${definitionStyle} max-width: ${definitionWidth > 0 ? `${definitionWidth}px` : 'none'};`} data-definition>
			{@render lines(String(answer))}
		</p>
	{/if}
{:else}
	<p class="text-center font-semibold" style={answerStyle}>{leaveValueText(Number(answer), settings.leave_value_decimals ?? 0)}</p>
{/if}

<style>
	/* Left of the word | the word | right of the word: the outer two always share what is left equally, so the word is in the
	   middle whatever its hooks, which never move it (that would give them away); hooks wider than their half are drawn smaller.
	   A row's cells are centred on each other: the smaller probability order and hooks on the word, and
	   the word on its definition, however tall that is.
	   The hooks are close to the word and further from what is beyond them. The word's cell already has
	   an inner-hook dot's width (seen or not) at each end, so the gap beside it is small; the gaps beyond
	   the hooks are larger. All scale with the fit, as the dot does. */
	.rows {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
		align-items: center;
		column-gap: calc(0.25rem * var(--fit, 1));
	}
	.left {
		grid-column: 1;
		min-width: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
	}
	/* The gap before the front hooks is the probability order's: none without it. */
	.left.with-probability {
		column-gap: calc(1.25rem * var(--fit, 1));
	}
	/* One line, never wider than their half: the player lowers --hook-fit until they fit in it. */
	.hooks {
		min-width: 0;
		max-width: 100%;
		white-space: nowrap;
		line-height: 1.05;
	}
	.hooks[data-hooks='front'] {
		text-align: right;
	}
	.word {
		grid-column: 2;
	}
	/* Under the word: the back hooks stay on the word's line, and the definition has a row of its own across every column. */
	.right {
		display: contents;
	}
	.right > .hooks {
		grid-column: 3;
		justify-self: start;
	}
	/* As wide as the limit (definition_width_px), or the whole row without one. */
	.definition {
		grid-column: 1 / -1;
		justify-self: center;
		max-width: var(--definition-width, none);
		text-align: center;
	}
	.line {
		display: block;
	}
	/* The other rows' hooks, a line each, taking width and nothing else: as wide as the widest. */
	.sizer {
		height: 0;
		overflow: hidden;
		visibility: hidden;
		white-space: pre;
	}
	.sizer::before {
		content: attr(data-sizes);
	}
	/* A narrow screen: the hooks may use the quiz area's side padding; a definition keeps out of it. */
	@media (max-width: 639px) {
		.rows {
			margin-inline: calc(-1 * var(--hook-bleed, 0px));
		}
		.definition {
			margin-inline: var(--hook-bleed, 0px);
		}
	}
	/* A column of its own, where the screen has room for one: after the back hooks, to the edge of
	   the page or this device's limit. */
	@media (min-width: 640px) {
		.right.own-column {
			grid-column: 3;
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			align-items: center;
			column-gap: calc(1.5rem * var(--fit, 1));
		}
		.right.own-column > .hooks {
			grid-column: 1;
		}
		.right.own-column > .definition {
			grid-column: 2;
			justify-self: start;
			max-width: var(--definition-width, none);
			text-align: left;
		}
	}
</style>
