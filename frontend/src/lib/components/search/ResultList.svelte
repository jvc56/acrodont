<script lang="ts">
	// The Search page's list (PLAN.md § Search page → The page): one row per
	// word, laid out like an answer row — probability order, front hooks, the
	// word with its inner-hook dots, back hooks, definition — with each set of
	// anagrams banded in alphagram order. The list is centred: on a narrow screen
	// each word is in the middle with its hooks either side, as in an answer; on a
	// wider one the rows share one set of columns (lib/search/columns), and the
	// columns together are in the middle. Only the rows in view are drawn, and
	// they come from the worker a page at a time, so a whole lexicon scrolls
	// like twenty words.
	import TileText from '$lib/components/TileText.svelte';
	import { NO_WIDTHS, widen, type Widths } from '$lib/search/columns';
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
	/** On a narrow screen the word is in the middle between its hooks, the orders end the row, and the definition goes under them. */
	let narrow = $state(false);
	let rowHeight = $derived(narrow ? (columns.definition ? 56 : 44) : 34);
	let pages = $state<Map<number, ResultRow[]>>(new Map());
	let pending = new Set<number>();
	let shownVersion = 0;
	/** The wide list's shared columns: as wide as the widest text fetched so far, so they only ever grow. */
	let widths = $state<Widths>(NO_WIDTHS);
	let canvas: CanvasRenderingContext2D | null = null;

	/** A text's width in the list's own typeface, at the wide rows' size (text-sm). */
	function measure(text: string, weight: number): number {
		canvas ??= document.createElement('canvas').getContext('2d');
		if (!canvas || !box) return 0;
		canvas.font = `${weight} 14px ${getComputedStyle(box).fontFamily}`;
		return canvas.measureText(text).width;
	}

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
		widths = NO_WIDTHS;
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
				widths = widen(widths, rows, measure);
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
	<span class="font-semibold whitespace-nowrap tracking-wide" data-result-word={r.word}>
		{#if columns.hooks}<span class:invisible={!r.front_inner} aria-hidden={!r.front_inner}>·</span>{/if}<TileText
			text={r.word}
		/>{#if columns.hooks}<span class:invisible={!r.back_inner} aria-hidden={!r.back_inner}>·</span>{/if}
	</span>
{/snippet}
{#snippet definition(r: ResultRow)}
	<span class="min-w-0 truncate text-muted-foreground {narrow ? 'text-center text-[13px]/[18px]' : ''}" title={r.definition} data-result-definition>{r.definition}</span>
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
						<!-- Equal sides, so the word is in the middle, unless one side needs more than its half. -->
						<div class="grid grid-cols-[minmax(min-content,1fr)_auto_minmax(min-content,1fr)] items-baseline gap-x-1">
							{@render hooks(columns.hooks ? r.front_hooks : '', 'front')}
							{@render word(r)}
							<span class="flex items-baseline justify-between gap-2">
								{@render hooks(columns.hooks ? r.back_hooks : '', 'back')}
								<span class="flex gap-3 text-sm">
									{#if columns.probability}{@render order(r.probability_order, 'Probability order')}{/if}
									{#if columns.playability}{@render order(r.playability_order, 'Playability order')}{/if}
								</span>
							</span>
						</div>
						{#if columns.definition}{@render definition(r)}{/if}
					{:else}
						<span class="mx-auto h-3 w-24 animate-pulse rounded bg-muted"></span>
					{/if}
				</div>
			{:else}
				<div
					role="listitem"
					class="absolute inset-x-0 grid items-center justify-center gap-x-3 px-3 text-sm {banded}"
					style={`top: ${i * rowHeight}px; height: ${rowHeight}px; grid-template-columns: ${[
						columns.probability ? '3.5rem' : '',
						columns.hooks ? `${widths.front}px` : '',
						`${widths.word}px`,
						columns.hooks ? `${widths.back}px` : '',
						columns.playability ? '3.5rem' : '',
						columns.definition ? 'minmax(0, 22.5rem)' : ''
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
						<span class="col-span-full h-3 w-24 justify-self-center animate-pulse rounded bg-muted"></span>
					{/if}
				</div>
			{/if}
		{/each}
	</div>
</div>
