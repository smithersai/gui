# Voice

A person holds a key and speaks, or leaves the microphone open. The answer is spoken, and the same words are on the screen. Voice and text are one conversation: what was said is an item `you` with `via: "voice"`, and what was heard is an item `say`. Any model can go on from there.

The client captures and plays sound. The host decides everything else.

## Two ways

| | `words` | `sound` |
|---|---|---|
| Who hears | The device: `SpeechAnalyzer` on Apple, the recognizer of the browser | The OpenAI Realtime API |
| Who answers | The agent that writes (`coordinator.ts`) | A model that hears and speaks. It has the same tools |
| Who speaks | A voice of the device | The same model |
| Needs | Nothing. It works on first launch | The person's own OpenAI key |
| Costs | Nothing more | See [Costs](#costs) |

`voice.start` takes `sound` when there is a key. When `sound` fails, `words` goes on in the same second.

### The key

The host reads it from `OPENAI_API_KEY`, or from the file `openai-key` in its data folder (`chmod 600`). It is read again for each session, so a new key works at once. It is in no frame, no log and no row, and a provider's own error text is never shown, because it can repeat a part of the key. `OPENAI_BASE_URL` and `SMITHERS_VOICE_MODEL` change the address and the model.

## What a client does

Operations, all for a person: `voice.start {space?, hold?, words?, way?}`, `voice.stop`, `voice.mute {on}`, `voice.talk {down}` and `voice.hush`. A client that cannot recognize and read by itself sends `words: false`.

The frames are in [PROTOCOL.md](PROTOCOL.md#voice).

1. **Stop first, ask later.** When the client hears a voice while it plays, it stops at once and sends `played` with `cut: true`. It does not wait for the host.
2. **Obey `quiet`.** Every answer and every spoken piece has a number, and the numbers grow. When `quiet` rises, everything up to that number is dropped. If one of them was playing, `played` with `cut: true` says where it stopped.
3. **Report.** While it plays, the client sends `played` about every 200 ms and at the end of each item. The words on the screen follow these reports, so they are never ahead of the ear.
4. **Cancel the echo.** Without echo cancellation the answer would interrupt itself. A client that has none uses `hold`.
5. **Keep the last ten seconds** of the microphone. When `way` changes to `words` in the middle of a sentence, they go to the device's own recognizer.
6. In `words`, the client draws the words that it recognizes, sends only final ones as `say {via: "voice"}`, and reads each `speak` piece when the person is silent. A piece is read when `played` names its number. `at` is 0.
7. **Hold to speak.** Key down: `voice.start {hold: true}` and `voice.talk {down: true}`. Key up: `voice.talk {down: false}`. A press under 300 ms keeps the microphone open: `voice.start {hold: false}`. What was said during the press is not lost.

## States

`off` `listening` `hearing` `thinking` `speaking` `muted` `failed`. `failed` means that nothing can listen: the provider failed and the device cannot recognize speech.

**The state is a frame, not a row.** A row is for everybody, is saved, and comes back after a restart. The state of a voice belongs to the one client that has the microphone, changes several times in a sentence, and is wrong as soon as its socket ends. What is worth keeping are the words, and those are items already. A client that connects again starts its voice again.

## Rules that always hold

`host/src/voice/step.ts` is a pure function: `step(state, event) -> [state, effects]`. It holds every rule about time and order. Sockets, clocks and rows are outside of it. `host/test/voice.test.ts` walks through every order of small conversations and checks these after each step.

1. **Only final words act.** Interim words can end the sound and are drawn. They do nothing else.
2. **One sentence acts once**, also when events repeat or change their order. A tool that the model calls waits until the words of every sentence that it answers are known, or until three seconds have passed.
3. **A reflex is the whole answer.** When the host understood the words by itself ("stop", "what needs me"), the model's answer is cancelled, and a call for the same sentence hears that it was done.
4. **Speech never approves what cannot be taken back.** A choice with the style `danger`, a command that leaves the computer, and a question that talks of deleting, pushing, paying and the like need a press. The model has no operation that answers.
5. **A stop is never lost.** When the session dies, its words go to the next session or to the other way. When voice is switched off right after a sentence, the session stays until the words are there.
6. **The conversation holds what was heard.** An answer that was cut ends at the sample that was played, in our items and in the provider's. An answer that nobody heard is deleted.
7. **Nothing speaks over a person.** An answer starts after the sentence ends. News waits for 0.7 seconds without a voice, an answer or work for one.
8. **One answer at a time.** The next one starts when the provider has confirmed the end of the last one.
9. **Work that began is never asked for again.** When a session fails after a tool has acted, the other way is not given the sentence.

The host starts every answer. `create_response` and `interrupt_response` are off. That costs one way to the provider and back for each answer. In return, one place knows whether an answer is owed, an open microphone and a key take the same path, and "stop" can win against the model.

### When a noise interrupts

The client stops for every sound that could be a voice. When the recognizer finds no words, or when the provider heard no speech for 1.5 seconds, the answer goes on where it was cut.

## What is read aloud in `words`

One table in `host/src/voice/aloud.ts`:

| Item | Sentences |
|---|---|
| A report of an agent that worked | 2 |
| An answer | 12 |
| A question for the person | 3 |
| A fault, or a change of the voice | 2 |
| Runs, views, tools, other notes, the person's own words | 0 |

Text is cut into sentences while it streams. Code blocks and tables are left out. Links become their text, addresses their host, paths the name of the file. Ids, hashes and marks are removed.

## Failures

| What happens | What the person hears, after "ChatGPT voice" |
|---|---|
| No key, or the key is refused | has no key, did not accept the key |
| No credit, or a limit | has no credit left or reached its limit |
| The model is not allowed | cannot use the model with this key |
| The provider is down | is busy |
| The socket breaks, or nothing comes for 12 seconds | lost its connection |

One sentence, then "The voice of this device goes on." When the last words were lost, it asks for them again. The host tries again after one minute, then after two, four, up to sixteen. After a limit it waits 15 minutes. After a refused key it waits for the person to start `sound` again.

A session lasts at most 60 minutes. Five minutes before its end the host opens the next one and changes to it when nobody speaks. The next session gets the conversation as text. When a session ends early, the sound of the unfinished sentence is sent again.

## Costs

| What the host does | Why |
|---|---|
| Sends sound only when somebody speaks (`gate.ts`). It adds the 0.3 seconds before and 1.2 seconds after | Silence costs nothing at OpenAI, but it is nobody's business |
| Closes the session after two quiet minutes. It opens again on speech | The next hour does not carry the last one |
| Keeps about 12,000 tokens of conversation | Every answer reads all of it again |
| Writes each answer (`voice`) and each session (`voice session`) into `Meter`: time, tokens, dollars | `usage` shows it beside the other models |

A person's speech is 10 tokens for a second, and the model's is 20. With `gpt-realtime-2.1` (32 and 64 dollars for a million sound tokens) one minute of listening costs 1.9 cents and one minute of speaking 7.7 cents. The conversation that is read again for each answer comes on top, mostly at the cached price of 0.4 dollars. The recognizer costs 0.45 cents for a minute.

## Which provider fits

The port (`port.ts`) asks for three things: the host decides when an answer starts, it can end one, and it can cut the conversation at the moment that was heard.

| Provider | Fits | Why |
|---|---|---|
| OpenAI Realtime, `gpt-realtime-2.1` | Yes | `response.create`, `response.cancel`, `conversation.item.truncate` |
| OpenAI GPT-Live, `gpt-live-1.2` | No | Over a WebSocket, the sound has no place in time and there is no truncate. Tools run through delegation |
| Gemini Live, `gemini-live-1` and `gemini-4-live` | No | It keeps what was sent, not what was heard, and it sends faster than the ear. There is no truncate, and it answers by itself, so the host cannot hold an answer back |

Gemini can be a second adapter when it can cut a turn at a place. Until then it would remember words that nobody heard, and rule 6 would be false.

## Limits that are known

- A plugin that starts during a session is known to the voice from the next session on.
- The person's words are matched with English reflexes. In another language they go to the model.
- When the agent that writes takes over, it is told the last 40 spoken lines once. If it starts fresh, it reads some of them twice.
- The two prompts, `PROMPT` in `coordinator.ts` and in `voice/words.ts`, say the same for the eye and for the ear. A change to one needs a look at the other.

## What was measured

On a shared Mac with 16 cores, by `host/test/voice.test.ts`.

| What | Result |
|---|---|
| Work of the host for 20 ms from the microphone | 0.01 to 0.02 ms at the median |
| Work of the host for 100 ms to the loudspeaker | 0.04 to 0.05 ms at the median |
| From the client through the host to the provider, with both sockets | 0.21 to 0.29 ms at the median. Up to 3 ms in runs where more than 100 programs waited for the 16 cores |
| The same way back | 0.22 to 0.31 ms at the median, with the same exception |
| One socket alone | 0.09 to 0.10 ms |
| Orders of two sentences, their words, tools, sound and reports that were checked | 11,876 places |

## What only a real key can show

The tests use a server that follows the documentation (`host/test/fake/realtime.ts`). It has no model and no network. Not shown yet:

- How long a person waits for the first word, and whether that is well under a second.
- How well the end of a sentence is found (`semantic_vad`), and whether the gate is right for real rooms and microphones.
- Whether the model calls tools as the prompt asks, says nothing for noise, and goes on well after it was cut.
- The codes of some errors. The documentation does not name the code of a session that is too old. The host then relies on the socket closing.
- The real price of an hour.

## Sources

Read on 2026-12-28.

| What | Where |
|---|---|
| Connection, headers, `session.created` | https://developers.openai.com/api/docs/guides/realtime-websocket |
| Session length, answers, truncation, push to talk, tools | https://developers.openai.com/api/docs/guides/realtime-conversations |
| Every event and field | https://developers.openai.com/api/reference/resources/realtime/client-events and https://developers.openai.com/api/reference/resources/realtime/server-events |
| Turn detection | https://developers.openai.com/api/docs/guides/realtime-vad |
| Recognizers that work with turn detection, and keywords | https://developers.openai.com/api/docs/guides/realtime-transcription |
| Tokens for sound, silence, caching, truncation | https://developers.openai.com/api/docs/guides/realtime-costs |
| Prices | https://developers.openai.com/api/docs/models/gpt-realtime-2.1, https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini, https://developers.openai.com/api/docs/models/gpt-transcribe |
| How to write for a model that speaks | https://developers.openai.com/api/docs/guides/realtime-models-prompting |
| Error codes | https://developers.openai.com/api/docs/guides/error-codes |
| GPT-Live | https://developers.openai.com/api/docs/guides/live, https://developers.openai.com/api/docs/guides/live-delegation |
| Gemini Live | https://ai.google.dev/api/live, https://ai.google.dev/gemini-api/docs/live-guide, https://ai.google.dev/gemini-api/docs/live-session, https://ai.google.dev/gemini-api/docs/live-tools |
