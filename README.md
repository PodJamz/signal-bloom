# Signal Bloom

A macOS-first guitar effects studio with a real-time native audio engine and a conversational tone guide.

![Signal Bloom pedalboard with a selected amp and detailed controls](resources/screenshots/signal-bloom-app.jpg)

## What works

- Secure Electron/React pedalboard with thirteen built-in effect definitions.
- Reorder, bypass, add, remove, and edit effects with persisted rig state.
- Validated AI change proposals with preview, undo, and A/B comparison.
- Optional ChatGPT tone proposals through the locally installed Codex app-server, using the user's existing ChatGPT session and showing plan quota without exposing credentials to the renderer.
- Curated offline tone recipes, including a second-solo-inspired soaring lead.
- Local Fastify proposal service with prompt-redacted logging.
- Searchable factory/user presets, SQLite persistence, and versioned preset import/export.
- Rust/CPAL engine process, framed IPC, full-duplex device streams, click-free graph crossfades, parameter smoothing, dynamics, nonlinear processing, four amp voices, original cabinet convolution, EQ, modulation, delay, reverb, safety limiting, tuner analysis, and measured callback telemetry.
- Native 1–32-bar tempo looper with optional metronome/count-in, overdub, and last-layer undo, plus synchronized dry/processed 24-bit WAV riff recording. Recording writes on a dedicated non-real-time thread.
- Persisted Core Audio input/output selectors, five-second input calibration, manual input trim, device refresh, and direct access to macOS Audio Settings.
- Supervised engine restart after crashes/device loss, plus a privacy-safe diagnostics export containing only audio timing/load counters—never device names, paths, chat, or audio.

## Run the desktop app

```sh
npm install
npm run dev
```

Run the optional local tone service in another terminal:

```sh
npm run dev:backend
```

Without it, the desktop app deliberately falls back to its bundled curated tone catalog.

If the ChatGPT desktop app and Codex runtime are installed and signed in, Signal Bloom can use that managed session for the tone guide. This integration never reads or stores the account token and never sends audio, recordings, device names, or local paths to the model.

### Local models (Ollama and LM Studio)

The tone guide also speaks to local model servers, with zero configuration. If [Ollama](https://ollama.com) (port 11434) or [LM Studio](https://lmstudio.ai) (port 1234) is running, Signal Bloom detects it, lists the installed chat models in the assistant panel, and routes tone requests to the selected model over the OpenAI-compatible chat completions API on localhost. Prompts never leave the machine, no account or API key is involved, and the model's JSON proposal passes through the same schema validation, preview, undo, and A/B flow as every other tone source. Model selection persists across launches; embedding models are filtered out. Non-default ports can be set with `SIGNAL_BLOOM_OLLAMA_URL` and `SIGNAL_BLOOM_LMSTUDIO_URL`.

The tone guide resolves sources in order: connected ChatGPT session, then a local model, then the local tone service, then the bundled curated catalog.

## Native engine

Install a stable Rust toolchain, then:

```sh
cargo test --manifest-path engine/Cargo.toml
cargo build --release --manifest-path engine/Cargo.toml
SIGNAL_BLOOM_ENGINE="$PWD/engine/target/release/audio-engine" npm run dev
```

The setup rail enumerates Core Audio inputs and outputs by stable device ID. A selection is persisted locally and restarts the supervised engine without losing the active rig. The engine falls back to the system defaults if a saved interface is unplugged, prefers a shared 48 kHz rate, and requests a 128-frame buffer. The desktop UI enters an explicit `PREVIEW` telemetry mode when the binary is absent. On the current development Mac, CPAL negotiated 48 kHz but Core Audio delivered stable 139-frame callbacks after a 128-frame request; the UI marks this with a buffer warning. This fails the stated fixed-64/128 release gate, so a direct AudioUnit HAL adapter and hardware-matrix qualification remain required production work.

## Checks

```sh
npm run check
```

## License

Copyright 2026 Signal Bloom Studio. Licensed under the [Apache License 2.0](LICENSE).

## Package for Apple silicon

Install Rust and the JavaScript dependencies, then build the unsigned local application:

```sh
npm run package:mac
```

The application is written to `release/mac-arm64/Signal Bloom.app`. It embeds the ARM64 engine as a separate resource, requests microphone permission, and includes hardened-runtime entitlements. Distribution signing and notarization require Apple credentials supplied by release automation; no certificate or secret belongs in this repository.

The implementation intentionally does not upload audio or include copyrighted recordings, third-party impulse responses, artist branding, plugin hosting, or a model credential in the desktop bundle. Cabinet processing currently uses an original compact FIR response; partitioned convolution and licensed production IR curation remain release work.
