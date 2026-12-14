<script lang="ts">
	interface Props {
		path: string;
		alt?: string;
		class?: string;
	}

	let { path, alt = '', class: className = '' }: Props = $props();
</script>

<img src={path} {alt} class={className} data-testid="mock-auth-image" />
