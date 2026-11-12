const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");

async function loadManagerClass(t) {
  const { AudioManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-parallel-jobs-test-",
    settingsKey: "__parallelJobsSettings",
    settings: {
      useLocalWhisper: true,
      localTranscriptionProvider: "whisper",
      whisperModel: "base",
      cloudTranscriptionMode: "byok",
      isSignedIn: false,
    },
  });
  return AudioManager;
}

// A manager whose "transcription" for each blob is held open until the test
// releases it, so completion order can be chosen independently of record order.
function createManager(AudioManager) {
  const gates = new Map();
  const log = { delivered: [], errors: [], noAudio: 0, states: [], pending: [], metas: [] };
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isRecording: true,
    isProcessing: false,
    _recordingSeq: 1,
    _processingCancellationGeneration: 0,
    _streamingCancellationGeneration: 0,
    _streamingStopPromise: null,
    _activeTranscriptionAbortController: null,
    _batchSegments: [],
    _receivedAudioData: true,
    _localSpeechGateState: null,
    _streamingCommitActive: false,
    recordingMimeType: "audio/webm",
    recordingStartTime: Date.now(),
    translationRequested: false,
    toneStylePromise: null,
    lastAudioBlob: null,
    micRecovery: { stop() {} },
    preparedMicCapture: { active: false },
    teardownSpeechGate() {},
    cleanupPreview: async () => null,
    shouldShowPreviewCleanupState: () => false,
    mergeRecordedSegments: async (segments) => segments[0],
    getLargestRecordedSegment: () => null,
    processAudio: async function (audioBlob, _metadata, pipeline) {
      const gate = gates.get(audioBlob);
      const outcome = await gate.promise;
      this.lastAudioBlob = audioBlob;
      if (outcome === "fail") {
        await this.onError({ code: "BOOM", message: audioBlob.label });
      } else if (outcome === "empty") {
        await this.onNoAudio();
      } else {
        await this.onTranscriptionComplete({ success: true, text: audioBlob.label });
      }
      this._settleProcessingPipeline(pipeline);
    },
    onStateChange: (state) => log.states.push(state),
    onPendingJobsChange: (count) => log.pending.push(count),
    onTranscriptionComplete: (result, meta) => {
      log.delivered.push(result.text);
      log.metas.push(meta);
      meta?.markDelivered();
    },
    onError: (error) => log.errors.push(error.message),
    onNoAudio: () => {
      log.noAudio += 1;
    },
  });
  manager._requestStreamingCancellation = () => {};

  const makeRecording = (label) => {
    const blob = new Blob([new Uint8Array(512)], { type: "audio/webm" });
    blob.label = label;
    gates.set(blob, deferred());
    return blob;
  };
  // Stops the current recording and, like the real hotkey flow, lets the next
  // one start straight away.
  const stopRecording = (blob) => {
    manager._receivedAudioData = true;
    manager.recordingStartTime = Date.now();
    const done = manager.finalizeBatchRecording(blob);
    manager.isRecording = false;
    return done;
  };
  const startNextRecording = () => {
    manager._recordingSeq += 1;
    manager._receivedAudioData = false;
    manager.isRecording = true;
  };
  const finish = (blob, outcome = "ok") => gates.get(blob).resolve(outcome);
  return { manager, log, makeRecording, stopRecording, startNextRecording, finish };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a job that finishes first is held until the earlier job is delivered", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, log, makeRecording, stopRecording, startNextRecording, finish } =
    createManager(AudioManager);
  const a = makeRecording("A");
  const b = makeRecording("B");

  const doneA = stopRecording(a);
  startNextRecording();
  const doneB = stopRecording(b);

  finish(b);
  await tick();
  assert.deepEqual(log.delivered, [], "B must wait for A");

  finish(a);
  await Promise.all([doneA, doneB]);
  assert.deepEqual(log.delivered, ["A", "B"]);
});

test("a failed or empty earlier job releases its slot for later jobs", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, log, makeRecording, stopRecording, startNextRecording, finish } =
    createManager(AudioManager);
  const a = makeRecording("A");
  const b = makeRecording("B");
  const c = makeRecording("C");

  const done = [stopRecording(a)];
  startNextRecording();
  done.push(stopRecording(b));
  startNextRecording();
  done.push(stopRecording(c));

  finish(c);
  finish(b, "empty");
  finish(a, "fail");
  await Promise.all(done);

  assert.deepEqual(log.errors, ["A"]);
  assert.equal(log.noAudio, 1);
  assert.deepEqual(log.delivered, ["C"]);
  assert.equal(manager.getState().pendingJobs, 0);
});

test("the manager is free to record while a job transcribes and never reports processing", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, log, makeRecording, stopRecording, startNextRecording, finish } =
    createManager(AudioManager);
  const a = makeRecording("A");

  const doneA = stopRecording(a);
  assert.equal(manager.isProcessing, false);
  assert.equal(manager.getState().pendingJobs, 1);
  assert.deepEqual(log.pending, [1]);

  startNextRecording();
  finish(a);
  await doneA;

  assert.equal(manager.isRecording, true, "a finished job must not end the newer recording");
  assert.ok(
    log.states.every((state) => state.isProcessing === false),
    "batch jobs are surfaced as a count, not as processing"
  );
  assert.equal(
    log.states.filter((state) => state.isRecording === false).length,
    1,
    "only the stop itself reports not-recording"
  );
  assert.deepEqual(log.pending, [1, 0]);
});

test("a job keeps its own recording state when the next recording overwrites the manager's", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, makeRecording, stopRecording, startNextRecording, finish } =
    createManager(AudioManager);
  const a = makeRecording("A");
  manager.translationRequested = true;
  manager.toneStylePromise = Promise.resolve("tone-A");
  const seen = {};
  const original = manager.processAudio;
  manager.processAudio = async function (...args) {
    seen.occurredAt = args[1].analyticsOccurredAt;
    seen.translationRequested = this.translationRequested;
    seen.tone = await this.toneStylePromise;
    return original.apply(this, args);
  };

  const doneA = stopRecording(a);
  startNextRecording();
  manager.translationRequested = false;
  manager.toneStylePromise = Promise.resolve("tone-B");
  manager.recordingStartTime = 123;
  finish(a);
  await doneA;

  assert.equal(seen.translationRequested, true);
  assert.equal(seen.tone, "tone-A");
  assert.ok(seen.occurredAt && seen.occurredAt !== new Date(123).toISOString());
  assert.equal(manager.recordingStartTime, 123, "the job must not wipe the next recording's start");
  assert.equal(manager.lastAudioBlob, null, "the job's audio stays on the job");
});

test("shared caches written by a job are visible on the manager", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, makeRecording, stopRecording, finish } = createManager(AudioManager);
  const a = makeRecording("A");
  const original = manager.processAudio;
  manager.processAudio = async function (...args) {
    this.cachedApiKey = "key-from-job";
    return original.apply(this, args);
  };
  const doneA = stopRecording(a);
  finish(a);
  await doneA;
  assert.equal(manager.cachedApiKey, "key-from-job");
});

test("cancelling pending jobs delivers nothing and does not block later jobs", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, log, makeRecording, stopRecording, startNextRecording, finish } =
    createManager(AudioManager);
  const a = makeRecording("A");
  const b = makeRecording("B");

  const doneA = stopRecording(a);
  startNextRecording();
  const doneB = stopRecording(b);
  assert.equal(manager.getState().pendingJobs, 2);

  assert.equal(manager.cancelProcessing(), true);
  assert.equal(manager.getState().pendingJobs, 0);

  startNextRecording();
  const c = makeRecording("C");
  const doneC = stopRecording(c);
  finish(c);
  await doneC;
  finish(a);
  finish(b);
  await Promise.all([doneA, doneB]);

  assert.deepEqual(log.delivered, ["C"]);
});

test("a second stop while the first is still finalizing does not queue an empty job", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createManager(AudioManager);
  let finalizeCalls = 0;
  manager.finalizeBatchRecording = () => {
    finalizeCalls += 1;
  };
  manager.mediaRecorder = {
    state: "recording",
    stop() {
      this.state = "inactive";
    },
  };
  manager.isStreaming = false;

  assert.equal(manager.stopRecording(), true);
  assert.equal(manager.stopRecording(), true);
  assert.equal(finalizeCalls, 0, "the recorder's onstop owns finalization");
});

test("a streaming start is refused while batch jobs are pending", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, makeRecording, stopRecording, finish } = createManager(AudioManager);
  manager.streamingStartInProgress = false;
  manager._settleStreamingStart = () => {};
  manager.isRecordingAllowedByPolicy = () => true;
  const a = makeRecording("A");
  const doneA = stopRecording(a);

  assert.equal(await manager.startStreamingRecording(), false);
  finish(a);
  await doneA;
});

test("the manager flags a preview stop in flight until it settles", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, makeRecording, stopRecording, finish } = createManager(AudioManager);
  const previewStop = deferred();
  manager.cleanupPreview = () => previewStop.promise;
  const a = makeRecording("A");

  const doneA = stopRecording(a);
  assert.ok(manager._previewStopInFlight, "a newer recording must not open a second preview");

  previewStop.resolve(null);
  finish(a);
  await doneA;
  assert.equal(manager._previewStopInFlight, null);
});
