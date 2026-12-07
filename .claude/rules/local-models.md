---
paths:
  - "src/helpers/localModelPolicyGate.js"
  - "src/helpers/llama*.js"
  - "src/helpers/parakeet*.js"
  - "src/helpers/whisper*.js"
  - "src/helpers/localServerPolicy.js"
  - "src/helpers/localTranscriptionModels.js"
  - "src/services/localReasoningBridge.js"
  - "src/stores/policyRules.ts"
  - "scripts/download-sherpa-onnx.js"
  - "scripts/lib/pe-imports.js"
---

# Local models: policy gate, llama-server, Parakeet

Moved out of CLAUDE.md. Loads automatically when Claude touches a matching file.

## From: Helper Modules (src/helpers/)

- **localModelPolicyGate.js**: Main-process authorization for workspace allow lists of local models (`transcription`/`llm.allowedLocalModels`; `null` allows all, `[]` none). Every manager in `ipcHandlers.js`'s gate setup gets `localModelPolicy`; a new local engine or server must be added there, or it runs unenforced. `runLocalModelOperation` holds a lease across nested calls (`AsyncLocalStorage`), rechecked before network transfer, native load and inference, and when a result is delivered. Decisions reuse `policyRules.ts`. A held verdict answers at once and refreshes behind it, so a slow network never holds up dictation; only an identity with no verdict waits. A token change refuses new work until its verdict lands, while running work and loaded servers keep theirs (`retained`); `cancelJobs` ends work on an account switch or sign-out, and an unresolved verdict never stops anything. Under a guest or unmanaged verdict a blank model means the engine's default; only a managed policy refuses it. Refusals carry `POLICY_MODEL_BLOCKED`, `POLICY_LOCAL_MODE_BLOCKED`, `POLICY_APP_VERSION_BLOCKED` or `POLICY_UNRESOLVABLE` and are terminal: no retry, no fallback to another engine or the cloud. Transfers keep `createDownloadSignal`'s plain signal, which `bindLocalModelDownload` connects to the lease. In the renderer, `selectPolicyEffectiveSettings` leaves a blocked selection inert (`policyBlockedLocalScopes`) without touching the saved preference, and Local turned off moves the member to an allowed mode

- **llamaServer.js**: The one shared llama-server, holding one model. A start that needs a restart (another model, a bigger context, a different drafter) never cuts off work: it waits while `/slots` reports a slot processing (a read that times out counts as busy, since the server answers between batches; a failed read doesn't), while main has an inference in flight, or for 1 s after a caller was told the server is ready, since the renderer connects to the port itself. The wait stays outside `startupPromise`, so the running model keeps serving. `busyWaitMs` is the deadline (default 60 s; dictation 2 s via `processWithReasoningModel`; pre-warm 0), also covering a wait on another model's load, and running out throws `LOCAL_MODEL_BUSY` with the server untouched, so cleanup falls back to the raw transcript. A caller that gives up ends its wait without swapping its model in (`signal`, `LOCAL_MODEL_CANCELLED`): a note action's cancel reaches it through `localReasoningBridge.cancel`, and Esc in chat through `llama-server-cancel-start`. A policy revoke ends a waiting start the same way and stops only a server that is, or is becoming, the revoked model, never the one answering. A `/slots` read that a handoff or a main-side request overtook counts as busy. Explicit `stop()` calls don't wait. Local chat turns ask main for the server before every request (`localServerFetch.ts`), since a model swapped in during a tool step usually reuses the port

### NVIDIA Parakeet Integration (via sherpa-onnx)

- **parakeet.js**: Model management for NVIDIA Parakeet ASR models
  - Uses sherpa-onnx runtime for cross-platform ONNX inference
  - Bundled binaries in `resources/bin/sherpa-onnx-{platform}-{arch}`
  - Windows: the bundled ONNX Runtime ships as `ow-onnxrt.dll`, not `onnxruntime.dll`. `scripts/download-sherpa-onnx.js` renames it and rewrites the import tables of every sherpa image (`scripts/lib/pe-imports.js`) because Windows 11 ships an older `onnxruntime.dll` in System32 and some loader configurations resolve the bare name to that copy (#2054). `afterPack.js` fails the Windows build if `onnxruntime.dll` is present or `ow-onnxrt.dll` is missing
  - Uses the upstream `-no-tts` archives and bundles only the three executables plus ONNX Runtime. The TTS builds statically link espeak-ng (GPL-3.0) into `sherpa-onnx-c-api`, and nothing in the app loads the sherpa C/C++ API libraries, so they are not shipped
  - INT8 quantized models for efficient CPU inference
  - Models stored in `~/.cache/openwhispr/parakeet-models/`
  - Server pre-warming on startup when `LOCAL_TRANSCRIPTION_PROVIDER=nvidia` is set
  - Provider preference persisted to `.env` via `saveAllKeysToEnvFile()` on server start/stop

- **Available Models**:
  - `parakeet-tdt-0.6b-v3`: Multilingual (25 languages), ~680MB
  - `parakeet-unified-en-0.6b`: English-only, ~631MB, state-of-the-art EN accuracy (5.91% avg WER on Open ASR Leaderboard)
  - `parakeet-tdt-110m-en`: English-only, ~136MB, lightweight TDT transducer with punctuation for low-end machines
  - `nemotron-speech-streaming-en-0.6b`: English-only, ~632MB, cache-aware streaming FastConformer (`"runtime": "online"` in the registry)
  - `nemotron-3.5-asr-streaming-0.6b`: Multilingual (15 transcription-ready languages, auto detection), ~650MB, cache-aware streaming FastConformer (`"runtime": "online"`)
  - `cohere-transcribe-03-2026`: Multilingual (14 languages, NO auto detection — one language per server start), ~1.7GB download / ~2.7GB on disk, Conformer encoder-decoder (`"modelType": "cohere-transcribe"`), most accurate local model (5.42% avg WER). Exposed as the `"cohere"` local provider in settings/UI but served by the same ParakeetManager/sherpa-onnx offline WS server; the dictation language is part of the server identity, so changing it restarts the server. Segments long audio at 30s (model max ~35s)

- **Runtimes**: Models are `offline` (default) or `online` per their registry `runtime` field. Offline models use the bundled `sherpa-onnx-ws-{platform}-{arch}` (offline websocket server); online models use `sherpa-onnx-online-ws-{platform}-{arch}` (online websocket server). Both are downloaded by `scripts/download-sherpa-onnx.js`. Partial/final JSON results are merged by `parakeetWsResult.js`.

- **Streaming Commit (online models)**: For online-runtime models, dictation streams worklet PCM to a persistent websocket stream during capture (regardless of the preview toggle) and commits the flushed text at stop as the final transcript — no second decode of the recording. The stop flush is truncation-aware (`finish()` extends its deadline while results keep arriving and flags `truncated`); anything but a clean flush falls back to the record-then-transcribe path (`transcribe-local-parakeet`), which for online models decodes the whole recording over a single stream (no 15s segmentation; segments only bound memory for very long files).

- **Live Transcription Preview**: When the preview toggle is on and an online-runtime model is selected, the preview shares the streaming-commit websocket: partial results update the preview window live (replacing text via `showTranscriptionPreview`). Offline models keep the 1.5s buffered-chunk path (appending via `appendTranscriptionPreview`). If the stream can't start or dies mid-dictation, the preview falls back to the chunked path and the final transcript falls back to the full decode. Tests: `test/helpers/parakeetOnlineStream.test.js` (mock websocket server).

- **Download URLs**: Models from sherpa-onnx ASR models release on GitHub
