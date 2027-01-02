export default function BrandMark(props: { class?: string }) {
  return (
    <span class={`brand-mark ${props.class || ''}`} aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="none">
        <path
          d="M13 36.5c5.2 0 5-12.5 10.2-12.5s4.8 18.5 10 18.5 5-25 10.2-25 4.8 12.5 10 12.5"
          stroke="currentColor"
          stroke-width="5.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </span>
  );
}
