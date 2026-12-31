---
name: "Agent Maestro"
description: "Current interfaces for the VS Code extension, Podium and the public website."
colors:
  podium-action: "oklch(51.1% 0.262 276.966)"
  podium-action-hover: "oklch(45.7% 0.24 277.023)"
  podium-focus: "oklch(58.5% 0.233 277.117)"
  podium-paper: "#fff"
  podium-surface: "oklch(98.4% 0.003 247.858)"
  podium-divider: "oklch(92.9% 0.013 255.508)"
  podium-ink: "oklch(20.8% 0.042 265.755)"
  podium-night: "oklch(12.9% 0.042 264.695)"
  podium-night-ink: "oklch(96.8% 0.007 247.896)"
  podium-working: "oklch(69.6% 0.17 162.48)"
  podium-approve: "oklch(50.8% 0.118 165.612)"
  podium-pending: "oklch(50% 0.134 242.749)"
  podium-pending-dark: "oklch(78.5% 0.115 274.713)"
  podium-status: "oklch(37.2% 0.044 257.287)"
  podium-status-dark: "#cbd5e1"
  podium-caution: "oklch(55.5% 0.163 48.998)"
  podium-error: "oklch(50.5% 0.213 27.518)"
  guide-action: "#a5b4fc"
  guide-on-action: "#171d42"
  guide-light-action: "#4f46e5"
  site-background: "hsl(222 47% 6%)"
  site-foreground: "hsl(210 40% 98%)"
  site-primary: "hsl(217 91% 60%)"
  site-accent: "hsl(263 70% 58%)"
  site-install: "#60a5fa"
typography:
  podium-wordmark:
    fontFamily: "Newsreader, Georgia, serif"
    fontSize: "1.125rem"
    fontWeight: 520
    lineHeight: 1.25
    letterSpacing: "-0.025em"
  podium-title:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: "1.25rem"
  podium-session:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: 1.375
  podium-body:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.65
  podium-message:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.625
  podium-detail:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: "1.25rem"
  podium-label:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: "1rem"
  podium-source:
    fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  podium-action:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontWeight: 500
    fontSize: "0.875rem"
    lineHeight: "1.25rem"
  guide-action:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "max(14px, var(--vscode-font-size))"
    fontWeight: 600
    lineHeight: 1.55
  site-headline:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "clamp(1.75rem, 9.65vw, 3.875rem)"
    fontWeight: 650
    lineHeight: 1.01
    letterSpacing: "-0.044em"
  site-headline-lg:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "clamp(2.8rem, 5.25vw, 4.625rem)"
    fontWeight: 650
    lineHeight: 1.01
    letterSpacing: "-0.044em"
  site-headline-accent:
    fontFamily: "Newsreader, Georgia, serif"
    fontSize: "1.12em"
    fontWeight: 520
    lineHeight: 1.08
    letterSpacing: "-0.03em"
  site-action:
    fontFamily: '"Instrument Sans", "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: "1.25rem"
rounded:
  sm: "0.25rem"
  md: "0.375rem"
  lg: "0.5rem"
  xl: "0.75rem"
  2xl: "1rem"
  podium-composer: "1.25rem"
  site-md: "10px"
  site-lg: "12px"
  guide-action: "9px"
spacing:
  "1": "4px"
  "2": "8px"
  "3": "12px"
  "4": "16px"
  "5": "20px"
  "6": "24px"
components:
  podium-sign-in:
    backgroundColor: "{colors.podium-action}"
    textColor: "{colors.podium-paper}"
    typography: "{typography.podium-action}"
    rounded: "{rounded.xl}"
    padding: "10px 16px"
  podium-sign-in-hover:
    backgroundColor: "{colors.podium-action-hover}"
  podium-session-filter:
    rounded: "{rounded.lg}"
    padding: "8px 12px 8px 32px"
  podium-view:
    typography: "{typography.podium-label}"
    rounded: "{rounded.lg}"
    padding: "0 4px"
  podium-agent:
    rounded: "{rounded.md}"
    padding: "2px 6px"
  podium-composer:
    rounded: "{rounded.podium-composer}"
    padding: "10px 8px 6px"
  podium-turn-activity:
    rounded: "{rounded.md}"
    padding: "2px 4px"
  podium-approval:
    rounded: "{rounded.2xl}"
    padding: "14px"
  guide-forward:
    backgroundColor: "{colors.guide-action}"
    textColor: "{colors.guide-on-action}"
    typography: "{typography.guide-action}"
    rounded: "{rounded.guide-action}"
    padding: "8px 16px"
  site-install:
    backgroundColor: "{colors.site-install}"
    textColor: "{colors.site-background}"
    typography: "{typography.site-action}"
    rounded: "{rounded.site-md}"
    height: "2.75rem"
    padding: "0 20px"
---

# Design System: Agent Maestro

## Overview

Agent Maestro has three visible environments. The website introduces the extension, VS Code hosts setup and diagnostics, and Podium carries the conversation across devices. Their shared identifier is the wand with gold sparkles. The website, Podium and Podium Setup share typefaces. Native VS Code controls use the workbench fonts.

The [product brief](PRODUCT.md) prioritizes resuming work on a phone while supporting sustained desktop use. Show what needs attention first and keep each decision in the context of its conversation. The values above describe existing implementations. The [Impeccable panel data](.impeccable/design.json) includes isolated examples.

**Key characteristics**

- Podium places the conversation between session navigation and a bottom composer. It supports light, dark and system themes.
- VS Code supplies native commands, pickers, prompts and notifications. Podium Anywhere has a dedicated four-step webview.
- The website uses a dark landing page, a side-by-side introduction to the model proxy and Podium on wide screens, and a pair of installation links.

| Surface   | Source of truth                                                                                                                 | Scope of the values above                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Podium    | [Global styles](web/src/index.css), [theme handling](web/src/theme.ts), [React components](web/src/components/)                 | `podium-*`, unprefixed radii and the spacing scale. Tailwind 4.             |
| Extension | [Commands](src/commands/index.ts), [setup guide](src/commands/podiumSetupGuide.ts)                                              | `guide-*` applies to the webview. Native controls inherit the editor theme. |
| Website   | [Landing page](website/src/pages/Index.tsx), [CSS](website/src/index.css), [Tailwind configuration](website/tailwind.config.ts) | `site-*` belongs to the separate Tailwind 3 build.                          |

## Colors

### Podium

[Theme selection](web/src/theme.ts) switches the root `dark` class. The conversation header shares the transcript background in both themes. In light mode the sidebar and transcript are white. In dark mode the sidebar uses Slate 900 over a Slate 950 transcript. Theme chrome and the PWA manifest have separate fixed values. Body text and borders use shades of Slate.

| Meaning                 | Current signal                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Selection and action    | Indigo primary controls, a tinted selected row with a 3px leading bar, and an indigo unread dot. Markdown links are underlined in `#4f46e5` or `#818cf8` in dark mode.                                                                                             |
| Running                 | A 16px green spinner in each row with a screen-reader label and tooltip. In the transcript, highlight one live tool or the **Working…** fallback in muted text. The conversation title stays still.                                                                |
| Needs attention         | Pending icons use Sky 700 in light mode and Indigo 300 in dark mode. Status labels stay neutral. Approval and question cards use a faint tint and matching border.                                                                                                 |
| Permission mode         | An editable high-permission option uses amber text. Read-only controls share the muted treatment.                                                                                                                                                                  |
| Accept, decline, cancel | When a session-scoped allowance is available, it takes the primary solid emerald treatment; otherwise one-time acceptance takes it. The remaining allow option uses a lighter treatment, decline a neutral one and cancellation red. The labels distinguish scope. |
| Delivery                | A dashed outline marks a pending Codex reply. The recorded message has a solid outline. Failure and uncertain delivery have separate recovery text.                                                                                                                |

### Extension and website

Podium Setup uses light indigo on a dark canvas and deep indigo on a light canvas. The active step number matches the primary action. High-contrast modes use VS Code foreground, link and editor colors. The website uses a blue primary action and a navy backdrop with a soft blue glow. Five staff lines connect the headline and windows, then return in the installation section. Its base colors stay dark in both theme selectors.

The [extension icon](assets/icons/icon.svg), [site logo](website/public/logo.svg), [favicon](web/public/favicon.svg) and [in-app mark](web/src/components/BrandIcon.tsx) have distinct renderings. The favicon keeps a dark baton. The in-app baton becomes light in dark mode. The [touch icon](web/public/icons/apple-touch-icon.png) is embedded at build time for iOS installation behind private tunnels.

## Typography

- **Podium wordmark.** Set the name in upright Newsreader 520. Keep the surrounding type size in the website preview (12 or 14px), sidebar (18px), sign-in heading (16px) and version label (11px). Mentions in sentences and controls follow the surrounding typeface.
- **Podium.** Instrument Sans leads the [shared font stack](assets/fonts/fonts.css). Chinese text uses locally installed fonts. Conversation headers use a 15px semibold title with 12px metadata. Keep Turns and the overflow session actions menu (`…`) unframed icon-only controls (36px by default, 32px with a fine pointer from 48rem) and omit the bottom divider. Session titles use 14px and clamp at two lines. The agent, path and time use 12px. The composer toolbar uses 12px regular labels. These sizes describe the current build.
- **Reading.** Assistant Markdown uses 15px text at 1.65 line height. Headings step through 20, 18 and 16px. User messages use 14px at 1.625. Activity labels and file summaries use 14px regular text on a 20px line. Message timestamps and raw tool output use 12px. Code and commands use JetBrains Mono with ligatures disabled. Fenced code uses 13px at 1.55. Raw tool payloads and tool diffs use 12px monospace at 1.375 line height; standalone Markdown diffs and the [source viewer](web/src/components/PreviewSource.tsx) use 12px monospace on a 20px line. These pixel equivalents assume a 16px root.
- **VS Code.** Podium Setup uses the bundled Podium fonts. Its title uses upright Newsreader 520 at 28–36px. Body text uses Instrument Sans at the workbench size with a 14px minimum. Ports, key labels and addresses use JetBrains Mono. Addresses stay left to right. Native picker labels and descriptions inherit VS Code settings.
- **Website.** The [headline](website/src/components/landing/Hero.tsx) starts in Instrument Sans 650 with its original comma. The second line “in concert.” uses upright Newsreader 520, set at 112% of the first line’s size. The first line scales from 28 to 62px in one column and from 44.8 to 74px in two columns. Section headings scale from 32 to 48px, with short accents in upright Newsreader.

## Layout

Podium uses a quarter-rem spacing unit. The main reading column and composer share a 48rem maximum. The transcript has a 56px minimum header, 12px side padding on small screens and 24px from 48rem. The bottom dock reserves the space it actually occupies. Safe-area insets apply at the app root.

| Width       | Podium                                                                                                                                                    | Website                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Below 40rem | One pane. The editable composer uses 16px text.                                                                                                           | Install links wrap. The walkthrough uses four step buttons and a phone screenshot. |
| From 40rem  | Composer text switches to 15px. Enabled form controls retain a 16px floor in a touch-first browser.                                                       | Install actions share a row when space allows.                                     |
| From 48rem  | A 20rem sidebar sits alongside the conversation.                                                                                                          | Navigation appears. A button list replaces the native client picker.               |
| From 64rem  | [File preview](web/src/components/ResourcePreview.tsx) sits beside the conversation. Below this width it covers the screen and Back unwinds nested files. | The hero, FAQ and installation section each use two columns.                       |

The guide caps content at 672px. Five lines connect a computer and phone beside the title when the editor is at least 481px wide and taller than 580px. At 600px and below the QR area stacks. At 420px and below the actions stack. Short windows reduce vertical gaps. These dimensions refer to the webview itself.

## Elevation & Depth

Podium separates panes with thin borders. Pale indigo user bubbles use a subtle outline. The conversation uses a white or deep slate background. The composer has an opaque background, a fine outline and a soft shadow. Popovers sit above controls. [Environment Doctor](web/src/components/DoctorModal.tsx) uses a dimmed backdrop, a rounded dialog and a scrolling middle section. The setup guide connects steps with a vertical line. The website uses a blurred fixed header, flat navy sections and a subtle light behind the Podium capture.

Motion also differs by surface. The pending reply border softens over three seconds when motion is allowed. During execution a 1.8s linear gradient sweeps across the current activity text. Keep icons, counts and the answer still. Reduced motion and forced colors use static text. Activity opens and closes without a height animation. Podium popovers enter over 110ms. The guide's checking spinner runs only when motion is allowed. The website keeps the [hero](website/src/components/landing/Hero.tsx) static. Visitors advance the screenshot walkthrough at their own pace.

## Shapes

Podium uses 6px for small badges, 8px for compact controls, 12px for session rows, 16px for user bubbles and dialogs, and 20px for the composer. User messages have a tighter 4px bottom-right corner. The main composer action is circular. The guide's primary link has a 9px radius. The website's medium button radius resolves to 10px, and the client detail panel uses 16px. The same Tailwind class can resolve differently in the two builds.

## Components

### Podium

- **[Session list](web/src/components/SessionSidebar.tsx).** Activity opens with pending requests, new results and running work, followed by remaining pins and recent updates. By project and All share the same filters. The active view has a raised fill. Hover tints an unselected row. The active row also changes weight. For sessions with Rename, Pin, Fork or Delete actions, an overflow menu button (`…`) appears on hover, keyboard focus or while open in the wide sidebar (plus right-click on fine pointers); narrow screens and touch devices use the conversation header menu. Both pin states use a 35° tilt. Pulling down reveals three dots. A refresh button offers the same action.
- **[Conversation](web/src/components/TranscriptItem.tsx).** Assistant text sits directly in the transcript. User bubbles align right and cap at 88% width, then 78% from medium width. Keep 14px progress updates on the same left edge as the reply. Indent only grouped tools. Omit assistant thinking from both live and expanded activity. Each tool row starts with an icon and a verb. Summarize consecutive tools during execution and in reopened history. Highlight a single tool in place or the current group title until expanded. Leave 6px after each verb and keep the 13px monospace target on one line with an ellipsis. Match the activity label’s muted gray and regular weight. On hover, darken the text in light mode and lighten it in dark mode. Keep the row background clear. Reveal the tool’s trailing chevron on hover, keyboard focus or expansion. Stack adjacent tool rows without extra margin and keep 6px between prose and tool groups. Align the activity label with the reply and put a small chevron immediately after the text. Use the same muted gray, regular 14px weight and tabular digits for every outcome. Leave the rest of the row empty and keep the full width tappable. Give the failure reason its own emphasis. The conversation owns scrolling.
- **[Tool details](web/src/components/TranscriptItem.tsx).** Keep the tool row transparent. Give input and output separate soft backgrounds aligned with the tool icon. Reserve the top right of each block for its copy action, visible on hover, keyboard focus and touch. Align a recorded exit code to the bottom right of the output. Use an indigo underline for the selected Diff or Raw view. Place file links below the reply in a compact [Files changed](web/src/components/TurnFiles.tsx) disclosure. Match the file disclosure to the elapsed label, including its text-only hover and focus treatment. Keep the path and its actions together when they fit. Allow long paths to wrap. Tool rows, disclosure buttons, view selectors and copy actions use 32px rows on coarse pointers and tighten to 24px (28px for tool diff controls) on fine pointers.
- **[Composer](web/src/components/ComposerBox.tsx).** New Chat and replies share a 20px corner radius, a fine border, soft shadow and full-width text row. Use the same muted 14px gray as the elapsed-time label for placeholder text, independent of the typing size. Model, effort and permission controls share the lower row with one 30px circular action in a 44px hit area. Send, Stop and loading occupy the same position. Disabled actions have a neutral fill. Keep the busy indicator indigo at 70% opacity. Focus changes the container border.
- **[Requests](web/src/components/InteractionCard.tsx).** Below 64rem, show the active approval in the transcript with fixed actions and a compact stop control when available. Session tools collapse into the header menu for both approvals and questions. Commands scroll after eight wrapped lines. Active question cards use a pure-white paper surface in light mode (`bg-white` inline, `bg-white/95` frosted dock; `dark:bg-slate-900/95` in dark mode) with a subtle indigo border, single-column choices by default (two equal columns only for short two-option binary prompts without descriptions), borderless idle rows that highlight with an indigo outline and light tint when selected, circles for single selection and checkboxes for multiple selection. Single-question single-choice prompts submit directly when a preset option is clicked (putting `Submit`/`Queue answer` inline beside the custom input when available); multi-question prompts step one question at a time with a minimal `Question k of N` header (no progress bar), icon-only circular `Previous`/`Next` controls aligned to the footer edges (`Previous` hidden on step 1), and a `Submit`/`Queue answer` pill only on the final step. [Recorded questions](web/src/components/RecordedQuestions.tsx) use a recessed warm-neutral surface for read-only history; only a live request with supported actions or a verified unanswered trailing Codex async question set is interactive.
- **[File access](web/src/components/ResourcePreview.tsx).** Review access opens a confirmation that names the computer and explains the scope. Enable and retry commits the setting. Manual setup exposes the setting ID. A lost connection disables new writes and retains an in-flight save.

### VS Code

[Model selection](src/commands/modelCommands.ts) uses Quick Pick. The [startup notification](src/commands/proxyCommands.ts) offers Podium Anywhere on a local host. In the guide only the current step shows instructions. Completed steps have check marks. Forwarding, address lookup, manual entry and the 192px QR code share the same tab. The footer offers expandable help for a lost connection after a window reload. Links and the disclosure use an offset focus outline.

### Website

The [header](website/src/components/landing/Header.tsx) is 72px tall on wide screens and 64px below 64rem. The install link stays visible when navigation collapses. The hero pairs a solid Marketplace link with a secondary Open VSX link. The VS Code command palette highlights the Claude Code setup command above a separate Podium request. Narrow palettes keep the Agent Maestro prefix in the search field and omit it from the results. Both examples are static. The [button variants](website/src/components/ui/button.tsx) share a focus ring and offset. Below the hero, a [walkthrough](website/src/components/landing/Demo.tsx) follows the login fix from Activity to the reply. On wide screens, the phone sits left of four numbered steps. On small screens, four buttons sit above the phone. Keep the screenshots separate from the step controls. The [client selector](website/src/components/landing/Features.tsx) distinguishes Copilot model setup from Podium availability. The FAQ, installation options and footer follow. The [404 page](website/src/pages/NotFound.tsx) links home.

## Do's and Don'ts

These checks preserve behavior already relied on across the product. Visual choices remain subject to review.

### Do

- **Do** keep the current conversation, draft and reading position through preview navigation and temporary reconnects to the same verified host.
- **Do** keep keyboard focus visible and give icon-only actions accessible names. Check touch and keyboard behavior separately.
- **Do** check the intended surface's stylesheet before reusing a color, radius or breakpoint.

### Don't

- **Don't** let an input method confirmation send a message. Plain Enter inserts a newline with a coarse primary pointer. Shift+Enter works across pointer types.
- **Don't** present a recorded approval or ordinary recorded question as a live control (only a verified unanswered trailing Codex async question set may accept an answer).
- **Don't** encode a credential in a setup link or QR code.
