<script lang="ts">
	// The Search page's list (PLAN.md § Search page → The page): one row per
	// word, laid out like an answer row — probability order, front hooks, the
	// word with its inner-hook dots, back hooks, definition — with each set of
	// anagrams banded in alphagram order. Only the rows in view are drawn, and
	// they come from the worker a page at a time, so a whole lexicon scrolls
	// like twenty words.
	import TileText from '$lib/components/TileText.svelte';
	import { searchEngine, type SearchResult } from '$lib/search/engine.svelte';
	import type { ResultRow, Sort } from '$lib/search/protocol';
	import type { Columns } from '$lib/search/state.svelte';
	import { onMount } from 'svelte';

	let {
		result,
		columns,
		sort,
		dimmed = false,
		scrollTop = 0,
		onscroll
	}: {
		result: SearchResult;
		columns: Columns;
		sort: Sort;
		dimmed?: boolean;
		/** Where to start, for coming back to the same place. */
		scrollTop?: number;
		onscroll?: (top: number) => void;
	} = $props();

	const PAGE = 200;
	const OVERSCAN = 10;
	let box: HTMLDivElement | undefined = $state();
	let top = $state(0);
	let height = $state(600);
	/** On a narrow screen the word and its hooks start the row, the orders end it, and the definition goes under them. */
	let narrow = $state(false);
	let rowHeight = $derived(narrow ? (columns.definition ? 56 : 44) : 34);
	let pages = $state<Map<number, ResultRow[]>>(new Map());
	let pending = new Set<number>();
	let shownVersion = 0;

	onMount(() => {
		const mq = window.matchMedia('(max-width: 639px)');
		narrow = mq.matches;
		const onChange = () => (narrow = mq.matches);
		mq.addEventListener('change', onChange);
		const ro = new ResizeObserver(() => (height = box?.clientHeight ?? height));
		if (box) {
			ro.observe(box);
			box.scrollTop = scrollTop;
			top = scrollTop;
		}
		return () => {
			mq.removeEventListener('change', onChange);
			ro.disconnect();
		};
	});

	// A new result (or order) starts from the top with nothing fetched.
	$effect(() => {
		const v = result.version;
		if (v === shownVersion) return;
		const first = shownVersion === 0;
		shownVersion = v;
		pages = new Map();
		pending = new Set();
		if (!first && box) {
			box.scrollTop = 0;
			top = 0;
			onscroll?.(0);
		}
	});

	let first = $derived(Math.max(0, Math.floor(top / rowHeight) - OVERSCAN));
	let last = $derived(Math.min(result.count, Math.ceil((top + height) / rowHeight) + OVERSCAN));

	$effect(() => {
		const version = result.version;
		for (let p = Math.floor(first / PAGE); p * PAGE < last; p++) {
			if (pages.has(p) || pending.has(p)) continue;
			pending.add(p);
			void searchEngine.rows(version, p * PAGE, PAGE).then((rows) => {
				pending.delete(p);
				if (!rows || version !== result.version) return;
				pages = new Map(pages).set(p, rows);
			});
		}
	});

	function rowAt(i: number): ResultRow | undefined {
		return pages.get(Math.floor(i / PAGE))?.[i % PAGE];
	}

	let visible = $derived(Array.from({ length: Math.max(0, last - first) }, (_, k) => first + k));
</script>

{#snippet order(n: number, title: string)}<span class="text-right text-muted-foreground tabular-nums" {title}>{n}</span>{/snippet}
{#snippet hooks(text: string, side: 'front' | 'back')}
	<span class="whitespace-nowrap {side === 'front' ? 'text-right' : ''} {narrow ? 'text-sm text-muted-foreground' : ''}" data-result-hooks={side}
		><TileText {text} lower /></span
	>
{/snippet}
{#snippet word(r: ResultRow)}
	<!-- On a narrow screen the dot's place hangs in the margin, so the words line up with their definitions. -->
	<span class="font-semibold whitespace-nowrap tracking-wide {narrow && columns.hooks ? '-ml-1' : ''}" data-result-word={r.word}>
		{#if columns.hooks}<span class:invisible={!r.front_inner} aria-hidden={!r.front_inner}>·</span>{/if}<TileText
			text={r.word}
		/>{#if columns.hooks}<span class:invisible={!r.back_inner} aria-hidden={!r.back_inner}>·</span>{/if}
	</span>
{/snippet}
{#snippet definition(r: ResultRow)}
	<span class="min-w-0 truncate text-muted-foreground {narrow ? 'text-[13px]/[18px]' : ''}" title={r.definition} data-result-definition>{r.definition}</span>
{/snippet}

<div
	bind:this={box}
	class="relative -mx-4 min-h-40 flex-1 overflow-y-auto border-t md:mx-0 {dimmed ? 'opacity-50' : ''}"
	onscroll={() => {
		top = box?.scrollTop ?? 0;
		onscroll?.(top);
	}}
	role="list"
	aria-label="Results"
	data-results
>
	<div style={`height: ${result.count * rowHeight}px; position: relative;`}>
		{#each visible as i (i)}
			{@const r = rowAt(i)}
			{@const banded = r?.band && sort === 'alphagram' ? 'bg-muted/50' : ''}
			{#if narrow}
				<div
					role="listitem"
					class="absolute inset-x-0 flex flex-col justify-center gap-0.5 border-b border-border/50 px-4 {banded}"
					style={`top: ${i * rowHeight}px; height: ${rowHeight}px;`}
					data-result-row={i}
				>
					{#if r}
						<div class="flex items-baseline gap-2">
							{#if columns.hooks && r.front_hooks}{@render hooks(r.front_hooks, 'front')}{/if}
							{@render word(r)}
							{#if columns.hooks && r.back_hooks}{@render hooks(r.back_hooks, 'back')}{/if}
							<span class="ml-auto flex shrink-0 gap-3 text-sm">
								{#if columns.probability}{@render order(r.probability_order, 'Probability order')}{/if}
								{#if columns.playability}{@render order(r.playability_order, 'Playability order')}{/if}
							</span>
						</div>
						{#if columns.definition}{@render definition(r)}{/if}
					{:else}
						<span class="h-3 w-24 animate-pulse rounded bg-muted"></span>
					{/if}
				</div>
			{:else}
				<div
					role="listitem"
					class="absolute inset-x-0 grid items-center gap-x-3 px-3 text-sm {banded}"
					style={`top: ${i * rowHeight}px; height: ${rowHeight}px; grid-template-columns: ${[
						columns.probability ? '4.5rem' : '',
						columns.hooks ? 'minmax(2.5rem, auto)' : '',
						'auto',
						columns.hooks ? 'minmax(2.5rem, auto)' : '',
						columns.playability ? '4.5rem' : '',
						columns.definition ? 'minmax(0, 1fr)' : ''
					]
						.filter(Boolean)
						.join(' ')};`}
					data-result-row={i}
				>
					{#if r}
						{#if columns.probability}{@render order(r.probability_order, 'Probability order')}{/if}
						{#if columns.hooks}{@render hooks(r.front_hooks, 'front')}{/if}
						{@render word(r)}
						{#if columns.hooks}{@render hooks(r.back_hooks, 'back')}{/if}
						{#if columns.playability}{@render order(r.playability_order, 'Playability order')}{/if}
						{#if columns.definition}{@render definition(r)}{/if}
					{:else}
						<span class="col-span-full h-3 w-24 animate-pulse rounded bg-muted"></span>
					{/if}
				</div>
			{/if}
		{/each}
	</div>
</div>
