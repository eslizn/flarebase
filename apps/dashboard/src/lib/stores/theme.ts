import { get, writable } from 'svelte/store';

const STORAGE_KEY = 'flarebase_theme';

export type Theme = 'light' | 'dark';

let currentTheme: Theme = 'light';
export const themeStore = writable<Theme>(currentTheme);

export function getTheme(): Theme {
	return get(themeStore);
}

export function initTheme(): void {
	if (typeof window === 'undefined') return;

	try {
		const stored = localStorage.getItem(STORAGE_KEY) as Theme | null;
		if (stored === 'light' || stored === 'dark') {
			currentTheme = stored;
		} else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
			currentTheme = 'dark';
		}
	} catch {
		try {
			if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
				currentTheme = 'dark';
			}
		} catch {
			// Ignore environment errors and use default theme.
		}
	}

	syncTheme(currentTheme);
}

export function toggleTheme(): Theme {
	currentTheme = currentTheme === 'light' ? 'dark' : 'light';
	try {
		localStorage.setItem(STORAGE_KEY, currentTheme);
	} catch {
		// Ignore storage access errors.
	}
	syncTheme(currentTheme);
	return currentTheme;
}

export function setTheme(theme: Theme): void {
	currentTheme = theme;
	try {
		localStorage.setItem(STORAGE_KEY, theme);
	} catch {
		// Ignore storage access errors.
	}
	syncTheme(theme);
}

function applyTheme(theme: Theme): void {
	document.documentElement.setAttribute('data-theme', theme);
}

function syncTheme(theme: Theme): void {
	currentTheme = theme;
	themeStore.set(theme);
	applyTheme(theme);
}
