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
7. **A trained detector says what is a voice** (amended 2026-12-16). Loudness took a knock, a fan or the street for a
   person, and the agent stopped in the middle of a sentence. Silero VAD's 16 kHz network (MIT, 1.2 MB) runs in the
   service's own code, so web, phone and desktop get the same ears, whatever their microphone does.
8. **An agent talked over waits before it gives way.** After 350 ms of voice it pauses in its place. Words end its turn.
   No words, its own words back through a loudspeaker, or nothing it could write down, and it goes on from where it was.
   A voice four times weaker than the person's own, while an agent speaks, is someone behind them and doesn't pause it.
9. **On Android a person can say they are on headphones.** The browser then stops cancelling echo, which is what made
   Android play the call as a phone call, the one kind of sound a screen recording may not take.
10. **The service takes the agents' voice out of every mic itself** (added 2026-12-16). It knows what it played, so it
    runs WebRTC's echo canceller and noise suppressor, already inside LiveKit's library, on what it hears: no new
    dependency, and the same for the web, the phone and the desktop, also when someone says they are on headphones and
    is not. That canceller finds an echo up to about 350 ms late; the service measures how late it comes, up to a
    second, and lines the two up. On 24 made-up calls through a loudspeaker the detector opened 1 to 2 false phrases a
    call before and none in most after; what is left is the first second, until the delay is known. Speex let the echo
    through. After the canceller, RNNoise took up to half of the person's words and DeepFilterNet up to three in ten,
    for 15 times the work. Noise suppression is kept because it is nearly free: on the few phrases written down both
    ways it changed nothing. None of these removes another person's voice, or a TV's.
11. **Speech-to-text is told the language the owner chose for the voice.** Left to guess, a model writes a cough or two
    words down in another language. Someone who speaks another one in that call is written down worse.
12. **A mic's own person is known by their voice** (added 2026-12-16). A TV or someone behind is a voice too, so the
    detector let it in, speech-to-text wrote it down with the person's words or instead of them, and a turn never ended
    while it went on. A network that tells voices apart (3D-Speaker's CAM++, Apache-2.0, 28 MB, run by onnxruntime's
    WebAssembly in a thread of its own) looks at 1.5 s of a phrase every 750 ms. What isn't the person's is cut out,
    ends their turn when it goes on after them, and lets an agent it paused go on. A voice as loud as theirs is someone
    sharing the mic and is heard; one half again as loud takes the first one's place, so a TV that spoke first doesn't.
    Each voice turned away in a row makes the next one easier to take, so a person taken for someone else gets back in.
    - The person is learned from what they say in that call. The print lives in memory while they are in it: it is
      never written down, sent anywhere, nor compared with another person's or another call's.
    - On made-up calls, someone else's voice in a phrase went from 6.6 s a call to 1.6 s (a TV at a distance) and 3.6 s
      (someone near), with 95% of the person's kept. Cutting by loudness alone split people's own sentences.
    - Words said over someone else's at the same moment stay mixed. Without the model (a server run from the source,
      not the image) every voice is the person's, as before.

## Consequences

- A self-hosted server needs two more containers for calls, a public address for LiveKit and a model that answers
  through an API key (the workspace's own, or `VOICE_REPLY_*`): an agent's plan on a computer is too slow for a call.
- Calls live in one process of the service. A second copy would not know the first one's calls, so it runs alone. When
  it restarts, people stay in the room, and an agent has to be added again to speak.
- Speech is transcribed a phrase at a time, after the person stops: an answer starts about a second later than one from
  a service that streams both ways.
- Speech minutes are not capped: they are paid with the owner's own keys.
