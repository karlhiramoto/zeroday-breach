/**
 * ZERO DAY BREACH — Main Client Bootstrap.
 *
 * Mounts SceneManager, AudioSynth, GameSession (Title Attract / Solo / SIM-LAB / Replay),
 * TouchController, and throttled ~10 Hz HudController.
 */

import './styles.css';
import { TouchController } from './input/TouchController.js';
import {
  GameSession,
  parseJoinCodeFromLocation,
} from './modes/GameSession.js';
import { AudioSynth } from './render/AudioSynth.js';
import { SceneManager } from './render/SceneManager.js';
import { HudController } from './ui/HudController.js';

function boot(): void {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
  const hudRoot = document.getElementById('hud-root');
  if (!canvas || !hudRoot) return;

  const scene = new SceneManager(canvas);
  const audio = new AudioSynth();
  const session = new GameSession(scene, audio);
  const hud = new HudController(hudRoot, session);

  const touch = new TouchController(canvas, scene, {
    getState: () => session.getState(),
    getLocalPlayerId: () => session.getLocalPlayerId(),
    getLocalTeamId: () => session.getLocalTeamId(),
    isInteractive: () => {
      const m = session.getMode();
      return (
        (m === 'SOLO_VS_AI' || m === 'SIM_LAB' || m === 'MULTIPLAYER_P2P') &&
        session.getSummary() === null
      );
    },
    isCyberLens: () => scene.isCyberLensActive(),
    toggleCyberLens: () => {
      session.toggleCyberLens();
      hud.forceSync();
    },
    getSelectedDaemon: () => session.getSelectedDaemon(),
    getArmedAbility: () => session.getArmedAbility(),
    clearArmedAbility: () => {
      session.setArmedAbility(null);
      hud.forceSync();
    },
    onSelectNode: (nodeId) => {
      session.setSelectedNode(nodeId);
      hud.forceSync();
    },
    onSelectOperatives: (ids) => session.setSelectedOperatives(ids),
    getSelectedOperatives: () => session.getSelectedOperatives(),
    issueCommand: (cmd) => session.issuePlayerCommand(cmd),
    onUserGesture: () => audio.unlock(),
  });

  session.setHudCallback((nowMs) => hud.update(nowMs));
  session.startTitleAttract('NEO_SHIBUYA_ROOFTOP');

  // Auto-detect /join/XXXXXX or ?join=XXXXXX deep links on boot
  const deepJoinCode = parseJoinCodeFromLocation();
  if (deepJoinCode) {
    hud.openDeepLinkJoin(deepJoinCode);
  }

  session.startLoop();

  const onPageHide = (e: PageTransitionEvent): void => {
    if (e.persisted) return;
    window.removeEventListener('pagehide', onPageHide);
    touch.dispose();
    hud.dispose();
    session.dispose();
  };
  window.addEventListener('pagehide', onPageHide);
}

boot();
