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
        <h1>Speak with one shortcut.</h1>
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
          <h2 id="hotkeys-title">Global shortcut</h2>
          <span>Click a shortcut, then press a new combination.</span>
        </div>
        <div className="shortcut-list">
          <ModeShortcut
            mode="dictation"
            settings={settings}
            onChange={(hotkey) => onHotkey("dictation", hotkey)}
            onPreview={(active) => onPreview("dictation", active)}
          />
        </div>
        {isMac() && (
          <div className="settings-group">
            <SettingRow label="Dictation preset">
              <MacShortcutPreset mode="dictation" settings={settings} onChange={(hotkey) => onHotkey("dictation", hotkey)} />
            </SettingRow>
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
              ? "Tap once, then type while you speak. Tap again to insert at the cursor in the original field."
              : isModifierOnlyMacHotkey(settings.dictationHotkey)
              ? "Hold for 250 ms. Release to insert. Other keys cancel. Choose Tap to type while speaking."
              : "Hold to speak and release to insert. Choose Tap to type while speaking."}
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
          {settings.transcriptionProvider === "local" && (
            <SettingRow label="Live preview" description="See provisional words above the microphone. Quill inserts the final text once, when you stop.">
              <Switch label="Live preview" checked={settings.livePreview} onChange={(checked) => update("livePreview", checked)} />
            </SettingRow>
          )}
          <SettingRow label="Clean up speech" description="Remove hesitations, add punctuation and fix clear spoken corrections in English. Runs on this device.">
            <Switch label="Clean up speech" checked={settings.smartDictation} onChange={(checked) => update("smartDictation", checked)} />
          </SettingRow>
          {settings.smartDictation && (
            <p className="privacy-note mac-shortcut-hint">
              {isMac() ? "Choose Undo cleanup from Quill’s menu bar icon while the cursor is still after your text. " : ""}
              Use Copy original dictation in the {isMac() ? "menu bar" : "tray"} for two minutes after a cleanup, until your next recording.
            </p>
          )}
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
