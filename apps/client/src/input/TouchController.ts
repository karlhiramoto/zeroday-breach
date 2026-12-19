/**
 * Unified Mobile Touch + Desktop Mouse/Keyboard Controller for ZERO DAY BREACH.
 *
 * - Meatspace:
 *   - Tap friendly Operative to select (or select via HUD)
 *   - Tap enemy Operative / enemy or neutral Node -> ATTACK_TARGET
 *   - Tap ground -> MOVE_OPERATIVES; double-tap ground -> Rally all friendly operatives
 * - Cyberspace ([NET LENS]):
 *   - Tap/drag from friendly Node to conduit-connected target Node -> LAUNCH_DAEMON
 *   - Tap friendly Server Node -> selects it for Upgrade in HUD
 * - Cyber-Deck:
 *   - Armed ability -> tap anywhere on arena -> USE_ABILITY at (simX, simY) + nearest valid node
 * - Camera:
 *   - 1-finger empty drag / right-mouse drag / WASD -> pan
 *   - 2-finger pinch / mouse wheel -> zoom
 */

import {
  AbilityType,
  DaemonType,
  GameCommand,
  MapNode,
  Operative,
  SCALE,
  SimState,
  isOperativeVisibleToTeam,
} from '@zdb/sim';
import type { SceneManager } from '../render/SceneManager.js';

export interface TouchControllerHooks {
  getState(): SimState;
  getLocalPlayerId(): number;
  getLocalTeamId(): number;
  isInteractive(): boolean;
  isCyberLens(): boolean;
  toggleCyberLens(): void;
  getSelectedDaemon(): DaemonType;
  getArmedAbility(): AbilityType | null;
  clearArmedAbility(): void;
  onSelectNode(nodeId: number | null): void;
  onSelectOperatives(ids: number[]): void;
  getSelectedOperatives(): number[];
  issueCommand(cmd: GameCommand): void;
  onUserGesture(): void;
}

interface PointerRecord {
  x: number;
  y: number;
  startX: number;
  startY: number;
  button: number;
}

const DRAG_THRESHOLD_PX = 10;
const DOUBLE_TAP_MS = 320;
const PICK_RADIUS_TILES = 2.4;

export class TouchController {
  private readonly canvas: HTMLCanvasElement;
  private readonly scene: SceneManager;
  private readonly hooks: TouchControllerHooks;

  private readonly activePointers = new Map<number, PointerRecord>();
  private isDragging = false;
  private lastPinchDist = 0;
  private lastTapTime = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  private cyberSourceNodeId: number | null = null;
  private disposed = false;

  // Bound listeners for clean disposal
  private readonly onPointerDownBound: (e: PointerEvent) => void;
  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerUpBound: (e: PointerEvent) => void;
  private readonly onPointerCancelBound: (e: PointerEvent) => void;
  private readonly onWheelBound: (e: WheelEvent) => void;
  private readonly onContextMenuBound: (e: MouseEvent) => void;
  private readonly onKeyDownBound: (e: KeyboardEvent) => void;

  constructor(
    canvas: HTMLCanvasElement,
    scene: SceneManager,
    hooks: TouchControllerHooks
  ) {
    this.canvas = canvas;
    this.scene = scene;
    this.hooks = hooks;

    this.onPointerDownBound = (e) => this.handlePointerDown(e);
    this.onPointerMoveBound = (e) => this.handlePointerMove(e);
    this.onPointerUpBound = (e) => this.handlePointerUp(e);
    this.onPointerCancelBound = (e) => this.handlePointerCancel(e);
    this.onWheelBound = (e) => this.handleWheel(e);
    this.onContextMenuBound = (e) => e.preventDefault();
    this.onKeyDownBound = (e) => this.handleKeyDown(e);

    this.canvas.addEventListener('pointerdown', this.onPointerDownBound);
    window.addEventListener('pointermove', this.onPointerMoveBound);
    window.addEventListener('pointerup', this.onPointerUpBound);
    window.addEventListener('pointercancel', this.onPointerCancelBound);
    this.canvas.addEventListener('wheel', this.onWheelBound, { passive: false });
    this.canvas.addEventListener('contextmenu', this.onContextMenuBound);
    window.addEventListener('keydown', this.onKeyDownBound);
  }

  private handlePointerDown(e: PointerEvent): void {
    this.hooks.onUserGesture();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer events without capture support
    }

    this.activePointers.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      startX: e.clientX,
      startY: e.clientY,
      button: e.button,
    });

    if (this.activePointers.size === 1) {
      this.isDragging = false;
      // In Cyberspace, detect if starting a conduit swipe from a friendly node
      if (this.hooks.isInteractive() && this.hooks.isCyberLens()) {
        const hit = this.scene.screenToWorld(e.clientX, e.clientY);
        if (hit) {
          const node = this.pickNode(hit.simX, hit.simY);
          if (node && node.teamId === this.hooks.getLocalTeamId()) {
            this.cyberSourceNodeId = node.id;
          }
        }
      }
    } else if (this.activePointers.size === 2) {
      this.isDragging = true;
      this.cyberSourceNodeId = null;
      this.lastPinchDist = this.getTwoPointerDistance();
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    const rec = this.activePointers.get(e.pointerId);
    if (!rec) return;

    const prevX = rec.x;
    const prevY = rec.y;
    rec.x = e.clientX;
    rec.y = e.clientY;

    if (this.activePointers.size === 2) {
      const dist = this.getTwoPointerDistance();
      if (this.lastPinchDist > 0) {
        const delta = (this.lastPinchDist - dist) * 0.003;
        this.scene.zoomBy(delta);
      }
      this.lastPinchDist = dist;
      return;
    }

    const totalMove = Math.hypot(rec.x - rec.startX, rec.y - rec.startY);
    if (totalMove > DRAG_THRESHOLD_PX) {
      // If swiping between nodes in Cyberspace, don't pan camera
      if (this.cyberSourceNodeId !== null && this.hooks.isCyberLens()) {
        return;
      }
      this.isDragging = true;
      const dx = (prevX - rec.x) * 0.055;
      const dz = (prevY - rec.y) * 0.055;
      this.scene.panBy(dx, dz);
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    const rec = this.activePointers.get(e.pointerId);
    if (!rec) return;
    this.activePointers.delete(e.pointerId);

    if (this.activePointers.size === 0) {
      this.lastPinchDist = 0;

      if (!this.hooks.isInteractive()) {
        this.cyberSourceNodeId = null;
        this.isDragging = false;
        return;
      }

      // Check Cyberspace node-to-node conduit swipe release
      if (this.cyberSourceNodeId !== null && this.hooks.isCyberLens()) {
        const hit = this.scene.screenToWorld(e.clientX, e.clientY);
        const srcId = this.cyberSourceNodeId;
        this.cyberSourceNodeId = null;
        if (hit) {
          const targetNode = this.pickNode(hit.simX, hit.simY);
          if (targetNode && targetNode.id !== srcId) {
            this.launchDaemonBetween(srcId, targetNode);
            this.isDragging = false;
            return;
          }
        }
      }

      // Single tap / click (no drag)
      if (!this.isDragging && rec.button !== 2) {
        this.handleTap(e.clientX, e.clientY);
      }
      this.isDragging = false;
    }
  }

  private handlePointerCancel(e: PointerEvent): void {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size === 0) {
      this.cyberSourceNodeId = null;
      this.lastPinchDist = 0;
      this.isDragging = false;
    }
  }

  private handleTap(clientX: number, clientY: number): void {
    const hit = this.scene.screenToWorld(clientX, clientY);
    if (!hit) return;

    const state = this.hooks.getState();
    const playerId = this.hooks.getLocalPlayerId();
    const teamId = this.hooks.getLocalTeamId();

    // 1. Cyber-Deck Armed Ability takes priority
    const armed = this.hooks.getArmedAbility();
    if (armed) {
      const targetNode = this.pickNode(hit.simX, hit.simY);
      this.hooks.issueCommand({
        type: 'USE_ABILITY',
        playerId,
        ability: armed,
        targetX: hit.simX,
        targetY: hit.simY,
        targetNodeId: targetNode?.id,
      });
      this.hooks.clearArmedAbility();
      return;
    }

    // 2. Cyberspace [NET LENS] tap: select friendly node or launch daemon to connected node
    if (this.hooks.isCyberLens()) {
      const node = this.pickNode(hit.simX, hit.simY);
      if (!node) {
        this.hooks.onSelectNode(null);
        return;
      }

      if (node.teamId === teamId) {
        this.hooks.onSelectNode(node.id);
      } else {
        // Launch daemon from nearest connected friendly node to tapped enemy/neutral node
        const friendlySrc = state.nodes.find(
          (n) =>
            n.teamId === teamId &&
            n.hp > 0 &&
            n.conduits.includes(node.id)
        );
        if (friendlySrc) {
          this.launchDaemonBetween(friendlySrc.id, node);
        }
      }
      return;
    }

    // 3. Meatspace tap: select operative, attack target, move selected, or double-tap rally all
    const tappedOp = this.pickOperative(hit.simX, hit.simY, teamId);
    if (tappedOp && tappedOp.teamId === teamId) {
      this.hooks.onSelectOperatives([tappedOp.id]);
      return;
    }

    let selectedIds = this.hooks.getSelectedOperatives().filter((id) =>
      state.operatives.some((o) => o.id === id && o.teamId === teamId && o.hp > 0)
    );
    if (selectedIds.length === 0) {
      selectedIds = state.operatives
        .filter((o) => o.teamId === teamId && o.hp > 0)
        .map((o) => o.id);
      this.hooks.onSelectOperatives(selectedIds);
    }
    if (selectedIds.length === 0) return;

    // Attack tapped visible enemy operative
    if (tappedOp && tappedOp.teamId !== teamId) {
      this.hooks.issueCommand({
        type: 'ATTACK_TARGET',
        playerId,
        operativeIds: selectedIds,
        targetId: tappedOp.id,
        targetKind: 'OPERATIVE',
      });
      return;
    }

    // Attack or capture tapped non-friendly node
    const tappedNode = this.pickNode(hit.simX, hit.simY);
    if (tappedNode && tappedNode.teamId !== teamId && tappedNode.type !== 'AIRGAP_VAULT') {
      this.hooks.issueCommand({
        type: 'ATTACK_TARGET',
        playerId,
        operativeIds: selectedIds,
        targetId: tappedNode.id,
        targetKind: 'NODE',
      });
      return;
    }

    // Double-tap rallies all friendly operatives
    const now = performance.now();
    const isDoubleTap =
      now - this.lastTapTime <= DOUBLE_TAP_MS &&
      Math.hypot(clientX - this.lastTapX, clientY - this.lastTapY) < 36;
    this.lastTapTime = now;
    this.lastTapX = clientX;
    this.lastTapY = clientY;

    const moveIds = isDoubleTap
      ? state.operatives
          .filter((o) => o.teamId === teamId && o.hp > 0)
          .map((o) => o.id)
      : selectedIds;

    if (isDoubleTap) {
      this.hooks.onSelectOperatives(moveIds);
    }

    this.hooks.issueCommand({
      type: 'MOVE_OPERATIVES',
      playerId,
      operativeIds: moveIds,
      targetX: hit.simX,
      targetY: hit.simY,
    });
  }

  private launchDaemonBetween(sourceNodeId: number, targetNode: MapNode): void {
    const teamId = this.hooks.getLocalTeamId();
    const selected = this.hooks.getSelectedDaemon();
    const daemonType: DaemonType =
      targetNode.teamId === teamId
        ? 'PATCHER'
        : selected === 'PATCHER'
          ? 'DDOS'
          : selected;

    this.hooks.issueCommand({
      type: 'LAUNCH_DAEMON',
      playerId: this.hooks.getLocalPlayerId(),
      daemonType,
      sourceNodeId,
      targetNodeId: targetNode.id,
    });
  }

  private pickNode(simX: number, simY: number): MapNode | null {
    const state = this.hooks.getState();
    const maxDistSq = (PICK_RADIUS_TILES * SCALE) ** 2;
    let best: MapNode | null = null;
    let bestSq = maxDistSq;
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      const dx = n.x - simX;
      const dy = n.y - simY;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestSq) {
        bestSq = dSq;
        best = n;
      }
    }
    return best;
  }

  private pickOperative(
    simX: number,
    simY: number,
    observerTeamId: number
  ): Operative | null {
    const state = this.hooks.getState();
    const maxDistSq = (PICK_RADIUS_TILES * SCALE) ** 2;
    let best: Operative | null = null;
    let bestSq = maxDistSq;
    for (let i = 0; i < state.operatives.length; i++) {
      const op = state.operatives[i];
      if (op.hp <= 0) continue;
      if (!isOperativeVisibleToTeam(state, op, observerTeamId)) continue;
      const dx = op.x - simX;
      const dy = op.y - simY;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestSq) {
        bestSq = dSq;
        best = op;
      }
    }
    return best;
  }

  private handleWheel(e: WheelEvent): void {
    e.preventDefault();
    this.scene.zoomBy(e.deltaY * 0.0008);
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (
      document.activeElement instanceof HTMLInputElement ||
      document.activeElement instanceof HTMLSelectElement ||
      document.activeElement instanceof HTMLTextAreaElement ||
      document.activeElement instanceof HTMLButtonElement ||
      document.activeElement instanceof HTMLAnchorElement
    ) {
      return;
    }

    const panStep = 2.4;
    switch (e.key) {
      case 'w':
      case 'W':
      case 'ArrowUp':
        this.scene.panBy(0, -panStep);
        break;
      case 's':
      case 'S':
      case 'ArrowDown':
        this.scene.panBy(0, panStep);
        break;
      case 'a':
      case 'A':
      case 'ArrowLeft':
        this.scene.panBy(-panStep, 0);
        break;
      case 'd':
      case 'D':
      case 'ArrowRight':
        this.scene.panBy(panStep, 0);
        break;
      case ' ':
      case 'l':
      case 'L':
        if (this.hooks.isInteractive()) {
          e.preventDefault();
          this.hooks.onUserGesture();
          this.hooks.toggleCyberLens();
        }
        break;
      case 'Escape':
        this.hooks.clearArmedAbility();
        break;
    }
  }

  private getTwoPointerDistance(): number {
    const pts = Array.from(this.activePointers.values());
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener('pointerdown', this.onPointerDownBound);
    window.removeEventListener('pointermove', this.onPointerMoveBound);
    window.removeEventListener('pointerup', this.onPointerUpBound);
    window.removeEventListener('pointercancel', this.onPointerCancelBound);
    this.canvas.removeEventListener('wheel', this.onWheelBound);
    this.canvas.removeEventListener('contextmenu', this.onContextMenuBound);
    window.removeEventListener('keydown', this.onKeyDownBound);
    this.activePointers.clear();
  }
}
