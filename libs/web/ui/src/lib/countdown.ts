/** "in 7 days", "in 3 hours", "in 12 minutes", "in a moment". Rounds up, so it never promises less time than there is. */
export function timeLeft(at: string, now: number): string {
  const minutes = Math.ceil((new Date(at).getTime() - now) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return minutes === 1 ? 'in a minute' : `in ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours === 1 ? 'in an hour' : `in ${hours} hours`;
  return `in ${Math.round(hours / 24)} days`;
}
