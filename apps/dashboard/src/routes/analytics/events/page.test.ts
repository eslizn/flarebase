import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	toastError: vi.fn(),
}));

vi.mock('#lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
}));

vi.mock('#lib/stores/toast.svelte', () => ({
	toastError: mocks.toastError,
}));

import EventsPage from './+page.svelte';

describe('analytics events page', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.toastError.mockReset();
		mocks.apiFetch.mockResolvedValue({ events: [] });
	});

	it('forwards exact Event Name filter alongside event type on search (C9.5)', async () => {
		render(EventsPage);

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith('data/analytics/events?range=24h&limit=100');
		});

		const eventTypeSelect = screen.getByLabelText('Event Type');
		const eventNameInput = screen.getByLabelText('Event Name');

		await fireEvent.change(eventTypeSelect, { target: { value: 'custom' } });
		await fireEvent.input(eventNameInput, { target: { value: 'purchase_completed' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Search' }));

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenLastCalledWith(
				'data/analytics/events?range=24h&limit=100&type=custom&event=purchase_completed',
			);
		});
	});
});
