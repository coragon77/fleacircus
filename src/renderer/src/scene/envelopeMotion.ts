import type { FlyingEnvelope } from './floorSim.js';

export const ENVELOPE_W = 12;
export const ENVELOPE_H = 8;
export const ARC_LIFT = 26; // native px loft above travel chord (~78 screen px at 3x)
export const FADE_IN_MS = 140;
export const FADE_OUT_MS = 220;
export const WOBBLE_FREQ_RAD_PER_SEC = 6;
export const WOBBLE_AMP_RAD = 0.12; // gentle ±7° paper flutter
export const BURST_MIN_R = 2.5;
export const BURST_DELTA_R = 9; // expands to 11.5 native px (~34.5 screen px at 3x)

export interface EnvelopeFrame {
  phase: 'flight' | 'burst';
  x: number;
  y: number;
  alpha: number;
  rotation: number;
  burstRadius: number;
}

/** Quadratic ease-in-out matching munder-difflin's MessageEnvelope glide. */
export function easeInOutQuad(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5 ? 2 * clamped * clamped : 1 - (-2 * clamped + 2) ** 2 / 2;
}

/**
 * Pure frame computation for a flying pixel envelope (flight arc + gentle paper wobble,
 * transitioning into an expanding arrival ring). Respects `prefers-reduced-motion` by
 * removing vertical arc lift and wobble while keeping direction and arrival ring legible.
 */
export function computeEnvelopeFrame(
  env: Pick<
    FlyingEnvelope,
    'startX' | 'startY' | 'endX' | 'endY' | 'elapsedMs' | 'flightMs' | 'sparkleMs'
  >,
  reducedMotion = false,
): EnvelopeFrame {
  const flightMs = Math.max(1, env.flightMs);
  if (env.elapsedMs < flightMs) {
    const t = Math.max(0, Math.min(1, env.elapsedMs / flightMs));
    const e = easeInOutQuad(t);
    const x = env.startX + (env.endX - env.startX) * e;
    const lift = reducedMotion ? 0 : -ARC_LIFT * Math.sin(Math.PI * e);
    const y = env.startY + (env.endY - env.startY) * e + lift;

    const fadeIn = Math.min(1, Math.max(0, env.elapsedMs) / FADE_IN_MS);
    const remainingMs = flightMs - env.elapsedMs;
    const fadeOut =
      remainingMs < FADE_OUT_MS ? Math.max(0, remainingMs / Math.min(FADE_OUT_MS, flightMs)) : 1;
    const alpha = Math.min(fadeIn, fadeOut);
    const rotation = reducedMotion
      ? 0
      : Math.sin((env.elapsedMs / 1000) * WOBBLE_FREQ_RAD_PER_SEC) * WOBBLE_AMP_RAD;

    return {
      phase: 'flight',
      x: Math.round(x),
      y: Math.round(y),
      alpha,
      rotation,
      burstRadius: 0,
    };
  }

  const burstMs = Math.max(1, env.sparkleMs);
  const bt = Math.max(0, Math.min(1, (env.elapsedMs - flightMs) / burstMs));
  return {
    phase: 'burst',
    x: Math.round(env.endX),
    y: Math.round(env.endY),
    alpha: Math.max(0, 1 - bt),
    rotation: 0,
    burstRadius: BURST_MIN_R + bt * BURST_DELTA_R,
  };
}
