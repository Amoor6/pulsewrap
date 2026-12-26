export interface ListeningSample {
  position: number;
  now: number;
  rate: number;
}

export function listenedSeconds(previous: ListeningSample | null, current: ListeningSample): number {
  if (!previous || previous.rate <= 0) return 0;
  const seconds = (current.position - previous.position) / previous.rate;
  const elapsed = (current.now - previous.now) / 1000;
  // Media progress keeps counting when iOS throttles timers and stops during stalls.
  // Discontinuities (such as a seek between samples) are not listening time.
  return seconds > 0 && seconds <= elapsed + 0.35 ? seconds : 0;
}
