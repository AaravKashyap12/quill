import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Download,
  ExternalLink,
  Trash2,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { LanguageCombobox } from "../components/LanguageCombobox";
import { detectPlatform } from "../platform";
import { speechSelectionLabel } from "../speechSetup";
import { SettingRow } from "../components/SettingRow";
import { PreviousModel } from "../components/PreviousModel";
import {
  allLanguages,
  broadLanguages,
  englishOnly,
  majorLanguages,
} from "../data/languages";
import type {
  AppSettings,
  CloudProvider,
  ProviderKeyStatus,
} from "../types";
import type { CudaRuntimeStatus } from "../types";
import {
  cancelCudaRuntimeDownload,
  cancelWhisperDownload,
  deleteCudaRuntime,
  deleteWhisperModel,
  downloadCudaRuntime,
  downloadWhisperModel,
  getCudaRuntimeStatus,
  deleteProviderKey,
  listAudioInputDevices,
  listInstalledWhisperModels,
  openExternal,
  setProviderKey,
  testProviderConnection,
} from "../tauri";

import { fluidLanguages, fluidModel } from "../onboarding";

const CUDA_RUNTIME_ID = "cuda-runtime-windows-x64";

interface WhisperModelInfo {
  id: string;
  label: string;
  fileSize: string;
  bytes: number;
  hardware: string;
  /** One-line "who is this for" caption for the row. */
  fit: string;
  /** Relative speed on CUDA: 1 = tiny (fastest), 5 = large-v3-turbo. */
  speed: "Fastest" | "Fast" | "Moderate" | "Slow" | "Slowest";
  /** Rough accuracy tier for its target language(s). */
  accuracy: "Basic" | "Good" | "Strong" | "Excellent" | "Best";
  /** English-only models hallucinate when pointed at other languages.
   *  Multilingual variants cover some or all supported languages. */
  multilingual: boolean;
  /** Which languages this model can transcribe with usable quality. */
  languages: readonly string[];
}

const whisperModels: readonly WhisperModelInfo[] = [
  {
    id: "tiny.en",
    label: "tiny.en",
    fileSize: "75 MB",
    bytes: 77_691_713,
    hardware: "1 GB VRAM or 2 GB free RAM",
    fit: "Fastest English — quick notes, drafts, memory-tight machines",
    speed: "Fastest",
    accuracy: "Basic",
    multilingual: false,
    languages: englishOnly,
  },
  {
    id: "tiny",
    label: "tiny",
    fileSize: "75 MB",
    bytes: 77_691_713,
    hardware: "1 GB VRAM or 2 GB free RAM",
    fit: "Fastest multilingual — usable on 23 major European + East-Asian languages",
    speed: "Fastest",
    accuracy: "Basic",
    multilingual: true,
    languages: majorLanguages,
  },
  {
    id: "base.en",
    label: "base.en",
    fileSize: "142 MB",
    bytes: 147_951_465,
    hardware: "1 GB VRAM or 2 GB free RAM",
    fit: "Lightweight English — good on older or memory-limited laptops",
    speed: "Fast",
    accuracy: "Good",
    multilingual: false,
    languages: englishOnly,
  },
  {
    id: "base",
    label: "base",
    fileSize: "142 MB",
    bytes: 147_951_465,
    hardware: "1 GB VRAM or 2 GB free RAM",
    fit: "Balanced multilingual — 23 major languages, fair accuracy",
    speed: "Fast",
    accuracy: "Good",
    multilingual: true,
    languages: majorLanguages,
  },
  {
    id: "small.en",
    label: "small.en",
    fileSize: "466 MB",
    bytes: 487_593_953,
    hardware: "2 GB VRAM or 4 GB free RAM",
    fit: "Strong English — recommended sweet spot for pro dictation",
    speed: "Moderate",
    accuracy: "Strong",
    multilingual: false,
    languages: englishOnly,
  },
  {
    id: "small",
    label: "small",
    fileSize: "466 MB",
    bytes: 487_593_953,
    hardware: "2 GB VRAM or 4 GB free RAM",
    fit: "Strong across ~68 languages incl. Hindi, Arabic, Thai, Vietnamese",
    speed: "Moderate",
    accuracy: "Strong",
    multilingual: true,
    languages: broadLanguages,
  },
  {
    id: "medium.en",
    label: "medium.en",
    fileSize: "1.5 GB",
    bytes: 1_533_763_425,
    hardware: "5 GB VRAM or 8 GB free RAM",
    fit: "Automatic first-run model — excellent English for long-form dictation",
    speed: "Slow",
    accuracy: "Excellent",
    multilingual: false,
    languages: englishOnly,
  },
  {
    id: "medium",
    label: "medium",
    fileSize: "1.5 GB",
    bytes: 1_533_763_425,
    hardware: "5 GB VRAM or 8 GB free RAM",
    fit: "Excellent across all 99 Whisper languages",
    speed: "Slow",
    accuracy: "Excellent",
    multilingual: true,
    languages: allLanguages,
  },
  {
    id: "distil-large-v3",
    label: "distil-large-v3",
    fileSize: "1.5 GB",
    bytes: 1_520_000_000,
    hardware: "5 GB VRAM or 8 GB free RAM",
    fit: "High-accuracy English — distilled for fast long-form transcription",
    speed: "Moderate",
    accuracy: "Best",
    multilingual: false,
    languages: englishOnly,
  },
  {
    id: "large-v3-turbo",
    label: "large-v3-turbo",
    fileSize: "1.6 GB",
    bytes: 1_624_555_275,
    hardware: "6 GB VRAM or 10 GB free RAM",
    fit: "Best quality/speed tradeoff — Whisper's current top model",
    speed: "Moderate",
    accuracy: "Best",
    multilingual: true,
    languages: allLanguages,
  },
];

const fluidInfo: WhisperModelInfo = {
  ...fluidModel, fileSize: fluidModel.sizeLabel, hardware: "Apple Silicon",
  fit: "On-device dictation in 25 European languages", speed: "Fast", accuracy: "Strong",
  multilingual: true, languages: fluidLanguages,
};

export function modelsForLanguage(
  language: string,
  fluidSupported = false,
): readonly WhisperModelInfo[] {
  const fluid = fluidSupported && (language === "auto" || fluidLanguages.includes(language)) ? [fluidInfo] : [];
  if (language === "en") return [...fluid, ...whisperModels.filter((model) => !model.multilingual)];
  return [...fluid, ...whisperModels.filter(
    (model) =>
      model.multilingual &&
      (language === "auto" || model.languages.includes(language)),
  )];
}

function pairedModelId(modelId: string, language: string): string | null {
  if (language === "en") {
    if (["tiny", "base", "small", "medium"].includes(modelId)) {
      return `${modelId}.en`;
    }
    return null;
  }
  if (modelId.endsWith(".en")) return modelId.slice(0, -3);
  if (modelId === "distil-large-v3") return "large-v3-turbo";
  return null;
}

export function preferredModelForLanguage(
  language: string,
  currentModelId: string,
  installedModels: readonly string[],
  excludedModelId?: string,
  fluidSupported = false,
): WhisperModelInfo {
  const eligible = modelsForLanguage(language, fluidSupported).filter(
    (model) => model.id !== excludedModelId,
  );
  const current = eligible.find((model) => model.id === currentModelId);
  if (current) return current;

  const pairedId = pairedModelId(currentModelId, language);
  const paired = eligible.find((model) => model.id === pairedId);
  if (paired && installedModels.includes(paired.id)) return paired;

  const installed = eligible.find((model) => installedModels.includes(model.id));
  if (installed) return installed;
  if (paired) return paired;

  const fallback =
    (language === "en"
      ? eligible.find((model) => model.id === "base.en")
      : eligible.find((model) => model.id === "base")) ?? eligible[0];
  if (!fallback) {
    throw new Error(`No Whisper model supports language '${language}'`);
  }
  return fallback;
}

type BackendId = AppSettings["backend"];

interface BackendOption {
  id: BackendId;
  title: string;
  requires: string;
  platforms: Array<"win" | "mac" | "linux">;
}

const backendOptions: BackendOption[] = [
  {
    id: "auto",
    title: "Auto-detect",
    requires: "picks the fastest chip you have",
    platforms: ["win", "mac", "linux"],
  },
  {
    id: "cpu",
    title: "CPU",
    requires: "any computer, no GPU needed",
    platforms: ["win", "mac", "linux"],
  },
  {
    id: "cuda",
    title: "CUDA",
    requires: "NVIDIA GPU with CUDA 12+ drivers",
    platforms: ["win", "linux"],
  },
  {
    id: "metal",
    title: "Metal",
    requires: "macOS 12+ with a Metal-capable GPU",
    platforms: ["mac"],
  },
];

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1000)} KB`;
}

interface DownloadProgress {
  bytesDownloaded: number;
  bytesTotal: number;
}

type CloudFeedback = {
  kind: "neutral" | "success" | "error";
  message: string;
};

interface VoiceViewProps {
  fluidSupported?: boolean;
  appleAvailable?: boolean;
  settings: AppSettings;
  savedSettings: AppSettings;
  onSelectFluid: () => void;
  update: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  cloudStatuses: ProviderKeyStatus[];
  onCloudStatusChange: (tested?: ProviderKeyStatus) => Promise<void>;
}

export function VoiceView({
  fluidSupported = false,
  appleAvailable,
  settings,
  savedSettings,
  onSelectFluid,
  update,
  cloudStatuses,
  onCloudStatusChange,
}: VoiceViewProps) {
  const [inputDevices, setInputDevices] = useState<string[]>([]);
  const [installedModels, setInstalledModels] = useState<string[]>([]);
  const [modelsScanned, setModelsScanned] = useState(false);
  const [cudaRuntime, setCudaRuntime] = useState<CudaRuntimeStatus | null>(null);
  const [downloads, setDownloads] = useState<Record<string, DownloadProgress>>({});
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({});
  const [cloudKeys, setCloudKeys] = useState<Record<CloudProvider, string>>({ groq: "", gemini: "" });
  const [cloudBusy, setCloudBusy] = useState<CloudProvider | null>(null);
  const [cloudFeedback, setCloudFeedback] = useState<Partial<Record<CloudProvider, CloudFeedback>>>({});
  const platform = useMemo(detectPlatform, []);
  const refreshInstalled = useCallback(() => {
    void listInstalledWhisperModels().then((models) => {
      setInstalledModels(models);
      setModelsScanned(true);
    });
  }, []);

  const refreshCudaRuntime = useCallback(() => {
    if (platform !== "win") return;
    void getCudaRuntimeStatus().then(setCudaRuntime);
  }, [platform]);

  const visibleModels = useMemo(
    () => modelsForLanguage(settings.language, fluidSupported),
    [settings.language, fluidSupported],
  );

  const activeModel = preferredModelForLanguage(
    settings.language, settings.whisperModel, installedModels, undefined, fluidSupported,
  );
  const currentSpeech = speechSelectionLabel(savedSettings);
  const selectedSpeech = speechSelectionLabel(settings);
  const fluidCompatible = visibleModels.some((model) => model.id === fluidModel.id);
  const fluidInstalled = installedModels.includes(fluidModel.id);
  const fluidSelected = settings.transcriptionProvider === "local" && settings.whisperModel === fluidModel.id;
  const fluidDownload = downloads[fluidModel.id];
  const fluidPercent = fluidDownload
    ? Math.min(100, Math.round((fluidDownload.bytesDownloaded / (fluidDownload.bytesTotal || fluidModel.bytes)) * 100))
    : 0;

  useEffect(() => {
    if (modelsScanned && activeModel.id !== settings.whisperModel) update("whisperModel", activeModel.id);
  }, [modelsScanned, activeModel.id, settings.whisperModel, update]);

  useEffect(() => {
    void listAudioInputDevices().then(setInputDevices);
    refreshInstalled();
    refreshCudaRuntime();
  }, [refreshCudaRuntime, refreshInstalled]);

  useEffect(() => {
    if (!isTauri()) return;
    const unlistenProgress = listen<DownloadProgress & { id: string }>(
      "model-download://progress",
      (event) => {
        const { id, bytesDownloaded, bytesTotal } = event.payload;
        setDownloads((current) => ({
          ...current,
          [id]: { bytesDownloaded, bytesTotal },
        }));
      },
    );
    const unlistenComplete = listen<{ id: string; ok: boolean; error: string | null }>(
      "model-download://complete",
      (event) => {
        const { id, ok, error } = event.payload;
        setDownloads((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        if (ok) {
          setDownloadErrors((current) => {
            const next = { ...current };
            delete next[id];
            return next;
          });
          if (id === CUDA_RUNTIME_ID) {
            refreshCudaRuntime();
          } else {
            refreshInstalled();
          }
        } else if (error) {
          setDownloadErrors((current) => ({ ...current, [id]: error }));
        }
      },
    );
    return () => {
      void unlistenProgress.then((dispose) => dispose());
      void unlistenComplete.then((dispose) => dispose());
    };
  }, [refreshCudaRuntime, refreshInstalled]);

  async function startDownload(id: string) {
    setDownloadErrors((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setDownloads((current) => ({
      ...current,
      [id]: { bytesDownloaded: 0, bytesTotal: 0 },
    }));
    try {
      await downloadWhisperModel(id);
    } catch (error) {
      // Errors also arrive via the complete event, but catch the invoke rejection so React state is clean.
      setDownloads((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      setDownloadErrors((current) => ({
        ...current,
        [id]: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async function cancelDownload(id: string) {
    await cancelWhisperDownload(id);
  }

  async function removeModel(id: string) {
    await deleteWhisperModel(id);
    if (settings.whisperModel === id) {
      const remainingInstalled = installedModels.filter((model) => model !== id);
      const fallback = preferredModelForLanguage(
        settings.language,
        id,
        remainingInstalled,
        id, fluidSupported,
      );
      update("whisperModel", fallback.id);
    }
    refreshInstalled();
  }

  async function startCudaDownload() {
    const id = CUDA_RUNTIME_ID;
    setDownloadErrors((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setDownloads((current) => ({
      ...current,
      [id]: { bytesDownloaded: 0, bytesTotal: cudaRuntime?.downloadBytes ?? 700_000_000 },
    }));
    try {
      await downloadCudaRuntime();
    } catch (error) {
      setDownloads((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      setDownloadErrors((current) => ({
        ...current,
        [id]: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async function removeCudaRuntime() {
    try {
      await deleteCudaRuntime();
      setDownloadErrors((current) => {
        const next = { ...current };
        delete next[CUDA_RUNTIME_ID];
        return next;
      });
      refreshCudaRuntime();
    } catch (error) {
      setDownloadErrors((current) => ({
        ...current,
        [CUDA_RUNTIME_ID]: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  function changeLanguage(language: string) {
    const preferred = preferredModelForLanguage(
      language,
      settings.whisperModel,
      installedModels, undefined, fluidSupported,
    );
    update("language", language);
    if (preferred.id !== settings.whisperModel) {
      update("whisperModel", preferred.id);
    }
  }

  async function saveCloudKey(provider: CloudProvider) {
    setCloudBusy(provider);
    setCloudFeedback((current) => ({ ...current, [provider]: undefined }));
    try {
      await setProviderKey(provider, cloudKeys[provider]);
      setCloudKeys((current) => ({ ...current, [provider]: "" }));
      const tested = await testProviderConnection(provider);
      setCloudFeedback((current) => ({
        ...current,
        [provider]: {
          kind: tested.status === "connected" ? "success" : "error",
          message: tested.status === "connected" ? "Connected and ready" : tested.message ?? "Connection failed",
        },
      }));
      await onCloudStatusChange(tested);
    } catch (error) {
      setCloudFeedback((current) => ({
        ...current,
        [provider]: {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setCloudBusy(null);
    }
  }

  async function retestCloudKey(provider: CloudProvider) {
    setCloudBusy(provider);
    setCloudFeedback((current) => ({ ...current, [provider]: undefined }));
    try {
      const tested = await testProviderConnection(provider, true);
      setCloudFeedback((current) => ({
        ...current,
        [provider]: {
          kind: tested.status === "connected" ? "success" : "error",
          message: tested.status === "connected" ? "Connected and ready" : tested.message ?? "Connection failed",
        },
      }));
      await onCloudStatusChange(tested);
    } catch (error) {
      setCloudFeedback((current) => ({
        ...current,
        [provider]: {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setCloudBusy(null);
    }
  }

  async function removeCloudKey(provider: CloudProvider) {
    setCloudBusy(provider);
    try {
      await deleteProviderKey(provider);
      setCloudFeedback((current) => ({
        ...current,
        [provider]: { kind: "neutral", message: "Key removed from this device" },
      }));
      await onCloudStatusChange();
    } catch (error) {
      setCloudFeedback((current) => ({
        ...current,
        [provider]: {
          kind: "error",
          message: error instanceof Error ? error.message : "Quill couldn't remove this key.",
        },
      }));
    } finally {
      setCloudBusy(null);
    }
  }

  function cloudKeyControl(provider: CloudProvider) {
    const status = cloudStatuses.find((item) => item.provider === provider);
    const feedback = cloudFeedback[provider];
    const providerName = provider === "groq" ? "Groq" : "Gemini";
    const statusKind = cloudBusy === provider
      ? "checking"
      : feedback?.kind ?? (status?.status === "connected" ? "success" : status?.status === "error" ? "error" : "neutral");
    const statusMessage = cloudBusy === provider
      ? `Checking ${providerName}…`
      : feedback?.message
        ?? status?.message
        ?? (status?.status === "unchecked" ? "Saved key access has not been checked this session." : null)
        ?? (status?.configured ? "Key saved securely in the system credential vault" : "Not connected");
    const inputId = `${provider}-api-key`;
    const statusId = `${provider}-connection-status`;
    return (
      <div className="cloud-key-control">
        <label className="sr-only" htmlFor={inputId}>{providerName} API key</label>
        <input
          id={inputId}
          type="password"
          value={cloudKeys[provider]}
          onChange={(event) => setCloudKeys((current) => ({ ...current, [provider]: event.target.value }))}
          placeholder={status?.configured ? "Enter a new key to replace it" : `Paste ${providerName} API key`}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby={statusId}
          aria-invalid={statusKind === "error"}
        />
        <div className="cloud-key-actions">
          <button
            type="button"
            className="row-download-button"
            disabled={cloudBusy === provider || !cloudKeys[provider].trim()}
            onClick={() => void saveCloudKey(provider)}
          >
            {cloudBusy === provider ? "Checking…" : status?.configured ? "Replace and test" : "Save and test"}
          </button>
          {!status?.configured ? (
            <button
              type="button"
              className="link-button"
              onClick={() => void openExternal(
                provider === "groq"
                  ? "https://console.groq.com/keys"
                  : "https://aistudio.google.com/app/apikey",
              )}
            >
              Get a {providerName} key <ExternalLink size={11} aria-hidden="true" />
            </button>
          ) : null}
          {status?.configured || status?.status === "error" || status?.status === "unchecked" ? (
            <>
              <button
                type="button"
                className="link-button"
                disabled={cloudBusy === provider}
                onClick={() => void retestCloudKey(provider)}
              >
                {status.configured ? "Test connection" : status.status === "unchecked" ? "Check saved key" : "Retry access"}
              </button>
              {status.configured ? <button
                type="button"
                className="link-button is-danger"
                disabled={cloudBusy === provider}
                onClick={() => void removeCloudKey(provider)}
              >
                Remove key
              </button> : null}
            </>
          ) : null}
        </div>
        <p
          id={statusId}
          className={`cloud-key-status is-${statusKind}`}
          role={statusKind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          <span aria-hidden="true" />
          {statusMessage}
        </p>
      </div>
    );
  }

  const cudaProgress = downloads[CUDA_RUNTIME_ID];
  const cudaError = downloadErrors[CUDA_RUNTIME_ID] ?? cudaRuntime?.error;
  const cudaPercent = cudaProgress
    ? Math.min(
        100,
        Math.round(
          (cudaProgress.bytesDownloaded / Math.max(cudaProgress.bytesTotal, 1)) * 100,
        ),
      )
    : 0;

  return (
    <div className="view-stack">
      <header className="view-heading">
        <h1>Choose what transcribes your <em>voice</em>.</h1>
        <dl className="voice-data-path" aria-label="Active data path">
          <div>
            <dt>Audio</dt>
            <dd>
              {savedSettings.transcriptionProvider === "groq"
                ? "Sent to Groq after release"
                : savedSettings.transcriptionProvider === "gemini"
                  ? "Sent to Gemini after release"
                : "Processed on this device"}
            </dd>
          </div>
          <span aria-hidden="true">→</span>
          <div>
            <dt>Transcript</dt>
            <dd>
              {savedSettings.smartDictation ? "Cleaned on this device" : "Inserted as transcribed"}
            </dd>
          </div>
        </dl>
      </header>

      <section aria-labelledby="recognition-title">
        <div className="section-heading">
          <h2 id="recognition-title" tabIndex={-1}>Transcription</h2>
          <span role="status">Current transcription · {currentSpeech}</span>
        </div>
        <div className="settings-group">
          <SettingRow
            label="Transcription provider"
            description={
              settings.transcriptionProvider === "local"
                ? "Use a downloaded model to transcribe on this device."
                : settings.transcriptionProvider === "apple"
                  ? "Use the speech recognition built into macOS."
                : settings.transcriptionProvider === "groq"
                  ? "Send finished recordings to Groq for transcription. A Groq API key is required."
                  : "Send finished recordings to Gemini 3.5 Transcribe. A Gemini API key is required."
            }
          >
            <select
              aria-label="Transcription provider"
              value={settings.transcriptionProvider}
              onChange={(event) => update("transcriptionProvider", event.target.value as AppSettings["transcriptionProvider"])}
            >
              <option value="local">On-device model</option>
              {(appleAvailable || settings.transcriptionProvider === "apple") &&
                <option value="apple" disabled={!appleAvailable}>Apple Speech · {appleAvailable ? "on this Mac" : "unavailable for this language"}</option>}
              <option value="groq">Groq Cloud</option>
              <option value="gemini">Gemini Cloud</option>
            </select>
          </SettingRow>
          {selectedSpeech !== currentSpeech && (
            <p className="transcription-pending" role="status">Save changes to use {selectedSpeech}.</p>
          )}
          {fluidSupported && (
            <SettingRow
              label={fluidModel.label}
              description={fluidCompatible
                ? "Recommended on this Mac. Transcribes offline in 25 European languages."
                : "Fluid supports 25 European languages. Choose Auto-detect or a compatible language below."}
            >
              {fluidDownload ? (
                <div className="model-guide__progress-row">
                  <span className="progress-bar__label" role="status">Downloading · {fluidPercent}%</span>
                  <button type="button" className="link-button" onClick={() => cancelDownload(fluidModel.id)}>
                    Pause
                  </button>
                </div>
              ) : fluidInstalled ? (
                fluidSelected ? (
                  <span className="model-status is-installed">
                    <Check size={12} aria-hidden="true" />
                    {selectedSpeech === currentSpeech ? "Saved selection" : "Selected"}
                  </span>
                ) : (
                  <button type="button" className="row-download-button" onClick={onSelectFluid} disabled={!fluidCompatible}>
                    Use Fluid Speech Pro
                  </button>
                )
              ) : (
                <button type="button" className="row-download-button" onClick={() => startDownload(fluidModel.id)} disabled={!modelsScanned || !fluidCompatible}>
                  <Download size={12} aria-hidden="true" />
                  {downloadErrors[fluidModel.id] ? "Resume download" : `Download · ${fluidModel.sizeLabel}`}
                </button>
              )}
              {downloadErrors[fluidModel.id] && (
                <p className="model-guide__error fluid-download-error" role="alert">{downloadErrors[fluidModel.id]}</p>
              )}
            </SettingRow>
          )}
          {settings.transcriptionProvider === "groq" ? (
            <SettingRow
              label="Groq connection"
              description="Your recording is sent to Groq for transcription. Quill never enables this automatically."
            >
              {cloudKeyControl("groq")}
            </SettingRow>
          ) : null}
          {settings.transcriptionProvider === "gemini" ? (
            <SettingRow
              label="Gemini connection"
              description="Uses Gemini 3.5 Transcribe. The free tier currently allows 25 transcriptions a day. Quill never enables cloud processing automatically."
            >
              {cloudKeyControl("gemini")}
              <p className="cloud-provider-disclosure">
                Quill sends short clips directly. For larger uploads, Quill requests
                deletion after transcription. If deletion fails, Google may retain the file for up to 48
                hours. Free-tier content may be used to improve Google products.
              </p>
            </SettingRow>
          ) : null}
          <SettingRow
            label="Microphone"
            description={`Default follows ${platform === "mac" ? "macOS" : platform === "win" ? "Windows" : "the system"}. Pick a specific device to pin it.`}
          >
            <select
              value={settings.audioInputDevice ?? ""}
              onChange={(event) =>
                update("audioInputDevice", event.target.value || null)
              }
            >
              <option value="">System default input</option>
              {inputDevices.map((device) => (
                <option value={device} key={device}>
                  {device}
                </option>
              ))}
            </select>
          </SettingRow>
          <div className="model-setting">
            <SettingRow
              label={settings.transcriptionProvider === "local" ? "Transcription model" : "Local fallback model"}
              description={
                settings.transcriptionProvider === "local"
                  ? `${activeModel.hardware}. ${activeModel.fit}. Download missing models below.`
                  : "Used only when you explicitly choose local transcription or recover a failed cloud recording."
              }
            >
              <select
                aria-label={settings.transcriptionProvider === "local" ? "Transcription model" : "Local fallback model"}
                value={settings.whisperModel}
                onChange={(event) => update("whisperModel", event.target.value)}
              >
                {visibleModels.map((model) => {
                  const installed = installedModels.includes(model.id);
                  return (
                    <option value={model.id} key={model.id} disabled={!installed}>
                      {model.label} · {model.fileSize}
                      {installed ? "" : " · not installed"}
                    </option>
                  );
                })}
              </select>
            </SettingRow>
            <details className="model-guide">
              <summary>Compare and download models</summary>
              <div className="model-guide-scroll">
                <table>
                  <colgroup>
                    <col className="col-model" />
                    <col className="col-memory" />
                    <col className="col-fit" />
                    <col className="col-action" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Min. memory</th>
                      <th>Best fit</th>
                      <th className="model-guide__action-head">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleModels.map((model) => {
                      const installed = installedModels.includes(model.id);
                      const active = settings.whisperModel === model.id;
                      const progress = downloads[model.id];
                      const error = downloadErrors[model.id];
                      const isDownloading = progress !== undefined;
                      const percent =
                        progress && progress.bytesTotal > 0
                          ? Math.min(
                              100,
                              Math.round(
                                (progress.bytesDownloaded / progress.bytesTotal) * 100,
                              ),
                            )
                          : 0;
                      return (
                        <tr key={model.id} className={active ? "is-selected" : ""}>
                          <th scope="row">
                            {model.label}
                            <span>{model.fileSize}</span>
                          </th>
                          <td>
                            <strong>{model.hardware.split(" or ")[0]}</strong>
                            {model.hardware.includes(" or ") && <span>or {model.hardware.split(" or ")[1]}</span>}
                          </td>
                          <td>
                            <strong>{model.accuracy} · {model.speed}</strong>
                            <span>{model.fit}</span>
                          </td>
                          <td className="model-guide__action">
                            {isDownloading ? (
                              <div className="model-guide__progress">
                                <div className="progress-bar">
                                  <div
                                    className="progress-bar__fill"
                                    style={{ width: `${percent}%` }}
                                  />
                                </div>
                                <div className="model-guide__progress-row">
                                  <span className="progress-bar__label">
                                    {percent}%
                                    {progress.bytesTotal > 0
                                      ? ` · ${formatBytes(progress.bytesDownloaded)} / ${formatBytes(progress.bytesTotal)}`
                                      : ""}
                                  </span>
                                  <button
                                    type="button"
                                    className="link-button"
                                    onClick={() => cancelDownload(model.id)}
                                  >
                                    Pause
                                  </button>
                                </div>
                              </div>
                            ) : installed ? (
                              <div className="model-guide__installed">
                                <span className="model-status is-installed">
                                  <Check size={12} strokeWidth={2.4} />
                                  Installed
                                </span>
                                <button
                                  type="button"
                                  className="icon-only-button"
                                  onClick={() => removeModel(model.id)}
                                  aria-label={`Delete ${model.label}`}
                                  title="Delete model"
                                >
                                  <Trash2 size={12} strokeWidth={1.8} />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="row-download-button"
                                onClick={() => startDownload(model.id)}
                              >
                                <Download size={12} strokeWidth={2} />
                                Download / resume
                              </button>
                            )}
                            {error ? (
                              <p className="model-guide__error">{error}</p>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p>
                Downloads come from the model publishers’ repositories on
                Hugging Face and are stored under your app data folder. Once
                installed a model runs fully offline.
              </p>
            </details>
          </div>
          {activeModel.id !== fluidModel.id && <SettingRow
            label="Compute backend"
            description={`Which chip runs the model. ${
              backendOptions.find((o) => o.id === settings.backend)?.title
            } — ${backendOptions.find((o) => o.id === settings.backend)?.requires}.${
              settings.backend === "cuda" && cudaRuntime?.state !== "installed"
                ? " Quill will use CPU until the optional CUDA runtime is installed."
                : ""
            }`}
          >
            <div className="backend-control">
              <select
                value={settings.backend}
                onChange={(event) =>
                  update("backend", event.target.value as AppSettings["backend"])
                }
              >
                {backendOptions
                  .filter((option) => option.platforms.includes(platform))
                  .map((option) => (
                    <option value={option.id} key={option.id}>
                      {option.title}
                    </option>
                  ))}
              </select>
              {platform === "win" ? (
                <div className="cuda-runtime-control">
                  <span className="cuda-runtime-control__label">CUDA runtime · ~700 MB</span>
                  {cudaProgress ? (
                    <div className="model-guide__progress">
                      <div className="progress-bar" aria-hidden="true">
                        <div
                          className="progress-bar__fill"
                          style={{ width: `${cudaPercent}%` }}
                        />
                      </div>
                      <div className="model-guide__progress-row">
                        <span className="progress-bar__label">
                          {cudaPercent}%
                          {cudaProgress.bytesTotal > 0
                            ? ` · ${formatBytes(cudaProgress.bytesDownloaded)} / ${formatBytes(cudaProgress.bytesTotal)}`
                            : ""}
                        </span>
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => cancelCudaRuntimeDownload()}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : cudaRuntime?.state === "installed" ? (
                    <div className="model-guide__installed">
                      <span className="model-status is-installed">
                        <Check size={12} strokeWidth={2.4} />
                        Installed
                      </span>
                      <button
                        type="button"
                        className="icon-only-button"
                        onClick={removeCudaRuntime}
                        aria-label="Remove CUDA runtime"
                        title="Remove CUDA runtime to reclaim disk space"
                      >
                        <Trash2 size={12} strokeWidth={1.8} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="row-download-button"
                      onClick={startCudaDownload}
                    >
                      <Download size={12} strokeWidth={2} />
                      {cudaRuntime?.state === "invalid" ? "Download again" : "Download (~700 MB)"}
                    </button>
                  )}
                  {cudaError ? <p className="model-guide__error">{cudaError}</p> : null}
                </div>
              ) : null}
            </div>
          </SettingRow>}
          <SettingRow
            label="Language"
            description={
              settings.transcriptionProvider === "gemini"
                ? "Gemini automatically detects supported languages and code-switching. This choice remains available for your local fallback model."
                : settings.transcriptionProvider === "apple"
                  ? "Choose an on-device language. Auto uses your Mac’s speech recognition locale."
                : settings.transcriptionProvider === "local" && activeModel.id === fluidModel.id
                  ? "Fluid automatically recognizes 25 European languages. Choose another language to see compatible models."
                : settings.language === "en"
                ? "English uses dedicated English-only models for the best accuracy."
                : settings.language === "auto"
                  ? "Auto-detect uses multilingual models and adds a small startup delay."
                  : "Non-English languages use compatible multilingual models."
            }
          >
            <LanguageCombobox
              value={settings.language}
              onChange={changeLanguage}
            />
          </SettingRow>
        </div>
      </section>
      <PreviousModel />
    </div>
  );
}
