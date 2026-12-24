import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	goto: vi.fn(),
	toastError: vi.fn(),
	schemaStore: {
		subscribe(run: (value: { schema: Record<string, unknown> }) => void) {
			run({ schema: { posts: {} } });
			return () => undefined;
		},
	},
}));

vi.mock('$app/navigation', () => ({
	goto: mocks.goto,
}));

vi.mock('#lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('#lib/stores/toast.svelte', () => ({
	toastError: mocks.toastError,
}));

vi.mock('#lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

import { generateCSV, inferTypes, parseCSV } from './csv';
import { describeActionError } from './error-messages';
import { normalizePostLoginPath } from './login-redirect';
import CommandPalette from './components/ui/CommandPalette.svelte';
import Input from './components/ui/Input.svelte';
import RowDetailPanel from './components/ui/RowDetailPanel.svelte';
import type { GridColumn } from './components/ui/DataGrid.svelte';

describe('Wave 6 dashboard regressions', () => {
	beforeEach(() => {
		mocks.goto.mockReset();
		mocks.toastError.mockReset();
	});

	it('normalizes post-login redirects safely without permitting external or scheme-relative targets', () => {
		expect(normalizePostLoginPath('https://evil.com/admin')).toBeNull();
		expect(normalizePostLoginPath('//evil.com/admin')).toBeNull();
		expect(normalizePostLoginPath('/\\evil.com/admin')).toBeNull();
		expect(normalizePostLoginPath('/admin\nevil')).toBeNull();
		expect(normalizePostLoginPath('///evil.com/admin')).toBeNull();
		expect(normalizePostLoginPath('/not-admin')).toBeNull();
		expect(normalizePostLoginPath('/admin/auth?foo=1#bar')).toBe('/admin/auth?foo=1#bar');
		expect(normalizePostLoginPath(new URL('http://localhost/admin/auth?x=1#y'))).toBe('/admin/auth?x=1#y');
	});

	it('maps browser fetch network errors to an actionable FlareBase message', () => {
		const described = describeActionError(new TypeError('Failed to fetch'), 'Failed to load');
		expect(described).toContain('Could not reach the FlareBase server');
	});

	it('handles UTF-8 BOM, mid-field quotes, formula neutralization, and whitespace inference in csv.ts', () => {
		const parsed = parseCSV('\uFEFFname,bio\na"b,ok\n');
		expect(parsed.headers).toEqual(['name', 'bio']);
		expect(parsed.rows).toEqual([['a"b', 'ok']]);

		const exported = generateCSV(['a', 'b', 'c'], [{ a: ' =1+1', b: '\n=1+1', c: '+cmd' }]);
		expect(exported).toContain("' =1+1");
		expect(exported).toContain("'\n=1+1");
		expect(exported).toContain("'+cmd");

		expect(inferTypes(['a', 'b'], [['   ', '42']])).toEqual({
			a: 'text',
			b: 'number',
		});
	});

	it('keeps Save enabled on invalid JSON in RowDetailPanel and shows validation toast on submit', async () => {
		const onSave = vi.fn().mockResolvedValue(undefined);
		const columns: GridColumn[] = [
			{ key: 'id', label: 'ID', type: 'text', editable: false },
			{ key: 'metadata', label: 'Metadata', type: 'json' },
		];

		render(RowDetailPanel, {
			props: {
				open: true,
				row: { id: 'row-1', metadata: { ok: true } },
				columns,
				onClose: vi.fn(),
				onSave,
			},
		});

		await fireEvent.input(screen.getByLabelText('Metadata'), {
			target: { value: '{not-valid-json' },
		});

		const saveBtn = screen.getByRole('button', { name: 'Save Changes' });
		expect(saveBtn).toBeEnabled();

		await fireEvent.click(saveBtn);
		expect(onSave).not.toHaveBeenCalled();
		expect(mocks.toastError).toHaveBeenCalledWith('Invalid json value for Metadata');
	});

	it('advances CommandPalette selection by 1 per ArrowDown press and tolerates empty results', async () => {
		render(CommandPalette, {
			props: {
				open: true,
			},
		});

		const search = screen.getByPlaceholderText('Search pages, tables...');
		await fireEvent.keyDown(search, { key: 'ArrowDown' });
		await fireEvent.keyDown(search, { key: 'Enter' });

		// Index 0 is Overview, index 1 is Users (without double-increment skipping to Auth Settings).
		expect(mocks.goto).toHaveBeenCalledWith('/admin/auth');

		mocks.goto.mockReset();
		render(CommandPalette, {
			props: {
				open: true,
			},
		});
		const inputs = screen.getAllByPlaceholderText('Search pages, tables...');
		const emptySearch = inputs[inputs.length - 1];
		await fireEvent.input(emptySearch, { target: { value: 'zzzz-unmatched' } });
		await fireEvent.keyDown(emptySearch, { key: 'ArrowDown' });
		await fireEvent.keyDown(emptySearch, { key: 'Enter' });
		expect(mocks.goto).not.toHaveBeenCalled();
	});

	it('preserves string value in Input even when type is number', async () => {
		let current = '';
		const { getByLabelText } = render(Input, {
			props: {
				label: 'Numeric Field',
				type: 'number',
				value: current,
				oninput: (e: Event & { currentTarget: HTMLInputElement }) => {
					current = e.currentTarget.value;
				},
			},
		});

		const input = getByLabelText('Numeric Field') as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '42' } });
		expect(typeof current).toBe('string');
		expect(current).toBe('42');
		expect(() => current.trim()).not.toThrow();
	});
});
