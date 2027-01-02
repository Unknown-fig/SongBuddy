export default function EqualizerBars(props: { class?: string; paused?: boolean }) {
  return (
    <span class={`eq-bars ${props.class || ''}`} classList={{ paused: props.paused }} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
