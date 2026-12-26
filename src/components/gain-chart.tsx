import { polylinePoints } from "../lib/format";

export function GainChart({ values, invested }: { values: number[]; invested: number }) {
  if (values.length < 2) return null;
  const max = Math.max(invested, ...values, 1);
  const width = 640;
  const height = 150;
  const points = polylinePoints(values, max, width, 16, height);
  const line = polylinePoints([invested, invested], max, width, 16, height);
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Invested amount over time, ending at current value"
      className="h-36 w-full overflow-visible"
    >
      <polyline points={line} fill="none" stroke="var(--color-on-ink-pace)" strokeDasharray="5 5" />
      <polyline points={points} fill="none" stroke="var(--color-on-ink)" strokeWidth="2" />
    </svg>
  );
}
