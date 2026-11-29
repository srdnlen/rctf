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
    fill="currentColor"
    d="M12 2l5 6.5h-2.5L19 14h-3l4.5 6h-17L8 14H5l4.5-5.5H7z"
  /><rect
    x="10.75"
    y="20"
    width="2.5"
    height="2.5"
    rx=".5"
    fill="currentColor"
  />
</svg>
