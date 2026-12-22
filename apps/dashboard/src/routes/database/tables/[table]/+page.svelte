<script lang="ts">
	import { page } from '$app/state';
	import TableDetailView from '$lib/components/database/TableDetailView.svelte';

	let tableName = $derived(page.params.table ?? '');
</script>

<TableDetailView {tableName} mode="tables" />
