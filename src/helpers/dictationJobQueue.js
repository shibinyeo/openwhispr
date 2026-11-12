// Parallel batch dictation: each stopped recording becomes a "job" that
// transcribes concurrently with later recordings, while its result is
// delivered strictly in recording order.
//
// A job is `Object.create(manager)`: per-recording fields are copied onto it,
// a few shared caches are forwarded to the manager, and everything else
// (methods, infrastructure objects, settings) is inherited. The existing
// processing code therefore runs unchanged as `job.processAudio(...)`, with
// every `this.x` read/write landing on the job instead of the next recording.
import logger from "../utils/logger";

// Per-recording state: copied onto the job so the next recording can't clobber it.
export const BATCH_JOB_STATE_KEYS = [
  "voiceAgentRequested",
  "translationRequested",
  "translationApplied",
  "pendingSelectionEdit",
  "pendingAssistantConversation",
  "pendingCleanupFailure",
  "screenContextPromise",
  "toneStylePromise",
  "lastToneAppCategory",
  "toneStyleStartDeadline",
  "selectionCapturePromise",
  "streamingFallbackReason",
  "_localSpeechGateState",
  "_receivedAudioData",
  "recordingStartTime",
  "recordingMimeType",
  "_batchSegments",
  "_streamingCommitActive",
];

// Of those, consumed by the processing path: the manager's copy is reset when
// the job forks so a later recording can't pick up a stale value.
const BATCH_JOB_RESET_ON_FORK = {
  translationApplied: false,
  pendingSelectionEdit: null,
  pendingAssistantConversation: null,
  pendingCleanupFailure: null,
  screenContextPromise: null,
  toneStylePromise: null,
  selectionCapturePromise: null,
  streamingFallbackReason: null,
  _localSpeechGateState: null,
  recordingStartTime: null,
  _batchSegments: [],
};

// Caches that outlive a single job: reads and writes go through to the manager.
export const BATCH_JOB_SHARED_KEYS = [
  "cachedApiKey",
  "cachedApiKeyProvider",
  "reasoningAvailabilityCache",
  "cachedReasoningPreference",
  "_shownCleanupSetupKey",
  "sttConfig",
  "sttConfigFetchedAt",
];

// A delivery that never settles (hung paste IPC) must not stall later jobs forever.
const DELIVERY_WATCHDOG_MS = 30_000;

const noop = () => {};

function activeJobs(root) {
  return (root._batchJobs ??= []);
}

export function pendingBatchJobCount(root) {
  return activeJobs(root).filter((job) => !job._batchCancelled && !job._batchDelivered).length;
}

function notify(root) {
  const count = pendingBatchJobCount(root);
  if (root._lastNotifiedPendingJobs === count) return;
  root._lastNotifiedPendingJobs = count;
  root.onPendingJobsChange?.(count);
}

export function beginBatchJob(root) {
  const job = Object.create(root);

  for (const key of BATCH_JOB_STATE_KEYS) job[key] = root[key];
  for (const [key, value] of Object.entries(BATCH_JOB_RESET_ON_FORK)) {
    root[key] = Array.isArray(value) ? [] : value;
  }
  for (const key of BATCH_JOB_SHARED_KEYS) {
    Object.defineProperty(job, key, {
      get: () => root[key],
      set: (value) => {
        root[key] = value;
      },
      configurable: true,
      enumerable: true,
    });
  }

  Object.assign(job, {
    isRecording: false,
    isStreaming: false,
    isProcessing: true,
    lastAudioBlob: null,
    lastAudioMetadata: null,
    _activeProcessingPipeline: null,
    _processingCancellationGeneration: 0,
    _activeTranscriptionAbortController: null,
    _batchRoot: root,
    _batchSeq: root._recordingSeq ?? 0,
    _batchCancelled: false,
    _batchDelivered: false,
    _batchDelivering: false,
    _batchDeliveries: [],
  });

  // Ordering: a job's results are delivered only after the previous job's turn
  // is over. `released` resolves when this job's turn ends, for any reason.
  const turn = root._batchDeliveryTail ?? Promise.resolve();
  let release = noop;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  root._batchDeliveryTail = turn.then(() => released);
  job._batchRelease = () => {
    release();
    release = noop;
  };

  const meta = {
    job,
    isSuperseded: () => (root._recordingSeq ?? 0) !== job._batchSeq,
    markDelivered: () => {
      if (job._batchDelivered) return;
      job._batchDelivered = true;
      job._batchRelease();
      logger.debug("Batch job delivered", { seq: job._batchSeq }, "audio");
      notify(root);
    },
  };

  const inTurn =
    (deliver, { delivering = false } = {}) =>
    (...args) => {
      const run = turn.then(async () => {
        if (job._batchCancelled) return undefined;
        if (delivering) job._batchDelivering = true;
        let watchdog = null;
        if (delivering) {
          watchdog = setTimeout(() => {
            logger.warn(
              "Batch job delivery stalled, releasing queue",
              { seq: job._batchSeq },
              "audio"
            );
            job._batchRelease();
          }, DELIVERY_WATCHDOG_MS);
        }
        try {
          return await deliver(...args);
        } finally {
          if (watchdog) clearTimeout(watchdog);
        }
      });
      job._batchDeliveries.push(run);
      return run;
    };

  job.onTranscriptionComplete = inTurn((result) => root.onTranscriptionComplete?.(result, meta), {
    delivering: true,
  });
  job.onError = inTurn((error) => root.onError?.(error, meta));
  job.onNoAudio = inTurn(() => root.onNoAudio?.(meta));
  job.onTranslationFallback = inTurn((payload) => root.onTranslationFallback?.(payload));
  // The job settling must never report idle while the manager is recording.
  job.onStateChange = noop;

  activeJobs(root).push(job);
  logger.debug(
    "Batch job queued",
    { seq: job._batchSeq, pending: pendingBatchJobCount(root) },
    "audio"
  );
  notify(root);
  return job;
}

// Runs in finalizeBatchRecording's finally: every exit path (result, error,
// empty recording, speech-gate skip, cancel) ends up here and frees the slot.
export async function endBatchJob(root, job) {
  try {
    await Promise.allSettled(job._batchDeliveries);
  } finally {
    job._batchDelivered = true;
    job._batchRelease();
    root._batchJobs = activeJobs(root).filter((candidate) => candidate !== job);
    logger.debug("Batch job released", { seq: job._batchSeq }, "audio");
    notify(root);
  }
}

// Cancels every undelivered job. A job already pasting is left alone, like
// cancelling during a paste today. Slots are released immediately because a
// local-whisper decode can't be aborted and must not block later jobs.
export function cancelBatchJobs(root) {
  let cancelled = 0;
  for (const job of activeJobs(root)) {
    if (job._batchCancelled || job._batchDelivered || job._batchDelivering) continue;
    job._batchCancelled = true;
    job._processingCancellationGeneration = (job._processingCancellationGeneration ?? 0) + 1;
    job.isProcessing = false;
    root._cancelActivationCapture?.(job._activeProcessingPipeline?.activationCapture);
    try {
      job._activeTranscriptionAbortController?.abort();
    } catch {
      // Already settled.
    }
    job._activeTranscriptionAbortController = null;
    job._batchRelease();
    cancelled += 1;
    logger.debug("Batch job cancelled", { seq: job._batchSeq }, "audio");
  }
  if (cancelled > 0) notify(root);
  return cancelled;
}
