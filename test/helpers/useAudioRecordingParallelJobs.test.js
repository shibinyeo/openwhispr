const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

async function mount(t) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__parallelJobsManager;
    delete globalThis.__pjRecording;
  });
  const toasts = [];
  const hidden = [];
  const completed = [];
  const writes = [];
  const noopDispose = () => () => {};
  const { window } = installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        hideDictationPreview: async () => hidden.push(true),
        completeDictationPreview: async (value) => completed.push(value),
        dictationLifecycleStateChanged: async () => true,
        unregisterCancelHotkey: async () => {},
        writeClipboard: async (text) => {
          writes.push(text);
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-parallel-jobs-hook-",
    mockModules: {
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
      "/utils/visualFrame": "export async function waitForVisualFrames() {}",
      "/helpers/audioManager": `export default class FakeAudioManager {
      constructor() { this.voiceAgentRequested=false; this.sttConfig={success:true}; this.recording=false; this.saves=0; globalThis.__parallelJobsManager=this; }
      setCallbacks(callbacks) { this.callbacks=callbacks; }
      getState() { return { isRecording:globalThis.__pjRecording===true, isProcessing:false }; }
      shouldUseStreaming() { return false; }
      isSttConfigStale() { return false; }
      getRecordingAudioLevel() { return 0; }
      setVoiceAgentRequested() {}
      setTranslationRequested() {}
      async saveTranscription() { this.saves+=1; return true; }
      cleanup() {}
    }`,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    autoPasteEnabled: false,
    keepTranscriptionInClipboard: true,
    snippets: [],
    useLocalWhisper: true,
    pauseMediaOnDictation: false,
  });
  let recording;
  function Harness() {
    recording = useAudioRecording((value) => toasts.push(value), {});
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__parallelJobsManager;
  const act = (fn) => React.act(async () => fn());
  return { toasts, hidden, completed, writes, manager, window, recording: () => recording, act };
}

function backgroundMeta(overrides = {}) {
  const calls = { delivered: 0, saves: 0 };
  return {
    calls,
    meta: {
      job: {
        saveTranscription: async () => {
          calls.saves += 1;
          return true;
        },
      },
      isSuperseded: () => true,
      markDelivered: () => {
        calls.delivered += 1;
      },
      ...overrides,
    },
  };
}

test("pending jobs show as processing only while idle, never while recording", async (t) => {
  const { manager, recording, act } = await mount(t);

  await act(() => manager.callbacks.onPendingJobsChange(2));
  assert.equal(recording().pendingJobs, 2);
  assert.equal(recording().isProcessing, true);

  await act(() => manager.callbacks.onStateChange({ isRecording: true, isProcessing: false }));
  assert.equal(recording().isRecording, true);
  assert.equal(recording().isProcessing, false, "the new recording owns the pill");
  assert.equal(recording().pendingJobs, 2);

  await act(() => manager.callbacks.onPendingJobsChange(0));
  await act(() => manager.callbacks.onStateChange({ isRecording: false, isProcessing: false }));
  assert.equal(recording().isProcessing, false);
});

test("an older job's error waits for the recording in progress to end", async (t) => {
  const { manager, toasts, act } = await mount(t);
  globalThis.__pjRecording = true;
  await act(() => manager.callbacks.onStateChange({ isRecording: true, isProcessing: false }));

  const { meta } = backgroundMeta();
  await act(() => manager.callbacks.onError({ code: "BOOM", message: "older failed" }, meta));
  assert.equal(toasts.length, 0, "no card over a live recording");

  globalThis.__pjRecording = false;
  await act(() => manager.callbacks.onStateChange({ isRecording: false, isProcessing: false }));
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].variant, "destructive");
});

test("an older job's result is delivered quietly and saved with its own audio", async (t) => {
  const { manager, hidden, completed, writes, recording, act } = await mount(t);
  globalThis.__pjRecording = true;
  const { meta, calls } = backgroundMeta();

  await act(() =>
    manager.callbacks.onTranscriptionComplete(
      { success: true, text: "older words", source: "local" },
      meta
    )
  );

  assert.deepEqual(writes, ["older words"], "clipboard delivery still happens");
  assert.equal(calls.saves, 1, "saved through the job, not the manager");
  assert.equal(manager.saves, 0);
  assert.equal(calls.delivered, 1);
  assert.deepEqual(hidden, [], "must not hide the newer recording's preview");
  assert.deepEqual(completed, [], "must not complete the newer recording's preview");
  assert.equal(recording().pendingJobs, 0);
});

test("a result without job metadata keeps the existing behaviour", async (t) => {
  const { manager, completed, act } = await mount(t);

  await act(() =>
    manager.callbacks.onTranscriptionComplete({ success: true, text: "plain", source: "local" })
  );

  assert.equal(manager.saves, 1);
  assert.equal(completed.length, 1);
});
