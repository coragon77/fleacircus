import { Container, Graphics } from 'pixi.js';
import {
  ENVELOPE_H,
  ENVELOPE_W,
  PACKET_TRAIL_ALPHAS,
  computeEnvelopeFrame,
  computeHubPacketFrame,
} from './envelopeMotion.js';
import type { EnvelopeVariant, FlyingEnvelope } from './floorSim.js';

const OUTLINE_COLOR = 0x1a1320;
const CREAM_HIGHLIGHT = 0xfff8e7;
const BURST_COLOR = 0xdcab3c; // TOKENS.lemon — unmistakable arrival sparkle ring for letters

/** Draw a crisp pixel-aligned hollow square frame into `g` (4 non-overlapping edge bars). */
function drawSquareFrame(
  g: Graphics,
  halfSize: number,
  thickness: number,
  color: number,
  alpha: number,
): void {
  const span = 2 * halfSize;
  const innerH = Math.max(0, span - 2 * thickness);
  g.rect(-halfSize, -halfSize, span, thickness).fill({ color, alpha });
  g.rect(-halfSize, halfSize - thickness, span, thickness).fill({ color, alpha });
  if (innerH > 0) {
    g.rect(-halfSize, -halfSize + thickness, thickness, innerH).fill({ color, alpha });
    g.rect(halfSize - thickness, -halfSize + thickness, thickness, innerH).fill({ color, alpha });
  }
}

/** Redraw the expanding square hub ring (2 px sky frame + 1 px ink rim at 55% for Day carpet). */
function drawHubSquareRing(g: Graphics, halfSize: number, fillColor: number): void {
  g.clear();
  drawSquareFrame(g, halfSize + 1, 1, OUTLINE_COLOR, 0.55);
  drawSquareFrame(g, halfSize, 2, fillColor, 1);
}

/**
 * Self-contained Pixi display node for one in-flight mail envelope or hub signal packet
 * (static geometry drawn once at creation; per-frame work only updates transforms, alphas,
 * and integer-stepped arrival/launch rings).
 * Envelope visual design & motion ported from munder-difflin's MessageEnvelope.ts (MIT, © 2026 Chaitanya Giri).
 */
export class EnvelopeRenderNode {
  readonly container: Container;
  private readonly variant: EnvelopeVariant;
  private readonly fillColor: number;

  // Letter ('envelope') display nodes
  private readonly body: Graphics | null = null;
  private readonly burst: Graphics | null = null;

  // Hub signal packet ('hub_packet') display nodes
  private readonly packetHead: Graphics | null = null;
  private readonly packetTail: Graphics[] = [];
  private readonly launchRing: Graphics | null = null;
  private readonly landingRing: Graphics | null = null;
  private lastLaunchHalf = -1;
  private lastLandingHalf = -1;

  constructor(fillColor: number, variant: EnvelopeVariant = 'envelope') {
    this.variant = variant;
    this.fillColor = fillColor;
    this.container = new Container();
    this.container.eventMode = 'none';

    if (variant === 'hub_packet') {
      this.launchRing = new Graphics();
      this.launchRing.visible = false;
      this.container.addChild(this.launchRing);

      this.landingRing = new Graphics();
      this.landingRing.visible = false;
      this.container.addChild(this.landingRing);

      for (let i = 0; i < PACKET_TRAIL_ALPHAS.length; i += 1) {
        const dot = new Graphics();
        dot
          .rect(-2, -2, 4, 4)
          .fill({ color: OUTLINE_COLOR, alpha: 0.45 })
          .rect(-1, -1, 2, 2)
          .fill({ color: fillColor, alpha: 1 });
        dot.visible = false;
        this.packetTail.push(dot);
        this.container.addChild(dot);
      }

      // 6x6 native pixel block: 1px ink outline, 4x4 skyPlate core, 1px cream top-left highlight.
      this.packetHead = new Graphics();
      this.packetHead
        .rect(-3, -3, 6, 6)
        .fill({ color: OUTLINE_COLOR })
        .rect(-2, -2, 4, 4)
        .fill({ color: fillColor })
        .rect(-2, -2, 1, 1)
        .fill({ color: CREAM_HIGHLIGHT });
      this.packetHead.visible = false;
      this.container.addChild(this.packetHead);
      return;
    }

    // Centered 12x8 pixel envelope with inset 1px ink outline (alignment 1 -> exact 12x8 native
    // / 36x24 screen footprint at 3x) and crisp V-flap pivoting cleanly around (0, 0).
    const hw = ENVELOPE_W / 2;
    const hh = ENVELOPE_H / 2;
    this.body = new Graphics();
    this.body
      .rect(-hw, -hh, ENVELOPE_W, ENVELOPE_H)
      .fill({ color: fillColor })
      .stroke({ color: OUTLINE_COLOR, width: 1, alignment: 1 });
    this.body
      .moveTo(-hw, -hh)
      .lineTo(0, hh - 3)
      .lineTo(hw, -hh)
      .stroke({ color: OUTLINE_COLOR, width: 1 });
    this.container.addChild(this.body);

    this.burst = new Graphics();
    this.burst.visible = false;
    this.container.addChild(this.burst);
  }

  sync(env: FlyingEnvelope, reducedMotion: boolean): void {
    if (this.variant === 'hub_packet') {
      const frame = computeHubPacketFrame(env, reducedMotion);
      this.container.position.set(0, 0);
      this.container.alpha = 1;

      if (this.launchRing) {
        if (frame.launchRing) {
          if (frame.launchRing.halfSize !== this.lastLaunchHalf) {
            drawHubSquareRing(this.launchRing, frame.launchRing.halfSize, this.fillColor);
            this.lastLaunchHalf = frame.launchRing.halfSize;
          }
          this.launchRing.position.set(Math.round(env.startX), Math.round(env.startY));
          this.launchRing.alpha = frame.launchRing.alpha;
          this.launchRing.visible = true;
        } else {
          this.launchRing.visible = false;
        }
      }

      if (this.landingRing) {
        if (frame.landingRing) {
          if (frame.landingRing.halfSize !== this.lastLandingHalf) {
            drawHubSquareRing(this.landingRing, frame.landingRing.halfSize, this.fillColor);
            this.lastLandingHalf = frame.landingRing.halfSize;
          }
          this.landingRing.position.set(frame.x, frame.y);
          this.landingRing.alpha = frame.landingRing.alpha;
          this.landingRing.visible = true;
        } else {
          this.landingRing.visible = false;
        }
      }

      if (frame.phase === 'flight') {
        for (let i = 0; i < this.packetTail.length; i += 1) {
          const dotNode = this.packetTail[i];
          const dot = frame.tail[i];
          if (!dotNode) continue;
          if (dot) {
            dotNode.position.set(dot.x, dot.y);
            dotNode.alpha = dot.alpha;
            dotNode.visible = true;
          } else {
            dotNode.visible = false;
          }
        }
        if (this.packetHead) {
          this.packetHead.position.set(frame.x, frame.y);
          this.packetHead.alpha = frame.alpha;
          this.packetHead.visible = true;
        }
        return;
      }

      for (const dotNode of this.packetTail) dotNode.visible = false;
      if (this.packetHead) this.packetHead.visible = false;
      return;
    }

    const frame = computeEnvelopeFrame(env, reducedMotion);
    this.container.position.set(frame.x, frame.y);
    this.container.alpha = frame.alpha;

    if (frame.phase === 'flight') {
      if (this.body) {
        this.body.visible = true;
        this.body.rotation = frame.rotation;
      }
      if (this.burst) this.burst.visible = false;
      return;
    }

    if (this.body) this.body.visible = false;
    if (this.burst) {
      this.burst.visible = true;
      this.burst.clear();
      // Apply alpha once via container.alpha so fade stays linear (1 -> 0).
      this.burst.circle(0, 0, frame.burstRadius).stroke({ color: BURST_COLOR, width: 2, alpha: 1 });
    }
  }

  destroy(): void {
    this.container.destroy({ children: true, context: true });
  }
}
