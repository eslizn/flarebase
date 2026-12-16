import { render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	let currentState = {
		schema: {
			accounts: {
				managedByPlugin: true,
				pluginName: 'billing-plugin',
				fields: { id: { type: 'string' } },
			},
			legacy_plugin_table: {
				managedByPlugin: true,
				fields: { id: { type: 'string' } },
			},
			posts: {
				fields: { id: { type: 'string' } },
			},
		},
		loading: false,
		error: null,
	};

	return {
		schemaStore: {
			subscribe(run: (value: typeof currentState) => void) {
				run(currentState);
				return () => undefined;
			},
		},
	};
});

vi.mock('$lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

import SchemaTab from './SchemaTab.svelte';

describe('SchemaTab plugin banner', () => {
	it('renders the pluginName for plugin-managed tables instead of boolean text', () => {
		render(SchemaTab, { props: { tableName: 'accounts' } });
		expect(screen.getByText('billing-plugin')).toBeInTheDocument();
		expect(screen.queryByText(/^true$/)).not.toBeInTheDocument();
	});

	it('falls back cleanly when pluginName is omitted on a plugin-managed table', () => {
		render(SchemaTab, { props: { tableName: 'legacy_plugin_table' } });
		expect(screen.getByText(/Managed by a plugin\./)).toBeInTheDocument();
		expect(screen.queryByText(/^true$/)).not.toBeInTheDocument();
	});

	it('renders the default flarebase.config.ts banner for non-plugin tables', () => {
		render(SchemaTab, { props: { tableName: 'posts' } });
		expect(screen.getByText('flarebase.config.ts')).toBeInTheDocument();
	});
});
