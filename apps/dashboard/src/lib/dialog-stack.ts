const openLayers: symbol[] = [];

const FOCUSABLE_SELECTOR =
	'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function registerDialogLayer(id: symbol): () => void {
	openLayers.push(id);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		const index = openLayers.lastIndexOf(id);
		if (index !== -1) {
			openLayers.splice(index, 1);
		}
	};
}

export function isTopDialogLayer(id: symbol): boolean {
	return openLayers.length === 0 || openLayers[openLayers.length - 1] === id;
}

export function trapFocusInContainer(
	container: HTMLElement | null | undefined,
	event: KeyboardEvent,
): void {
	if (event.key !== 'Tab' || !container) return;

	const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
		(el) => el.getAttribute('aria-hidden') !== 'true' && !el.closest('[inert]'),
	);

	if (focusable.length === 0) {
		event.preventDefault();
		container.focus();
		return;
	}

	const first = focusable[0];
	const last = focusable[focusable.length - 1];
	const active = typeof document !== 'undefined' ? document.activeElement : null;

	if (event.shiftKey) {
		if (active === first || !active || !container.contains(active)) {
			event.preventDefault();
			last.focus();
		}
		return;
	}

	if (active === last || !active || !container.contains(active)) {
		event.preventDefault();
		first.focus();
	}
}
