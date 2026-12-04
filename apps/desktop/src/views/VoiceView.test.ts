import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../defaults";
import {
  cleanupModelLabel,
  cleanupTiers,
  emptyStyleProfile,
  modelsForLanguage,
  preferredModelForLanguage,
  VoiceView,
} from "./VoiceView";

describe("Transcription controls", () => {
  const savedSettings = { ...defaultSettings, transcriptionProvider: "groq" as const };
  const props = {
    settings: savedSettings,
    savedSettings,
    update: () => {},
    onSelectFluid: () => {},
    providers: [],
    cloudStatuses: [],
    onDetectProviders: async () => {},
    onCloudStatusChange: async () => {},
  };

  it("offers an optional Fluid download from the current cloud setup on a supported Mac", () => {
    const html = renderToStaticMarkup(createElement(VoiceView, { ...props, fluidSupported: true }));
    expect(html).toContain("Download · 652 MB");
    expect(html).toContain("Current transcription · Groq Cloud");
    expect(renderToStaticMarkup(createElement(VoiceView, props))).not.toContain("Fluid Speech Pro");
  });

  it("keeps showing the saved provider and audio path while Fluid is pending", () => {
    const html = renderToStaticMarkup(createElement(VoiceView, {
      ...props,
      settings: { ...defaultSettings, whisperModel: "fluid-speech-pro" },
      fluidSupported: true,
    }));
    expect(html).toContain("Save changes to use Fluid Speech Pro.");
    expect(html).toContain("Current transcription · Groq Cloud");
    expect(html).toContain("Sent to Groq after release");
  });
});

describe("Whisper model filtering", () => {
  it("offers Fluid first on supported Macs and preserves the chosen model", () => {
    const fluid = "fluid-speech-pro";
    for (const lang of ["en", "fr", "auto"]) expect(modelsForLanguage(lang, true)[0].id).toBe(fluid);
    expect(modelsForLanguage("hi", true).some((model) => model.id === fluid)).toBe(false);
    expect(modelsForLanguage("en", false).some((model) => model.id === fluid)).toBe(false);
    expect(preferredModelForLanguage("en", "base.en", [fluid, "base.en"], undefined, true).id).toBe("base.en");
  });

  it("shows English-only models, including Distil-Whisper, for English", () => {
    const models = modelsForLanguage("en");

    expect(models.every((model) => !model.multilingual)).toBe(true);
    expect(models.map((model) => model.id)).toContain("distil-large-v3");
    expect(models.map((model) => model.id)).not.toContain("base");
    expect(models.map((model) => model.id)).not.toContain("large-v3-turbo");
  });

  it("shows only multilingual models for auto-detect", () => {
    const models = modelsForLanguage("auto");

    expect(models.every((model) => model.multilingual)).toBe(true);
    expect(models.map((model) => model.id)).toContain("base");
    expect(models.map((model) => model.id)).toContain("large-v3-turbo");
    expect(models.map((model) => model.id)).not.toContain("base.en");
    expect(models.map((model) => model.id)).not.toContain("distil-large-v3");
  });

  it("removes multilingual models that are too small for a chosen language", () => {
    const ids = modelsForLanguage("hi").map((model) => model.id);

    expect(ids).not.toContain("tiny");
    expect(ids).not.toContain("base");
    expect(ids).toContain("small");
    expect(ids).toContain("medium");
    expect(ids).toContain("large-v3-turbo");
  });

  it("switches between installed same-size English and multilingual pairs", () => {
    expect(
      preferredModelForLanguage("en", "base", ["base", "base.en"]).id,
    ).toBe("base.en");
    expect(
      preferredModelForLanguage("auto", "base.en", ["base", "base.en"]).id,
    ).toBe("base");
  });

  it("maps Distil-Whisper to turbo when leaving English", () => {
    expect(
      preferredModelForLanguage("auto", "distil-large-v3", [
        "distil-large-v3",
        "large-v3-turbo",
      ]).id,
    ).toBe("large-v3-turbo");
  });
});

describe("Scribe cleanup choices", () => {
  it("creates an editable per-app profile without storing writing samples", () => {
    const profile = emptyStyleProfile("slack");

    expect(profile).toMatchObject({
      targetApp: "slack",
      tone: "adaptive",
      length: "balanced",
      learnedSamples: 0,
    });
    expect(JSON.stringify(profile)).not.toContain("acceptedText");
  });

  it("offers only the two evaluated recommendations with explicit requirements", () => {
    expect(cleanupTiers.map((tier) => tier.name)).toEqual([
      "TurboSpeak 1.7B",
      "Qwen 2.5 7B",
    ]);
    expect(cleanupTiers.every((tier) => tier.minimum && tier.resources)).toBe(true);
  });

  it("uses a readable label for TurboSpeak's Hugging Face model id", () => {
    expect(cleanupModelLabel(cleanupTiers[0].id)).toBe("TurboSpeak 1.7B");
  });
});
