export type EqPresetId = 'flat' | 'bass' | 'vocal' | 'treble' | 'night' | 'custom';

export interface EqConfig {
  preset: EqPresetId;
  gains: [number, number, number, number, number];
}

export const EQ_BANDS = [
  { freq: 60, label: '60Hz' },
  { freq: 230, label: '230Hz' },
  { freq: 910, label: '910Hz' },
  { freq: 3600, label: '3.6kHz' },
  { freq: 14000, label: '14kHz' }
] as const;

export const EQ_PRESETS: Record<Exclude<EqPresetId, 'custom'>, { label: string; gains: [number, number, number, number, number] }> = {
  flat: { label: 'Flat (Off)', gains: [0, 0, 0, 0, 0] },
  bass: { label: 'Bass Boost', gains: [6, 4, 0, 1, 2] },
  vocal: { label: 'Vocal Clarity', gains: [-2, 1, 4, 3, 1] },
  treble: { label: 'Treble Sparkle', gains: [0, 0, 1, 4, 6] },
  night: { label: 'Late Night', gains: [3, 1, -2, -1, -3] }
};

const EQ_STORAGE_KEY = 'pulsewrap_desktop_eq';

export function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function loadEqConfig(): EqConfig {
  try {
    const raw = localStorage.getItem(EQ_STORAGE_KEY);
    if (!raw) return { preset: 'flat', gains: [0, 0, 0, 0, 0] };
    const parsed = JSON.parse(raw) as Partial<EqConfig>;
    if (
      parsed &&
      Array.isArray(parsed.gains) &&
      parsed.gains.length === 5 &&
      parsed.gains.every((g) => typeof g === 'number' && Number.isFinite(g))
    ) {
      const preset = parsed.preset && (parsed.preset === 'custom' || parsed.preset in EQ_PRESETS)
        ? parsed.preset
        : 'flat';
      return {
        preset,
        gains: parsed.gains.map((g) => Math.max(-12, Math.min(12, g))) as EqConfig['gains']
      };
    }
  } catch {
    // ignore
  }
  return { preset: 'flat', gains: [0, 0, 0, 0, 0] };
}

export function saveEqConfig(config: EqConfig): void {
  try {
    localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // ignore
  }
}

interface AttachedEqGraph {
  ctx: AudioContext;
  filters: BiquadFilterNode[];
}

const attachedGraphs = new WeakMap<HTMLAudioElement, AttachedEqGraph>();

/**
 * Strictly opt-in Web Audio 5-band EQ for desktop browsers.
 * Never attaches on iOS or while flat/off so background audio on iPhone is never affected.
 */
export function applyEqToAudioElement(audio: HTMLAudioElement, config: EqConfig): boolean {
  if (isIOSDevice()) return false;
  const allZero = config.preset === 'flat' && config.gains.every((g) => g === 0);
  let graph = attachedGraphs.get(audio);

  if (!graph) {
    if (allZero) return true;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return false;
    try {
      audio.crossOrigin = 'anonymous';
      const ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(audio);
      const filters = EQ_BANDS.map((band, idx) => {
        const node = ctx.createBiquadFilter();
        node.type = idx === 0 ? 'lowshelf' : idx === EQ_BANDS.length - 1 ? 'highshelf' : 'peaking';
        node.frequency.value = band.freq;
        node.Q.value = 1.0;
        node.gain.value = config.gains[idx];
        return node;
      });
      let prev: AudioNode = source;
      for (const f of filters) {
        prev.connect(f);
        prev = f;
      }
      prev.connect(ctx.destination);
      graph = { ctx, filters };
      attachedGraphs.set(audio, graph);
    } catch {
      return false;
    }
  }

  for (let i = 0; i < graph.filters.length; i++) {
    graph.filters[i].gain.value = config.gains[i];
  }
  if (graph.ctx.state === 'suspended') {
    void graph.ctx.resume().catch(() => {});
  }
  return true;
}

export function resumeEqContextIfAttached(audio: HTMLAudioElement): void {
  const graph = attachedGraphs.get(audio);
  if (graph && graph.ctx.state === 'suspended') {
    void graph.ctx.resume().catch(() => {});
  }
}
