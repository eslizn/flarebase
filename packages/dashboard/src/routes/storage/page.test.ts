import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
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

	it('lists and links buckets without requesting statistics', async () => {
		mocks.apiFetch.mockResolvedValueOnce({ buckets: ['avatars', 'docs'] })
			.mockResolvedValue({ totalObjects: 0, totalSize: 0 });
		render(StoragePage);

		expect(await screen.findByRole('link', { name: /avatars/i })).toHaveAttribute('href', '/admin/storage/avatars');
		expect(mocks.apiFetch.mock.calls).toEqual([['data/storage/buckets']]);
		expect(within(screen.getByRole('group', { name: 'docs' })).getByRole('link')).toHaveAttribute('href', '/admin/storage/docs');
		expect(screen.queryByRole('button', { name: /create bucket/i })).not.toBeInTheDocument();
	});

	it('only scans selected buckets, independently and once per pending request', async () => {
		let finish!: (stats: { totalObjects: number; totalSize: number }) => void;
		const pending = new Promise<{ totalObjects: number; totalSize: number }>((resolve) => { finish = resolve; });
		mocks.apiFetch.mockResolvedValueOnce({ buckets: ['avatars', 'docs', 'archive'] })
			.mockReturnValueOnce(pending)
			.mockResolvedValueOnce({ totalObjects: 1, totalSize: 32 });

		render(StoragePage);
		const avatars = within(await screen.findByRole('group', { name: 'avatars' }));
		const docs = within(screen.getByRole('group', { name: 'docs' }));
		const scan = avatars.getByRole('button', { name: 'Calculate stats' });
		await fireEvent.click(scan);
		expect(scan).toBeDisabled();
		await fireEvent.click(scan);
		expect(docs.getByRole('link')).toHaveAttribute('href', '/admin/storage/docs');
		await fireEvent.click(docs.getByRole('button', { name: 'Calculate stats' }));
		expect(await docs.findByText('1 file')).toBeInTheDocument();
		expect(scan).toBeDisabled();

		finish({ totalObjects: 12, totalSize: 1024 });
		expect(await avatars.findByText('12 files')).toBeInTheDocument();
		expect(avatars.getByText('1.0 KB')).toBeInTheDocument();
		expect(mocks.apiFetch.mock.calls).toEqual([
			['data/storage/buckets'], ['data/storage/buckets/avatars/stats'], ['data/storage/buckets/docs/stats'],
		]);
	});

	it('shows a failed calculation in its card and permits explicit retry and refresh', async () => {
		mocks.apiFetch.mockResolvedValueOnce({ buckets: ['docs', 'avatars'] })
			.mockRejectedValueOnce(new Error('stats unavailable'))
			.mockResolvedValueOnce({ totalObjects: 0, totalSize: 0 })
			.mockResolvedValueOnce({ totalObjects: 1, totalSize: 64 });
		render(StoragePage);
		const docs = within(await screen.findByRole('group', { name: 'docs' }));
		const avatars = within(screen.getByRole('group', { name: 'avatars' }));
		await fireEvent.click(docs.getByRole('button', { name: 'Calculate stats' }));
		expect(await docs.findByText(/stats unavailable/i)).toBeInTheDocument();
		expect(avatars.queryByText(/stats unavailable/i)).not.toBeInTheDocument();
		expect(avatars.getByRole('button', { name: 'Calculate stats' })).toBeEnabled();
		await fireEvent.click(docs.getByRole('button', { name: 'Retry stats' }));
		expect(await docs.findByText('0 files')).toBeInTheDocument();
		expect(docs.getByText('0 B')).toBeInTheDocument();
		await fireEvent.click(docs.getByRole('button', { name: 'Refresh stats' }));
		expect(await docs.findByText('1 file')).toBeInTheDocument();
		expect(docs.queryByText(/stats unavailable/i)).not.toBeInTheDocument();
		expect(mocks.toastError).not.toHaveBeenCalled();
		expect(mocks.apiFetch.mock.calls).toEqual([
			['data/storage/buckets'], ...Array(3).fill(['data/storage/buckets/docs/stats']),
		]);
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
