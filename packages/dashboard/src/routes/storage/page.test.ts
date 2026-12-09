import { render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	toastError: vi.fn(),
}));

vi.mock('$lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('$lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
}));

vi.mock('$lib/stores/toast.svelte', () => ({
	toastError: mocks.toastError,
}));

import StoragePage from './+page.svelte';

describe('storage page', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.toastError.mockReset();
	});

	it('loads bucket cards and gracefully tolerates per-bucket stats failures without dev-mode create controls', async () => {
		mocks.apiFetch.mockImplementation((path: string) => {
			if (path === 'data/storage/buckets') {
				return Promise.resolve({ buckets: ['avatars', 'docs'] });
			}
			if (path === 'data/storage/buckets/avatars/stats') {
				return Promise.resolve({ totalObjects: 12, totalSize: 1024 });
			}
			if (path === 'data/storage/buckets/docs/stats') {
				return Promise.reject(new Error('stats unavailable'));
			}
			return Promise.resolve({});
		});

		render(StoragePage);

		expect(await screen.findByText('avatars')).toBeInTheDocument();
		expect(screen.getByText('docs')).toBeInTheDocument();
		await waitFor(() => {
			expect(screen.getByText('12 files')).toBeInTheDocument();
			expect(screen.getByText('1.0 KB')).toBeInTheDocument();
		});
		expect(screen.getByText('Browse files')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /\+ create bucket/i })).not.toBeInTheDocument();
		expect(mocks.toastError).not.toHaveBeenCalled();
	});

	it('shows helpful empty and error states', async () => {
		mocks.apiFetch.mockResolvedValueOnce({ buckets: [] });

		const { unmount } = render(StoragePage);
		expect(await screen.findByText('No buckets')).toBeInTheDocument();
		unmount();

		mocks.apiFetch.mockRejectedValueOnce(new Error('server down'));
		render(StoragePage);

		await waitFor(() => {
			expect(mocks.toastError).toHaveBeenCalledWith('server down');
		});
	});
});
