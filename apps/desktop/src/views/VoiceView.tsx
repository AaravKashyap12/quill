import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Download,
  ExternalLink,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { LocalScribeModel } from "../components/LocalScribeModel";
import { LanguageCombobox } from "../components/LanguageCombobox";
import { detectPlatform } from "../platform";
import { speechSelectionLabel } from "../speechSetup";
import { ProviderBadge } from "../components/ProviderBadge";
import { SettingRow } from "../components/SettingRow";
import { Switch } from "../components/Switch";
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
  ProviderStatus,
  StyleProfile,
  TargetApp,
} from "../types";
import type { CudaRuntimeStatus } from "../types";
import {
  cancelCudaRuntimeDownload,
  cancelOllamaPull,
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
  pullOllamaModel,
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

export interface CleanupTier {
  id: string;
  name: string;
  tier: "Fast" | "Quality";
  fileSize: string;
  minimum: string;
  resources: string;
  quality: string;
}

/** The two Scribe models Quill has evaluated. Neither is selected implicitly:
 * installing weights and choosing the active model remain separate actions. */
export const cleanupTiers: readonly CleanupTier[] = [
  {
    id: "hf.co/solaarphunk/turbospeak-correction-model:qwen3-1.7b-correction-v5-q4_k_m",
    name: "TurboSpeak 1.7B",
    tier: "Fast",
    fileSize: "~1.1 GB",
    minimum: "8 GB system RAM",
    resources: "2 GB free RAM · 1.1 GB disk · CPU supported",
    quality: "Fastest option. Good cleanup; less reliable on complex corrections.",
  },
  {
    id: "qwen2.5:7b",
    name: "Qwen 2.5 7B",
    tier: "Quality",
    fileSize: "~4.7 GB",
    minimum: "16 GB system RAM",
    resources: "8 GB free RAM · 4.7 GB disk · GPU optional",
    quality: "More reliable corrections and register-aware rewriting; slower on CPU.",
  },
];

export function cleanupModelLabel(id: string): string {
  return cleanupTiers.find((tier) => tier.id === id)?.name ?? id;
}

const providerInstallers = [
  {
    id: "ollama",
    title: "Ollama",
    detail: "Simplest local LLM manager. Pull a model, Quill auto-detects.",
    requires: "8 GB RAM",
    url: "https://ollama.com/download",
  },
  {
    id: "lmstudio",
    title: "LM Studio",
    detail: "Desktop UI for open models. Enable Local Server to connect.",
    requires: "8 GB RAM",
    url: "https://lmstudio.ai",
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

const styleTargets: ReadonlyArray<{ value: TargetApp; label: string }> = [
  { value: "gmail", label: "Gmail" },
  { value: "outlook", label: "Outlook" },
  { value: "slack", label: "Slack" },
  { value: "teams", label: "Microsoft Teams" },
  { value: "discord", label: "Discord" },
  { value: "whatsapp", label: "WhatsApp" },
  { value: "chatgpt", label: "ChatGPT" },
  { value: "claude", label: "Claude" },
  { value: "gemini", label: "Gemini" },
  { value: "copilot", label: "Microsoft Copilot" },
  { value: "perplexity", label: "Perplexity" },
  { value: "notion", label: "Notion" },
  { value: "obsidian", label: "Obsidian" },
  { value: "word", label: "Microsoft Word" },
  { value: "notepad", label: "Notepad" },
  { value: "code", label: "Visual Studio Code" },
  { value: "cursor", label: "Cursor" },
  { value: "terminal", label: "Terminal" },
  { value: "generic", label: "Other apps" },
];

const toneOptions: ReadonlyArray<{
  value: StyleProfile["tone"];
  label: string;
}> = [
  { value: "adaptive", label: "Adaptive" },
  { value: "direct", label: "Direct" },
  { value: "casual", label: "Casual" },
  { value: "formal", label: "Formal" },
];

export function emptyStyleProfile(targetApp: TargetApp): StyleProfile {
  return {
    targetApp,
    tone: "adaptive",
    length: "balanced",
    greeting: "auto",
    signOff: "auto",
    contractions: "auto",
    structure: "auto",
    learnedSamples: 0,
    totalWords: 0,
    greetingSamples: 0,
    signOffSamples: 0,
    contractionSamples: 0,
    bulletSamples: 0,
    paragraphSamples: 0,
    formalSamples: 0,
    casualSamples: 0,
  };
}

interface VoiceViewProps {
  fluidSupported?: boolean;
  appleAvailable?: boolean;
  settings: AppSettings;
  savedSettings: AppSettings;
  onSelectFluid: () => void;
  update: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  providers: ProviderStatus[];
  cloudStatuses: ProviderKeyStatus[];
  onDetectProviders: () => Promise<void>;
  onCloudStatusChange: (tested?: ProviderKeyStatus) => Promise<void>;
}

export function VoiceView({
  fluidSupported = false,
  appleAvailable,
  settings,
  savedSettings,
  onSelectFluid,
  update,
  providers,
  cloudStatuses,
  onDetectProviders,
  onCloudStatusChange,
}: VoiceViewProps) {
  const [checking, setChecking] = useState(false);
  const [inputDevices, setInputDevices] = useState<string[]>([]);
  const [installedModels, setInstalledModels] = useState<string[]>([]);
  const [modelsScanned, setModelsScanned] = useState(false);
  const [cudaRuntime, setCudaRuntime] = useState<CudaRuntimeStatus | null>(null);
  const [downloads, setDownloads] = useState<Record<string, DownloadProgress>>({});
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({});
  const [ollamaPulls, setOllamaPulls] = useState<
    Record<string, { status: string; bytesDownloaded: number; bytesTotal: number }>
  >({});
  const [ollamaErrors, setOllamaErrors] = useState<Record<string, string>>({});
  const [cloudKeys, setCloudKeys] = useState<Record<CloudProvider, string>>({ groq: "", gemini: "" });
  const [cloudBusy, setCloudBusy] = useState<CloudProvider | null>(null);
  const [cloudFeedback, setCloudFeedback] = useState<Partial<Record<CloudProvider, CloudFeedback>>>({});
  const [styleTarget, setStyleTarget] = useState<TargetApp>(
    settings.styleProfiles[0]?.targetApp ?? "generic",
  );
  const platform = useMemo(detectPlatform, []);
  const availableProvider = providers.find((provider) => provider.kind !== "local" && provider.available);
  const selectedStyleProfile = settings.styleProfiles.find(
    (profile) => profile.targetApp === styleTarget,
  ) ?? emptyStyleProfile(styleTarget);

  function updateStyleProfile<K extends keyof StyleProfile>(key: K, value: StyleProfile[K]) {
    const next = { ...selectedStyleProfile, [key]: value };
    const existing = settings.styleProfiles.findIndex((profile) => profile.targetApp === styleTarget);
    const profiles = [...settings.styleProfiles];
    if (existing >= 0) profiles[existing] = next;
    else profiles.push(next);
    update("styleProfiles", profiles);
  }

  function resetStyleProfile() {
    update("styleProfiles", settings.styleProfiles.filter((profile) => profile.targetApp !== styleTarget));
  }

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

  useEffect(() => {
    if (!isTauri()) return;
    const unlistenProgress = listen<{
      name: string;
      status: string;
      bytesDownloaded: number;
      bytesTotal: number;
    }>("ollama-pull://progress", (event) => {
      const { name, status, bytesDownloaded, bytesTotal } = event.payload;
      setOllamaPulls((current) => ({
        ...current,
        [name]: { status, bytesDownloaded, bytesTotal },
      }));
    });
    const unlistenComplete = listen<{ name: string; ok: boolean; error: string | null }>(
      "ollama-pull://complete",
      (event) => {
        const { name, ok, error } = event.payload;
        setOllamaPulls((current) => {
          const next = { ...current };
          delete next[name];
          return next;
        });
        if (ok) {
          setOllamaErrors((current) => {
            const next = { ...current };
            delete next[name];
            return next;
          });
          void onDetectProviders();
        } else if (error) {
          setOllamaErrors((current) => ({ ...current, [name]: error }));
        }
      },
    );
    return () => {
      void unlistenProgress.then((dispose) => dispose());
      void unlistenComplete.then((dispose) => dispose());
    };
  }, [onDetectProviders]);

  async function startOllamaPull(name: string) {
    setOllamaErrors((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
    setOllamaPulls((current) => ({
      ...current,
      [name]: { status: "starting", bytesDownloaded: 0, bytesTotal: 0 },
    }));
    try {
      await pullOllamaModel(name);
    } catch (error) {
      setOllamaPulls((current) => {
        const next = { ...current };
        delete next[name];
        return next;
      });
      setOllamaErrors((current) => ({
        ...current,
        [name]: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async function cancelPull(name: string) {
    await cancelOllamaPull(name);
  }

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

  async function detect() {
    setChecking(true);
    await onDetectProviders();
    setChecking(false);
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
              {savedSettings.cleanupProvider === "gemini"
                ? "Sent to Gemini for Scribe"
                : savedSettings.cleanupProvider === "disabled"
                  ? "No Scribe cleanup"
                  : availableProvider
                    ? "Refined on this device"
                    : "Local Scribe not configured"}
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

      <section aria-labelledby="scribe-title">
        <div className="section-heading">
          <h2 id="scribe-title">Scribe cleanup</h2>
          <ProviderBadge
            state={
              settings.cleanupProvider === "local"
                ? providers.some((p) => p.kind === "local" && p.available) ? "available" : "unavailable"
                : settings.cleanupProvider === "gemini"
                ? cloudStatuses.some((status) => status.provider === "gemini" && status.status === "connected")
                  ? "available"
                  : cloudStatuses.find((status) => status.provider === "gemini")?.status === "unchecked"
                    ? "idle"
                  : "unavailable"
                : checking ? "checking" : availableProvider ? "available" : "unavailable"
            }
            label={
              settings.cleanupProvider === "local"
                ? providers.some((p) => p.kind === "local" && p.available) ? "Offline Scribe ready" : "Model download needed"
                : settings.cleanupProvider === "gemini"
                ? cloudStatuses.find((status) => status.provider === "gemini")?.status === "connected"
                  ? "Gemini connected"
                  : cloudStatuses.find((status) => status.provider === "gemini")?.status === "unchecked"
                    ? "Gemini access not checked"
                  : cloudStatuses.find((status) => status.provider === "gemini")?.configured
                    ? "Gemini needs a connection check"
                    : "Gemini key needed"
                : checking
                ? "Checking local servers"
                : availableProvider
                  ? `${availableProvider.kind} connected`
                  : "No local server found"
            }
          />
        </div>

        <div className="settings-group">
          <div className="model-setting">
            <SettingRow
              label="Provider"
              description={
                settings.cleanupProvider === "local"
                  ? "Download once, then refine drafts offline inside Quill."
                  : settings.cleanupProvider === "gemini"
                  ? "Gemini Flash-Lite cleans the transcript in the cloud only after you finish."
                  : availableProvider
                  ? "Auto-detect matches whichever local server is running."
                  : "No local server detected yet. Install one below — Quill will find it automatically."
              }
            >
              <div className="inline-control">
                <select
                  value={settings.cleanupProvider}
                  onChange={(event) =>
                    update(
                      "cleanupProvider",
                      event.target.value as AppSettings["cleanupProvider"],
                    )
                  }
                >
                  <option value="local">Offline · built into Quill</option>
                  <option value="auto">Advanced · auto-detect local server</option>
                  <option value="ollama">Ollama</option>
                  <option value="openai-compatible">OpenAI-compatible</option>
                  <option value="gemini">Gemini Cloud · Flash-Lite</option>
                  <option value="disabled">Disabled</option>
                </select>
                {["auto", "ollama", "openai-compatible"].includes(settings.cleanupProvider) ? (
                <button
                  className="icon-button"
                  type="button"
                  onClick={detect}
                  aria-label="Detect local servers"
                  title="Recheck for local servers"
                >
                  <RefreshCw size={16} className={checking ? "is-spinning" : ""} />
                </button>
                ) : null}
              </div>
            </SettingRow>
            {settings.cleanupProvider === "local" ? <LocalScribeModel onChange={() => void onDetectProviders()} /> : null}
            {settings.cleanupProvider === "gemini" && settings.transcriptionProvider !== "gemini" ? (
              <SettingRow
                label="Gemini connection"
                description="Only transcript text is sent to Google after you finish. Audio is not sent to Gemini for this cleanup step."
              >
                {cloudKeyControl("gemini")}
              </SettingRow>
            ) : null}
            {settings.cleanupProvider !== "local" && settings.cleanupProvider !== "gemini" && settings.cleanupProvider !== "disabled" ? (
            <details className="model-guide" open={!availableProvider}>
              <summary>Compare and install local servers</summary>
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
                      <th>Server</th>
                      <th>What it is</th>
                      <th>Requires</th>
                      <th className="model-guide__action-head">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {providerInstallers.map((installer) => (
                      <tr key={installer.id}>
                        <th scope="row">{installer.title}</th>
                        <td>{installer.detail}</td>
                        <td>
                          <strong>{installer.requires}</strong>
                          <span>GPU optional</span>
                        </td>
                        <td className="model-guide__action">
                          <button
                            type="button"
                            className="row-download-button"
                            onClick={() => void openExternal(installer.url)}
                          >
                            <Download size={12} strokeWidth={2} />
                            Get
                            <ExternalLink size={10} strokeWidth={2} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p>
                Opens the installer's official download page in your browser. After
                installing, click the refresh icon on the Provider row and Quill
                connects.
              </p>
            </details>
            ) : null}
          </div>
          {settings.cleanupProvider !== "local" && settings.cleanupProvider !== "gemini" && settings.cleanupProvider !== "disabled" ? (
          <div className="model-setting">
            <SettingRow
              label="Cleanup model"
              description={
                availableProvider
                  ? settings.cleanupModel
                    ? "Your explicit choice. Quill never switches cleanup models automatically."
                    : "Required for Scribe. Choose a model after installing it; Quill will not pick one for you."
                  : "Available once a local server is running."
              }
            >
              <select
                value={settings.cleanupModel}
                onChange={(event) => update("cleanupModel", event.target.value)}
                disabled={!availableProvider}
              >
                <option value="" disabled>Choose a cleanup model</option>
                {providers.filter((p) => p.kind !== "local").flatMap((provider) =>
                  provider.models.map((model) => (
                    <option value={model} key={`${provider.kind}-${model}`}>
                      {cleanupModelLabel(model)}
                    </option>
                  )),
                )}
              </select>
            </SettingRow>
            {(() => {
              const ollamaProvider = providers.find(
                (p) => p.kind === "ollama" && p.available,
              );
              if (!ollamaProvider) return null;
              const installedNames = new Set(ollamaProvider.models);
              const hasAny = cleanupTiers.some((t) => installedNames.has(t.id));
              return (
                <details className="model-guide" open={!hasAny}>
                  <summary>Install a recommended cleanup model</summary>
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
                          <th>Tier</th>
                          <th>Requires</th>
                          <th>Best for</th>
                          <th className="model-guide__action-head">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {cleanupTiers.map((tier) => {
                          const installed = installedNames.has(tier.id);
                          const active = settings.cleanupModel === tier.id;
                          const progress = ollamaPulls[tier.id];
                          const error = ollamaErrors[tier.id];
                          const isPulling = progress !== undefined;
                          const percent =
                            progress && progress.bytesTotal > 0
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (progress.bytesDownloaded / progress.bytesTotal) *
                                      100,
                                  ),
                                )
                              : 0;
                          return (
                            <tr
                              key={tier.id}
                              className={active ? "is-selected" : ""}
                            >
                              <th scope="row">
                                {tier.tier}
                                <span>
                                  {tier.name} · {tier.fileSize}
                                </span>
                              </th>
                              <td>
                                <strong>Minimum: {tier.minimum}</strong>
                                <span>{tier.resources}</span>
                              </td>
                              <td>{tier.quality}</td>
                              <td className="model-guide__action">
                                {isPulling ? (
                                  <div className="model-guide__progress">
                                    <div className="progress-bar">
                                      <div
                                        className="progress-bar__fill"
                                        style={{ width: `${percent}%` }}
                                      />
                                    </div>
                                    <div className="model-guide__progress-row">
                                      <span className="progress-bar__label">
                                        {progress.status === "success"
                                          ? "Finalising…"
                                          : progress.bytesTotal > 0
                                            ? `${percent}%`
                                            : progress.status}
                                      </span>
                                      <button
                                        type="button"
                                        className="link-button"
                                        onClick={() => cancelPull(tier.id)}
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  </div>
                                ) : installed ? (
                                  <div className="model-guide__installed">
                                    <span className="model-status is-installed">
                                      <Check size={12} strokeWidth={2.4} />
                                      Installed
                                    </span>
                                    {!active ? (
                                      <button
                                        type="button"
                                        className="link-button"
                                        onClick={() =>
                                          update("cleanupModel", tier.id)
                                        }
                                      >
                                        Use
                                      </button>
                                    ) : null}
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    className="row-download-button"
                                    onClick={() => startOllamaPull(tier.id)}
                                  >
                                    <Download size={12} strokeWidth={2} />
                                    Install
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
                    Runs `ollama pull` in the background. Files are stored inside
                    Ollama's own model folder and run fully offline afterwards.
                    Installing does not select a model; choose <strong>Use</strong> after
                    the download finishes.
                  </p>
                </details>
              );
            })()}
          </div>
          ) : null}
          <SettingRow
            label="Correction window"
            description="Scribe holds the complete utterance until you stop, then types only the resolved wording."
          >
            <span className="fixed-setting">Until shortcut release</span>
          </SettingRow>
          <SettingRow
            label="Use nearby text"
            description={
              settings.cleanupProvider === "gemini"
                ? "Optional. Selected or nearby editor text is sent to Gemini with your transcript. It stays off until you enable it."
                : "Optional. Scribe can use selected text or nearby conversation locally. It stays off until you enable it."
            }
          >
            <Switch
              checked={settings.scribeContextEnabled}
              onChange={(checked) => update("scribeContextEnabled", checked)}
              label="Use nearby text in Scribe"
            />
          </SettingRow>
          <div className="model-setting style-profile-setting">
            <SettingRow
              label="Writing style"
              description="Scribe can keep separate, local writing preferences for each recognized app. Only aggregate choices are saved — never your text."
            >
              <select
                value={styleTarget}
                aria-label="App writing style"
                onChange={(event) => setStyleTarget(event.target.value as TargetApp)}
              >
                {styleTargets.map((target) => (
                  <option key={target.value} value={target.value}>{target.label}</option>
                ))}
              </select>
            </SettingRow>
            <details className="model-guide style-profile-guide">
              <summary>
                Adjust {styleTargets.find((target) => target.value === styleTarget)?.label ?? "app"} style
                {selectedStyleProfile.learnedSamples > 0
                  ? ` · learned from ${selectedStyleProfile.learnedSamples} accepted ${selectedStyleProfile.learnedSamples === 1 ? "draft" : "drafts"}`
                  : " · using defaults"}
              </summary>
              <div className="style-profile-grid">
                <fieldset className="style-profile-field style-profile-tone">
                  <legend>Tone</legend>
                  <div className="style-tone-selector">
                    {toneOptions.map((option) => (
                      <button
                        type="button"
                        key={option.value}
                        className={
                          selectedStyleProfile.tone === option.value
                            ? "is-selected"
                            : undefined
                        }
                        aria-pressed={selectedStyleProfile.tone === option.value}
                        onClick={() => updateStyleProfile("tone", option.value)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </fieldset>
                <label>Length<select value={selectedStyleProfile.length} onChange={(event) => updateStyleProfile("length", event.target.value as StyleProfile["length"])}><option value="brief">Brief</option><option value="balanced">Balanced</option><option value="detailed">Detailed</option></select></label>
                <label>Greeting<select value={selectedStyleProfile.greeting} onChange={(event) => updateStyleProfile("greeting", event.target.value as StyleProfile["greeting"])}><option value="auto">Automatic</option><option value="always">Include</option><option value="never">Skip</option></select></label>
                <label>Sign-off<select value={selectedStyleProfile.signOff} onChange={(event) => updateStyleProfile("signOff", event.target.value as StyleProfile["signOff"])}><option value="auto">Automatic</option><option value="always">Include</option><option value="never">Skip</option></select></label>
                <label>Contractions<select value={selectedStyleProfile.contractions} onChange={(event) => updateStyleProfile("contractions", event.target.value as StyleProfile["contractions"])}><option value="auto">Automatic</option><option value="always">Prefer</option><option value="never">Avoid</option></select></label>
                <label>Structure<select value={selectedStyleProfile.structure} onChange={(event) => updateStyleProfile("structure", event.target.value as StyleProfile["structure"])}><option value="auto">Automatic</option><option value="paragraphs">Paragraphs</option><option value="bullets">Bullets</option></select></label>
              </div>
              <div className="style-profile-footer">
                <span>Changes stay in Quill settings on this device.</span>
                <button
                  type="button"
                  className="link-button"
                  disabled={!settings.styleProfiles.some((profile) => profile.targetApp === styleTarget)}
                  onClick={resetStyleProfile}
                >
                  Reset this app
                </button>
              </div>
            </details>
          </div>
        </div>

        {settings.cleanupProvider === "gemini" ? (
          <p className="safety-copy">
            {settings.transcriptionProvider === "gemini"
              ? "Gemini transcription sends audio to Google after release. Scribe cleanup may then send the transcript and selected context through the same safety contract and review step."
              : "Scribe sends transcript text — not audio — to Gemini with the same safety contract and review step used for local models."}
          </p>
        ) : settings.cleanupProvider === "disabled" ? (
          <p className="safety-copy">Scribe cleanup is off. Dictation remains available.</p>
        ) : (
        <p className="safety-copy">
          Scribe forwards the raw transcript to your local LLM with a strict "polish,
          don't invent" prompt. The model fixes tone, punctuation, mishearings, and
          self-corrections but must preserve every specific fact you said. Runs
          entirely on your machine — nothing leaves this device.
        </p>
        )}
      </section>
    </div>
  );
}
