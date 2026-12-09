<script lang="ts">
	import { goto } from '$app/navigation';
	import { base } from '$lib/app-base';

	// Redirect to tables by default
	$effect(() => {
		goto(`${base}/database/tables`, { replaceState: true });
	});
</script>
