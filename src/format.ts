export const fmt = (n: number) => n.toLocaleString("en-US");

// Like Steam: one decimal under 100 hours, none above.
export function formatPlaytime(minutes: number): string {
  const hours = minutes / 60;
  if (hours < 1) {
    return `${minutes} min`;
  }
  return `${hours < 100 ? Number(hours.toFixed(1)) : fmt(Math.round(hours))} h`;
}
