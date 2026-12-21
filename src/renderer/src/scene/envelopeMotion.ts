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

export const PACKET_SIZE = 6;
export const PACKET_FADE_IN_MS = 90;
export const PACKET_RING_MIN_H = 3;
export const PACKET_RING_MAX_H = 10;
export const PACKET_TRAIL_ALPHAS = [0.7, 0.45, 0.2] as const;
export const PACKET_TRAIL_LAG_MS = 40;
export const PACKET_TRAIL_SPACING_PX = 5;
export const PACKET_TRAIL_MIN_BACK_PX = 3.5;

export interface EnvelopeFrame {
  phase: 'flight' | 'burst';
  x: number;
  y: number;
  alpha: number;
  rotation: number;
  burstRadius: number;
}

export interface HubPacketTailDot {
  x: number;
  y: number;
  alpha: number;
}

export interface HubPacketRingFrame {
  halfSize: number;
  alpha: number;
}

export interface HubPacketFrame {
  phase: 'flight' | 'burst';
  x: number;
  y: number;
  alpha: number;
  tail: HubPacketTailDot[];
  launchRing: HubPacketRingFrame | null;
  landingRing: HubPacketRingFrame | null;
}

/** Quadratic ease-in-out matching munder-difflin's MessageEnvelope glide. */
export function easeInOutQuad(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5 ? 2 * clamped * clamped : 1 - (-2 * clamped + 2) ** 2 / 2;
}

/** Quadratic ease-out for hub signal packets (fires briskly from the rack, settles cleanly without 60Hz strobe). */
export function easeOutQuad(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - (1 - clamped) * (1 - clamped);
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

/**
 * Pure frame computation for a hub notice signal packet: straight ease-out chord from the
 * Hub server rack with a closing 3-dot pixel trail (dropped under `prefers-reduced-motion`)
 * and whole-pixel expanding square rings at launch (rack) and landing (recipient).
 */
export function computeHubPacketFrame(
  env: Pick<
    FlyingEnvelope,
    'startX' | 'startY' | 'endX' | 'endY' | 'elapsedMs' | 'flightMs' | 'sparkleMs'
  >,
  reducedMotion = false,
): HubPacketFrame {
  const flightMs = Math.max(1, env.flightMs);
  const ringMs = Math.max(1, env.sparkleMs);
  const elapsed = Math.max(0, env.elapsedMs);

  let launchRing: HubPacketRingFrame | null = null;
  if (elapsed < ringMs) {
    const lt = Math.max(0, Math.min(1, elapsed / ringMs));
    launchRing = {
      halfSize: Math.round(PACKET_RING_MIN_H + (PACKET_RING_MAX_H - PACKET_RING_MIN_H) * lt),
      alpha: Math.max(0, 1 - lt),
    };
  }

  if (elapsed < flightMs) {
    const dx = env.endX - env.startX;
    const dy = env.endY - env.startY;
    const len = Math.hypot(dx, dy);
    const ux = len > 0 ? dx / len : 0;
    const uy = len > 0 ? dy / len : 0;
    const t = Math.max(0, Math.min(1, elapsed / flightMs));
    const d = len * easeOutQuad(t);
    const alpha = Math.min(1, elapsed / PACKET_FADE_IN_MS);

    const tail: HubPacketTailDot[] = [];
    if (!reducedMotion && len > 0) {
      for (let i = 1; i <= PACKET_TRAIL_ALPHAS.length; i += 1) {
        const laggedT = Math.max(0, Math.min(1, (elapsed - PACKET_TRAIL_LAG_MS * i) / flightMs));
        const lag = d - len * easeOutQuad(laggedT);
        const back = Math.min(PACKET_TRAIL_SPACING_PX * i, lag);
        if (back >= PACKET_TRAIL_MIN_BACK_PX && d - back >= 0) {
          tail.push({
            x: Math.round(env.startX + ux * (d - back)),
            y: Math.round(env.startY + uy * (d - back)),
            alpha: (PACKET_TRAIL_ALPHAS[i - 1] ?? 0.2) * alpha,
          });
        }
      }
    }

    return {
      phase: 'flight',
      x: Math.round(env.startX + ux * d),
      y: Math.round(env.startY + uy * d),
      alpha,
      tail,
      launchRing,
      landingRing: null,
    };
  }

  const bt = Math.max(0, Math.min(1, (elapsed - flightMs) / ringMs));
  const alpha = Math.max(0, 1 - bt);
  return {
    phase: 'burst',
    x: Math.round(env.endX),
    y: Math.round(env.endY),
    alpha,
    tail: [],
    launchRing,
    landingRing: {
      halfSize: Math.round(PACKET_RING_MIN_H + (PACKET_RING_MAX_H - PACKET_RING_MIN_H) * bt),
      alpha,
    },
  };
}
