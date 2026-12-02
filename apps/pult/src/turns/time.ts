/** A turn's time on the machine's clock, as a schedule's is written: "1 Dec 09:12", with its year when it is not this one's. */
export function turnTime(iso: string, now: Date): string {
  const at = new Date(iso);
  const date = at.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${date} ${at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}
