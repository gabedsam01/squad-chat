import type { BrainStallPhase } from "@agenteschat/adapters/machine-protocol";

export type WatchdogPhase = "startup" | "thinking" | "tool" | "subagent" | "mcp";

export const DEFAULT_SILENCE_PHASES: Readonly<Record<WatchdogPhase, number>> = {
  startup: 90_000,
  thinking: 5 * 60_000,
  tool: 10 * 60_000,
  subagent: 15 * 60_000,
  mcp: 6 * 60_000,
};

export const DEFAULT_HARD_MS = 45 * 60_000;

export function wireStallPhase(phase: WatchdogPhase): BrainStallPhase {
  return phase === "startup" || phase === "thinking" ? "model" : "tool";
}

export interface SilenceWatchdogOptions {
  phases?: Partial<Record<WatchdogPhase, number>>;
  hardMs?: number;
  now?: () => number;
  onStall: (info: { phase: WatchdogPhase; wirePhase: BrainStallPhase; silentMs: number; elapsedMs: number }) => void;
}

export interface SilenceWatchdog {
  noteActivity(nextPhase?: WatchdogPhase): void;
  setPhase(nextPhase: WatchdogPhase): void;
  enterWait(): void;
  exitWait(): void;
  stop(): void;
}

/**
 * Phase-aware silence and wall-clock ceiling watchdog for CLI brain turns. Reset only on substantive turn progress
 * (never on keep-alive frames) and pause while a turn is blocked on user approval.
 */
export function createSilenceWatchdog(opts: SilenceWatchdogOptions): SilenceWatchdog {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  let lastActivity = startedAt;
  let phase: WatchdogPhase = "startup";
  let waits = 0;
  let stopped = false;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;

  const limitFor = (p: WatchdogPhase) => {
    const custom = opts.phases?.[p];
    return typeof custom === "number" && Number.isFinite(custom) && custom > 0 ? custom : DEFAULT_SILENCE_PHASES[p];
  };

  const trigger = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(silenceTimer);
    clearTimeout(hardTimer);
    const t = now();
    opts.onStall({
      phase,
      wirePhase: wireStallPhase(phase),
      silentMs: Math.max(0, t - lastActivity),
      elapsedMs: Math.max(0, t - startedAt),
    });
  };

  const armSilence = () => {
    clearTimeout(silenceTimer);
    silenceTimer = undefined;
    if (stopped || waits > 0) return;
    const ms = limitFor(phase);
    silenceTimer = setTimeout(trigger, ms);
    silenceTimer.unref?.();
  };

  const hardMs = opts.hardMs ?? DEFAULT_HARD_MS;
  if (Number.isFinite(hardMs) && hardMs > 0) {
    hardTimer = setTimeout(trigger, hardMs);
    hardTimer.unref?.();
  }
  armSilence();

  return {
    noteActivity(nextPhase?: WatchdogPhase) {
      if (stopped) return;
      if (nextPhase) phase = nextPhase;
      lastActivity = now();
      armSilence();
    },
    setPhase(nextPhase: WatchdogPhase) {
      if (stopped) return;
      phase = nextPhase;
      armSilence();
    },
    enterWait() {
      if (stopped) return;
      waits++;
      clearTimeout(silenceTimer);
      silenceTimer = undefined;
    },
    exitWait() {
      if (stopped || waits <= 0) return;
      waits--;
      if (waits === 0) {
        lastActivity = now();
        armSilence();
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(silenceTimer);
      clearTimeout(hardTimer);
      silenceTimer = undefined;
      hardTimer = undefined;
    },
  };
}
