import { useState } from "react";
import { type AccessibilityActionEvent, StyleSheet, View } from "react-native";
import { useExclusiveGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import { Text, textLineOf, useFontScale } from "@/ui";
import { type AxisTick, axisOffsets, stepReading } from "./logic";

/**
 * Tap a point to read it, tap it again to clear it, or slide across the plot. Starting vertically still scrolls
 * the page. The cursor lands on samples, so only a change of sample needs to render.
 */
export function useChartCursor(count: number, at: (x: number) => number | null) {
  const [picked, pick] = useState<number | null>(null);
  const index = picked !== null && picked < count ? picked : null;
  const pan = usePanGesture({
    runOnJS: true,
    activeOffsetX: [-8, 8],
    failOffsetY: [-6, 6],
    maxPointers: 1,
    onActivate: (e) => pick(at(e.x)),
    onUpdate: (e) => pick(at(e.x)),
  });
  const tap = useTapGesture({
    runOnJS: true,
    maxDistance: 10,
    onDeactivate: (e) => {
      if (e.canceled) return;
      const next = at(e.x);
      pick((old) => (old === next ? null : next));
    },
  });
  const gesture = useExclusiveGestures(pan, tap);
  const controls = {
    accessible: true,
    accessibilityRole: "adjustable" as const,
    accessibilityActions: [{ name: "increment" }, { name: "decrement" }],
    onAccessibilityAction: (e: AccessibilityActionEvent) => {
      const action = e.nativeEvent.actionName;
      if (action !== "increment" && action !== "decrement") return;
      const by = action === "increment" ? 1 : -1;
      pick((old) => stepReading(old, count, by));
    },
  };
  return { index, gesture, controls };
}

/** Measure the localized dates at the reader's text size, keeping each tick centered unless it's near an edge. */
export function ChartAxis({ ticks, width }: { ticks: AxisTick[]; width: number }) {
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const height = textLineOf("caption", useFontScale()).height;
  const offsets = axisOffsets(ticks, sizes, width);
  return (
    <View style={{ height, marginTop: 4 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {ticks.map((tick) => {
        const left = offsets.get(tick);
        return (
          <Text
            key={`${tick.x}:${tick.label}`}
            variant="caption"
            tone={tick.today ? "ink" : "muted"}
            onLayout={(e) => {
              const w = Math.ceil(e.nativeEvent.layout.width);
              setSizes((old) => (old[tick.label] === w ? old : { ...old, [tick.label]: w }));
            }}
            style={[styles.tick, { opacity: left === undefined ? 0 : 1, transform: [{ translateX: left ?? 0 }] }]}
          >
            {tick.label}
          </Text>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  tick: { position: "absolute", left: 0, fontVariant: ["tabular-nums"] },
});
