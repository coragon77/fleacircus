import { Container, Graphics } from 'pixi.js';
import { ENVELOPE_H, ENVELOPE_W, computeEnvelopeFrame } from './envelopeMotion.js';
import type { FlyingEnvelope } from './floorSim.js';

const OUTLINE_COLOR = 0x1a1320;
const BURST_COLOR = 0xdcab3c; // TOKENS.lemon — unmistakable arrival sparkle ring

/**
 * Self-contained Pixi display node for one in-flight mail envelope (drawn once at creation;
 * only transform/alpha and the short arrival ring update per frame).
 * Visual design & motion ported from munder-difflin's MessageEnvelope.ts (MIT, © 2026 Chaitanya Giri).
 */
export class EnvelopeRenderNode {
  readonly container: Container;
  private readonly body: Graphics;
  private readonly burst: Graphics;

  constructor(fillColor: number) {
    this.container = new Container();
    this.container.eventMode = 'none';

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
    const frame = computeEnvelopeFrame(env, reducedMotion);
    this.container.position.set(frame.x, frame.y);
    this.container.alpha = frame.alpha;

    if (frame.phase === 'flight') {
      this.body.visible = true;
      this.body.rotation = frame.rotation;
      this.burst.visible = false;
      return;
    }

    this.body.visible = false;
    this.burst.visible = true;
    this.burst.clear();
    // Apply alpha once via container.alpha so fade stays linear (1 -> 0).
    this.burst.circle(0, 0, frame.burstRadius).stroke({ color: BURST_COLOR, width: 2, alpha: 1 });
  }

  destroy(): void {
    this.container.destroy({ children: true, context: true });
  }
}
