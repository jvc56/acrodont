// Heights come from app.css's --app-height and --app-min-height: in the
// installed app on Android `vh` and `dvh` are taller than the screen by the
// address bar it does not have, and a page of that height has its foot below
// the screen. No Chromium but Android's shows it, so the rule is what is tested.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = resolve(process.cwd(), 'src');

describe('screen heights', () => {
	it('are taken from app.css, never from vh or dvh', () => {
		const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.svelte') || f === 'app.html');
		expect(files.length).toBeGreaterThan(20);
		const own = files.filter((f) => /\d[dl]?vh\b|\bh-(screen|dvh|lvh)\b/.test(readFileSync(join(src, f), 'utf8')));
		expect(own).toEqual([]);
	});

	it('are svh in the installed app', () => {
		const css = readFileSync(join(src, 'app.css'), 'utf8');
		const installed = css.match(/@media \(display-mode: standalone\) \{\s*:root \{([^}]*)\}/)?.[1] ?? '';
		expect(installed).toMatch(/--app-height: 100svh;/);
		expect(installed).toMatch(/--app-min-height: 100svh;/);
	});
});
