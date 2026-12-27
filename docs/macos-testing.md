# Quill on macOS — tester brief

macOS is an unsupported engineering preview. Quill packages a universal Intel +
Apple Silicon whisper.cpp sidecar with Metal support. Earlier builds passed
physical cloud dictation and full-screen overlay checks on Apple silicon.
The current flow needs verification across editors.
This brief describes expected behavior; the [verification record](macos-verification.md)
distinguishes observed passes from untested paths and published artifacts.

Quill has no telemetry or Quill account requirement. Local speech and local
cleanup keep processing on the machine. Explicitly selected Groq or Gemini
speech uploads the completed recording after you stop. English cleanup
runs locally. Provider keys use macOS Keychain.

## 1. Install

For a source build, first build the Whisper sidecar, then use
`pnpm macos:build:local`. This verifies a complete local ad-hoc app signature;
the debug executable's linker signature alone is not a valid app-bundle
signature. Install the resulting `Quill.app` in Applications **after the final
build**, before approving permissions. An ad-hoc signature is tied to that
build, so changing the binary can invalidate saved OS approvals. It is not
Developer ID signing or notarization. Keep one installed copy while testing.

1. Download a preview artifact from the repository's Actions run or Releases,
   or build from source, and move Quill to Applications.
2. Downloaded builds are not Developer ID signed or notarized. If macOS blocks
   opening a trusted Quill artifact, follow [Apple's per-app instructions](https://support.apple.com/en-us/102445)
   for your macOS version; do not disable Gatekeeper or strip quarantine as a setup step.
3. Quill needs **Microphone** to record and **Accessibility** to insert into the
   original text field. In the repaired source, General and onboarding offer
   **Enable text insertion**; startup only checks access. After enabling Quill
   in the appropriate privacy pane below, return to Quill or click **Check access**.
   Microphone consent is
   requested by macOS on first recording. A missing permission produces an
   actionable error rather than a successful insertion result.

Permission settings differ by macOS version:

- **Monterey (12):** System Preferences → Security & Privacy → Privacy →
  Microphone or Accessibility.
- **Ventura and later:** System Settings → Privacy & Security → Microphone or
  Accessibility. If your version labels the insertion control **Device Control
  and Data Access**, use that control for Quill.

Sources: [Apple microphone permissions](https://support.apple.com/en-us/102071)
and [Apple’s Monterey Accessibility guide](https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/12.0/mac/12.0).
These are navigation instructions, not a Monterey runtime-verification result.

The current Fn path does not explicitly request Input Monitoring. Do not add
Screen Recording, Full Disk Access, or Automation permissions for core dictation.
A clean test account across supported macOS versions is still needed to establish
the minimum CoreGraphics input grants independently of this tester's prior approvals.

Keychain prompts are separate from microphone and Accessibility consent.
Passive status checks do not open Keychain. Quill requests a cloud key during
transcription or a deliberate key check. Reads and denials are cached for
the process. Use **Retry access** to retry a failure.

A changed ad-hoc executable can lose its OS identity, even at the same path:
[Apple documents this limitation](https://developer.apple.com/forums/thread/751658).
If this actually happens, refresh only Quill's permission entry for the installed
copy and restart the **same unchanged build**. Do not reset permissions on every
launch. No paid developer membership is required for this preview workflow;
unsigned-distribution warnings and possible renewed consent after rebuilds remain.

## 2. Set up

1. Choose local speech and explicitly start a compatible model download, or
   choose Groq/Gemini and connect your own key. Local speech must show download
   progress; cloud speech must not require a local model. Record the chosen
   path and whether onboarding finishes. Never include the key in a report.
2. Enable **Live preview** for Fluid Speech Pro or Whisper. Check
   **Clean up speech** in General. No additional model is required.

## 3. What to test

### Dictation

Check your configured shortcut under General. Hold **Fn / 🌐** for at least
250 ms. Other sampled keys can cancel a held modifier shortcut. To type
while dictating, choose **Tap** instead. The No Fn preset offers
**Control + Option** for keyboards without a physical Apple Fn key.
Control + Option can conflict with VoiceOver; choose a custom binding if needed.
If Fn opens emoji or macOS Dictation, open Keyboard in System Preferences
(Monterey) or System Settings (Ventura and later). Set "Press 🌐 key to"
to "Do Nothing" if that option is available and you want to reserve it for Quill.
Quill does not change this system preference. These source defaults do not
change older downloaded release artifacts.

The defaults follow [Wispr Flow's documented Mac shortcuts](https://docs.wisprflow.ai/articles/2612050838-supported-unsupported-keyboard-hotkey-shortcuts).
[Willow also defaults to Fn](https://help.willowvoice.com/en/articles/10876257-hotkey-settings).
No shortcut is conflict-free for every user's keyboard and applications.

Open TextEdit and focus its text field. Hold the Dictation key, wait for the
listening indication (first microphone initialization can take a few seconds),
then say:

> "the quick brown fox jumps over the lazy dog"

Expected: a compact recording pill appears while you speak. After releasing or
unlocking the hotkey, Quill transcribes and inserts the completed text once.
No text should appear in the editor while the hotkey is held. The processing
pill must clear on completion, and no opaque white window should remain.

Report: Did anything appear? Was it correct? Did words duplicate, get dropped,
or arrive out of order?

### Preview, corrections and recovery

1. In TextEdit, say “Please send the report on Tuesday, no, Thursday morning.”
   Check the preview updates above the microphone with Fluid or Whisper. The
   text should appear in the document only once, after release.
2. If cleanup kept Thursday, leave the cursor in place. Use **Undo cleanup**
   from the menu bar and check the original wording returns. Repeat after moving
   the cursor. Quill should leave the text untouched. Try **Copy original
   dictation** before starting another recording. Check it expires after two minutes.
3. Turn off **Clean up speech** and check the recognizer’s wording is preserved.
4. Select **Tap**, save, tap Fn, speak and type a marker into TextEdit.
   Tap again and verify the marker remains before the final insertion.
5. Select Apple Speech or a cloud provider only if configured for testing.
   Confirm transcription starts after you stop and no live text is shown.
### Dictionary

Settings → **Dictionary** → add: when I say `my email` → type your email
address. Then dictate "send it to my email".

Expected: your actual address is typed, not the words "my email".

Also test hesitating mid-phrase — "send it to my… email" — that path was
covered by code changes but still needs macOS runtime verification.

### Target apps

Try Dictation in at least three: TextEdit, a browser text box, Slack or Discord,
and a terminal. Report any app where text goes missing or arrives garbled.

## 4. What to report

For each problem:

- Build version/commit, install path, and whether the build was signed
- Speech provider, cleanup setting and permission state
- What you did, and which mode
- What you expected
- What happened
- Which app you were typing into
- macOS version and Mac model (Apple Silicon or Intel)

Logs are under `~/Library/Application Support/quill/logs/`. They are designed
to omit transcript text, but inspect and redact personal paths or unexpected
content before sharing the relevant error lines. Do not share keys, recordings,
settings files, or recovery checkpoints. Spoken words in logs are a bug.

Please copy any visible error exactly. The useful macOS-specific failures name
the missing sidecar path, microphone settings route, Accessibility settings
route, target-app activation failure, or Metal verification failure.

Crashes, hangs, and "nothing happens at all" are the most useful reports. Don't
polish them — a one-line "hotkey does nothing in Safari" is genuinely helpful.
