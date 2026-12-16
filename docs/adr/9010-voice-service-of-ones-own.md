# 9010. A voice service of one's own for calls with agents

- Status: Accepted
- Date: 2026-12-15
- Builds on: ADR 0298 (calls, and the contract with a separate voice service)
- Code: `apps/voice` (the service), `packages/voice` (speech providers, LiveKit tokens),
  `apps/server/src/voice-bridge/speech.ts`, `packages/engine/src/meeting-settings.ts`

## Context

Calls with agents (ADR 0298) need a voice service, and the one squadchat's upstream runs is not published: a
self-hosted server had the whole feature and no way to turn it on. This project had voice meetings of its own, with a
media server in the compose file and a screen where the owner sets up speech-to-text and text-to-speech keys. Two
features for the same thing are one too many.

## Decision

1. **The calls are ADR 0298's, whole**: its screens, its tables, its permissions, its recap. The voice meetings are
   gone. What stays of them is the LiveKit server in the compose file, the speech providers and their keys' screen in
   Settings.
2. **`apps/voice` is a voice service written against ADR 0298's contract.** LiveKit carries the media. The service
   opens the rooms, hears each person on their own track, cuts what they say into phrases, decides whose turn it is and
   puts each agent in the room with its own voice. It runs from the app's own image, in its own container, under the
   compose profile `voice`.
3. **The service holds no key of any provider.** Beside what ADR 0298 gives it, the voice bridge has four routes under
   `/api/voice/v1/speech`: words of a phrase (`transcribe`), sound of a sentence (`synthesize`), the voices there are
   and a sample of one. They use the keys kept in Settings, and answer with words and sound alone. They are not part of
   ADR 0298's contract, and another voice service has no need of them.
4. **Whose turn it is takes no model**: an agent called by name answers; alone with one person, the agent they were
   talking with does, or the only one there; among several people, one that was just spoken with goes on for a short
   while. Anything else is people talking to each other.
5. **Real work leaves the call**: the model's answer starts with a mark when what was asked is a task, the service hands
   it over in the person's name (ADR 0298's handoff) and the agent says it is on it.
6. **A voice that fails is not silence**: the words that could not be spoken go to the conversation.

## Consequences

- A self-hosted server needs two more containers for calls, a public address for LiveKit and a model that answers
  through an API key (the workspace's own, or `VOICE_REPLY_*`): an agent's plan on a computer is too slow for a call.
- Calls live in one process of the service. A second copy would not know the first one's calls, so it runs alone. When
  it restarts, people stay in the room, and an agent has to be added again to speak.
- Speech is transcribed a phrase at a time, after the person stops: an answer starts about a second later than one from
  a service that streams both ways.
- Speech minutes are not capped: they are paid with the owner's own keys.
