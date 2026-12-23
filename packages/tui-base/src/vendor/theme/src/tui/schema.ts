export const HueStep = {
  literals: [100, 200, 300, 400, 500, 600, 700, 800, 900] as const,
} as const
export type HueStep = (typeof HueStep.literals)[number]
export type SemanticHue = "accent" | "interactive" | "neutral"

export const ActionVariant = {
  literals: ["primary", "secondary", "destructive"] as const,
} as const
export type ActionVariant = (typeof ActionVariant.literals)[number]

export const ActionState = {
  literals: ["disabled", "pressed", "focused", "selected", "hovered"] as const,
} as const
export type ActionState = (typeof ActionState.literals)[number]
export type ActionStateKey = `$${ActionState}`

export const SurfaceName = {
  literals: ["dialog", "dialog.footer"] as const,
} as const
export type SurfaceName = (typeof SurfaceName.literals)[number]

export const FormfieldState = ActionState
export type FormfieldState = ActionState
export type FormfieldStateKey = `$${FormfieldState}`

export const FeedbackKind = {
  literals: ["error", "warning", "success", "info"] as const,
} as const
export type FeedbackKind = (typeof FeedbackKind.literals)[number]

export type Mode = "light" | "dark"

export type HueName = string
export const HueName = {
  check: (value: unknown): value is HueName => typeof value === "string" && value.length > 0,
} as const

export type CategoricalDefinition = readonly HueName[]
export const CategoricalDefinition = {
  check: (value: unknown): value is CategoricalDefinition =>
    Array.isArray(value) && value.length > 0 && value.every(HueName.check),
} as const

export type HueScaleDefinition = Readonly<Record<HueStep, string>>
export type HueValueDefinition = string | HueScaleDefinition
export type HueDefinition = Readonly<Record<string, HueValueDefinition>> &
  Readonly<Record<SemanticHue, HueValueDefinition>>

export type StatefulColorDefinition = {
  readonly base?: string
  readonly $hovered?: string
  readonly $focused?: string
  readonly $pressed?: string
  readonly $selected?: string
  readonly $disabled?: string
}

export type FormfieldColorDefinition = StatefulColorDefinition

type ActionColorDefinition = {
  readonly primary?: StatefulColorDefinition
  readonly secondary?: StatefulColorDefinition
  readonly destructive?: StatefulColorDefinition
}

type TextFeedbackDefinition = {
  readonly base?: string
  readonly muted?: string
}

type BackgroundFeedbackDefinition = {
  readonly base?: string
}

export type TextDefinition = {
  readonly base?: string
  readonly muted?: string
  readonly faint?: string
  readonly action?: ActionColorDefinition
  readonly formfield?: StatefulColorDefinition
  readonly feedback?: {
    readonly error?: TextFeedbackDefinition
    readonly warning?: TextFeedbackDefinition
    readonly success?: TextFeedbackDefinition
    readonly info?: TextFeedbackDefinition
  }
}

export type BackgroundDefinition = {
  readonly base?: string
  readonly raised?: {
    readonly base?: string
    readonly high?: string
    readonly max?: string
  }
  readonly action?: ActionColorDefinition
  readonly formfield?: StatefulColorDefinition
  readonly feedback?: {
    readonly error?: BackgroundFeedbackDefinition
    readonly warning?: BackgroundFeedbackDefinition
    readonly success?: BackgroundFeedbackDefinition
    readonly info?: BackgroundFeedbackDefinition
  }
}

export const SyntaxToken = {
  literals: [
    "comment",
    "keyword",
    "function",
    "variable",
    "string",
    "number",
    "type",
    "operator",
    "punctuation",
  ] as const,
} as const
export type SyntaxToken = (typeof SyntaxToken.literals)[number]
export type SyntaxDefinition = Readonly<Partial<Record<SyntaxToken, string>>>
export const SyntaxDefinition = {
  check: (value: unknown): value is SyntaxDefinition => isTokenColorRecord(value, SyntaxToken.literals, false),
} as const

export const MarkdownToken = {
  literals: [
    "text",
    "heading",
    "link",
    "linkText",
    "code",
    "blockQuote",
    "emphasis",
    "strong",
    "horizontalRule",
    "listItem",
    "listEnumeration",
    "image",
    "imageText",
    "codeBlock",
  ] as const,
} as const
export type MarkdownToken = (typeof MarkdownToken.literals)[number]
export type MarkdownDefinition = Readonly<Partial<Record<MarkdownToken, string>>>
export const MarkdownDefinition = {
  check: (value: unknown): value is MarkdownDefinition => isTokenColorRecord(value, MarkdownToken.literals, false),
} as const

export type DiffDefinition = {
  readonly text?: {
    readonly added?: string
    readonly removed?: string
    readonly context?: string
    readonly hunkHeader?: string
  }
  readonly background?: {
    readonly added?: string
    readonly removed?: string
    readonly context?: string
  }
  readonly highlight?: {
    readonly added?: string
    readonly removed?: string
  }
  readonly lineNumber?: {
    readonly text?: string
    readonly background?: {
      readonly added?: string
      readonly removed?: string
    }
  }
}

export type ThemeTokensDefinition = {
  readonly text?: TextDefinition
  readonly background?: BackgroundDefinition
  readonly border?: { readonly base?: string }
  readonly scrollbar?: { readonly base?: string }
  readonly diff?: DiffDefinition
  readonly syntax?: SyntaxDefinition
  readonly markdown?: MarkdownDefinition
}

export type DialogTokensDefinition = ThemeTokensDefinition & {
  readonly "@footer"?: ThemeTokensDefinition
}

type CompleteStatefulColorDefinition = {
  readonly base: string
  readonly $hovered?: string
  readonly $focused?: string
  readonly $pressed?: string
  readonly $selected?: string
  readonly $disabled?: string
}

type CompleteActionColorDefinition = {
  readonly primary: CompleteStatefulColorDefinition
  readonly secondary: CompleteStatefulColorDefinition
  readonly destructive: CompleteStatefulColorDefinition
}

type CompleteTextFeedbackDefinition = { readonly base: string; readonly muted?: string }
type CompleteBackgroundFeedbackDefinition = { readonly base: string }

type CompleteThemeTokensDefinition = {
  readonly text: {
    readonly base: string
    readonly muted: string
    readonly faint?: string
    readonly action: CompleteActionColorDefinition
    readonly formfield: CompleteStatefulColorDefinition
    readonly feedback: {
      readonly error: CompleteTextFeedbackDefinition
      readonly warning: CompleteTextFeedbackDefinition
      readonly success: CompleteTextFeedbackDefinition
      readonly info: CompleteTextFeedbackDefinition
    }
  }
  readonly background: {
    readonly base: string
    readonly raised: { readonly base: string; readonly high: string; readonly max: string }
    readonly action: CompleteActionColorDefinition
    readonly formfield: CompleteStatefulColorDefinition
    readonly feedback: {
      readonly error: CompleteBackgroundFeedbackDefinition
      readonly warning: CompleteBackgroundFeedbackDefinition
      readonly success: CompleteBackgroundFeedbackDefinition
      readonly info: CompleteBackgroundFeedbackDefinition
    }
  }
  readonly border: { readonly base: string }
  readonly scrollbar: { readonly base: string }
  readonly diff: {
    readonly text: { readonly added: string; readonly removed: string; readonly context: string; readonly hunkHeader: string }
    readonly background: { readonly added: string; readonly removed: string; readonly context: string }
    readonly highlight: { readonly added: string; readonly removed: string }
    readonly lineNumber: {
      readonly text: string
      readonly background: { readonly added: string; readonly removed: string }
    }
  }
  readonly syntax: Readonly<Record<SyntaxToken, string>>
  readonly markdown: Readonly<Record<MarkdownToken, string>>
}

export type ThemeDefinition = CompleteThemeTokensDefinition & {
  readonly hue: HueDefinition
  readonly categorical: CategoricalDefinition
  readonly "@dialog"?: DialogTokensDefinition
}

export type BaseThemeDefinition = CompleteThemeTokensDefinition & {
  readonly categorical: CategoricalDefinition
  readonly "@dialog"?: DialogTokensDefinition
}

export type ModeDefinition = ThemeTokensDefinition & {
  readonly hue: HueDefinition
  readonly categorical?: CategoricalDefinition
  readonly "@dialog"?: DialogTokensDefinition
}

export type ThemeDocument =
  | {
      readonly $schema?: string
      readonly base: BaseThemeDefinition
      readonly light: ModeDefinition
      readonly dark?: ModeDefinition
    }
  | {
      readonly $schema?: string
      readonly base: BaseThemeDefinition
      readonly light?: ModeDefinition
      readonly dark: ModeDefinition
    }

const HEX_COLOR_RE = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i
const HUE_COLOR_REF_RE = /^\$hue\..+\.(?:100|200|300|400|500|600|700|800|900)$/
const HUE_ALIAS_RE = /^\$hue\..+$/
const SEMANTIC_HUES: readonly SemanticHue[] = ["accent", "interactive", "neutral"]
const HUE_STEP_STRINGS = new Set<string>(HueStep.literals.map(String))
const STATEFUL_KEYS = ["base", "$hovered", "$focused", "$pressed", "$selected", "$disabled"] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(path: string, badValue: unknown, reason: string): never {
  throw new Error(`${path}: ${reason}; got ${JSON.stringify(badValue)}`)
}

function isColorValue(value: unknown): value is string {
  return typeof value === "string" && (value === "transparent" || HEX_COLOR_RE.test(value) || (value.startsWith("$") && value.length > 1))
}

function isHueColorValue(value: unknown): value is string {
  return typeof value === "string" && (HEX_COLOR_RE.test(value) || HUE_COLOR_REF_RE.test(value))
}

function isTokenColorRecord(value: unknown, keys: readonly string[], requireAll: boolean): boolean {
  if (!isPlainRecord(value)) return false
  if (requireAll && keys.some((k) => value[k] === undefined)) return false
  return Object.entries(value).every(([k, v]) => keys.includes(k) && (v === undefined || isHueColorValue(v)))
}

function assertColorValue(value: unknown, path: string): void {
  if (!isColorValue(value)) fail(path, value, "expected hex color, transparent, or $reference")
}

function assertHueColorValue(value: unknown, path: string): void {
  if (!isHueColorValue(value)) fail(path, value, "expected hex color or $hue.<name>.<step>")
}

function assertHueDefinition(value: unknown, path: string): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  for (const [name, entry] of Object.entries(value)) {
    if (!name) fail(`${path}.${name}`, name, "hue name must be non-empty")
    if (typeof entry === "string") {
      if (!HUE_ALIAS_RE.test(entry)) fail(`${path}.${name}`, entry, "expected $hue.<name>")
    } else if (isPlainRecord(entry)) {
      for (const step of HueStep.literals) {
        const hex = entry[String(step)]
        if (typeof hex !== "string" || !HEX_COLOR_RE.test(hex)) {
          fail(`${path}.${name}.${step}`, hex, "expected hex color")
        }
      }
      for (const key of Object.keys(entry)) {
        if (!HUE_STEP_STRINGS.has(key)) fail(`${path}.${name}.${key}`, key, "unknown hue step")
      }
    } else {
      fail(`${path}.${name}`, entry, "expected hue alias or scale object")
    }
  }
  const missing = SEMANTIC_HUES.filter((name) => value[name] === undefined)
  if (missing.length) fail(path, missing, `Missing required semantic hues: ${missing.join(", ")}`)
}

function assertCategorical(value: unknown, path: string): void {
  if (!CategoricalDefinition.check(value)) fail(path, value, "expected non-empty array of non-empty strings")
}

function assertStatefulColor(value: unknown, path: string, requireBase: boolean): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  if (requireBase) assertColorValue(value.base, `${path}.base`)
  for (const key of STATEFUL_KEYS) {
    if (value[key] !== undefined) assertColorValue(value[key], `${path}.${key}`)
  }
}

function assertActionColors(value: unknown, path: string, requireAll: boolean): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  for (const variant of ActionVariant.literals) {
    if (value[variant] !== undefined || requireAll) assertStatefulColor(value[variant], `${path}.${variant}`, requireAll)
  }
}

function assertTokenRecord(value: unknown, keys: readonly string[], path: string, requireAll: boolean): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  if (requireAll) {
    for (const k of keys) assertHueColorValue(value[k], `${path}.${k}`)
  }
  for (const [k, v] of Object.entries(value)) {
    if (!keys.includes(k)) fail(`${path}.${k}`, k, "unknown token")
    if (v !== undefined) assertHueColorValue(v, `${path}.${k}`)
  }
}

function assertTokens(value: unknown, path: string, requireAll: boolean): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  if (value.text !== undefined || requireAll) {
    const t = value.text
    if (!isPlainRecord(t)) fail(`${path}.text`, t, "expected object")
    if (requireAll || t.base !== undefined) assertColorValue(t.base, `${path}.text.base`)
    if (requireAll || t.muted !== undefined) assertColorValue(t.muted, `${path}.text.muted`)
    if (t.faint !== undefined) assertColorValue(t.faint, `${path}.text.faint`)
    if (requireAll || t.action !== undefined) assertActionColors(t.action, `${path}.text.action`, requireAll)
    if (requireAll || t.formfield !== undefined) assertStatefulColor(t.formfield, `${path}.text.formfield`, requireAll)
    if (requireAll || t.feedback !== undefined) {
      if (!isPlainRecord(t.feedback)) fail(`${path}.text.feedback`, t.feedback, "expected object")
      for (const kind of FeedbackKind.literals) {
        const fb = t.feedback[kind]
        if (requireAll || fb !== undefined) {
          if (!isPlainRecord(fb)) fail(`${path}.text.feedback.${kind}`, fb, "expected object")
          if (requireAll || fb.base !== undefined) assertColorValue(fb.base, `${path}.text.feedback.${kind}.base`)
          if (fb.muted !== undefined) assertColorValue(fb.muted, `${path}.text.feedback.${kind}.muted`)
        }
      }
    }
  }
  if (value.background !== undefined || requireAll) {
    const b = value.background
    if (!isPlainRecord(b)) fail(`${path}.background`, b, "expected object")
    if (requireAll || b.base !== undefined) assertColorValue(b.base, `${path}.background.base`)
    if (requireAll || b.raised !== undefined) {
      if (!isPlainRecord(b.raised)) fail(`${path}.background.raised`, b.raised, "expected object")
      for (const k of ["base", "high", "max"] as const) {
        if (requireAll || b.raised[k] !== undefined) assertColorValue(b.raised[k], `${path}.background.raised.${k}`)
      }
    }
    if (requireAll || b.action !== undefined) assertActionColors(b.action, `${path}.background.action`, requireAll)
    if (requireAll || b.formfield !== undefined) assertStatefulColor(b.formfield, `${path}.background.formfield`, requireAll)
    if (requireAll || b.feedback !== undefined) {
      if (!isPlainRecord(b.feedback)) fail(`${path}.background.feedback`, b.feedback, "expected object")
      for (const kind of FeedbackKind.literals) {
        const fb = b.feedback[kind]
        if (requireAll || fb !== undefined) {
          if (!isPlainRecord(fb)) fail(`${path}.background.feedback.${kind}`, fb, "expected object")
          if (requireAll || fb.base !== undefined) assertColorValue(fb.base, `${path}.background.feedback.${kind}.base`)
        }
      }
    }
  }
  if (value.border !== undefined || requireAll) {
    if (!isPlainRecord(value.border)) fail(`${path}.border`, value.border, "expected object")
    if (requireAll || value.border.base !== undefined) assertColorValue(value.border.base, `${path}.border.base`)
  }
  if (value.scrollbar !== undefined || requireAll) {
    if (!isPlainRecord(value.scrollbar)) fail(`${path}.scrollbar`, value.scrollbar, "expected object")
    if (requireAll || value.scrollbar.base !== undefined) assertColorValue(value.scrollbar.base, `${path}.scrollbar.base`)
  }
  if (value.diff !== undefined || requireAll) {
    const d = value.diff
    if (!isPlainRecord(d)) fail(`${path}.diff`, d, "expected object")
    if (requireAll || d.text !== undefined) {
      if (!isPlainRecord(d.text)) fail(`${path}.diff.text`, d.text, "expected object")
      for (const k of ["added", "removed", "context", "hunkHeader"] as const) {
        if (requireAll || d.text[k] !== undefined) assertColorValue(d.text[k], `${path}.diff.text.${k}`)
      }
    }
    if (requireAll || d.background !== undefined) {
      if (!isPlainRecord(d.background)) fail(`${path}.diff.background`, d.background, "expected object")
      for (const k of ["added", "removed", "context"] as const) {
        if (requireAll || d.background[k] !== undefined) assertColorValue(d.background[k], `${path}.diff.background.${k}`)
      }
    }
    if (requireAll || d.highlight !== undefined) {
      if (!isPlainRecord(d.highlight)) fail(`${path}.diff.highlight`, d.highlight, "expected object")
      for (const k of ["added", "removed"] as const) {
        if (requireAll || d.highlight[k] !== undefined) assertColorValue(d.highlight[k], `${path}.diff.highlight.${k}`)
      }
    }
    if (requireAll || d.lineNumber !== undefined) {
      if (!isPlainRecord(d.lineNumber)) fail(`${path}.diff.lineNumber`, d.lineNumber, "expected object")
      if (requireAll || d.lineNumber.text !== undefined) assertColorValue(d.lineNumber.text, `${path}.diff.lineNumber.text`)
      if (requireAll || d.lineNumber.background !== undefined) {
        if (!isPlainRecord(d.lineNumber.background)) fail(`${path}.diff.lineNumber.background`, d.lineNumber.background, "expected object")
        for (const k of ["added", "removed"] as const) {
          if (requireAll || d.lineNumber.background[k] !== undefined) assertColorValue(d.lineNumber.background[k], `${path}.diff.lineNumber.background.${k}`)
        }
      }
    }
  }
  if (value.syntax !== undefined || requireAll) assertTokenRecord(value.syntax, SyntaxToken.literals, `${path}.syntax`, requireAll)
  if (value.markdown !== undefined || requireAll) assertTokenRecord(value.markdown, MarkdownToken.literals, `${path}.markdown`, requireAll)
}

function assertDialogTokens(value: unknown, path: string): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  assertTokens(value, path, false)
  if (value["@footer"] !== undefined) assertTokens(value["@footer"], `${path}.@footer`, false)
}

export function validateThemeDefinition(input: unknown): ThemeDefinition {
  if (!isPlainRecord(input)) fail("theme", input, "expected object")
  assertHueDefinition(input.hue, "theme.hue")
  assertCategorical(input.categorical, "theme.categorical")
  assertTokens(input, "theme", true)
  if (input["@dialog"] !== undefined) assertDialogTokens(input["@dialog"], "theme.@dialog")
  return input as ThemeDefinition
}

function assertModeDefinition(value: unknown, path: string): void {
  if (!isPlainRecord(value)) fail(path, value, "expected object")
  assertHueDefinition(value.hue, `${path}.hue`)
  if (value.categorical !== undefined) assertCategorical(value.categorical, `${path}.categorical`)
  assertTokens(value, path, false)
  if (value["@dialog"] !== undefined) assertDialogTokens(value["@dialog"], `${path}.@dialog`)
}

export function validateThemeDocument(input: unknown): ThemeDocument {
  if (!isPlainRecord(input)) fail("theme", input, "expected object")
  if (input.$schema !== undefined && typeof input.$schema !== "string") fail("theme.$schema", input.$schema, "expected string")
  if (!isPlainRecord(input.base)) fail("theme.base", input.base, "expected object")
  assertCategorical(input.base.categorical, "theme.base.categorical")
  assertTokens(input.base, "theme.base", true)
  if (input.base["@dialog"] !== undefined) assertDialogTokens(input.base["@dialog"], "theme.base.@dialog")
  if (input.light === undefined && input.dark === undefined) {
    fail("theme", input, "expected at least one of light or dark")
  }
  if (input.light !== undefined) assertModeDefinition(input.light, "theme.light")
  if (input.dark !== undefined) assertModeDefinition(input.dark, "theme.dark")
  return input as ThemeDocument
}

export const ThemeDefinition = { decode: validateThemeDefinition } as const
export const BaseThemeDefinition = {
  check: (value: unknown): value is BaseThemeDefinition => {
    try {
      if (!isPlainRecord(value)) return false
      assertCategorical(value.categorical, "base.categorical")
      assertTokens(value, "base", true)
      if (value["@dialog"] !== undefined) assertDialogTokens(value["@dialog"], "base.@dialog")
      return true
    } catch {
      return false
    }
  },
} as const
export const ModeDefinition = {
  check: (value: unknown): value is ModeDefinition => {
    try {
      assertModeDefinition(value, "mode")
      return true
    } catch {
      return false
    }
  },
} as const
export const ThemeDocument = { decode: validateThemeDocument } as const
