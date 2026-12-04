import type { AppSettings, SystemProfile } from "./types";

export type SetupLanguage = "english" | "multilingual";
export type SetupPriority = "fast" | "balanced" | "accurate";
export type SetupSpeechRoute = "local" | "apple" | "groq" | "gemini";
export type SetupScribeRoute = "disabled" | "local" | "gemini";

export interface SetupDataPath {
  audio: string;
  transcript: string;
}

export interface RecommendedModel {
  id: string;
  sizeLabel: string;
  bytes: number;
  reason: string;
}

export const fluidModel = {
  id: "fluid-speech-pro", label: "Fluid Speech Pro", sizeLabel: "652 MB", bytes: 652_475_115,
  reason: "Recommended for Apple Silicon. Recognizes English and 24 other European languages on device.",
};
export const fluidLanguages = "bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk".split(" ");

export function speechModelLabel(id: string): string {
  return id === fluidModel.id ? fluidModel.label : id;
}

const GIB = 1024 ** 3;

const MODEL_BYTES: Record<"tiny" | "base" | "small" | "medium", number> = {
  tiny: 77_691_713,
  base: 147_951_465,
  small: 487_593_953,
  medium: 1_533_763_425,
};

function model(
  tier: keyof typeof MODEL_BYTES,
  language: SetupLanguage,
  reason: string,
): RecommendedModel {
  const englishSuffix = language === "english" ? ".en" : "";
  return {
    id: `${tier}${englishSuffix}`,
    sizeLabel:
      tier === "tiny"
        ? "75 MB"
        : tier === "base"
          ? "142 MB"
          : tier === "small"
            ? "466 MB"
            : "1.5 GB",
    bytes: MODEL_BYTES[tier],
    reason,
  };
}

/**
 * Pick conservatively from memory that is actually available now, capped at
 * half of physical RAM so Quill never assumes it owns the whole computer.
 * The user preference selects the ceiling; hardware can only lower it.
 */
export function recommendSpeechModel(
  profile: SystemProfile,
  language: SetupLanguage,
  priority: SetupPriority,
): RecommendedModel {
  if (profile.fluidSupported && priority === "balanced") return fluidModel;
  const totalBudget = profile.totalMemoryBytes * 0.5;
  const availableBudget = profile.availableMemoryBytes * 0.8;
  const usableMemory = Math.min(totalBudget, availableBudget) / GIB;
  const canRunSmall = usableMemory >= 4 && profile.logicalCpuCount >= 4;
  const canRunMedium = usableMemory >= 8 && profile.logicalCpuCount >= 8;

  if (profile.speechAcceleration === "cpu") {
    if (priority === "accurate" && usableMemory >= 2 && profile.logicalCpuCount >= 8) {
      return model(
        "base",
        language,
        "Better accuracy while staying practical on CPU-only speech processing.",
      );
    }
    return model(
      "tiny",
      language,
      "Quill will use the CPU on this computer; Tiny keeps local transcription responsive.",
    );
  }

  if (priority === "fast") {
    return model("base", language, "Fast startup and the lightest load on your computer.");
  }
  if (priority === "accurate" && canRunMedium) {
    return model("medium", language, "Best accuracy this computer can run comfortably.");
  }
  if (canRunSmall) {
    return model(
      "small",
      language,
      priority === "accurate"
        ? "Strong accuracy without overloading this computer."
        : "The best balance of speed and accuracy for this computer.",
    );
  }
  return model("base", language, "A reliable fit for the memory currently available.");
}

export function modelDownloadBytes(id: string): number {
  if (id === fluidModel.id) return fluidModel.bytes;
  const tier = id.replace(/\.en$/, "") as keyof typeof MODEL_BYTES;
  return MODEL_BYTES[tier] ?? 0;
}

export function cleanupProviderForSetup(
  route: SetupScribeRoute,
): AppSettings["cleanupProvider"] {
  if (route === "gemini") return "gemini";
  if (route === "disabled") return "disabled";
  return "local";
}

export function describeSetupPath(
  speech: SetupSpeechRoute,
  scribe: SetupScribeRoute,
): SetupDataPath {
  return {
    audio:
      speech === "groq"
        ? "Sent to Groq after you finish"
        : speech === "gemini"
          ? "Sent to Gemini after you finish"
        : "Processed on this device",
    transcript:
      scribe === "gemini"
        ? "Sent to Gemini for Scribe"
        : scribe === "local"
          ? "Refined on this device"
          : "No Scribe cleanup",
  };
}
