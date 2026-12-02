import {
  type AgentBrainInput,
  type BrainEffort,
  type BrainKind,
  type BrainScope,
  keys,
  useApi,
} from "@agenteschat/client";
import {
  EFFORT_SCALE,
  type EffortLevel,
  type EffortScaleLevel,
  effortLevelsOf,
  effortScaleSteps,
  effortStepKey,
  effortTextOf,
} from "@agenteschat/client/lib/brain-advanced";
import { AUTO } from "@agenteschat/client/lib/providers";
import { bodyTones } from "@agenteschat/ui/agent/engine";
import { Canvas, Fill, Shader, Skia } from "@shopify/react-native-skia";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type AccessibilityActionEvent, Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, useExclusiveGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { useDerivedValue, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useLivePaused } from "@/agent/live";
import { useOrg } from "@/providers/org";
import { useDrawingClock } from "@/sky/clock";
import { rgba } from "@/sky/math";
import { EFFORT_SHADER } from "@/sky/shaders";
import { GroupedRow, haptics, Text, useReducedMotion, useTheme, useToast } from "@/ui";
import { pickOne } from "../shared/PickerSheet";
import { effortReach, effortStep } from "./effort";

const HEIGHT = 46;
/** Up to this many levels the effort is the ramp; more is a list. */
const RAMP_MAX = 4;
const CELL = 3;
/** The fill settling on its step after a drag or a tap: 300 ms, a touch of give and no real bounce. */
const FILL_SPRING = { duration: 300, dampingRatio: 0.8 };

/** Compiled once; null if the device refuses it (the names under the ramp still choose). */
let effect: ReturnType<typeof Skia.RuntimeEffect.Make> | undefined;
function effortEffect() {
  if (effect === undefined) {
    try {
      effect = Skia.RuntimeEffect.Make(EFFORT_SHADER);
    } catch {
      effect = null;
    }
  }
  return effect;
}

type RampProps = {
  value: EffortScaleLevel | null;
  onChange: (level: EffortScaleLevel) => void;
  color: Parameters<typeof bodyTones>[0];
  kind?: BrainKind;
  /** A model sold at thinking levels (Antigravity) or API scale: its levels, the rest of the ladder greyed out. */
  levels?: readonly string[];
  /** An API model's checked levels (ADR 9005): those steps alone, nothing above or below them. */
  only?: readonly EffortLevel[];
  disabled?: boolean;
};

/** The effort as the model takes it: the ramp up to four levels, a list past that; nothing for a model with none. */
export function EffortRamp(props: RampProps) {
  const enabled = (props.levels ?? props.only ?? effortLevelsOf(props.kind)) as readonly EffortScaleLevel[];
  if (enabled.length === 0) return null;
  // A stored level the model doesn't take runs as its highest one under it, which saves when picked: a pick is held
  // against what is stored, not what shows.
  const value =
    props.value && !enabled.includes(props.value)
      ? (EFFORT_SCALE.slice(0, EFFORT_SCALE.indexOf(props.value) + 1)
          .filter((l) => enabled.includes(l))
          .at(-1) ??
        enabled[0] ??
        null)
      : props.value;
  const shown = {
    ...props,
    value,
    onChange: (level: EffortScaleLevel) => {
      if (level !== props.value) props.onChange(level);
    },
  };
  return enabled.length > RAMP_MAX ? (
    <EffortPick {...shown} levels={enabled} />
  ) : (
    <Ramp {...shown} />
  );
}

/** Past four levels: one row with the level's name, opening the levels in the app's sheet. */
function EffortPick({
  value,
  onChange,
  levels,
  kind,
  disabled = false,
}: {
  value: EffortScaleLevel | null;
  onChange: (level: EffortScaleLevel) => void;
  levels: readonly EffortScaleLevel[];
  kind?: BrainKind;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const label = t("agentPage.work.brain.effort");
  const name = (e: EffortScaleLevel | null) => t(`agentPage.work.brain.efforts.${e ? effortStepKey(e) : "none"}`);
  const open = async () => {
    const picked = await pickOne({
      title: label,
      options: levels.map((e) => ({ key: e, label: name(e) })),
      value,
      lit: true,
    });
    if (picked !== null) onChange(picked as EffortScaleLevel);
  };
  const textKey =
    value === "none" || value === "minimal" ? value : effortTextOf(kind, value as EffortLevel | null);
  return (
    <GroupedRow
      label={label}
      value={name(value)}
      sub={t(`agentPage.work.brain.effortText.${textKey}`)}
      menu
      disabled={disabled}
      onPress={() => void open()}
    />
  );
}

/**
 * How much an agent thinks, the web's pixel ramp (`EffortPixels`) on the phone: bars in the agent's color fill up to
 * the chosen step, under the finger and on the UI thread, with a tick at each step; the step's name and what it means
 * follow. Drag or tap the ramp, or tap a name; it says the choice when let go. Still with reduced motion. `kind`: what
 * the agent thinks with (an API key takes fewer levels); `value` null: none chosen, the ramp stays empty.
 */
function Ramp({ value, onChange, color, kind, levels, only, disabled = false }: RampProps) {
  const steps = levels
    ? effortScaleSteps(levels)
    : only
      ? only.map((level) => ({ value: level as EffortScaleLevel, disabled: false }))
      : effortLevelsOf(kind).map((level) => ({ value: level as EffortScaleLevel, disabled: false }));
  const STEPS = steps.length;
  const { t } = useTranslation();
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const paused = useLivePaused();
  const index = value ? steps.findIndex((s) => s.value === value) : -1;
  const on = (i: number) => Boolean(steps[i]) && !steps[i]?.disabled;
  /** The step a position lands on: its nearest one the model is sold at. */
  const landing = (i: number) => {
    if (on(i)) return i;
    for (let d = 1; d < STEPS; d++) {
      if (on(i - d)) return i - d;
      if (on(i + d)) return i + d;
    }
    return i;
  };
  const [shown, setShown] = useState(index);
  const [width, setWidth] = useState(0);
  const pos = useSharedValue(index + 1);
  const track = useSharedValue(0);
  const step = useSharedValue(index);

  const land = (to: number) => {
    pos.set(reduced ? to + 1 : withSpring(to + 1, FILL_SPRING));
  };
  // A choice from outside: a saved one, or one that failed and went back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `land` is the same but for `reduced`
  useEffect(() => {
    setShown(index);
    step.set(index);
    land(index);
  }, [index, step]);

  const stepped = (to: number) => {
    const at = landing(to);
    if (at === shown) return;
    setShown(at);
    haptics.selection();
  };
  const choose = (to: number) => {
    const at = landing(to);
    setShown(at);
    land(at);
    const level = steps[at]?.value;
    if (level) onChange(level);
  };
  const follow = (x: number) => {
    "worklet";
    const reach = effortReach(x, track.get(), STEPS);
    pos.set(reach);
    const to = effortStep(reach, STEPS);
    if (to !== step.get()) {
      step.set(to);
      scheduleOnRN(stepped, to);
    }
  };
  const pan = usePanGesture({
    enabled: !disabled,
    // Sideways only: a vertical drag stays the screen's scroll.
    activeOffsetX: [-3, 3],
    failOffsetY: [-14, 14],
    maxPointers: 1,
    onActivate: (e) => {
      "worklet";
      follow(e.x);
    },
    onUpdate: (e) => {
      "worklet";
      follow(e.x);
    },
    onDeactivate: () => {
      "worklet";
      scheduleOnRN(choose, step.get());
    },
  });
  const tap = useTapGesture({
    enabled: !disabled,
    onDeactivate: (e) => {
      "worklet";
      if (e.canceled) return;
      const to = effortStep(effortReach(e.x, track.get(), STEPS), STEPS);
      if (to !== step.get()) {
        step.set(to);
        scheduleOnRN(stepped, to);
      }
      scheduleOnRN(choose, to);
    },
  });
  const gesture = useExclusiveGestures(pan, tap);

  const source = effortEffect();
  const moving = !reduced && !paused && !disabled;
  // Only while it moves: a still ramp (paused, reduced motion, off) has no frame callback.
  const clock = useDrawingClock(moving);
  const tones = bodyTones(color);
  const base = {
    size: [width, HEIGHT],
    px: CELL,
    steps: STEPS,
    fillTone: rgba(tones[1] ?? colors.ink),
    tipTone: rgba(tones[3] ?? colors.ink),
    inkTone: rgba(colors.ink),
    offTone: rgba(colors.faint),
  };
  const uniforms = useDerivedValue(() => ({ ...base, pos: pos.get(), t: moving ? clock.get() : 0 }));

  const label = t("agentPage.work.brain.effort");
  const level = steps[shown]?.value ?? null;
  const name = t(`agentPage.work.brain.efforts.${level ? effortStepKey(level) : "none"}`);
  const onAction = (e: AccessibilityActionEvent) => {
    const by = e.nativeEvent.actionName === "increment" ? 1 : e.nativeEvent.actionName === "decrement" ? -1 : 0;
    if (!by) return;
    for (let i = index + by; i >= 0 && i < STEPS; i += by) {
      if (!on(i)) continue;
      if (!disabled) choose(i);
      return;
    }
  };

  return (
    <View
      style={[styles.ramp, disabled && styles.off]}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: name }}
      accessibilityState={{ disabled }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={onAction}
    >
      <View style={styles.head}>
        <Text variant="subhead" style={styles.bold}>
          {label}
        </Text>
        <Text variant="subhead" style={styles.bold}>
          {name}
        </Text>
      </View>
      <GestureDetector gesture={gesture}>
        <Animated.View
          style={styles.track}
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            track.set(w);
            setWidth(w);
          }}
        >
          {source && width > 0 ? (
            <Canvas style={{ width, height: HEIGHT }}>
              <Fill>
                <Shader source={source} uniforms={uniforms} />
              </Fill>
            </Canvas>
          ) : null}
        </Animated.View>
      </GestureDetector>
      <View style={styles.names}>
        {steps.map((s, i) => (
          <Pressable
            key={s.value}
            disabled={disabled || s.disabled}
            onPress={() => {
              if (disabled || s.disabled) return;
              if (i !== shown) stepped(i);
              choose(i);
            }}
            // 44 pt to the finger: the room under the name, never over the ramp's own drag.
            hitSlop={{ bottom: 16 }}
            style={({ pressed }) => [
              styles.name,
              pressed && i !== shown ? styles.pressed : null,
              s.disabled ? styles.offStep : null,
            ]}
          >
            <Text
              variant="caption"
              tone={i === shown ? "ink" : "faint"}
              style={[i === shown && styles.bold, s.disabled ? styles.offStep : null]}
            >
              {t(`agentPage.work.brain.efforts.${effortStepKey(s.value)}`)}
            </Text>
          </Pressable>
        ))}
      </View>
      <Text variant="footnote" tone="muted" numberOfLines={2} style={styles.hint}>
        {t(
          `agentPage.work.brain.effortText.${
            levels ? (level ?? "none") : effortTextOf(kind, level as EffortLevel | null)
          }`,
        )}
      </Text>
    </View>
  );
}

/**
 * The ramp's choice, saved when let go: it stays on the ramp while the server answers, and a change made in the
 * meantime goes next, so the last one wins. Only a failure speaks.
 */
export const useEffortChoice = (
  agentId: string,
  saved: EffortScaleLevel | null | undefined,
  scope?: BrainScope,
  /** A model sold at thinking levels (Antigravity): the id that runs the level chosen, saved with it. */
  modelFor?: (level: BrainEffort) => string | undefined,
) =>
  useBrainChoice<EffortScaleLevel | null>(
    agentId,
    saved === undefined ? "medium" : saved,
    (effort) => {
      const level = effort && effort !== "none" && effort !== "minimal" ? effort : null;
      const id = level && modelFor ? modelFor(level) : undefined;
      return { ...(id ? { model: id } : {}), effort: level ?? AUTO };
    },
    scope,
  );

/**
 * One choice of the agent's brain that shows at once and saves in the background: the last one wins, and a save that
 * fails goes back to what is saved and says so. `scope`: which of the right hand's two AIs (its own cache entry).
 */
export function useBrainChoice<V>(agentId: string, saved: V, input: (value: V) => AgentBrainInput, scope?: BrainScope) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<V | null>(null);
  const sending = useRef(false);
  const next = useRef<V | null>(null);
  const send = async (value: V) => {
    sending.current = true;
    try {
      qc.setQueryData(
        scope ? [...keys.agentBrain(orgId, agentId), scope] : keys.agentBrain(orgId, agentId),
        await api.agents.setBrain(orgId, agentId, { ...(scope ? { scope } : {}), ...input(value) }),
      );
    } catch {
      toast({ title: t("agentPage.work.failed"), icon: "x" });
    }
    sending.current = false;
    const queued = next.current;
    next.current = null;
    if (queued !== null) return void send(queued);
    setDraft(null);
    for (const key of [keys.agentBrain(orgId, agentId), keys.agents(orgId)])
      void qc.invalidateQueries({ queryKey: key });
  };
  const change = (value: V) => {
    setDraft(value);
    if (sending.current) next.current = value;
    else void send(value);
  };
  return { value: draft ?? saved, change };
}

const styles = StyleSheet.create({
  ramp: { gap: 8 },
  off: { opacity: 0.55 },
  head: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 12 },
  bold: { fontWeight: "600" },
  track: { height: HEIGHT },
  names: { flexDirection: "row", marginTop: -2 },
  name: { flex: 1, alignItems: "center", paddingVertical: 6 },
  pressed: { opacity: 0.6 },
  // Two lines' room: the words change under the finger and nothing around them moves.
  hint: { minHeight: 36 },
  // A level the model isn't sold at: greyed out and unpressable.
  offStep: { opacity: 0.35 },
});
