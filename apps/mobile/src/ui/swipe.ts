/** Keep the system back gesture free. On Android it can start from either edge. */
export function swipeInsets(android: boolean) {
  return android ? { left: -32, right: -32 } : { left: -24 };
}

/** A small reversal near a threshold shouldn't play another tick. */
export function swipeArmed(distance: number, threshold: number, armed: boolean) {
  "worklet";
  return distance >= threshold - (armed ? 12 : 0);
}

/** An iOS swipe on a single action can commit on release. Reversing past the open pane cancels that side. */
export function fullSwipeSide(side: number, toward: 1 | -1, distance: number, pane: number) {
  "worklet";
  if (distance >= 200) return toward;
  return side === toward && distance < pane ? 0 : side;
}
