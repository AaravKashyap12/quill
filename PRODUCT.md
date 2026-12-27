# Product

## Register

product

## Platform

Tauri desktop app for Windows; macOS is an unsupported engineering preview
with repaired source builds undergoing hardware verification. The marketing
site is a separate web surface.

## Users

Quill is for privacy-conscious writers, developers, researchers, and knowledge workers who spend much of their day typing. It is local by default and also offers explicit cloud providers for people whose hardware or workflow benefits from them. The primary workflow happens inside another application: the user holds or locks one of two global hotkeys, speaks, and expects text to appear at the active cursor.

## Product Purpose

Quill turns speech into text through one shortcut. A provisional preview stays above the microphone while people type. The finished transcript is inserted once when recording stops. People can disable English cleanup or recover the original wording.

## Positioning

Hold to speak or tap to keep typing while dictating. Speech stays on the device by default. Optional cloud recognition requires explicit selection. Cleanup runs locally.

## Brand Personality

Lucid, kinetic, trustworthy. Quill should feel like a finely tuned input instrument: responsive enough to disappear during use, explicit about what it is doing, and quietly opinionated about privacy.

## Anti-references

Quill is an independent product and must not reproduce the name, branding, interface, illustration language, or marketing structure of Wispr Flow, Willow Voice, WhimprFlow, or Svara. It should also avoid generic AI-product gradients, glowing orbs, glass panels, editorial-serif affectation, faux terminal decoration, bento feature grids, and over-rounded card stacks.

## Design Principles

- Keep the shortcut and final insertion predictable. Make cleanup optional and reversible.
- Show the difference between raw and resolved speech with real transcript behavior, not abstract AI claims.
- Keep local processing legible: users should always know the active mode, model, backend, and privacy boundary.
- Familiar controls earn trust in the product; distinctive typography, rhythm, and motion carry the brand.
- Progressive disclosure keeps first-run setup calm while advanced model and dictionary controls remain available.

## Accessibility & Inclusion

Target WCAG 2.2 AA for both the settings UI and marketing site. All functions must be keyboard accessible, mode must never be communicated by color alone, text must remain usable at 200% zoom, and motion must respect `prefers-reduced-motion`. Hotkey choices must account for motor accessibility and conflicts with assistive technology.
