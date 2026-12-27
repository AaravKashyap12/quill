import { AlertCircle, Check, Download, RotateCcw } from "lucide-react";
import type { AppSettings } from "../types";

export interface SpeechSetupState {
  phase: "checking" | "missing" | "downloading" | "ready" | "error";
  modelId: string;
  bytesDownloaded: number;
  bytesTotal: number;
  error: string | null;
}

interface FirstRunSetupProps {
  speechProvider: AppSettings["transcriptionProvider"];
  speech: SpeechSetupState;
  onOpenVoice: () => void;
  onRetrySpeech: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1000)} KB`;
}

function progressPercent(speech: SpeechSetupState): number {
  if (speech.phase === "ready") return 100;
  if (speech.bytesTotal <= 0) return 0;
  return Math.min(100, Math.round((speech.bytesDownloaded / speech.bytesTotal) * 100));
}

export function FirstRunSetup({
  speechProvider,
  speech,
  onOpenVoice,
  onRetrySpeech,
}: FirstRunSetupProps) {
  const speechNeedsAttention = speech.phase !== "ready";
  if (!speechNeedsAttention) return null;

  const percent = progressPercent(speech);
  const downloading = speech.phase === "downloading";
  const failed = speech.phase === "error" || speech.phase === "missing";
  const cloudSpeech = speechProvider === "groq" || speechProvider === "gemini";

  return (
    <section className="first-run-setup" aria-labelledby="first-run-title">
      <div className="first-run-setup__heading">
        <div>
          <h2 id="first-run-title">Let’s get Quill ready.</h2>
          <p>Choose a transcription provider to start dictating.</p>
        </div>
        <span>On this device</span>
      </div>

      <div className="first-run-setup__steps">
        <div className="setup-step">
          <span className={`setup-step__icon is-${speech.phase}`} aria-hidden="true">
            {failed ? (
              <AlertCircle size={17} />
            ) : speech.phase === "ready" ? (
              <Check size={17} />
            ) : (
              <Download size={17} />
            )}
          </span>
          <div className="setup-step__body">
            <div className="setup-step__title-row">
              <strong>Dictation</strong>
              <span>
                {speech.phase === "checking"
                  ? "Checking…"
                  : downloading
                    ? `${percent}%`
                    : speech.phase === "ready"
                      ? "Ready"
                      : "Needs attention"}
              </span>
            </div>
            <p>
              {downloading
                ? `Downloading ${speech.modelId} automatically. Keep Quill open.`
                : speech.phase === "checking"
                  ? cloudSpeech ? "Checking the speech connection." : "Checking for a local speech model."
                  : speech.phase === "ready"
                    ? cloudSpeech ? `${speech.modelId} is selected.` : `${speech.modelId} is installed and selected.`
                    : speech.error ?? (cloudSpeech ? "Connect your speech provider." : "The speech model still needs to be downloaded.")}
            </p>
            {downloading ? (
              <>
                <div
                  className="setup-progress"
                  role="progressbar"
                  aria-label={`Downloading ${speech.modelId}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <span style={{ width: `${percent}%` }} />
                </div>
                <small>
                  {formatBytes(speech.bytesDownloaded)} of {formatBytes(speech.bytesTotal)}
                </small>
              </>
            ) : null}
            {failed ? (
              <div className="setup-step__actions">
                <button className="primary-button compact" type="button" onClick={speechProvider === "local" ? onRetrySpeech : onOpenVoice}>
                  <RotateCcw size={13} /> {speechProvider === "apple" ? "Open Voice" : cloudSpeech ? "Connect speech provider" : "Retry download"}
                </button>
                <button className="link-button" type="button" onClick={onOpenVoice}>
                  Voice settings
                </button>
              </div>
            ) : null}
          </div>
        </div>

      </div>
    </section>
  );
}
