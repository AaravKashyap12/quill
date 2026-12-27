# Quill

**One dictation shortcut. Local by default.**

Quill is a free, open-source voice dictation app for Mac and Windows.
Hold **Fn** on Mac or **Ctrl+Space** on Windows, speak, and release.
With Fluid Speech Pro or Whisper you can see provisional words above the
microphone. Quill inserts the final text once when you stop.

To type while you talk, open **General → Dictation activation → Tap**.
Press the shortcut once, type in the same field, then press it again.
Your editor keeps the words you typed. Quill inserts at the current cursor.

Published Mac builds remain unsupported engineering previews. See the
[verification record](docs/macos-verification.md) and [tester brief](docs/macos-testing.md).

> Quill is an independent project. It is not affiliated with Wispr Flow,
> Willow Voice, WhimprFlow, Svara, or any other commercial dictation product.

## Project status

Quill is currently an **engineering preview**:

- Final insertion is implemented in the desktop session loop. The historical
  trailing-buffer prototype has separate standalone tests.
- The Tauri v2 shell, tray/updater/autostart configuration, settings UI,
  floating overlay, hotkey polling, text injection,
  recovery checkpoints, bundled CPU whisper.cpp server, optional CUDA runtime,
  microphone capture and the desktop dictation session loop are in source.
- Dictionary entries support spoken-word biasing and literal word or snippet
  replacement. Literal expansions take precedence over automatic cleanup.
- The desktop React bundle builds successfully.
- A native Windows production binary has been compiled and manually exercised
  with CUDA. The complete Notepad, VS Code, and Discord
  application matrix is still pending. Earlier Apple silicon tests covered
  cloud insertion. The new shortcut flow needs physical testing across editors.

This engineering preview is not a verified release on every platform.

## Install

Download the Windows installer or universal Mac DMG from the
[latest release](https://github.com/AaravKashyap12/quill/releases/latest).

On macOS 12+ with [Homebrew](https://brew.sh) installed:

```sh
brew install --cask aaravkashyap12/quill/quill
```

The [official tap](https://github.com/AaravKashyap12/homebrew-quill) pins the
release and verifies its SHA-256. It installs the same universal app for Apple
Silicon and Intel. Mac builds remain an engineering preview; see the
[hardware verification record](docs/macos-verification.md).

Quill is ad-hoc signed, not Apple-notarized. If macOS blocks a trusted download,
follow [Apple’s per-app opening instructions](https://support.apple.com/en-us/102445)
for your macOS version; do not disable Gatekeeper. Setup needs Microphone
access to record and Accessibility access to insert. Homebrew does not grant
permissions or bypass macOS security. Quit Quill before replacing an existing
installation. Uninstalling the cask preserves settings, models and saved keys.

For permission settings, use **System Preferences → Security & Privacy → Privacy**
on Monterey (macOS 12), or **System Settings → Privacy & Security** on Ventura
and later. Select Microphone or Accessibility as needed. See the
[Mac tester guide](docs/macos-testing.md) for details. These navigation instructions
do not establish compatibility with Monterey; Mac builds remain unsupported.

To update a Homebrew-managed installation (including apps with their own updater):

```sh
brew update && brew upgrade --cask --greedy aaravkashyap12/quill/quill
```

## One shortcut from speech to text

Try saying “Please send the report on Tuesday, no, Thursday morning.”
When the recognizer captures that correction, Quill can insert
“Please send the report on Thursday morning.”

- **Live preview** on Fluid Speech Pro and Whisper shows words while you speak.
  They can change. Quill uses the complete recording for final transcription.
  Apple Speech, Groq and Gemini transcribe only after you stop.
- **Clean up speech** uses local rules for English hesitations, capitalization,
  punctuation and clear corrections such as weekday changes. It can miss a
  correction or misinterpret your words. Check names, numbers and commitments.
  Disable it in General to use the recognizer’s wording. Dictionary entries
  still apply. No extra model or key is needed.
- **Undo cleanup** on Mac restores the original wording in supported fields.
  Leave the cursor after the insertion and use Quill’s menu bar icon.
  **Copy original dictation** in the Mac menu bar or Windows tray is the
  fallback. Quill keeps one changed transcript in memory for up to two minutes
  or until your next recording.
- **Upgrading** retains your primary shortcut, provider, speech models and
  dictionary. Quill no longer starts Scribe from the second shortcut or
  opens a draft for approval. The old preferences and optional Qwen files
  are preserved. Voice settings can remove the old model if you choose.
## Requirements

### At runtime

- Windows 10/11 x64
- macOS 12+ is the intended target. Native hotkeys, insertion, and universal
  Metal sidecar packaging are implemented. The repaired Apple Silicon source
  build is being verified on hardware. Published macOS builds remain unsupported; see
  [docs/macos-testing.md](docs/macos-testing.md).
- A microphone
- About 75 MB–1.6 GB for a whisper.cpp model
- Optional NVIDIA acceleration: about 700 MB to download and 1.25 GB installed
- Optional Fluid Speech Pro on Apple silicon with macOS 15+ (652 MB)
- Apple Speech on supported Macs with the appropriate language assets

Download the speech model before going offline. Whisper supports CPU-only
dictation. Built-in English cleanup does not need a second model.
### Speech model requirements

These are conservative minimums shown inside Quill's Voice settings. Actual
whisper.cpp usage varies with backend and quantization; CPU mode requires no
dedicated VRAM.

| Model | Download | Minimum GPU memory | CPU-only memory | Best fit |
| --- | ---: | ---: | ---: | --- |
| `tiny.en` | 75 MB | 1 GB VRAM | 2 GB free RAM | Fastest; basic notes |
| `base.en` | 142 MB | 1 GB VRAM | 2 GB free RAM | Balanced baseline |
| `small.en` | 466 MB | 2 GB VRAM | 4 GB free RAM | Recommended for 4 GB GPUs |
| `medium.en` | 1.5 GB | 5 GB VRAM | 8 GB free RAM | Higher accuracy; slower |
| `distil-large-v3` | 1.5 GB | 5 GB VRAM | 8 GB free RAM | Fast, high-accuracy English long-form transcription |
| `large-v3-turbo` | 1.6 GB | 6 GB VRAM | 10 GB free RAM | Best quality/speed tradeoff |

Quill disables models whose files are absent from the selector. File presence
alone does not prove integrity: the speech engine checks the pinned size and
SHA-256 before loading an installed model and refuses invalid files.
English shows English-only models; Auto-detect and other languages show only
compatible multilingual models.

### To build

- Node.js 20+
- pnpm 10+
- Rust stable (`rustup`, `cargo`, and platform Tauri prerequisites)
- CMake 3.20+
- Git
- Windows: Visual Studio Build Tools 2022 and WebView2
- macOS: Xcode Command Line Tools

See the current [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
for operating-system packages.

## Repository layout

```text
apps/
  desktop/              React + Vite UI and Tauri v2 Rust core
    src-tauri/
      src/asr.rs         whisper.cpp sidecar boundary
      src/streaming.rs   Timed-word representation shared by speech providers
      src/dictation.rs   local English dictation rules
      src/hotkeys/       poll-only Windows/macOS hotkey state
      src/injection/     SendInput / CoreGraphics text insertion
prototypes/
  scribe_buffer.py      dependency-free trailing-buffer prototype
  test_scribe_buffer.py canned correction and safety tests
scripts/
  build-whisper.ps1     Windows whisper.cpp/CUDA build
  build-whisper.sh      macOS whisper.cpp/Metal build
```

## Architecture

| Layer | Choice | Why |
| --- | --- | --- |
| Desktop shell | Tauri v2 + React + TypeScript | Shared settings and command surface with native platform windows |
| Recognition | whisper.cpp | Bundled Windows CPU runtime and macOS Metal sidecar; optional verified Windows CUDA download |
| Text commit | Final clipboard paste | The target editor changes only after the user stops speaking |
| Speech options | Whisper, Fluid Speech Pro, Apple Speech on supported Macs, Groq or Gemini | Preview stays local and insertion happens once |
| Cleanup | Optional local English rules | No generative model or remote cleanup request |
| Windows hotkeys | Low-level keyboard hook | Tracks physical shortcut presses and ignores injected events |
| Windows insertion | Clipboard paste | Reliable Unicode insertion after transcription completes |
| macOS hotkeys | CoreGraphics key-state and modifier-flag polling | Global state without an event tap keyboard hook |
| macOS insertion | CoreGraphics events + clipboard | Works through the standard Accessibility permission path |
| Updates | Tauri updater + GitHub Releases | User-confirmed updates from signed release artifacts |

## Development

Install JavaScript dependencies:

```powershell
pnpm install
```

Run the historical prototype contracts and frontend regression tests:

```powershell
pnpm test
```

Run the desktop UI in a browser:

```powershell
pnpm dev:desktop
```

Build the desktop frontend:

```powershell
pnpm build
```

## Building whisper.cpp

The helper scripts clone the upstream project into ignored `third_party/` and
build the pinned `whisper-server` runtime. Windows packages CPU runtime
resources and a separate CUDA archive; macOS copies the universal Metal server
into Tauri's sidecar directory.

Windows (bundled CPU runtime plus a separately packaged optional CUDA runtime):

```powershell
./scripts/build-whisper.ps1
python scripts/build-scribe.py
```

macOS with Metal:

```bash
./scripts/build-whisper.sh metal
bash scripts/build-fluid.sh
python3 scripts/build-scribe.py
```

On Apple Silicon with macOS 15 or later, Quill recommends **Fluid Speech Pro**
for balanced local dictation. The 652 MB model
recognizes 25 European languages offline. Existing users can download and
select it in **Voice → Compare and download models** under the local provider.
Fluid Speech Pro by FluidVoice is built on NVIDIA Parakeet TDT 0.6B v3 and
Moondream Parakeet Ultra. [Model and CC BY 4.0 license](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml).

Speech models are not bundled with the installer. During onboarding, choose
local speech and start a model download, or explicitly connect and select a
cloud speech provider. Models can be changed or removed from **Voice → Compare
and download models**. Quill stores local speech models in the platform
application-data `models/` folder. Every registry model has a pinned upstream
revision, size, and SHA-256: downloads are checked before installation and
installed files are checked before the speech engine starts. See
[model verification](docs/model-verification.md) for provenance and limits.
NVIDIA users can likewise download the optional CUDA runtime from **Voice →
Compute backend**. Quill verifies the archive before installation, and selecting
CUDA without the pack keeps transcription available on CPU with a visible status.

## Native desktop build

After installing the Tauri prerequisites and building the whisper sidecar:

```powershell
pnpm tauri:build
```

For a local ad-hoc-signed macOS build without updater signing keys, use the
[development bundle command](CONTRIBUTING.md#local-macos-bundle).

Tauri's Windows NSIS configuration uses `currentUser`, so the installer does
not require administrator rights. The release workflow builds a universal
macOS `.app`/`.dmg` with the Metal sidecar. Packaging and compilation do not
establish support. Consult the hardware verification record before treating
a macOS artifact as supported.

## macOS permissions

Quill needs:

1. **Microphone** access to capture speech.
2. **Accessibility** access to paste/type into the active application.

The signed application must include matching usage-description strings and
entitlements. Unsigned local builds may need permissions removed and re-added
after each bundle identity change.

## Signing, notarization, and updater keys

The release workflow requires a Tauri updater public key in `tauri.conf.json`
and its private key/password in GitHub Actions secrets. Those updater keys are
separate from operating-system publisher certificates.

Current release automation does not configure Windows publisher signing or
Apple Developer ID signing/notarization. Downloads can therefore show OS trust
warnings even when their updater signatures verify. Trusted distribution would
require those additional certificates and credentials.

Use the manual **Publish app update** workflow after source CI passes; see the
[maintainer release workflow](CONTRIBUTING.md#maintainer-release-workflow).

Updates are offered to the user; Quill never installs one silently during a
recording session.

## Privacy

Quill contains no telemetry or analytics client. Speech cleanup is local.
Groq uses `whisper-large-v3` and Gemini uses `gemini-3.5-transcribe` in
Verbatim mode. Either receives the completed recording only if selected.
Quill stores keys in Windows Credential Manager or macOS Keychain.
Adding a key never changes the active provider.

Model downloads, optional runtime downloads, connection tests and update
checks also use the network. See [SECURITY.md](SECURITY.md) for recovery,
clipboard and temporary transcript storage.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Security
issues should follow [SECURITY.md](SECURITY.md).

## License

[GNU AGPL-3.0-or-later](LICENSE)
