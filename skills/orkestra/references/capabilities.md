# What each model can take in, and who did best — read when a part needs audio or video, or is a Three.js scene or fast C++

Two different questions. **Can it?** is a gate: a model that can't hear returns nothing or a guess. **Is it better?** is a preference, and only dated trials count, not a model's reputation. All rows: one trial per model on 2026-12-26, synthetic material with known answers. Treat them as a first sign; when a model changes, try again and replace the row.

## Can it perceive the file (no scripts, no transcription)
| Lane | Image | Video | Audio |
|---|---|---|---|
| Gemini 4 Neon, Carbon, Hydrogen (`agy` 1.6.4) | yes | yes, with its sound | yes: speech word for word, number and pitch of tones |
| Gemini Helium (`agy` 1.6.4) | yes | yes, with its sound | speech yes; miscounted tones, no pitch |
| Codex `gpt-6.3-astra` (CLI 0.180) | yes | yes, with its sound | yes: speech word for word, number and pitch of tones; MP4 or WebM only |
| Codex `gpt-6.2-sol` (CLI 0.170) | yes | frames only, no sound | no; its model list has no audio input in 0.180 either |
| Claude Opus, Sonnet, Haiku in Claude Code | yes | no: Read refuses the file | no: Read refuses the file |

- **Order for audio, and for video whose sound matters:** Gemini first. No Gemini (not installed, not logged in, quota gone, blocked) → Codex `gpt-6.3-astra`. Neither → stop and ask the user. A silent video can go to either.
- Codex needs CLI 0.180 or newer: 0.170 threw the sound away and told the model "audio content omitted because you do not support audio input". It opens MP4 and WebM, not WAV: wrap a sound file first (`docs/instruments.md`).
- Write the need in the part's domain cell: `research, needs: audio` or `needs: video` (`needs: audio, video` when the sound of a video matters). `next_parts.js` refuses a model that failed here. If a newer model or CLI passes a small sample, write `needs: audio (tried)` and update the table.
- No lane that can → say what a detour loses before taking it: `ffmpeg` frames lose sound and fast events between frames; a transcript loses tone, music and timing.
- The files go to Google or OpenAI. Ask the user before sending a client's or a private recording. Recipes: `docs/instruments.md`.
- **Making** audio, images or video was not tried here, and it can cost credits: ask first, every batch.

## Who did best on the same brief
**Three.js scene** (one file, procedural lighthouse island, own water shader; six models, all ran without errors inside the draw-call and triangle limits). The user chose without seeing the model names: Claude Opus first, by a clear margin (most realistic). `gpt-6.3-astra`: simpler, few faults, fits a light or mobile scene, 3 min against Opus's 11. Sonnet: like Opus but simpler. `gpt-6.2-sol`: visible tiling in the water. Gemini Carbon: best water, crooked roof, one run stopped by its own safety filter. Gemini Hydrogen: rejected.
Put in the brief what went wrong even in good ones: the visible light beam and the light that falls on the ground share one direction (yaw and pitch, and both sides of a two-sided beam); rocks don't show flat triangles or repeat one shape unless low-poly is the style; no tiling in water or foam; no light without a visible source.

**C++20** (2D broad phase, 41 hidden checks, 50,000 boxes). Codex `gpt-6.3-astra`, `gpt-6.2-sol`, Sonnet and Opus all compiled at the first try and passed 41/41, so correctness doesn't separate them. Speed of the code, best of three: Opus ~23 ms (written in 306 s), `gpt-6.3-astra` ~27 ms (129 s), Sonnet ~60 ms (67 s), `gpt-6.2-sol` ~93 ms (141 s). Speed matters → `gpt-6.3-astra`; otherwise the default writer. Gemini was not tried.

## Adding a trial
Same brief for all, answers or tests they can't see, one try each, model names hidden from whoever judges the look. Write date, versions, result and time here.
