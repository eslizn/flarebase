<script lang="ts">
	import { goto } from '$app/navigation';
	import { base } from '#lib/app-base';

	$effect(() => {
		goto(`${base}/database/tables`, { replaceState: true });
	});
</script>
