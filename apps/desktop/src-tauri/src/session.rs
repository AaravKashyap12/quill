use crate::asr::AsrPass;
use crate::audio::{AudioCapture, AudioSnapshot};
use crate::cleanup;
use crate::dictionary;
#[cfg(windows)]
use crate::downloads;
use crate::hotkeys;
use crate::injection;
use crate::metrics;
#[cfg(windows)]
use crate::model::ComputeBackend;
use crate::model::{
    AppSettings, CleanupProvider, HotkeyBehavior, HotkeyConfig, Mode, TranscriptionProvider,
};
use crate::recovery;
#[cfg(test)]
use crate::register::Register;
use crate::streaming::TimedWord;
use crate::transcription::TranscriptionRuntime;
use anyhow::{anyhow, Result};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const PASS_INTERVAL_MS: u64 = 700;
const MIN_AUDIO_MS: u64 = 800;
/// How often the audio recovery WAV is rewritten while a session is
/// actively recording. Writing the whole cumulative buffer every ASR pass
/// (~700 ms) makes long recordings quadratic in disk I/O; at 15 s cadence a
/// 20-min recording issues ~80 writes instead of ~1700, and each is
/// off-loaded to a background thread anyway.
const AUDIO_CHECKPOINT_INTERVAL_MS: u64 = 15_000;

#[derive(Default)]
struct SessionControlState {
    update_requested: bool,
    engine_stopped: bool,
    session_active: bool,
}

/// Coordinates the long-lived speech thread with the updater. Windows cannot
/// replace whisper.cpp DLLs while the sidecar has them mapped, so installation
/// waits for an explicit stopped acknowledgement rather than relying on app
/// process shutdown timing.
#[derive(Default)]
pub struct SessionControl {
    state: Mutex<SessionControlState>,
    changed: Condvar,
}

impl SessionControl {
    pub fn stop_for_update(&self, timeout: Duration) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "The speech engine state is unavailable".to_string())?;
        if state.session_active {
            return Err(
                "Finish the current dictation before installing the update, then try again."
                    .to_string(),
            );
        }

        state.update_requested = true;
        self.changed.notify_all();
        let (mut state, result) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !state.engine_stopped)
            .map_err(|_| "The speech engine state is unavailable".to_string())?;
        if result.timed_out() && !state.engine_stopped {
            state.update_requested = false;
            self.changed.notify_all();
            return Err(
                "Quill could not stop the local speech engine. Quit Quill from the tray and run the installer again."
                    .to_string(),
            );
        }
        Ok(())
    }

    pub fn resume_after_failed_update(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.update_requested = false;
            state.engine_stopped = false;
            self.changed.notify_all();
        }
    }

    fn stop_requested(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.update_requested)
            .unwrap_or(true)
    }

    fn park_engine_for_update(&self) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if !state.update_requested {
            return;
        }
        state.engine_stopped = true;
        self.changed.notify_all();
        while state.update_requested {
            let Ok(next) = self.changed.wait(state) else {
                return;
            };
            state = next;
        }
        state.engine_stopped = false;
    }

    fn try_start_session(self: &Arc<Self>) -> Option<SessionActivity> {
        let mut state = self.state.lock().ok()?;
        if state.update_requested || state.session_active {
            return None;
        }
        state.session_active = true;
        Some(SessionActivity(Arc::clone(self)))
    }

    fn finish_session(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.session_active = false;
            self.changed.notify_all();
        }
    }
}

struct SessionActivity(Arc<SessionControl>);

impl Drop for SessionActivity {
    fn drop(&mut self) {
        self.0.finish_session();
    }
}

pub fn spawn(
    app: AppHandle,
    settings: Arc<RwLock<AppSettings>>,
    hotkey_capture: Arc<AtomicBool>,
    control: Arc<SessionControl>,
) {
    std::thread::Builder::new()
        .name("quill-session".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build();
            let Ok(runtime) = runtime else {
                emit_status(
                    &app,
                    "error",
                    None,
                    "Failed to create Quill's speech session runtime",
                    None,
                );
                return;
            };
            let mut last_failure = String::new();
            loop {
                control.park_engine_for_update();
                if let Err(error) = runtime.block_on(run(
                    app.clone(),
                    Arc::clone(&settings),
                    Arc::clone(&hotkey_capture),
                    Arc::clone(&control),
                )) {
                    if control.stop_requested() {
                        continue;
                    }
                    let error_text = error.to_string();
                    let waiting_for_model = error_text.contains("is not installed");
                    if error_text != last_failure {
                        if waiting_for_model {
                            tracing::info!("speech model is not installed; waiting for setup");
                        } else {
                            tracing::error!(%error, "speech session loop failed; restarting");
                        }
                        last_failure = error_text.clone();
                    }
                    emit_voice_pill(&app, "error", None, Some("Couldn't process audio"), None);
                    let status_message = if waiting_for_model {
                        "Waiting for the speech model download".to_owned()
                    } else {
                        format!("Speech input unavailable: {error}")
                    };
                    emit_status(&app, "error", None, &status_message, None);
                    std::thread::sleep(Duration::from_secs(if waiting_for_model { 2 } else { 1 }));
                }
            }
        })
        .expect("failed to start Quill session thread");
}

async fn run(
    app: AppHandle,
    shared_settings: Arc<RwLock<AppSettings>>,
    hotkey_capture: Arc<AtomicBool>,
    control: Arc<SessionControl>,
) -> Result<()> {
    let startup_settings = read_settings(&shared_settings)?;
    emit_status(
        &app,
        "processing",
        None,
        "Preparing speech recognition",
        None,
    );
    let mut runtime = TranscriptionRuntime::start(&app, &startup_settings).await?;
    metrics::record(
        "whisperColdLoad",
        runtime.cold_load_ms(),
        None,
        Some(runtime.backend_name()),
    )?;
    // Snapshot the engine-affecting settings the running server was booted
    // with, so we can detect drift each loop iteration and hot-swap the
    // server when the user changes model or compute backend.
    let mut loaded_model = startup_settings.whisper_model.clone();
    let mut loaded_backend = startup_settings.backend;
    let mut loaded_provider = startup_settings.transcription_provider;
    #[cfg(windows)]
    let mut loaded_cuda_generation = downloads::cuda_runtime_generation(&app);
    emit_status(&app, "ready", None, runtime.ready_message(), None);
    // Install the native listener before accepting any shortcut. Its event
    // queue stays responsive even while this async loop awaits Whisper.
    let mut hotkey_monitor = hotkeys::HotkeyMonitor::start()?;

    let mut dictation_key = KeyRuntime::default();
    let mut scribe_key = KeyRuntime::default();
    let mut active: Option<ActiveSession> = None;
    let mut deferred_insertions: Vec<DeferredInsertion> = Vec::new();

    loop {
        if control.stop_requested() {
            runtime.shutdown().await?;
            return Ok(());
        }
        let settings = read_settings(&shared_settings)?;

        // Hot-swap the whisper.cpp server when the user picks a different
        // model or compute backend. Guarded on `active.is_none()` because
        // reloading mid-utterance would drop the in-flight audio and produce
        // a mangled transcript. Language is passed per request, so it does
        // NOT require a restart. Failure to load the new engine bubbles up
        // to the outer supervisor loop, which will retry with the old
        // settings once they're re-persisted.
        #[cfg(windows)]
        let cuda_generation = downloads::cuda_runtime_generation(&app);
        #[cfg(windows)]
        let cuda_pack_changed = settings.transcription_provider
            == crate::model::TranscriptionProvider::Local
            && matches!(
                settings.backend,
                ComputeBackend::Auto | ComputeBackend::Cuda
            )
            && cuda_generation != loaded_cuda_generation;
        #[cfg(not(windows))]
        let cuda_pack_changed = false;
        if active.is_none()
            && (settings.whisper_model != loaded_model
                || settings.backend != loaded_backend
                || settings.transcription_provider != loaded_provider
                || cuda_pack_changed)
        {
            emit_status(
                &app,
                "processing",
                None,
                "Switching speech recognition provider",
                None,
            );
            runtime.shutdown().await?;
            runtime = TranscriptionRuntime::start(&app, &settings).await?;
            loaded_model = settings.whisper_model.clone();
            loaded_backend = settings.backend;
            loaded_provider = settings.transcription_provider;
            #[cfg(windows)]
            {
                loaded_cuda_generation = cuda_generation;
            }
            emit_status(&app, "ready", None, runtime.ready_message(), None);
        }

        // Text that could not be safely delivered while its editor was in
        // the background is retried only after that original editor returns
        // to the foreground. It must never follow the user into Chrome (or
        // any other newly focused application).
        if active.is_none() {
            flush_deferred_insertions(&mut deferred_insertions, &app)?;
        }
        let state_changes =
            hotkey_monitor.drain_pair(&settings.dictation_hotkey, &settings.scribe_hotkey);
        #[cfg(target_os = "macos")]
        {
            // A standalone modifier becoming a keyboard chord is cancellation,
            // never a normal release that would transcribe/upload its audio.
            // The monitor latches this while microphone/ASR startup is awaiting.
            cancel_sampled_session(
                hotkey_monitor.take_cancelled(),
                &mut dictation_key,
                &mut scribe_key,
                &mut active,
                |session| session.mode,
                |session| session.cancel(&app),
            );
        }
        // The settings UI captures a new shortcut by listening for a keypress
        // in a focused button. Actually firing the mode in parallel would open
        // the overlay every time the user pressed their current hotkey. While
        // capture is on we drop the poll result but leave the key runtime in
        // sync, so releasing the keys does not leave a stuck state.
        let capturing = hotkey_capture.load(Ordering::Relaxed);
        // Old settings may still contain a secondary chord. It cannot start,
        // stop or steal a locked recording. Only the primary key owns a session.
        let mut pressed = dictation_key.active(&settings.dictation_hotkey);
        for (primary, _) in state_changes {
            pressed = dictation_key.update(primary, &settings.dictation_hotkey);
        }
        if capturing {
            dictation_key.unlock();
        }
        let desired_mode = (pressed && !capturing).then_some(Mode::Dictation);
        let current_mode = active.as_ref().map(|session| session.mode);

        if desired_mode != current_mode {
            let mut carried_target = None;
            if let Some(mut session) = active.take() {
                session.finish(&runtime, &app).await?;
                carried_target = Some(session.target.clone());
                if let Some(deferred) = session.take_deferred_insertion() {
                    if deferred.retry.last_error.is_none() {
                        emit_status(
                            &app,
                            "ready",
                            None,
                            "Text queued — return to the original editor to insert",
                            None,
                        );
                    }
                    deferred_insertions.push(deferred);
                }
            }
            if let Some(mode) = desired_mode {
                active = attempt_session_start(
                    &control,
                    &mut dictation_key,
                    &mut scribe_key,
                    |activity| {
                        ActiveSession::start(mode, settings.clone(), &app, carried_target, activity)
                    },
                    |error| {
                        tracing::warn!(%error, "could not start speech session");
                        show_overlay(&app, mode, true);
                        emit_voice_pill(&app, "error", Some(mode), Some(&error.to_string()), None);
                        emit_status(&app, "error", Some(mode), &error.to_string(), None);
                    },
                );
            }
        }

        if let Some(session) = active.as_mut() {
            session.flush_pending_if_target_is_foreground(&app)?;
            session.poll_preview(&app).await;
            if session.last_pass.elapsed() >= Duration::from_millis(PASS_INTERVAL_MS) {
                session.last_pass = Instant::now();
                if let TranscriptionRuntime::Fluid(engine) = &runtime {
                    if session.settings.live_preview && session.preview.is_none() {
                        let tail = session.audio.preview()?;
                        if tail.duration_ms >= 550 && audio_peak(&tail) >= 0.002 {
                            let engine = engine.clone();
                            session.preview = Some(tokio::spawn(async move {
                                tokio::time::timeout(
                                    Duration::from_secs(3),
                                    engine.transcribe(&tail.samples),
                                )
                                .await
                                .ok()?
                                .ok()
                            }));
                        }
                    }
                }
                // No cloud or Apple requests while listening. Only take a full
                // snapshot when Whisper or the recovery writer needs one.
                let checkpoint = session.settings.keep_recovery_audio
                    && session
                        .last_audio_checkpoint
                        .map(|last| {
                            last.elapsed() >= Duration::from_millis(AUDIO_CHECKPOINT_INTERVAL_MS)
                        })
                        .unwrap_or(true);
                if runtime.supports_rolling() || checkpoint {
                    let snapshot = session.audio.snapshot()?;
                    if snapshot.duration_ms >= MIN_AUDIO_MS
                        && snapshot.duration_ms >= session.last_audio_ms + PASS_INTERVAL_MS / 2
                    {
                        session.process_pass(&runtime, &app, snapshot).await?;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(12)).await;
    }
}

// A target/audio startup failure is local to this attempt. Keep the engine and
// sampler alive, release activity via RAII, and require a new shortcut press.
fn attempt_session_start<T>(
    control: &Arc<SessionControl>,
    dictation_key: &mut KeyRuntime,
    scribe_key: &mut KeyRuntime,
    start: impl FnOnce(SessionActivity) -> Result<T>,
    report: impl FnOnce(&anyhow::Error),
) -> Option<T> {
    let Some(activity) = control.try_start_session() else {
        dictation_key.unlock();
        scribe_key.unlock();
        return None;
    };
    match start(activity) {
        Ok(session) => Some(session),
        Err(error) => {
            dictation_key.reject_start();
            scribe_key.reject_start();
            report(&error);
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn cancel_sampled_session<T>(
    cancelled: (bool, bool),
    dictation: &mut KeyRuntime,
    scribe: &mut KeyRuntime,
    active: &mut Option<T>,
    mode: impl FnOnce(&T) -> Mode,
    cancel: impl FnOnce(T),
) {
    if cancelled.0 {
        dictation.unlock();
    }
    if cancelled.1 {
        scribe.unlock();
    }
    let matches = active.as_ref().is_some_and(|session| match mode(session) {
        Mode::Dictation => cancelled.0,
        Mode::Scribe => cancelled.1,
    });
    if matches {
        if let Some(session) = active.take() {
            cancel(session);
        }
    }
}

#[derive(Default)]
struct KeyRuntime {
    was_down: bool,
    locked: bool,
    failed_hold: bool,
}

impl KeyRuntime {
    fn update(&mut self, state: hotkeys::HotkeyState, config: &HotkeyConfig) -> bool {
        // macOS retains sampled presses while ASR awaits; Windows keeps its
        // existing physical-edge / short-tap fallback.
        let presses = state.press_count(self.was_down);
        self.was_down = state.down;
        if self.failed_hold && state.down && presses == 0 {
            return false;
        }
        self.failed_hold = false;
        match config.behavior {
            HotkeyBehavior::Hold => state.down,
            HotkeyBehavior::TapToLock => {
                if presses % 2 == 1 {
                    self.locked = !self.locked;
                }
                self.locked
            }
        }
    }

    fn unlock(&mut self) {
        self.locked = false;
    }

    fn active(&self, config: &HotkeyConfig) -> bool {
        if self.failed_hold {
            return false;
        }
        match config.behavior {
            HotkeyBehavior::Hold => self.was_down,
            HotkeyBehavior::TapToLock => self.locked,
        }
    }

    fn reject_start(&mut self) {
        self.unlock();
        self.failed_hold = self.was_down;
    }
}

struct ActiveSession {
    _activity: SessionActivity,
    recovery_id: String,
    mode: Mode,
    settings: AppSettings,
    target: injection::InsertionTarget,
    scribe_context: crate::scribe_context::CapturedScribeContext,
    audio: AudioCapture,
    started: Instant,
    last_pass: Instant,
    preview: Option<tokio::task::JoinHandle<Option<AsrPass>>>,
    meter_running: Arc<AtomicBool>,
    last_audio_ms: u64,
    transcript: String,
    pending_insertion: String,
    original: Option<String>,
    pending_notice_sent: bool,
    insertion_retry: InsertionRetry,
    review_opened: bool,
    /// When the last audio-recovery WAV was written. Throttles the write so
    /// long recordings don't rewrite an ever-growing buffer every ASR pass.
    last_audio_checkpoint: Option<Instant>,
}

impl ActiveSession {
    #[cfg(target_os = "macos")]
    fn cancel(self, app: &AppHandle) {
        self.meter_running.store(false, Ordering::Release);
        if let Err(error) = recovery::clear_if_matches(&self.recovery_id) {
            tracing::warn!(%error, "could not clear cancelled recording recovery");
        }
        hide_overlay(app);
        emit_status(
            app,
            "ready",
            None,
            "Recording cancelled for keyboard shortcut",
            None,
        );
        // Dropping AudioCapture stops the microphone. Do not call finish().
    }

    fn start(
        mode: Mode,
        settings: AppSettings,
        app: &AppHandle,
        carried_target: Option<injection::InsertionTarget>,
        activity: SessionActivity,
    ) -> Result<Self> {
        // Capture before showing the overlay: the target is the text field
        // active at the hotkey, not Quill's own affordance or a later app.
        let target = match carried_target {
            Some(target) => target,
            None => injection::capture_target()?,
        };
        let scribe_context = if mode == Mode::Scribe {
            crate::scribe_context::CapturedScribeContext::capture(&settings, &target)
        } else {
            crate::scribe_context::CapturedScribeContext::empty(
                crate::register::resolve_target_app(&target),
                false,
            )
        };
        let behavior = match mode {
            Mode::Dictation => &settings.dictation_hotkey.behavior,
            Mode::Scribe => &settings.scribe_hotkey.behavior,
        };
        let opening_message = if *behavior == HotkeyBehavior::Hold {
            "Opening microphone — keep holding"
        } else {
            "Opening microphone — wait to speak"
        };
        show_overlay(app, mode, true);
        emit_voice_pill(app, "starting", Some(mode), Some(opening_message), None);
        emit_status(app, "processing", Some(mode), opening_message, None);
        let audio_open_started = Instant::now();
        let audio = AudioCapture::start(settings.audio_input_device.as_deref())?;
        tracing::info!(
            elapsed_ms = audio_open_started.elapsed().as_millis(),
            "microphone opened for session"
        );
        let meter_running = Arc::new(AtomicBool::new(true));
        let meter_task_running = Arc::clone(&meter_running);
        let meter_levels = audio.visual_levels_handle();
        let meter_app = app.clone();
        tauri::async_runtime::spawn(async move {
            while meter_task_running.load(Ordering::Acquire) {
                tokio::time::sleep(Duration::from_millis(42)).await;
                if !meter_task_running.load(Ordering::Acquire) {
                    break;
                }
                let levels = meter_levels
                    .lock()
                    .map(|current| *current)
                    .unwrap_or([0.0; crate::audio::VISUALIZER_BARS]);
                emit_audio_levels(&meter_app, mode, levels);
            }
        });
        tracing::info!(
            mode = mode_name(mode),
            device = %audio.device_name,
            "session started"
        );
        crate::undo::clear(app);
        show_overlay(app, mode, true);
        emit_voice_pill(app, "recording", Some(mode), None, None);
        emit_status(
            app,
            "listening",
            Some(mode),
            if mode == Mode::Dictation {
                "Dictation listening"
            } else {
                "Scribe listening"
            },
            (mode == Mode::Scribe).then_some(settings.cleanup_base_url.as_str()),
        );
        Ok(Self {
            _activity: activity,
            recovery_id: recovery::new_recovery_id(),
            mode,
            settings,
            target,
            scribe_context,
            audio,
            started: Instant::now(),
            last_pass: Instant::now(),
            preview: None,
            meter_running,
            last_audio_ms: 0,
            transcript: String::new(),
            pending_insertion: String::new(),
            original: None,
            pending_notice_sent: false,
            insertion_retry: InsertionRetry::default(),
            review_opened: false,
            last_audio_checkpoint: None,
        })
    }

    fn stop_preview(&mut self) {
        if let Some(job) = self.preview.take() {
            // The helper process uses kill_on_drop. Nothing from an abandoned
            // task can emit an event or take part in the final insertion.
            job.abort();
        }
    }

    async fn poll_preview(&mut self, app: &AppHandle) {
        if self.preview.as_ref().is_some_and(|task| task.is_finished()) {
            if let Some(job) = self.preview.take() {
                if let Ok(Some(pass)) = job.await {
                    self.show_preview(app, &dictation_source(&pass));
                }
            }
        }
    }

    fn show_preview(&self, app: &AppHandle, raw: &str) {
        if self.settings.live_preview && !raw.trim().is_empty() {
            let (text, _) = dictation_wording(raw, &self.settings);
            let start = text.char_indices().rev().nth(159).map_or(0, |(i, _)| i);
            emit_voice_pill(
                app,
                "recording",
                Some(self.mode),
                None,
                Some(&text[start..]),
            );
        }
    }

    async fn process_pass(
        &mut self,
        runtime: &TranscriptionRuntime,
        app: &AppHandle,
        snapshot: AudioSnapshot,
    ) -> Result<()> {
        self.last_pass = Instant::now();
        self.last_audio_ms = snapshot.duration_ms;
        let peak = audio_peak(&snapshot);
        metrics::record(
            "audioSnapshot",
            snapshot.duration_ms.into(),
            Some(mode_name(self.mode)),
            Some(&format!("peak={peak:.5}")),
        )?;
        if peak < 0.002 {
            return Ok(());
        }
        if !runtime.supports_rolling() {
            // Cloud transcription is deliberately final-on-release. Repeatedly
            // uploading the cumulative buffer every 700 ms would consume quota
            // quadratically. Keep recovery audio warm, but make no network call.
            let _ = recovery::write_transcript(
                &self.recovery_id,
                self.mode,
                &self.transcript,
                self.settings.keep_recovery_audio,
            );
            if self.settings.keep_recovery_audio {
                let due = self
                    .last_audio_checkpoint
                    .map(|last| last.elapsed().as_millis() as u64 >= AUDIO_CHECKPOINT_INTERVAL_MS)
                    .unwrap_or(true);
                if due {
                    recovery::write_audio_async(self.recovery_id.clone(), snapshot.samples);
                    self.last_audio_checkpoint = Some(Instant::now());
                }
            } else {
                recovery::purge_audio_if_disabled(false);
            }
            emit_status(
                app,
                "listening",
                Some(self.mode),
                runtime.listening_message(),
                runtime.cloud_label(),
            );
            return Ok(());
        }
        emit_status(
            app,
            "processing",
            Some(self.mode),
            runtime.activity_message(),
            (self.mode == Mode::Scribe).then_some(self.settings.cleanup_base_url.as_str()),
        );
        let pass = runtime
            .transcribe(&self.settings, &snapshot.samples, mode_name(self.mode))
            .await?;
        self.show_preview(app, &dictation_source(&pass));
        let pass = apply_dictionary_to_pass(pass, &self.settings.dictionary);
        metrics::record(
            "warmTranscription",
            pass.latency_ms,
            Some(mode_name(self.mode)),
            None,
        )?;
        self.transcript = pass.text.clone();
        // Keep the rolling transcript for recovery. Only the final pass can insert.
        // Transcript is always checkpointed — the small, safer artefact,
        // written on-thread since serialising a few KB is cheap. Audio is
        // opt-in AND throttled AND off-threaded: writing the whole cumulative
        // buffer every pass would produce quadratic disk I/O on long
        // recordings and would block this single-threaded runtime while the
        // encode + flush completed. Toggling `keep_recovery_audio` off
        // opportunistically purges any residual WAV.
        let _ = recovery::write_transcript(
            &self.recovery_id,
            self.mode,
            &self.transcript,
            self.settings.keep_recovery_audio,
        );
        if self.settings.keep_recovery_audio {
            let due = self
                .last_audio_checkpoint
                .map(|last| last.elapsed().as_millis() as u64 >= AUDIO_CHECKPOINT_INTERVAL_MS)
                .unwrap_or(true);
            if due {
                recovery::write_audio_async(self.recovery_id.clone(), snapshot.samples.clone());
                self.last_audio_checkpoint = Some(Instant::now());
            }
        } else {
            recovery::purge_audio_if_disabled(false);
        }
        emit_status(
            app,
            "listening",
            Some(self.mode),
            if self.mode == Mode::Dictation {
                "Dictation listening"
            } else {
                "Scribe buffering corrections"
            },
            (self.mode == Mode::Scribe).then_some(self.settings.cleanup_base_url.as_str()),
        );
        Ok(())
    }

    async fn finish(&mut self, runtime: &TranscriptionRuntime, app: &AppHandle) -> Result<()> {
        self.stop_preview();
        let released_at = Instant::now();
        // Keep the same native surface mounted while speech becomes text. The
        // frontend collapses the live waveform, shows the relevant processing
        // geometry, then dismisses the window after completion feedback.
        emit_voice_pill(app, "stopping", Some(self.mode), None, None);
        self.meter_running.store(false, Ordering::Release);
        emit_audio_levels(app, self.mode, [0.0_f32; crate::audio::VISUALIZER_BARS]);
        emit_status(
            app,
            "processing",
            Some(self.mode),
            if self.mode == Mode::Dictation {
                "Finishing dictation"
            } else {
                "Resolving final wording"
            },
            (self.mode == Mode::Scribe).then_some(self.settings.cleanup_base_url.as_str()),
        );
        let snapshot = self.audio.finish()?;
        let audio_bucket = metrics::audio_duration_bucket(snapshot.duration_ms);
        if snapshot.duration_ms >= 250 && audio_peak(&snapshot) >= 0.002 {
            if !runtime.supports_rolling() && self.settings.keep_recovery_audio {
                // Dispatch the final snapshot before the request so a timeout,
                // quota failure, or provider outage never destroys the audio.
                let _ = recovery::write_transcript(
                    &self.recovery_id,
                    self.mode,
                    &self.transcript,
                    true,
                );
                recovery::write_audio_async(self.recovery_id.clone(), snapshot.samples.clone());
            }
            emit_status(
                app,
                "processing",
                Some(self.mode),
                runtime.activity_message(),
                runtime.cloud_label(),
            );
            if !runtime.supports_rolling() {
                emit_voice_pill(
                    app,
                    "transcribing",
                    Some(self.mode),
                    Some(runtime.activity_message()),
                    None,
                );
            }
            let pass = match runtime
                .transcribe(&self.settings, &snapshot.samples, mode_name(self.mode))
                .await
            {
                Ok(pass) => pass,
                Err(error) => {
                    if let Some(provider) = runtime.cloud_provider_id() {
                        record_cloud_session_stage(
                            "releaseToTranscriptMs",
                            released_at.elapsed().as_millis(),
                            provider,
                            mode_name(self.mode),
                            cloud_error_outcome(&error),
                            Some(audio_bucket),
                        );
                    }
                    // Cloud failures retain the existing exceptional recovery behavior.
                    // Apple's on-device recordings follow the user's recovery preference.
                    if let Some(provider) = failed_recording_provider(
                        self.settings.transcription_provider,
                        self.settings.keep_recovery_audio,
                    )
                    .or_else(|| {
                        (self.settings.keep_recovery_audio
                            && matches!(runtime, TranscriptionRuntime::Fluid(_)))
                        .then_some("local")
                    }) {
                        let _ = recovery::write_transcript(
                            &self.recovery_id,
                            self.mode,
                            &self.transcript,
                            true,
                        );
                        let _ = recovery::write_audio_now(&self.recovery_id, &snapshot.samples);
                        // Rewrite after the synchronous WAV commit so the
                        // manifest's audioPath cannot lag behind the file.
                        let _ = recovery::write_transcript(
                            &self.recovery_id,
                            self.mode,
                            &self.transcript,
                            true,
                        );
                        let _ = recovery::mark_provider_failure(&self.recovery_id, provider);
                    } else if !runtime.supports_rolling() && self.transcript.trim().is_empty() {
                        // Audio retention is off and this final-only session has no text to recover.
                        let _ = recovery::clear_if_matches(&self.recovery_id);
                    }
                    if self.mode == Mode::Scribe {
                        crate::review::hide_processing(app);
                    }
                    return Err(error);
                }
            };
            let mut pass = pass;
            if self.mode == Mode::Dictation {
                let (result, original) =
                    dictation_wording(&dictation_source(&pass), &self.settings);
                self.original = original;
                pass.text = result;
            } else {
                pass = apply_dictionary_to_pass(pass, &self.settings.dictionary);
            }
            metrics::record(
                "warmTranscription",
                pass.latency_ms,
                Some(mode_name(self.mode)),
                Some("final pass"),
            )?;
            self.transcript = pass.text.clone();
            if let Some(provider) = runtime.cloud_provider_id() {
                record_cloud_session_stage(
                    "releaseToTranscriptMs",
                    released_at.elapsed().as_millis(),
                    provider,
                    mode_name(self.mode),
                    "success",
                    Some(audio_bucket),
                );
            }
            match self.mode {
                Mode::Dictation => self.commit_dictation(pass, true, app)?,
                Mode::Scribe => {
                    if let Err(error) = self
                        .commit_scribe(pass, app, released_at, audio_bucket)
                        .await
                    {
                        crate::review::hide_processing(app);
                        return Err(error);
                    }
                }
            }
        }
        // Preserve the recovery checkpoint while text is waiting for the
        // captured editor. A crash must not turn safe queuing into data loss.
        if self.pending_insertion.is_empty() && !self.review_opened {
            match recovery::clear_if_matches(&self.recovery_id) {
                Ok(recovery::ClearOutcome::Cleared | recovery::ClearOutcome::Missing) => {}
                Ok(recovery::ClearOutcome::Stale) => tracing::info!(
                    recovery_id = %self.recovery_id,
                    "finished session did not clear a newer recovery checkpoint"
                ),
                Err(error) => tracing::warn!(%error, "failed to clear finished session recovery"),
            }
        }
        // Never log the transcript itself — that's user speech content and
        // has no place in a persistent log file. Word count is enough for
        // debugging session-completion issues.
        tracing::info!(
            mode = mode_name(self.mode),
            elapsed_ms = self.started.elapsed().as_millis(),
            transcript_words = self.transcript.split_whitespace().count(),
            "session finished"
        );
        if self.review_opened {
            emit_status(
                app,
                "processing",
                Some(Mode::Scribe),
                "Review your Scribe draft",
                None,
            );
        } else if !self.pending_insertion.is_empty() {
            emit_voice_pill(app, "error", Some(self.mode), Some("Text is queued"), None);
            let message =
                self.insertion_retry.last_error.as_deref().unwrap_or(
                    "Return to the original text field to insert the queued transcript.",
                );
            emit_status(app, "error", Some(self.mode), message, None);
        } else {
            if self.transcript.trim().is_empty() {
                emit_voice_pill(
                    app,
                    "error",
                    Some(self.mode),
                    Some("No speech detected"),
                    None,
                );
            } else {
                emit_voice_pill(
                    app,
                    "complete",
                    Some(self.mode),
                    Some("Text inserted"),
                    Some(&self.transcript),
                );
            }
            if self.transcript.trim().is_empty() {
                emit_status(
                    app,
                    "error",
                    Some(self.mode),
                    "No speech captured. Wait until Quill is listening, then speak before releasing or stopping the shortcut.",
                    None,
                );
            } else {
                emit_status(app, "ready", None, "Ready", None);
            }
        }
        Ok(())
    }

    fn commit_dictation(&mut self, pass: AsrPass, final_pass: bool, app: &AppHandle) -> Result<()> {
        let text = dictation_text_to_insert(&pass.text, final_pass);
        let end = pass.words.last().map_or(0, |word| word.end_ms);
        self.inject_text(text, end, "dictationFinalCommit", app)
    }

    async fn commit_scribe(
        &mut self,
        pass: AsrPass,
        app: &AppHandle,
        released_at: Instant,
        audio_bucket: &'static str,
    ) -> Result<()> {
        if !pass.words.is_empty() {
            let source_words = &pass.words;
            let source = render_words(source_words);
            let register = self.scribe_context.register(self.settings.default_register);
            let request = self.scribe_context.request(&source, &self.settings);
            let uses_gemini = self.settings.cleanup_provider == CleanupProvider::Gemini;
            crate::review::update_processing(
                app,
                if uses_gemini {
                    "Refining with Gemini"
                } else {
                    "Resolving spoken corrections"
                },
            );
            emit_voice_pill(
                app,
                if uses_gemini {
                    "refining"
                } else {
                    "generating"
                },
                Some(Mode::Scribe),
                Some(if uses_gemini {
                    "Refining with Gemini"
                } else {
                    "Composing your Scribe draft"
                }),
                None,
            );
            let cleanup_started = Instant::now();
            let (cleaned, warning, cleanup_outcome) = match cleanup::clean_request(
                &self.settings,
                &request,
            )
            .await
            {
                Ok(cleaned) => (cleaned, None, "success"),
                Err(error) => {
                    // Log only the error class and source-length. The source
                    // string is user speech and must never be persisted.
                    let detail = format!(
                        "source_words={}; error={error}",
                        source.split_whitespace().count()
                    );
                    metrics::record(
                        "scribeCleanupError",
                        cleanup_started.elapsed().as_millis(),
                        Some("scribe"),
                        Some(&detail),
                    )?;
                    tracing::error!(
                        source_words = source.split_whitespace().count(),
                        %error,
                        "Scribe cleanup failed; opening a safe editable draft"
                    );
                    (
                        cleanup::safe_fallback(&source),
                        Some(format!(
                            "Scribe cleanup was unavailable, so Quill preserved a safe local draft: {error}"
                        )),
                        cloud_error_outcome(&error),
                    )
                }
            };
            emit_voice_pill(
                app,
                "complete",
                Some(Mode::Scribe),
                Some("Scribe draft ready"),
                Some(&cleaned),
            );
            crate::review::present(
                app,
                crate::review::ReviewRequest {
                    recovery_id: self.recovery_id.clone(),
                    source,
                    draft: cleaned,
                    warning,
                    register,
                    settings: self.settings.clone(),
                    target: self.target.clone(),
                    context: self.scribe_context.clone(),
                },
            )?;
            self.review_opened = true;
            if let Some(provider) = cloud_path_name(&self.settings) {
                record_cloud_session_stage(
                    "releaseToReviewMs",
                    released_at.elapsed().as_millis(),
                    provider,
                    "scribe",
                    cleanup_outcome,
                    Some(audio_bucket),
                );
            }
            metrics::record(
                "scribeReviewReady",
                cleanup_started.elapsed().as_millis(),
                Some("scribe"),
                None,
            )?;
        } else {
            crate::review::hide_processing(app);
            emit_voice_pill(
                app,
                "error",
                Some(Mode::Scribe),
                Some("No speech detected"),
                None,
            );
        }
        Ok(())
    }

    fn inject_text(
        &mut self,
        text: &str,
        last_word_end_ms: u64,
        metric: &str,
        app: &AppHandle,
    ) -> Result<()> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let mut insertion = trimmed.to_owned();
        insertion.push(' ');
        let mut batch = std::mem::take(&mut self.pending_insertion);
        batch.push_str(&insertion);
        let outcome = if self.settings.dictation_hotkey.behavior == HotkeyBehavior::TapToLock
            && !injection::target_is_foreground(&self.target)
        {
            Ok(injection::TargetInjection::Queued)
        } else {
            injection::inject_text_to_target(&self.target, &batch)
        };
        match outcome {
            Ok(injection::TargetInjection::Inserted) => {
                crate::undo::remember(app, &self.target, &batch, self.original.take());
                self.pending_notice_sent = false;
                self.insertion_retry = InsertionRetry::default();
            }
            Ok(injection::TargetInjection::Queued) => {
                self.pending_insertion = batch;
                self.emit_pending_status(
                    app,
                    "Text queued — return to the original editor to insert",
                );
                return Ok(());
            }
            Ok(injection::TargetInjection::Unavailable) => {
                self.pending_insertion = batch;
                self.emit_pending_status(
                    app,
                    "Original editor closed — text is held safely and will not be sent elsewhere",
                );
                return Ok(());
            }
            Err(error) => {
                self.pending_insertion = batch;
                if self
                    .insertion_retry
                    .failed(error.to_string(), Instant::now())
                {
                    tracing::error!(%error, "could not deliver text to the pinned editor");
                    emit_status(app, "error", Some(self.mode), &error.to_string(), None);
                }
                return Ok(());
            }
        }
        let lag_ms = self
            .started
            .elapsed()
            .as_millis()
            .saturating_sub(u128::from(last_word_end_ms));
        let injected_words = trimmed.split_whitespace().count();
        let metric_detail = format!("words={injected_words}");
        metrics::record(
            metric,
            lag_ms,
            Some(mode_name(self.mode)),
            Some(&metric_detail),
        )?;
        tracing::info!(
            mode = mode_name(self.mode),
            lag_ms,
            injected_words,
            "text injected"
        );
        Ok(())
    }

    fn flush_pending_if_target_is_foreground(&mut self, app: &AppHandle) -> Result<()> {
        if self.pending_insertion.is_empty() || !self.insertion_retry.ready(Instant::now()) {
            return Ok(());
        }
        if !injection::target_is_available(&self.target) {
            self.emit_pending_status(
                app,
                "Original editor closed — text is held safely and will not be sent elsewhere",
            );
            return Ok(());
        }
        if !injection::target_is_foreground(&self.target) {
            return Ok(());
        }

        let batch = std::mem::take(&mut self.pending_insertion);
        match injection::inject_text_to_target(&self.target, &batch) {
            Ok(injection::TargetInjection::Inserted) => {
                crate::undo::remember(app, &self.target, &batch, self.original.take());
                self.pending_notice_sent = false;
                self.insertion_retry = InsertionRetry::default();
                tracing::info!("queued text inserted after the original editor regained focus");
            }
            Ok(injection::TargetInjection::Queued) => {
                self.pending_insertion = batch;
            }
            Ok(injection::TargetInjection::Unavailable) => {
                self.pending_insertion = batch;
                self.emit_pending_status(
                    app,
                    "Original editor closed — text is held safely and will not be sent elsewhere",
                );
            }
            Err(error) => {
                self.pending_insertion = batch;
                if self
                    .insertion_retry
                    .failed(error.to_string(), Instant::now())
                {
                    tracing::error!(%error, "could not flush text queued for the original editor");
                    emit_status(app, "error", Some(self.mode), &error.to_string(), None);
                }
            }
        }
        Ok(())
    }

    fn emit_pending_status(&mut self, app: &AppHandle, message: &str) {
        if self.pending_notice_sent {
            return;
        }
        self.pending_notice_sent = true;
        emit_status(app, "listening", Some(self.mode), message, None);
    }

    fn take_deferred_insertion(&mut self) -> Option<DeferredInsertion> {
        if self.pending_insertion.is_empty() {
            return None;
        }
        Some(DeferredInsertion {
            target: self.target.clone(),
            text: std::mem::take(&mut self.pending_insertion),
            original: self.original.take(),
            unavailable_notice_sent: false,
            retry: std::mem::take(&mut self.insertion_retry),
        })
    }
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.stop_preview();
        self.meter_running.store(false, Ordering::Release);
    }
}

#[cfg(test)]
fn resolve_scribe_register(detected: Register, default_register: Register) -> Register {
    match detected {
        Register::Generic => default_register,
        detected => detected,
    }
}

struct DeferredInsertion {
    original: Option<String>,
    target: injection::InsertionTarget,
    text: String,
    unavailable_notice_sent: bool,
    retry: InsertionRetry,
}

#[derive(Default)]
struct InsertionRetry {
    last_error: Option<String>,
    retry_after: Option<Instant>,
}

impl InsertionRetry {
    fn ready(&self, now: Instant) -> bool {
        self.retry_after.is_none_or(|deadline| now >= deadline)
    }

    /// Keep retrying after permission/focus recovery without flooding logs or IPC.
    fn failed(&mut self, error: String, now: Instant) -> bool {
        self.retry_after = Some(now + Duration::from_millis(500));
        if self.last_error.as_ref() == Some(&error) {
            return false;
        }
        self.last_error = Some(error);
        true
    }
}

fn flush_deferred_insertions(
    deferred_insertions: &mut Vec<DeferredInsertion>,
    app: &AppHandle,
) -> Result<()> {
    let mut remaining = Vec::with_capacity(deferred_insertions.len());
    for mut deferred in std::mem::take(deferred_insertions) {
        if !deferred.retry.ready(Instant::now()) {
            remaining.push(deferred);
            continue;
        }
        if !injection::target_is_available(&deferred.target) {
            if !deferred.unavailable_notice_sent {
                emit_status(
                    app,
                    "ready",
                    None,
                    "Original editor closed — queued text will not be sent to another app",
                    None,
                );
                deferred.unavailable_notice_sent = true;
            }
            remaining.push(deferred);
            continue;
        }
        if !injection::target_is_foreground(&deferred.target) {
            remaining.push(deferred);
            continue;
        }

        match injection::inject_text_to_target(&deferred.target, &deferred.text) {
            Ok(injection::TargetInjection::Inserted) => {
                crate::undo::remember(
                    app,
                    &deferred.target,
                    &deferred.text,
                    deferred.original.take(),
                );
                tracing::info!("queued text inserted after the original editor regained focus");
                metrics::record(
                    "deferredTargetFlush",
                    0,
                    None,
                    Some("pinned target regained focus"),
                )?;
                emit_status(
                    app,
                    "ready",
                    None,
                    "Queued text inserted into the original editor",
                    None,
                );
            }
            Ok(injection::TargetInjection::Queued) => remaining.push(deferred),
            Ok(injection::TargetInjection::Unavailable) => {
                if !deferred.unavailable_notice_sent {
                    emit_status(
                        app,
                        "ready",
                        None,
                        "Original editor closed — queued text will not be sent to another app",
                        None,
                    );
                    deferred.unavailable_notice_sent = true;
                }
                remaining.push(deferred);
            }
            Err(error) => {
                if deferred.retry.failed(error.to_string(), Instant::now()) {
                    tracing::error!(%error, "could not flush text queued for the original editor");
                    emit_status(app, "error", None, &error.to_string(), None);
                }
                remaining.push(deferred);
            }
        }
    }
    *deferred_insertions = remaining;
    Ok(())
}

// Whisper filters control tokens and prompt echoes from the timed words.
// Providers with synthetic timings already supply a formatted transcript.
fn dictation_source(pass: &AsrPass) -> std::borrow::Cow<'_, str> {
    if pass.timings_synthetic {
        std::borrow::Cow::Borrowed(&pass.text)
    } else {
        std::borrow::Cow::Owned(render_words(&pass.words))
    }
}

// Literal dictionary entries (including addresses and multi-line snippets)
// take precedence over automatic edits. Never rewrite a configured expansion.
fn dictation_wording(raw: &str, settings: &AppSettings) -> (String, Option<String>) {
    let raw = raw.trim();
    let expanded = dictionary::apply(raw, &settings.dictionary);
    if !settings.smart_dictation || expanded != raw {
        return (expanded, None);
    }
    let polished = crate::dictation::polish(raw, &settings.language);
    let original = (polished != raw).then_some(expanded);
    (polished, original)
}

fn dictation_text_to_insert(text: &str, final_pass: bool) -> &str {
    if final_pass {
        text
    } else {
        ""
    }
}

fn render_words(words: &[TimedWord]) -> String {
    let mut output = String::new();
    for word in words {
        let token = word.text.trim();
        if token.is_empty() {
            continue;
        }
        if !output.is_empty() && !starts_with_tight_punctuation(token) {
            output.push(' ');
        }
        output.push_str(token);
    }
    output
}

fn apply_dictionary_to_pass(
    mut pass: AsrPass,
    entries: &[crate::model::DictionaryEntry],
) -> AsrPass {
    if entries.is_empty() || pass.words.is_empty() {
        return pass;
    }
    let source = render_words(&pass.words);
    let replaced = dictionary::apply(&source, entries);
    if replaced == source {
        return pass;
    }

    let start_ms = pass.words.first().map(|word| word.start_ms).unwrap_or(0);
    let end_ms = pass
        .words
        .last()
        .map(|word| word.end_ms)
        .unwrap_or(start_ms);
    let tokens: Vec<&str> = replaced.split_whitespace().collect();
    let token_count = tokens.len() as u64;
    let duration_ms = end_ms.saturating_sub(start_ms);
    pass.words = tokens
        .into_iter()
        .enumerate()
        .map(|(index, text)| {
            let index = index as u64;
            TimedWord {
                text: text.to_owned(),
                start_ms: start_ms + duration_ms.saturating_mul(index) / token_count,
                end_ms: start_ms + duration_ms.saturating_mul(index + 1) / token_count,
            }
        })
        .collect();
    pass.text = replaced;
    // All words currently receive interpolated timings after a replacement.
    // Keep that limitation explicit so future pause/prosody consumers cannot
    // accidentally treat these values as measurements from whisper.cpp.
    pass.timings_synthetic = true;
    pass
}

fn starts_with_tight_punctuation(text: &str) -> bool {
    text.starts_with([',', '.', '!', '?', ':', ';', ')', ']', '}'])
}

fn audio_peak(snapshot: &AudioSnapshot) -> f32 {
    snapshot
        .samples
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}

fn read_settings(settings: &Arc<RwLock<AppSettings>>) -> Result<AppSettings> {
    settings
        .read()
        .map(|settings| settings.clone())
        .map_err(|_| anyhow!("settings lock was poisoned"))
}

fn mode_name(mode: Mode) -> &'static str {
    match mode {
        Mode::Dictation => "dictation",
        Mode::Scribe => "scribe",
    }
}

fn cloud_path_name(settings: &AppSettings) -> Option<&'static str> {
    match (settings.transcription_provider, settings.cleanup_provider) {
        (TranscriptionProvider::Groq, CleanupProvider::Gemini) => Some("groq+gemini"),
        (TranscriptionProvider::Groq, _) => Some("groq"),
        (TranscriptionProvider::Gemini, CleanupProvider::Gemini) => {
            Some("gemini-transcribe+gemini-scribe")
        }
        (TranscriptionProvider::Gemini, _) => Some("gemini-transcribe"),
        (_, CleanupProvider::Gemini) => Some("gemini-scribe"),
        _ => None,
    }
}

fn failed_recording_provider(
    provider: TranscriptionProvider,
    keep_audio: bool,
) -> Option<&'static str> {
    match provider {
        TranscriptionProvider::Apple if keep_audio => Some("apple"),
        TranscriptionProvider::Groq => Some("groq"),
        TranscriptionProvider::Gemini => Some("gemini"),
        _ => None,
    }
}

fn cloud_error_outcome(error: &anyhow::Error) -> &'static str {
    let message = error.to_string().to_ascii_lowercase();
    if message.contains("timed out") || message.contains("taking too long") {
        "timeout"
    } else if message.contains("quota") || message.contains("429") {
        "quota"
    } else if message.contains("could not be reached")
        || message.contains("connection")
        || message.contains("before a response")
    {
        "transportFailure"
    } else {
        "providerFailure"
    }
}

fn record_cloud_session_stage(
    metric: &str,
    value_ms: u128,
    provider: &str,
    mode: &str,
    outcome: &str,
    audio_bucket: Option<&str>,
) {
    if let Err(error) =
        metrics::record_cloud_stage(metric, value_ms, provider, mode, outcome, audio_bucket)
    {
        tracing::warn!(%error, metric, "could not record cloud latency metric");
    }
}

fn emit_status(
    app: &AppHandle,
    state: &str,
    mode: Option<Mode>,
    message: &str,
    provider: Option<&str>,
) {
    let payload = serde_json::json!({
        "state": state,
        "mode": mode.map(mode_name),
        "message": message,
        "provider": provider,
    });
    let _ = app.emit("runtime://status", payload);
}

fn emit_voice_pill(
    app: &AppHandle,
    state: &str,
    mode: Option<Mode>,
    message: Option<&str>,
    preview: Option<&str>,
) {
    let payload = serde_json::json!({
        "state": state,
        "mode": mode.map(mode_name),
        "message": message,
        "preview": preview,
    });
    if let Some(mode) = mode {
        emit_to_overlay(app, mode, "voice-pill://state", payload);
    } else {
        let _ = app.emit("voice-pill://state", payload);
    }
}

fn emit_audio_levels(app: &AppHandle, mode: Mode, levels: [f32; crate::audio::VISUALIZER_BARS]) {
    emit_to_overlay(
        app,
        mode,
        "runtime://audio-level",
        serde_json::json!({
            "mode": mode_name(mode),
            "levels": levels,
        }),
    );
}

fn emit_to_overlay(app: &AppHandle, mode: Mode, event: &str, payload: serde_json::Value) {
    let label = match mode {
        Mode::Dictation => "overlay",
        Mode::Scribe => "scribe-overlay",
    };
    if let Some(overlay) = app.get_webview_window(label) {
        let _ = overlay.emit(event, payload);
    }
}

fn show_overlay(app: &AppHandle, mode: Mode, visible: bool) {
    if visible {
        let selected_label = match mode {
            Mode::Dictation => "overlay",
            Mode::Scribe => "scribe-overlay",
        };
        let other_label = match mode {
            Mode::Dictation => "scribe-overlay",
            Mode::Scribe => "overlay",
        };
        if let Some(other) = app.get_webview_window(other_label) {
            let _ = crate::hide_voice_overlay(&other);
        }
        if let Some(overlay) = app.get_webview_window(selected_label) {
            let _ = crate::show_voice_overlay(&overlay, false);
        }
    } else {
        hide_overlay(app);
    }
}

pub(crate) fn undo_notice(app: &AppHandle, message: &str, success: bool) {
    if app
        .state::<Arc<SessionControl>>()
        .state
        .lock()
        .map(|s| s.session_active)
        .unwrap_or(true)
    {
        return;
    }
    show_overlay(app, Mode::Dictation, true);
    emit_voice_pill(
        app,
        if success { "complete" } else { "error" },
        Some(Mode::Dictation),
        Some(message),
        Some(message),
    );
}

fn hide_overlay(app: &AppHandle) {
    for label in ["overlay", "scribe-overlay"] {
        if let Some(overlay) = app.get_webview_window(label) {
            let _ = crate::hide_voice_overlay(&overlay);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_and_audio_start_failures_leave_the_engine_available_for_a_fresh_press() {
        for failure in ["capture failed", "audio open failed"] {
            let control = Arc::new(SessionControl::default());
            let mut dictation = KeyRuntime::default();
            let mut scribe = KeyRuntime::default();
            let config = AppSettings::default().dictation_hotkey;
            let down = hotkeys::HotkeyState {
                down: true,
                ..Default::default()
            };
            assert!(dictation.update(down, &config));
            let mut reported = Vec::new();
            let result: Option<SessionActivity> = attempt_session_start(
                &control,
                &mut dictation,
                &mut scribe,
                |_activity| Err(anyhow!(failure)),
                |error| reported.push(error.to_string()),
            );
            assert!(result.is_none());
            assert_eq!(reported, [failure]);
            assert!(!control.state.lock().unwrap().session_active);
            assert!(!control.stop_requested());
            for _ in 0..10 {
                assert!(!dictation.update(down, &config));
                assert!(!dictation.active(&config));
            }
            dictation.update(hotkeys::HotkeyState::default(), &config);
            assert!(dictation.update(down, &config));
            let result = attempt_session_start(&control, &mut dictation, &mut scribe, Ok, |_| {
                panic!("a successful restart must not report failure")
            });
            assert!(result.is_some());
            assert!(control.state.lock().unwrap().session_active);
            drop(result);
            assert!(!control.state.lock().unwrap().session_active);
        }
    }

    #[test]
    fn failed_start_does_not_retry_until_a_new_press() {
        for behavior in [HotkeyBehavior::Hold, HotkeyBehavior::TapToLock] {
            let config = HotkeyConfig {
                behavior,
                ..AppSettings::default().dictation_hotkey
            };
            let mut runtime = KeyRuntime::default();
            let down = hotkeys::HotkeyState {
                down: true,
                ..Default::default()
            };
            assert!(runtime.update(down, &config));
            runtime.reject_start();
            for _ in 0..10 {
                assert!(!runtime.update(down, &config));
                assert!(!runtime.active(&config));
            }
            assert!(!runtime.update(hotkeys::HotkeyState::default(), &config));
            assert!(runtime.update(down, &config));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_modifier_taps_start_and_stop_after_release_without_affecting_typing() {
        let mut config = AppSettings::default().dictation_hotkey;
        config.behavior = HotkeyBehavior::TapToLock;
        let mut sampler = hotkeys::TestSampler::new(&config, &AppSettings::default().scribe_hotkey);
        let mut runtime = KeyRuntime::default();
        sampler.update(&[63], 0);
        assert!(!runtime.update(sampler.drain().0, &config));
        sampler.update(&[], 32);
        assert!(runtime.update(sampler.drain().0, &config));
        sampler.update(&[0], 64);
        assert!(runtime.update(sampler.drain().0, &config));
        sampler.update(&[63, 8], 80);
        sampler.update(&[], 96);
        assert!(runtime.update(sampler.drain().0, &config));
        sampler.update(&[63], 112);
        sampler.update(&[], 144);
        assert!(!runtime.update(sampler.drain().0, &config));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn delayed_taps_ignore_the_retired_shortcut() {
        let mut d = AppSettings::default().dictation_hotkey;
        let mut s = AppSettings::default().scribe_hotkey;
        d.behavior = HotkeyBehavior::TapToLock;
        s.behavior = HotkeyBehavior::TapToLock;
        for initial in 0..4 {
            for length in 1..=6 {
                for sequence in 0..(1 << length) {
                    let mut immediate = hotkeys::TestSampler::new(&d, &s);
                    let mut delayed = hotkeys::TestSampler::new(&d, &s);
                    let make_keys = || {
                        (
                            KeyRuntime {
                                locked: initial & 1 != 0,
                                ..Default::default()
                            },
                            KeyRuntime {
                                locked: initial & 2 != 0,
                                ..Default::default()
                            },
                        )
                    };
                    let mut expected = make_keys();
                    let mut actual = make_keys();
                    for tap in 0..length {
                        let keys: &[u16] = if sequence & (1 << tap) == 0 {
                            &[63]
                        } else {
                            &[59, 63]
                        };
                        for (offset, keys) in [(0, keys), (16, &[][..])] {
                            let time = (tap * 32 + offset) as u64;
                            immediate.update(keys, time);
                            delayed.update(keys, time);
                            for pair in immediate.drain_pairs() {
                                expected.0.update(pair.0, &d);
                            }
                        }
                    }
                    for pair in delayed.drain_pairs() {
                        actual.0.update(pair.0, &d);
                    }
                    assert_eq!(
                        actual.0.locked,
                        (initial & 1 != 0)
                            ^ !(length as u32 - (sequence as u32).count_ones()).is_multiple_of(2)
                    );
                    assert_eq!(
                        (actual.0.locked, actual.1.locked),
                        (expected.0.locked, expected.1.locked),
                        "initial={initial}, length={length}, sequence={sequence:b}"
                    );
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn release_frame_conflict_cannot_start_or_stop_a_locked_consumer() {
        let mut d = AppSettings::default().dictation_hotkey;
        d.behavior = HotkeyBehavior::TapToLock;
        let s = AppSettings::default().scribe_hotkey;
        for locked in [false, true] {
            for (flags, other) in [(0, vec![8]), (1, vec![])] {
                let mut sampler = hotkeys::TestSampler::new(&d, &s);
                let mut runtime = KeyRuntime {
                    locked,
                    ..Default::default()
                };
                sampler.sample_physical(0, &[63], 0);
                sampler.sample_physical(flags, &other, 16);
                for pair in sampler.drain_pairs() {
                    assert_eq!(runtime.update(pair.0, &d), locked);
                    assert_eq!(pair.0.press_count(false), 0);
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn changed_tap_binding_discards_locked_session_before_normal_finish() {
        for mode in [Mode::Dictation, Mode::Scribe] {
            let mut d = AppSettings::default().dictation_hotkey;
            let mut s = AppSettings::default().scribe_hotkey;
            d.behavior = HotkeyBehavior::TapToLock;
            s.behavior = HotkeyBehavior::TapToLock;
            let mut sampler = hotkeys::TestSampler::new(&d, &s);
            let mut dk = KeyRuntime::default();
            let mut sk = KeyRuntime::default();
            sampler.update(
                if mode == Mode::Dictation {
                    &[63]
                } else {
                    &[59, 63]
                },
                0,
            );
            sampler.update(&[], 16);
            for pair in sampler.drain_pairs() {
                dk.update(pair.0, &d);
                sk.update(pair.1, &s);
            }
            assert_eq!(
                (dk.locked, sk.locked),
                (mode == Mode::Dictation, mode == Mode::Scribe)
            );
            let control = Arc::new(SessionControl::default());
            let mut active = Some((mode, control.try_start_session().unwrap()));
            if mode == Mode::Dictation {
                d.behavior = HotkeyBehavior::Hold;
            } else {
                s.behavior = HotkeyBehavior::Hold;
            }
            sampler.configure(&d, &s);
            let mut cancelled = 0;
            let mut finished = 0;
            cancel_sampled_session(
                sampler.cancelled(),
                &mut dk,
                &mut sk,
                &mut active,
                |session| session.0,
                |session| {
                    cancelled += 1;
                    drop(session);
                },
            );
            // This is the same ownership gate used by normal release finalization.
            if let Some(session) = active.take() {
                finished += 1;
                drop(session);
            }
            assert_eq!((cancelled, finished), (1, 0));
            assert!(!dk.locked && !sk.locked);
            assert!(!control.state.lock().unwrap().session_active);
            assert!(control.try_start_session().is_some());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn failed_start_accepts_a_fresh_sampled_press_after_a_consumer_stall() {
        let config = AppSettings::default().dictation_hotkey;
        let mut runtime = KeyRuntime::default();
        let down = hotkeys::HotkeyState {
            down: true,
            pressed: true,
            sampled_presses: Some(1),
        };
        assert!(runtime.update(down, &config));
        runtime.reject_start();
        assert!(!runtime.update(
            hotkeys::HotkeyState {
                sampled_presses: Some(0),
                ..down
            },
            &config
        ));
        // Release and next down were both sampled while the consumer was busy.
        assert!(runtime.update(down, &config));
    }

    #[test]
    fn failed_insertion_retries_are_bounded_and_only_changed_errors_are_reported() {
        let now = Instant::now();
        let mut retry = InsertionRetry::default();
        assert!(retry.ready(now));
        assert!(retry.failed("Accessibility permission required".into(), now));
        assert!(!retry.ready(now + Duration::from_millis(12)));
        assert!(!retry.ready(now + Duration::from_millis(499)));
        assert!(retry.ready(now + Duration::from_millis(500)));
        assert!(!retry.failed(
            "Accessibility permission required".into(),
            now + Duration::from_millis(500),
        ));
        assert!(retry.failed(
            "Original editor closed".into(),
            now + Duration::from_secs(1)
        ));
    }

    #[test]
    fn updater_refuses_to_interrupt_an_active_session() {
        let control = Arc::new(SessionControl::default());
        let activity = control.try_start_session().expect("session should start");

        let error = control
            .stop_for_update(Duration::from_millis(10))
            .expect_err("active speech must block installation");
        assert!(error.contains("Finish the current dictation"));

        drop(activity);
        assert!(control.try_start_session().is_some());
    }

    #[test]
    fn updater_waits_for_engine_stopped_acknowledgement() {
        let control = Arc::new(SessionControl::default());
        let worker_control = Arc::clone(&control);
        let worker = std::thread::spawn(move || {
            while !worker_control.stop_requested() {
                std::thread::yield_now();
            }
            worker_control.park_engine_for_update();
        });

        control
            .stop_for_update(Duration::from_secs(1))
            .expect("engine should acknowledge update stop");
        control.resume_after_failed_update();
        worker.join().expect("engine worker should resume");
    }
    use crate::model::{DictionaryEntry, DictionaryKind};

    #[test]
    fn detected_register_overrides_the_default_profile() {
        assert_eq!(
            resolve_scribe_register(Register::Email, Register::Chat),
            Register::Email
        );
    }

    #[test]
    fn generic_detection_uses_the_default_profile() {
        assert_eq!(
            resolve_scribe_register(Register::Generic, Register::Email),
            Register::Email
        );
    }

    #[test]
    fn generic_detection_with_generic_profile_preserves_existing_behavior() {
        assert_eq!(
            resolve_scribe_register(Register::Generic, Register::Generic),
            Register::Generic
        );
    }

    #[test]
    fn failed_apple_recordings_follow_the_audio_retention_setting() {
        assert_eq!(
            failed_recording_provider(TranscriptionProvider::Apple, true),
            Some("apple")
        );
        assert_eq!(
            failed_recording_provider(TranscriptionProvider::Apple, false),
            None
        );
        assert_eq!(
            failed_recording_provider(TranscriptionProvider::Groq, false),
            Some("groq")
        );
        assert_eq!(
            failed_recording_provider(TranscriptionProvider::Gemini, false),
            Some("gemini")
        );
    }

    #[test]
    fn cloud_path_metric_dimension_describes_only_selected_providers() {
        let mut settings = AppSettings::default();
        assert_eq!(cloud_path_name(&settings), None);

        settings.transcription_provider = TranscriptionProvider::Groq;
        assert_eq!(cloud_path_name(&settings), Some("groq"));

        settings.cleanup_provider = CleanupProvider::Gemini;
        assert_eq!(cloud_path_name(&settings), Some("groq+gemini"));

        settings.transcription_provider = TranscriptionProvider::Local;
        assert_eq!(cloud_path_name(&settings), Some("gemini-scribe"));

        settings.transcription_provider = TranscriptionProvider::Gemini;
        assert_eq!(
            cloud_path_name(&settings),
            Some("gemini-transcribe+gemini-scribe")
        );

        settings.cleanup_provider = CleanupProvider::Disabled;
        assert_eq!(cloud_path_name(&settings), Some("gemini-transcribe"));
    }

    #[test]
    fn cloud_failure_metrics_use_coarse_outcomes_only() {
        assert_eq!(
            cloud_error_outcome(&anyhow!("provider timed out")),
            "timeout"
        );
        assert_eq!(cloud_error_outcome(&anyhow!("quota exhausted")), "quota");
        assert_eq!(
            cloud_error_outcome(&anyhow!("could not be reached")),
            "transportFailure"
        );
        assert_eq!(
            cloud_error_outcome(&anyhow!("malformed response")),
            "providerFailure"
        );
    }

    #[test]
    fn dictation_inserts_only_the_final_pass() {
        assert_eq!(dictation_text_to_insert("one two", false), "");
        assert_eq!(dictation_text_to_insert("one\ntwo", true), "one\ntwo");
    }

    #[test]
    fn previews_and_final_text_respect_filtered_whisper_tokens() {
        let mut pass = AsrPass {
            text: "[BLANK_AUDIO]".into(),
            words: vec![],
            latency_ms: 0,
            timings_synthetic: false,
        };
        assert_eq!(dictation_source(&pass), "");
        pass.text = "First line\nSecond line".into();
        pass.timings_synthetic = true;
        assert_eq!(dictation_source(&pass), pass.text);
    }

    #[test]
    fn cleanup_preserves_exact_original_and_respects_opt_out() {
        let mut settings = AppSettings::default();
        let raw = "um send it Tuesday, no, Thursday";
        assert_eq!(
            dictation_wording(raw, &settings),
            ("Send it Thursday.".into(), Some(raw.into()))
        );
        settings.smart_dictation = false;
        assert_eq!(dictation_wording(raw, &settings), (raw.into(), None));
    }

    fn words(text: &str) -> Vec<TimedWord> {
        text.split_whitespace()
            .enumerate()
            .map(|(index, text)| TimedWord {
                text: text.to_owned(),
                start_ms: index as u64 * 250,
                end_ms: (index as u64 + 1) * 250,
            })
            .collect()
    }

    #[test]
    fn punctuation_is_not_prefixed_with_a_space() {
        let mut tokens = words("Hello world");
        tokens.push(TimedWord {
            text: ".".into(),
            start_ms: 500,
            end_ms: 600,
        });
        assert_eq!(render_words(&tokens), "Hello world.");
    }

    #[test]
    fn dictionary_is_applied_to_the_timed_pass_before_mode_dispatch() {
        let pass = AsrPass {
            words: words("send the invoice to my email"),
            text: "send the invoice to my email".into(),
            latency_ms: 12,
            timings_synthetic: false,
        };
        let entries = [DictionaryEntry {
            id: "email".into(),
            spoken: "my email".into(),
            replacement: "aarav@example.com".into(),
            kind: DictionaryKind::Snippet,
        }];

        let settings = AppSettings {
            dictionary: entries.to_vec(),
            ..Default::default()
        };
        assert_eq!(
            dictation_wording(&pass.text, &settings),
            ("send the invoice to aarav@example.com".into(), None)
        );
        let replaced = apply_dictionary_to_pass(pass, &entries);

        assert_eq!(
            render_words(&replaced.words),
            "send the invoice to aarav@example.com"
        );
        assert_eq!(replaced.text, "send the invoice to aarav@example.com");
        assert_eq!(replaced.latency_ms, 12);
        assert!(replaced.timings_synthetic);
        assert_eq!(replaced.words.first().unwrap().start_ms, 0);
        assert_eq!(replaced.words.last().unwrap().end_ms, 1_500);
    }

    #[test]
    fn tap_to_lock_second_press_stops() {
        let config = HotkeyConfig {
            modifiers: vec!["Ctrl".into()],
            key: "Space".into(),
            behavior: HotkeyBehavior::TapToLock,
        };
        let mut runtime = KeyRuntime::default();

        assert!(runtime.update(
            hotkeys::HotkeyState {
                down: true,
                pressed: true,
                #[cfg(target_os = "macos")]
                sampled_presses: None,
            },
            &config,
        ));
        assert!(runtime.update(hotkeys::HotkeyState::default(), &config));
        assert!(!runtime.update(
            hotkeys::HotkeyState {
                down: true,
                pressed: true,
                #[cfg(target_os = "macos")]
                sampled_presses: None,
            },
            &config,
        ));
    }

    #[test]
    fn hold_stays_active_during_cycles_without_new_key_events() {
        let config = HotkeyConfig {
            modifiers: vec!["Ctrl".into()],
            key: "Space".into(),
            behavior: HotkeyBehavior::Hold,
        };
        let mut runtime = KeyRuntime::default();
        assert!(runtime.update(
            hotkeys::HotkeyState {
                down: true,
                pressed: true,
                #[cfg(target_os = "macos")]
                sampled_presses: None,
            },
            &config,
        ));

        // A long ASR request produces no keyboard events. The held state is
        // retained instead of being inferred from the session loop cadence.
        assert!(runtime.active(&config));
        assert!(runtime.active(&config));
    }

    #[test]
    fn queued_tap_down_and_up_toggle_exactly_once_after_a_delay() {
        let config = HotkeyConfig {
            modifiers: vec!["Ctrl".into()],
            key: "Space".into(),
            behavior: HotkeyBehavior::TapToLock,
        };
        let mut runtime = KeyRuntime::default();
        let delayed_events = [
            hotkeys::HotkeyState {
                down: true,
                pressed: true,
                #[cfg(target_os = "macos")]
                sampled_presses: None,
            },
            hotkeys::HotkeyState {
                down: false,
                pressed: false,
                #[cfg(target_os = "macos")]
                sampled_presses: None,
            },
        ];

        for event in delayed_events {
            runtime.update(event, &config);
        }
        assert!(runtime.active(&config));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_sampled_stop_tap_survives_asr_wait() {
        let config = HotkeyConfig {
            modifiers: vec!["Ctrl".into()],
            key: "Space".into(),
            behavior: HotkeyBehavior::TapToLock,
        };
        let mut sampler = hotkeys::TestSampler::new(&config, &config);
        let mut runtime = KeyRuntime::default();
        sampler.update(&[59, 49], 0);
        assert!(runtime.update(sampler.drain().0, &config));
        sampler.update(&[], 8);
        assert!(runtime.update(sampler.drain().0, &config));

        // The actual producer observes an entire stop tap while the session
        // consumer is awaiting local transcription and cannot drain it.
        sampler.update(&[59, 49], 800);
        sampler.update(&[], 840);
        assert!(!runtime.update(sampler.drain().0, &config));
        assert!(!runtime.update(sampler.drain().0, &config));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_sampled_multiple_taps_preserve_parity_with_stale_held_state() {
        let config = HotkeyConfig {
            modifiers: vec!["Ctrl".into()],
            key: "Space".into(),
            behavior: HotkeyBehavior::TapToLock,
        };
        for taps in [2, 3, 256, 257] {
            let mut sampler = hotkeys::TestSampler::new(&config, &config);
            let mut runtime = KeyRuntime::default();
            sampler.update(&[59, 49], 0);
            assert!(runtime.update(sampler.drain().0, &config));
            // No consumer drain after release: was_down remains true.
            sampler.update(&[], 8);
            for tap in 0..taps {
                sampler.update(&[59, 49], 16 + tap * 16);
                sampler.update(&[], 24 + tap * 16);
            }
            let expected_locked = taps % 2 == 0;
            let samples = sampler.drain().0;
            assert!(samples.press_count(true) > 0);
            assert_eq!(runtime.update(samples, &config), expected_locked);
            let drained = sampler.drain().0;
            assert_eq!(drained.press_count(true), 0);
            assert_eq!(runtime.update(drained, &config), expected_locked);
        }
    }
}
