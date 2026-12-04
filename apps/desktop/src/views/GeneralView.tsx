import { isModifierOnlyMacHotkey } from "../defaults";
import { isMac } from "../platform";
import { Globe, ShieldCheck } from "lucide-react";
import { MacShortcutPreset, ModeShortcut } from "../components/ModeShortcut";
import { SettingRow } from "../components/SettingRow";
import { MacAccessibilityNotice } from "../components/MacAccessibilityNotice";
import { Switch } from "../components/Switch";
import type { AppSettings, HotkeyConfig, Mode } from "../types";

interface GeneralViewProps {
  settings: AppSettings;
  speechLabel: string;
  onOpenTranscription: () => void;
  update: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  onHotkey: (mode: Mode, value: HotkeyConfig) => void;
  onPreview: (mode: Mode, active: boolean) => void;
}

export function GeneralView({ settings, speechLabel, onOpenTranscription, update, onHotkey, onPreview }: GeneralViewProps) {
  return (
    <div className="view-stack">
      <header className="view-heading">
        <h1>Two shortcuts. Always ready.</h1>
      </header>

      <MacAccessibilityNotice />

      {isMac() && (
        <div className="settings-group">
          <SettingRow label="Current transcription" description={speechLabel}>
            <button className="row-download-button" type="button" onClick={onOpenTranscription}>
              Change transcription
            </button>
          </SettingRow>
        </div>
      )}

      <section aria-labelledby="hotkeys-title">
        <div className="section-heading">
          <h2 id="hotkeys-title">Global hotkeys</h2>
          <span>Click a shortcut, then press a new combination.</span>
        </div>
        <div className="shortcut-list">
          <ModeShortcut
            mode="dictation"
            settings={settings}
            onChange={(hotkey) => onHotkey("dictation", hotkey)}
            onPreview={(active) => onPreview("dictation", active)}
          />
          <ModeShortcut
            mode="scribe"
            settings={settings}
            onChange={(hotkey) => onHotkey("scribe", hotkey)}
            onPreview={(active) => onPreview("scribe", active)}
          />
        </div>
        {isMac() && (
          <div className="settings-group">
            {(["dictation", "scribe"] as const).map((mode) => (
              <SettingRow key={mode} label={`${mode === "dictation" ? "Dictation" : "Scribe"} preset`}>
                <MacShortcutPreset mode={mode} settings={settings} onChange={(hotkey) => onHotkey(mode, hotkey)} />
              </SettingRow>
            ))}
            <p className="privacy-note mac-shortcut-hint">
              If Fn opens Emoji, switches input source, or starts Apple Dictation, set System Settings → Keyboard → Press <Globe className="inline-key-icon" size={14} aria-label="Globe" /> key to → Do Nothing.
              For a keyboard without Apple Fn, select No Fn above. Custom shortcuts can still be recorded.
            </p>
          </div>
        )}
      </section>

      <section aria-labelledby="behavior-title">
        <div className="section-heading">
          <h2 id="behavior-title">App behavior</h2>
        </div>
        <div className="settings-group">
          <SettingRow
            label="Dictation activation"
            description={settings.dictationHotkey.behavior === "tap-to-lock"
              ? isModifierOnlyMacHotkey(settings.dictationHotkey)
                ? "Tap and release the shortcut to start. Tap again to stop and insert."
                : "Tap once to start. Tap again to stop and insert."
              : isModifierOnlyMacHotkey(settings.dictationHotkey)
              ? "Hold only the shortcut keys for 250 ms to start. Release to insert; other keys cancel."
              : "Hold the shortcut, or tap once to start and again to stop."}
          >
            <div className="activation-toggle" role="group" aria-label="Dictation activation">
              {(["hold", "tap-to-lock"] as const).map((behavior) => (
                <button
                  key={behavior}
                  type="button"
                  className={settings.dictationHotkey.behavior === behavior ? "is-active" : ""}
                  aria-pressed={settings.dictationHotkey.behavior === behavior}
                  onClick={() =>
                    onHotkey("dictation", { ...settings.dictationHotkey, behavior })
                  }
                >
                  {behavior === "hold" ? "Hold" : "Tap"}
                </button>
              ))}
            </div>
          </SettingRow>
          <SettingRow
            label="Scribe activation"
            description={settings.scribeHotkey.behavior === "tap-to-lock"
              ? isModifierOnlyMacHotkey(settings.scribeHotkey)
                ? "Tap and release the shortcut to start. Tap again to stop and review."
                : "Tap once to start. Tap again to stop and review."
              : isModifierOnlyMacHotkey(settings.scribeHotkey)
              ? "Hold only the shortcut keys for 250 ms to start. Release to review; other keys cancel."
              : "Configure Scribe independently from Dictation."}
          >
            <div className="activation-toggle" role="group" aria-label="Scribe activation">
              {(["hold", "tap-to-lock"] as const).map((behavior) => (
                <button
                  key={behavior}
                  type="button"
                  className={settings.scribeHotkey.behavior === behavior ? "is-active" : ""}
                  aria-pressed={settings.scribeHotkey.behavior === behavior}
                  onClick={() =>
                    onHotkey("scribe", { ...settings.scribeHotkey, behavior })
                  }
                >
                  {behavior === "hold" ? "Hold" : "Tap"}
                </button>
              ))}
            </div>
          </SettingRow>
          <SettingRow
            label="Default style"
            description="Used when Quill can't identify the app you're typing into. Scribe only; Dictation types verbatim."
          >
            <select
              value={settings.defaultRegister}
              onChange={(event) =>
                update("defaultRegister", event.target.value as AppSettings["defaultRegister"])
              }
              aria-label="Default style"
            >
              <option value="generic">General text</option>
              <option value="email">Email</option>
              <option value="chat">Chat message</option>
              <option value="prompt">AI prompt</option>
              <option value="notes">Notes</option>
            </select>
          </SettingRow>
          <SettingRow
            label="Launch at startup"
            description="Start Quill in the tray when you sign in."
          >
            <Switch
              label="Launch at startup"
              checked={settings.launchAtStartup}
              onChange={(checked) => update("launchAtStartup", checked)}
            />
          </SettingRow>
          <SettingRow
            label="Crash recovery"
            description="Keep the current audio locally until its text is safely committed."
          >
            <Switch
              label="Keep recovery audio"
              checked={settings.keepRecoveryAudio}
              onChange={(checked) => update("keepRecoveryAudio", checked)}
            />
          </SettingRow>
        </div>
      </section>

      <div className="privacy-note">
        <ShieldCheck size={18} aria-hidden="true" />
        <span>
          <strong>Local means local.</strong> Quill has no analytics client and makes no
          telemetry requests.
        </span>
      </div>
    </div>
  );
}
