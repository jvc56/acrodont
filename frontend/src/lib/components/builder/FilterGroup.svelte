<script lang="ts">
	// An AND / OR group: its operator switch, its ordered children (rows and
	// nested groups), and drag-and-drop between groups (PLAN.md § Frontend →
	// FilterGroup). The top of the builder is one of these.
	import BracketsIcon from '@lucide/svelte/icons/brackets';
	import ListPlusIcon from '@lucide/svelte/icons/list-plus';
	import XIcon from '@lucide/svelte/icons/x';
	import GripVerticalIcon from '@lucide/svelte/icons/grip-vertical';
	import { Button } from '$lib/components/ui/button';
	import FilterRow from './FilterRow.svelte';
	import Self from './FilterGroup.svelte';
	import { newGroup, newRow, type GroupState } from '$lib/builder/form';
	import { insertAfter, moveNode, removeNode } from '$lib/builder/tree-ops';
	import type { CeilingContext, ConditionType, LexiconInfo, QuizType } from '$lib/filters';
	import type { Distribution } from '$lib/tiles';

	let {
		group,
		root,
		top = false,
		quiet = false,
		quizType,
		ctx,
		dist,
		lexicons,
		lexicon,
		errors,
		defaultType,
		onremove
	}: {
		group: GroupState;
		root: GroupState;
		top?: boolean;
		/** The Search page's: its top group shows AND / OR once there are two filters, and Add group once there is one. */
		quiet?: boolean;
		quizType: QuizType;
		ctx: CeilingContext | null;
		dist: Distribution | null;
		lexicons: LexiconInfo[];
		lexicon: string;
		errors: Map<number, string>;
		defaultType: ConditionType;
		onremove?: () => void;
	} = $props();

	let dropIndex = $state<number | null>(null);

	function addRowAfter(key: number) {
		insertAfter(root, key, newRow(defaultType, quizType, ctx));
	}

	function dragStart(e: DragEvent, key: number) {
		e.dataTransfer?.setData('application/x-acrodont-node', String(key));
		if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
		e.stopPropagation();
	}

	function drop(e: DragEvent, index: number) {
		e.preventDefault();
		e.stopPropagation();
		dropIndex = null;
		const key = Number(e.dataTransfer?.getData('application/x-acrodont-node'));
		if (key) moveNode(root, key, group.key, index);
	}
</script>

<div class="grid gap-2 {top ? '' : 'rounded-md border border-dashed p-2 pl-3'}" data-group-key={group.key}>
	{#if !quiet || group.children.length > 1}<div class="flex items-center gap-2">
		{#if !top}
			<span
				class="flex cursor-grab items-center rounded py-1 text-muted-foreground select-none hover:bg-muted hover:text-foreground active:cursor-grabbing"
				draggable="true"
				ondragstart={(e) => dragStart(e, group.key)}
				role="button"
				tabindex="-1"
				aria-label="Drag group"
			title="Drag group"><GripVerticalIcon class="size-4" aria-hidden="true" /></span
			>
		{/if}
		<div class="inline-flex overflow-hidden rounded-md border text-xs" role="radiogroup" aria-label="Group operator">
			{#each ['and', 'or'] as const as op (op)}
				<button
					type="button"
					role="radio"
					aria-checked={group.op === op}
					class="px-2 py-1 {group.op === op ? 'bg-primary text-primary-foreground' : ''}"
					onclick={() => (group.op = op)}>{op.toUpperCase()}</button
				>
			{/each}
		</div>
		<span class="text-xs text-muted-foreground">
			{#if quiet}{group.op === 'and' ? 'every filter must match' : 'any filter may match'}{:else}{group.op === 'and' ? 'every row must match' : 'any row may match'}{/if}
		</span>
		{#if !top}
			<Button
				type="button"
				size="icon-sm"
				variant="ghost"
				class="ml-auto text-muted-foreground hover:text-destructive"
				onclick={onremove}
				aria-label="Remove group"
				title="Remove group"><XIcon class="size-4" /></Button
			>
		{/if}
	</div>{/if}
	{#if errors.get(group.key)}<p class="text-sm text-destructive">{errors.get(group.key)}</p>{/if}

	{#each group.children as child, i (child.key)}
		<div
			class="h-1 rounded {dropIndex === i ? 'bg-primary' : ''}"
			role="presentation"
			ondragover={(e) => {
				e.preventDefault();
				dropIndex = i;
			}}
			ondragleave={() => (dropIndex = null)}
			ondrop={(e) => drop(e, i)}
		></div>
		{#if child.kind === 'row'}
			<FilterRow
				row={child}
				{quizType}
				{ctx}
				{dist}
				{lexicons}
				{lexicon}
				error={errors.get(child.key) ?? null}
				onaddrow={() => addRowAfter(child.key)}
				onremove={() => removeNode(root, child.key)}
				ondragstart={(e) => dragStart(e, child.key)}
			/>
		{:else}
			<Self
				group={child}
				{root}
				{quizType}
				{ctx}
				{dist}
				{lexicons}
				{lexicon}
				{errors}
				{defaultType}
				onremove={() => removeNode(root, child.key)}
			/>
		{/if}
	{/each}
	<div
		class="h-2 rounded {dropIndex === group.children.length ? 'bg-primary' : ''}"
		role="presentation"
		ondragover={(e) => {
			e.preventDefault();
			dropIndex = group.children.length;
		}}
		ondragleave={() => (dropIndex = null)}
		ondrop={(e) => drop(e, group.children.length)}
	></div>
	{#if top && group.children.length === 0}
		<p class="text-sm text-muted-foreground">{#if quiet}Narrow the words by length, hooks, part of speech and more.{:else}No filters: every word in the lexicon, or every leave for a Leave Value quiz.{/if}</p>
	{/if}
	<!-- Every group ends with these: a row's + adds a row below it, and a group is added here. -->
	<div class="flex flex-wrap gap-2">
		<Button type="button" size="sm" variant="outline" onclick={() => group.children.push(newRow(defaultType, quizType, ctx))}>
			<ListPlusIcon class="size-4" />{quiet ? 'Add filter' : 'Add row'}
		</Button>
		{#if !quiet || group.children.length > 0}<Button
			type="button"
			size="sm"
			variant="outline"
			onclick={() => group.children.push(newGroup(group.op === 'and' ? 'or' : 'and', [newRow(defaultType, quizType, ctx)]))}
		>
			<BracketsIcon class="size-4" />Add group
		</Button>{/if}
	</div>
</div>
