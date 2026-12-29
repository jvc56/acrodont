<script lang="ts">
	// Search (PLAN.md § Search page): one box for letters to anagram and the words
	// it finds. The builder's filter rows are in a sheet behind the box's icon,
	// and everything else is in the ⋯ menu. It searches on this device, in a worker running
	// the server's own engine, so once a lexicon is here it works offline. The
	// same view is the /search page and the player's Search (Q), and both show
	// the one remembered search.
	import { goto } from '$app/navigation';
	import { onMount, tick } from 'svelte';
	import { Button } from '$lib/components/ui/button';
	import * as Dialog from '$lib/components/ui/dialog';
	import * as Popover from '$lib/components/ui/popover';
	import * as Sheet from '$lib/components/ui/sheet';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
	import FiltersIcon from '@lucide/svelte/icons/sliders-horizontal';
	import XIcon from '@lucide/svelte/icons/x';
	import { Input } from '$lib/components/ui/input';
	import FilterGroup from '$lib/components/builder/FilterGroup.svelte';
	import TilePalette from '$lib/components/builder/TilePalette.svelte';
	import ResultList from './ResultList.svelte';
	import DownloadDialog from './DownloadDialog.svelte';
	import { api, ApiError } from '$lib/api';
	import { session } from '$lib/auth/session.svelte';
	import { sendWithRetry } from '$lib/builder/create';
	import { changeLexicon, changeQuizType, fromWire, newGroup, nodeAt, rows, saveBlocker, toWire, type RowState } from '$lib/builder/form';
	import { parseTree, QUIZ_TYPE_LABELS, summaryName, type CeilingContext, type LexiconInfo, type QuizType } from '$lib/filters';
	import { confirmAction } from '$lib/confirm.svelte';
	import type { UserDb } from '$lib/local/db';
	import { userDb } from '$lib/local/open';
	import { formatBytes } from '$lib/cascades/storage';
	import { searchEngine } from '$lib/search/engine.svelte';
	import { distributionFor, lexiconList } from '$lib/search/packs';
	import { boxBlank } from '$lib/search/box';
	import type { Sort } from '$lib/search/protocol';
	import { handToBuilder, searchState, type Columns } from '$lib/search/state.svelte';
	import { Distribution } from '$lib/tiles';

	let {
		cascadeLexicon = null,
		onclose = null,
		closeHint = '',
		active = true
	}: {
		/** Opened from a quiz: its cascade's lexicon, which Search switches to. */
		cascadeLexicon?: string | null;
		/** Opened from a quiz: back to it. */
		onclose?: (() => void) | null;
		/** The keys that go back, for the button's title. */
		closeHint?: string;
		/** Showing: the player keeps the page mounted, hidden, while its quiz is in front. */
		active?: boolean;
	} = $props();

	const COLUMNS: [keyof Columns, string][] = [
		['probability', 'Probability'],
		['hooks', 'Hooks'],
		['definition', 'Definitions'],
		['playability', 'Playability']
	];
	const QUIZ: QuizType = 'definition';
	const SORTS: [Sort, string][] = [
		['alphagram', 'Alphagram'],
		['alphabetical', 'Alphabetical'],
		['probability', 'Probability'],
		['playability', 'Playability'],
		['length', 'Length']
	];

	let db = $state<UserDb | null>(null);
	let lexicons = $state<LexiconInfo[]>([]);
	let online = $state(true);
	let dist = $state<Distribution | null>(null);
	let distFor = '';
	let loadError = $state<string | null>(null);
	let boxInput: HTMLInputElement | undefined = $state();
	let filtersOpen = $state(false);
	let menuOpen = $state(false);
	let columnsOpen = $state(false);
	let downloadOpen = $state(false);

	let info = $derived(lexicons.find((l) => l.name === searchState.lexicon));
	let ctx = $derived<CeilingContext | null>(info && dist ? { quizType: QUIZ, lexicon: info, maxTileValue: dist.maxValue } : null);
	let wire = $derived(toWire(searchState.root, QUIZ, dist, ctx));
	let lexState = $derived(info ? searchEngine.lexicons[info.name] : undefined);
	// The engine's state is read so this follows the lexicon becoming ready.
	let ready = $derived.by(() => {
		void lexState;
		return !!info && searchEngine.ready(info.name);
	});

	/** A row with nothing typed in it yet: unfinished rather than wrong, so it shows no error. */
	function blank(r: RowState): boolean {
		switch (r.type) {
			case 'anagram_match':
			case 'pattern_match':
			case 'subanagram_match':
				return r.pattern.trim() === '';
			case 'includes_letters':
			case 'takes_prefix':
			case 'takes_suffix':
			case 'consists_of':
				return r.tiles.trim() === '';
			case 'definition':
				return r.text.trim() === '';
			case 'in_lexicon':
				return r.lexicon === '';
			case 'in_word_list':
				return r.entries.length === 0;
			default:
				return false;
		}
	}
	let blanks = $derived(new Set([...rows(searchState.root)].filter(blank).map((r) => r.key)));

	/** The rows' errors: the form's, and the engine's mapped from paths to rows; none for a blank row. */
	let errors = $derived.by(() => {
		const m = new Map([...wire.errors].filter(([k]) => !blanks.has(k)));
		for (const e of searchEngine.failure?.errors ?? []) {
			const n = nodeAt(searchState.root, e.path);
			if (n && !m.has(n.key) && !blanks.has(n.key)) m.set(n.key, e.message);
		}
		return m;
	});

	const DEFINITION_TYPES = new Set(['definition', 'part_of_speech', 'root_word']);
	/** Definitions are fetched only once something reads them (PLAN.md § Search page, D3). */
	let needDefinitions = $derived(searchState.columns.definition || [...rows(searchState.root)].some((r) => DEFINITION_TYPES.has(r.type)));

	onMount(async () => {
		if (!session.userId) return;
		const d = await userDb(session.userId, session.username);
		await searchState.load(d);
		const list = await lexiconList(d);
		lexicons = list.lexicons;
		online = list.online;
		if (!lexicons.length) loadError = online ? 'There are no lexicons yet.' : 'Search needs a connection once, to list the lexicons.';
		const want = cascadeLexicon && lexicons.some((l) => l.name === cascadeLexicon) ? cascadeLexicon : searchState.lexicon;
		setLexicon(lexicons.some((l) => l.name === want) ? want : (lexicons[0]?.name ?? ''));
		db = d;
	});

	// Straight to typing whenever it is shown.
	$effect(() => {
		if (!active || !db) return;
		void tick().then(() => boxInput?.focus());
	});

	// Back on the quiz, nothing of Search's stays over it: these open outside its layer.
	$effect(() => {
		if (!active) filtersOpen = menuOpen = downloadOpen = saveOpen = loadOpen = false;
	});

	// Opened from a quiz of another lexicon, Search takes the quiz's.
	$effect(() => {
		const want = cascadeLexicon;
		if (active && want && lexicons.some((l) => l.name === want)) setLexicon(want);
	});

	function setLexicon(name: string) {
		if (name && name !== searchState.lexicon) changeLexicon(searchState.root, lexicons, name);
		searchState.lexicon = name;
	}

	// The lexicon's distribution, from the device when it has it.
	$effect(() => {
		const i = info;
		if (!i || !db || distFor === i.letter_distribution) return;
		distFor = i.letter_distribution;
		dist = null;
		distributionFor(db, i.letter_distribution).then(
			(d) => (dist = new Distribution(d.name, d.tiles)),
			() => {
				distFor = '';
				loadError = 'Search needs a connection once, to get this lexicon’s letters.';
			}
		);
	});

	/** Something to search for: until then nothing is, and a lexicon is only read back, never downloaded. */
	let started = $derived([...rows(searchState.root)].some((r) => !blanks.has(r.key)));
	let filterCount = $derived([...rows(searchState.filters)].length);
	/** What keeps the filters from being searched, said on the page: the sheet that marks the row may be closed. */
	let filterNote = $derived.by(() => {
		if ([...errors.keys()].some((k) => k !== searchState.box.key)) return { text: 'Check your filters', tone: 'text-destructive' };
		return [...rows(searchState.filters)].some((r) => blanks.has(r.key)) ? { text: 'A filter is unfinished', tone: 'text-foreground' } : null;
	});

	// The lexicon in the worker, with its definitions once something reads them.
	// Downloaded only once there is something to search for, so opening Search, or
	// passing through a lexicon on the way to another, fetches nothing.
	$effect(() => {
		const i = info;
		const defs = needDefinitions;
		const download = started;
		if (!i || !db) return;
		void searchEngine.ensure(db, i, { definitions: defs, download }).catch(() => {});
	});

	// Searching as the filters change, 150 ms after the last change.
	let lastQuery = '';
	let lastSort: Sort | null = null;
	/** The search waiting out its 150 ms, which Enter runs at once. */
	let pending: { t: ReturnType<typeof setTimeout>; run: () => void } | null = null;
	$effect(() => {
		const i = info;
		const sort = searchState.sort;
		const tree = wire.tree;
		const bad = wire.errors.size > 0;
		const isReady = ready;
		const any = started;
		// Read so a lexicon becoming ready, or its definitions arriving, searches again.
		void searchEngine.lexicons[i?.name ?? ''];
		if (!i || !isReady || !dist) return;
		if (bad || !any) {
			// Unfinished or wrong: the last result stays, dimmed. Nothing asked for: none shows.
			lastQuery = '';
			return;
		}
		const query = JSON.stringify([i.name, tree, searchEngine.ready(i.name, true)]);
		if (query === lastQuery && sort !== lastSort && searchEngine.result) {
			lastSort = sort;
			void searchEngine.sort(sort);
			return;
		}
		if (query === lastQuery) return;
		const run = () => {
			pending = null;
			lastQuery = query;
			lastSort = sort;
			void searchEngine.search(i.name, tree, sort);
		};
		const t = setTimeout(run, 150);
		pending = { t, run };
		return () => {
			clearTimeout(t);
			if (pending?.run === run) pending = null;
		};
	});

	/**
	 * Enter in a filter's field searches at once and selects the field's text,
	 * as the builder's and Zyzzyva's Search do, so the next search is typed
	 * straight over it. Word lists are textareas, where Enter is a new line.
	 */
	function searchFromField(e: KeyboardEvent) {
		const t = e.target;
		if (e.key !== 'Enter' || e.isComposing || !(t instanceof HTMLInputElement)) return;
		if (t.type === 'checkbox' || t.type === 'radio') return;
		e.preventDefault();
		if (pending) {
			clearTimeout(pending.t);
			pending.run();
		}
		t.select();
	}

	// Kept 300 ms after each change, for the next visit and a reload.
	$effect(() => {
		void JSON.stringify(searchState.snapshot());
		if (db) searchState.saveSoon(db);
	});

	let status = $derived.by((): { text: string; tone: 'muted' | 'error' } | null => {
		if (!info) return null;
		const s = lexState;
		const mb = (n: number) => formatBytes(n);
		if (s?.kind === 'downloading') {
			return { text: s.part === 'core' ? `Downloading ${info.name} for searching: ${mb(s.received)}` : `Downloading ${info.name}’s definitions: ${mb(s.received)}`, tone: 'muted' };
		}
		if (s?.kind === 'preparing') return { text: `Preparing ${info.name} for searching…`, tone: 'muted' };
		if (s?.kind === 'offline') return { text: `Search needs ${info.name} on this device. Connect once to download it.`, tone: 'error' };
		if (s?.kind === 'failed') return { text: s.message, tone: 'error' };
		if (s?.kind === 'ready' && needDefinitions && !s.definitions && !online) return { text: `${info.name}’s definitions need a connection once.`, tone: 'muted' };
		return null;
	});

	let shownResult = $derived(started && searchEngine.result && searchEngine.result.lexicon === info?.name ? searchEngine.result : null);
	let countText = $derived(shownResult ? `${shownResult.count.toLocaleString()} ${shownResult.count === 1 ? 'word' : 'words'}` : '');
	let dimmed = $derived(wire.errors.size > 0 || searchEngine.searching);

	function filename(ext: 'txt' | 'csv'): string {
		const base = summaryName(searchState.lexicon, wire.tree).replace(/[^A-Za-z0-9 ._-]/gu, '_');
		return `${[...base].slice(0, 100).join('')}.${ext}`;
	}

	async function definitionsReady(): Promise<boolean> {
		if (!info || !db) return false;
		try {
			await searchEngine.ensure(db, info, { definitions: true });
			return searchEngine.ready(info.name, true);
		} catch {
			return false;
		}
	}

	function newCascade() {
		handToBuilder(searchState.lexicon, searchState.root);
		void goto('/cascades/new');
	}

	// Save Search… and Load Search…, as the builder has them: online only.
	let saveOpen = $state(false);
	let saveName = $state('');
	let saveMessage = $state<string | null>(null);
	let saveBusy = $state(false);
	let blocker = $derived(saveBlocker(searchState.root, wire.errors));

	async function save(overwrite = false, id = crypto.randomUUID()) {
		saveMessage = null;
		const body = { id, name: saveName, quiz_type: QUIZ, filters: wire.tree, overwrite };
		try {
			await sendWithRetry(() => api.post('/api/searches', body), { onBusy: (b) => (saveBusy = b) });
			saveOpen = false;
		} catch (e) {
			if (e instanceof ApiError && e.code === 'name_taken') {
				const ok = await confirmAction({
					title: `Replace your saved search “${saveName}”?`,
					body: 'The search saved under this name is replaced by this one.',
					action: 'Replace'
				});
				if (ok) await save(true, id);
			} else if (e instanceof ApiError && e.code === 'storage_limit') {
				const b = e.body as { used: number; limit: number; needed: number };
				saveMessage = `This search needs about ${formatBytes(b.needed)} of storage, and ${formatBytes(Math.max(0, b.limit - b.used))} is free.`;
			} else if (e instanceof ApiError && e.status === 400) {
				saveMessage = (e.body as { errors?: { message: string }[] })?.errors?.map((x) => x.message).join(' ') ?? 'Invalid.';
			} else saveMessage = 'Saving a search needs a connection.';
		}
	}

	interface SavedSummary {
		id: string;
		name: string;
		quiz_type: QuizType;
		word_list_entries: number;
	}
	let loadOpen = $state(false);
	let saved = $state<SavedSummary[]>([]);
	let loadMessage = $state<string | null>(null);

	async function openLoad() {
		loadOpen = true;
		loadMessage = null;
		try {
			saved = await api.get<SavedSummary[]>('/api/searches');
		} catch {
			loadMessage = 'Loading a saved search needs a connection.';
		}
	}

	async function load(s: SavedSummary) {
		loadMessage = 'Loading…';
		try {
			const full = await sendWithRetry(() => api.get<{ quiz_type: QuizType; filters: unknown }>(`/api/searches/${s.id}`));
			const loaded = fromWire(parseTree(full.filters), full.quiz_type);
			// Rows a list of words cannot have (Leave Value) are flagged, as the builder flags them.
			changeQuizType(loaded, QUIZ);
			changeLexicon(loaded, lexicons, searchState.lexicon);
			searchState.root = loaded;
			loadOpen = false;
		} catch {
			loadMessage = 'Could not load that search.';
		}
	}
</script>

{#snippet action(label: string, run: () => void, disabled = false)}
	<button
		type="button"
		class="flex h-10 w-full items-center rounded-sm px-3 text-left outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50"
		{disabled}
		onclick={() => {
			menuOpen = false;
			run();
		}}>{label}</button
	>
{/snippet}

<section class="mx-auto flex h-full min-h-0 w-full max-w-4xl flex-col" aria-label="Search" data-search>
	<h1 class="sr-only">Search</h1>
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="flex shrink-0 items-center gap-1" onkeydown={searchFromField}>
		{#if onclose}
			<Button type="button" size="icon-lg" variant="ghost" class="-ml-2" onclick={onclose} aria-label="Back to the quiz" title={closeHint} data-search-close>
				<ArrowLeftIcon class="size-5" />
			</Button>
		{/if}
		<div class="flex h-13 min-w-0 flex-1 items-center rounded-xl border border-input bg-card pr-1 pl-4 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
			<input
				bind:this={boxInput}
				bind:value={searchState.box.pattern}
				class="h-full min-w-0 flex-1 bg-transparent text-xl font-medium tracking-wide uppercase outline-none placeholder:font-normal placeholder:tracking-normal placeholder:text-muted-foreground placeholder:normal-case"
				placeholder="Letters to anagram"
				aria-label="Letters to anagram"
				aria-invalid={errors.has(searchState.box.key)}
				autocomplete="off"
				autocapitalize="none"
				autocorrect="off"
				spellcheck="false"
				enterkeyhint="search"
				data-search-box
			/>
			{#if searchState.box.pattern}
				<Button
					type="button"
					size="icon-lg"
					variant="ghost"
					class="text-muted-foreground"
					onclick={() => {
						searchState.box.pattern = '';
						boxInput?.focus();
					}}
					aria-label="Clear the letters"
					title="Clear the letters"><XIcon class="size-4.5" /></Button
				>
			{/if}
			<Button
				type="button"
				size="icon-lg"
				variant="ghost"
				class="relative"
				onclick={() => (filtersOpen = true)}
				aria-haspopup="dialog"
				aria-label={filterCount ? `Filters, ${filterCount} on` : 'Filters'}
				title="Filters"
				data-search-filters
			>
				<FiltersIcon class="size-5" />
				{#if filterCount}
					<span class="absolute top-0.5 right-0 min-w-4 rounded-full bg-primary px-1 text-center text-[11px]/4 font-semibold text-primary-foreground" aria-hidden="true"
						>{filterCount}</span
					>
				{/if}
			</Button>
		</div>
	</div>
	{#if dist}
		<TilePalette
			{dist}
			oninsert={(t) => {
				searchState.box.pattern += t;
				boxInput?.focus();
			}}
		/>
	{/if}
	{#if errors.get(searchState.box.key)}<p class="pt-2 text-sm text-destructive">{errors.get(searchState.box.key)}</p>{/if}
	{#if loadError}<p class="pt-2 text-sm text-destructive">{loadError}</p>{/if}
	{#if status}<p class="pt-2 text-sm {status.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'}" role="status" data-search-status>{status.text}</p>{/if}

	<div class="flex min-h-11 shrink-0 items-center gap-3 text-sm text-muted-foreground">
		<p class="min-w-0" aria-live="polite" title={shownResult ? `Found in ${shownResult.ms} ms` : undefined} data-search-count>
			{#if started && searchEngine.failure?.too_broad}
				<span class="text-destructive">This search is too broad to finish in time. Narrow it.</span>
			{:else if started && searchEngine.failure?.message && !searchEngine.failure.errors}
				<span class="text-destructive">{searchEngine.failure.message}</span>
			{:else if shownResult}
				{countText} in {shownResult.lexicon}
			{:else if info && !started}
				Searching {info.name}
			{/if}
		</p>
		{#if filterNote}
			<button type="button" class="shrink-0 {filterNote.tone} underline underline-offset-4" onclick={() => (filtersOpen = true)} data-search-filter-note>{filterNote.text}</button>
		{/if}
		<Popover.Root bind:open={menuOpen}>
			<Popover.Trigger>
				{#snippet child({ props })}
					<Button {...props} type="button" size="icon-lg" variant="ghost" class="-mr-2.5 ml-auto" aria-label="More" title="Lexicon, order, columns and more" data-search-more>
						<EllipsisIcon class="size-5" />
					</Button>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content align="end" class="max-h-(--bits-popover-content-available-height) gap-0 overflow-y-auto p-1" aria-label="More" data-search-menu>
				<label class="flex h-10 items-center gap-3 px-3">
					Lexicon
					<select
						id="search-lexicon"
						class="ml-auto h-8 min-w-0 rounded-md border bg-popover px-2"
						value={searchState.lexicon}
						onchange={(e) => setLexicon(e.currentTarget.value)}
					>
						{#each lexicons as l (l.name)}<option value={l.name}>{l.name}</option>{/each}
					</select>
				</label>
				<label class="flex h-10 items-center gap-3 px-3">
					Order
					<select class="ml-auto h-8 min-w-0 rounded-md border bg-popover px-2" bind:value={searchState.sort} data-search-sort>
						{#each SORTS as [v, l] (v)}<option value={v}>{l}</option>{/each}
					</select>
				</label>
				<button
					type="button"
					class="flex h-10 w-full shrink-0 items-center gap-2 rounded-sm px-3 text-left outline-none hover:bg-accent focus-visible:bg-accent"
					aria-expanded={columnsOpen}
					onclick={() => (columnsOpen = !columnsOpen)}
				>
					Columns
					<span class="ml-auto text-muted-foreground">{COLUMNS.filter(([c]) => searchState.columns[c]).length} of {COLUMNS.length}</span>
					<ChevronDownIcon class="size-4 text-muted-foreground {columnsOpen ? 'rotate-180' : ''}" />
				</button>
				{#if columnsOpen}
					<div class="grid pl-3" role="group" aria-label="Columns">
						{#each COLUMNS as [c, l] (c)}
							<label class="flex h-9 items-center gap-2 px-3"><input type="checkbox" class="size-4" bind:checked={searchState.columns[c]} /> {l}</label>
						{/each}
					</div>
				{/if}
				<div class="my-1 h-px shrink-0 bg-border" role="separator"></div>
				{@render action('Load Search…', openLoad)}
				{@render action(
					'Save Search…',
					() => {
						saveMessage = blocker;
						saveOpen = true;
					},
					!started
				)}
				{@render action('Download…', () => (downloadOpen = true), !shownResult || shownResult.count === 0)}
				{@render action('New cascade from this search', newCascade, !started || wire.errors.size > 0)}
			</Popover.Content>
		</Popover.Root>
	</div>

	{#if shownResult}
		<ResultList
			result={shownResult}
			columns={searchState.columns}
			sort={searchState.sort}
			{dimmed}
			scrollTop={searchState.scrollTop}
			onscroll={(t) => (searchState.scrollTop = t)}
		/>
	{:else if !started}
		<p class="text-sm text-muted-foreground">
			Type letters to see the words they make. <b class="font-medium text-foreground">?</b> is any one letter,
			<b class="font-medium text-foreground">[AB]</b> is A or B, and <b class="font-medium text-foreground">*</b> is any more letters.
		</p>
	{/if}
</section>

<Sheet.Root bind:open={filtersOpen}>
	<Sheet.Content side="bottom" class="mx-auto max-h-[calc(var(--app-height)*0.85)] max-w-2xl gap-3 rounded-t-2xl p-4 sm:border-x" data-search-sheet>
		<Sheet.Header class="min-h-8 flex-row items-center gap-3 p-0 pr-10">
			<Sheet.Title>Filters</Sheet.Title>
			{#if filterCount}
				<Button type="button" size="sm" variant="ghost" class="text-muted-foreground" onclick={() => (searchState.filters = newGroup('and'))}>Clear filters</Button>
			{/if}
		</Sheet.Header>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="min-h-0 overflow-y-auto" onkeydown={searchFromField}>
			<FilterGroup
				group={searchState.filters}
				root={searchState.filters}
				top
				quiet
				quizType={QUIZ}
				{ctx}
				{dist}
				{lexicons}
				lexicon={searchState.lexicon}
				{errors}
				defaultType="length"
			/>
		</div>
		<Button type="button" size="lg" class="w-full" onclick={() => (filtersOpen = false)} data-search-show>
			{shownResult && !dimmed ? `Show ${countText}` : 'Done'}
		</Button>
	</Sheet.Content>
</Sheet.Root>

<DownloadDialog bind:open={downloadOpen} {filename} onneeddefinitions={definitionsReady} />

<Dialog.Root bind:open={saveOpen}>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>Save Search</Dialog.Title>
			<Dialog.Description>Saves the filters only, never the results, so they work with any lexicon.</Dialog.Description>
		</Dialog.Header>
		<div class="grid gap-2">
			<Input bind:value={saveName} placeholder="Name" maxlength={100} />
			{#if saveMessage}<p class="text-sm text-destructive">{saveMessage}</p>{/if}
		</div>
		<Dialog.Footer>
			<Button type="button" onclick={() => save()} disabled={!!blocker || !saveName.trim() || saveBusy}>{saveBusy ? 'the server is busy' : 'Save'}</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={loadOpen}>
	<Dialog.Content>
		<Dialog.Header><Dialog.Title>Load Search</Dialog.Title></Dialog.Header>
		{#if loadMessage}<p class="text-sm">{loadMessage}</p>{/if}
		<ul class="grid max-h-96 gap-1 overflow-auto">
			{#each saved as s (s.id)}
				<li>
					<button type="button" class="w-full rounded px-2 py-1 text-left hover:bg-accent" onclick={() => load(s)}>
						{s.name}
						<span class="text-xs text-muted-foreground">· {QUIZ_TYPE_LABELS[s.quiz_type]}</span>
					</button>
				</li>
			{:else}
				<li class="text-sm text-muted-foreground">No saved searches yet.</li>
			{/each}
		</ul>
	</Dialog.Content>
</Dialog.Root>
