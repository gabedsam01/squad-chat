# 9009. A phone hears a notification at once, whatever else is open

- Status: Accepted
- Date: 2026-12-05
- Changes: ADR 0071 §5 ("This applies to phones too")
- Code: `packages/engine/src/push.ts` (`deliverPush`), `packages/engine/src/jobs.ts` (`push.send`)

## Context

ADR 0071 §5 held every push 45 seconds while the person had the app open anywhere, phones included, and dropped it if
the conversation was read meanwhile. Being in the app means only a live connection: a browser tab left in view on a
computer counts, and a tab in view marks a conversation read as its reply arrives. Someone who asked an agent for work
and left the computer heard nothing on their phone: the reply was "read" by the tab nobody was looking at.

## Decision

1. **Phones are pushed at once**, whether or not the person has the app open elsewhere. The phone app already keeps
   quiet about the conversation it shows.
2. **Browsers keep the hold**: while the person is in the app, a browser's push waits 45 seconds
   (`push.send` with `held` and `browsersOnly`) and goes only if still unread, so the page they look at doesn't ring.
3. What waits on the person (an approval, a question) goes at once everywhere, as before.

## Consequences

- At the computer with the phone beside it, a reply may show on both. Reading it on one doesn't take it off the other.
- The rest of ADR 0071 stands.
