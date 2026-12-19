/**
 * Interactive 5-Step Live Tactical Tutorial State Machine for ZERO DAY BREACH.
 *
 * Auto-starts on a player's first interactive Solo match unless `zdb.tutorial.done`
 * is persisted in localStorage (safely wrapped in try/catch for restricted WebViews).
 * Replayable anytime via `? HOW TO PLAY -> REPLAY 5-STEP TUTORIAL`.
 */

export type TutorialAction =
  | 'MOVE'
  | 'TRAIN'
  | 'NET_LENS'
  | 'DAEMON'
  | 'ABILITY';

export interface TutorialStepSpec {
  readonly action: TutorialAction;
  readonly prompt: string;
}

export interface TutorialSnapshot {
  readonly visible: boolean;
  readonly completedBanner: boolean;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly text: string;
}

const STORAGE_KEY = 'zdb.tutorial.done';
const COMPLETE_BANNER_MS = 4000;

const STEPS: readonly TutorialStepSpec[] = [
  {
    action: 'MOVE',
    prompt:
      '1/5 MOVE SQUAD — Tap the street (or double-tap to rally all) to send Cyan Operatives toward the gold AIR-GAPPED VAULT.',
  },
  {
    action: 'TRAIN',
    prompt:
      '2/5 REINFORCE — Tap ENFORCER or NETRUNNER in the bottom bar to recruit a unit with CPU.',
  },
  {
    action: 'NET_LENS',
    prompt:
      '3/5 ENTER CYBERSPACE — Tap [ NET LENS ] (or press Space / L) to reveal glowing Fiber Conduits.',
  },
  {
    action: 'DAEMON',
    prompt:
      '4/5 LAUNCH DAEMON — Tap or drag from a Cyan Server to a connected node to send a DDoS/Trojan Daemon.',
  },
  {
    action: 'ABILITY',
    prompt:
      '5/5 FIRE CYBER-DECK — Tap EMP or HIJACK in the bottom dock, then tap the arena to unleash it!',
  },
];

function readPersistedDone(): boolean {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage.getItem(STORAGE_KEY) === '1';
    }
  } catch {
    // Restricted WebView or private mode
  }
  return false;
}

function writePersistedDone(done: boolean): void {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (done) {
        globalThis.localStorage.setItem(STORAGE_KEY, '1');
      } else {
        globalThis.localStorage.removeItem(STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage write errors
  }
}

export class TutorialGuide {
  private active = false;
  private stepIndex = 0;
  private completedUntilMs = 0;
  private donePersisted: boolean;

  constructor() {
    this.donePersisted = readPersistedDone();
  }

  public isActive(): boolean {
    return this.active;
  }

  /** Start automatically if this is the player's first interactive Solo match. */
  public startIfFirstTime(): void {
    if (this.donePersisted) {
      this.active = false;
      this.completedUntilMs = 0;
      return;
    }
    this.active = true;
    this.stepIndex = 0;
    this.completedUntilMs = 0;
  }

  /** Stop showing tutorial (e.g., entering Title, SIM-LAB, or Replay). */
  public stop(): void {
    this.active = false;
    this.completedUntilMs = 0;
  }

  /** Explicitly replay the 5-step tutorial from Step 1/5. */
  public replay(): void {
    this.donePersisted = false;
    writePersistedDone(false);
    this.active = true;
    this.stepIndex = 0;
    this.completedUntilMs = 0;
  }

  /** Skip tutorial and persist completion. */
  public skip(): void {
    this.active = false;
    this.completedUntilMs = 0;
    this.donePersisted = true;
    writePersistedDone(true);
  }

  /**
   * Notify tutorial of a real player action.
   * Returns `true` if the current step completed/advanced.
   */
  public notifyAction(action: TutorialAction, nowMs = performance.now()): boolean {
    if (!this.active) return false;
    const current = STEPS[this.stepIndex];
    if (!current || current.action !== action) return false;

    this.stepIndex++;
    if (this.stepIndex >= STEPS.length) {
      this.active = false;
      this.completedUntilMs = nowMs + COMPLETE_BANNER_MS;
      this.donePersisted = true;
      writePersistedDone(true);
    }
    return true;
  }

  public getSnapshot(nowMs = performance.now()): TutorialSnapshot {
    if (this.active) {
      const current = STEPS[this.stepIndex];
      if (current) {
        return {
          visible: true,
          completedBanner: false,
          stepIndex: this.stepIndex,
          totalSteps: STEPS.length,
          text: current.prompt,
        };
      }
    }

    if (this.completedUntilMs > nowMs) {
      return {
        visible: true,
        completedBanner: true,
        stepIndex: STEPS.length,
        totalSteps: STEPS.length,
        text: 'TRAINING COMPLETE — BREACH THE VAULT OR ENEMY CORE!',
      };
    }

    return {
      visible: false,
      completedBanner: false,
      stepIndex: this.stepIndex,
      totalSteps: STEPS.length,
      text: '',
    };
  }
}
