<script lang="ts">
  import type { SVGAttributes } from 'svelte/elements'

  type Props = SVGAttributes<SVGSVGElement>

  let { ...rest }: Props = $props()
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  width="1em"
  height="1em"
  viewBox="0 0 24 24"
  {...rest}
>
  <path
    fill="none"
    stroke="currentColor"
    stroke-linejoin="round"
    stroke-width="2"
    d="m12 3l2.7 5.6l6.1.8l-4.5 4.2l1.2 6.1L12 16.8l-5.5 2.9l1.2-6.1l-4.5-4.2l6.1-.8z"
  />
</svg>
