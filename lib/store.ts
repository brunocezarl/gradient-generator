import { playback } from "@/lib/playback"
import { create } from "zustand"
import { persist } from "zustand/middleware"
import { isValidShareableGradient, type ShareableGradient } from "@/lib/share-utils"
import { AnimationPreset, animationPresets } from "@/lib/animation-presets"
import {
  GradientLayer,
  blendModes,
  createDefaultLayer,
  generateLayerId,
  generateSeed,
  hasDefaultLook,
} from "@/lib/layer-utils"
import { colorBlendSpaces, type ColorBlendSpace } from "@/lib/color"
import { defaultArtboardId, getArtboard } from "@/lib/artboards"
import { oklchToSrgb, randomPalette } from "@/lib/oklch"
import { validSnapshot, parseLibrary, serializeLibrary } from "@/lib/library"
import {
  cloneStops,
  insertStop,
  legacyColorsToStops,
  normalizeStops,
  removeStopAt,
  sortStops,
  stopsFromColors,
  updateStopColor,
  updateStopPosition,
  type ColorStop,
} from "@/lib/color-stops"

// Define color type
type GradientColor = [number, number, number]

// Post-processing effect applied to the finished image. "none" is not a
// degraded mode: it renders straight to the screen, exactly as the tool did
// before any chain existed.
export const effects = {
  none: "None",
  bloom: "Bloom",
  ascii: "ASCII",
} as const

export type GradientEffect = keyof typeof effects

// Color scheme: stops with positions (these used to be three colors pinned at 0,
// 0.5 and 1)
export type ColorScheme = {
  stops: ColorStop[]
  name?: string
}

// Snapshot of the gradient's "look": colors + animation parameters + layers.
// Used by undo/redo, saved presets and the randomizer history.
export type StateSnapshot = {
  speed: number
  complexity: number
  noiseScale: number
  colorScheme: string
  isCustomMode: boolean
  customStops: ColorStop[]
  flowIntensity: number
  grainAmount: number
  grainScale: number
  thresholdMin: number
  thresholdMax: number
  vibrance: number
  exposure: number
  brightness: number
  contrast: number
  effect: GradientEffect
  bloomThreshold: number
  bloomIntensity: number
  bloomRadius: number
  asciiColumns: number
  asciiBackground: number
  asciiRampContrast: number
  blendSpace: ColorBlendSpace
  seed: [number, number]
  loopDuration: number
  // Layers are part of the snapshot so creating, removing, reordering and
  // editing a layer are undoable. Optional because presets saved before this
  // version do not carry them.
  multiLayerMode?: boolean
  layers?: GradientLayer[]
  // Which layer was being edited: its colors stand for the snapshot in a swatch,
  // and restoring goes back to it when the current selection is gone.
  activeLayerId?: string
}

// A full user-saved preset: colors + every animation parameter
export type GradientPreset = {
  id: string
  name: string
  createdAt: number
  snapshot: StateSnapshot
}

const RANDOM_HISTORY_LIMIT = 10

// Monotonic counter for ids: `Date.now()` alone collides when two creations land
// in the same millisecond (importing the same library twice in a row, say)
let idCounter = 0
function nextId(prefix: string): string {
  idCounter += 1
  return `${prefix}_${Date.now()}_${idCounter}`
}

// History coalescing: continuous edits (dragging a slider) produce a single
// snapshot instead of one per change event
const HISTORY_COALESCE_MS = 1000
let lastHistoryKey: string | null = null
let lastHistoryTime = 0



function cloneLayers(layers: GradientLayer[]): GradientLayer[] {
  return layers.map((layer) => ({
    ...layer,
    seed: [...layer.seed] as [number, number],
    customStops: layer.customStops ? cloneStops(layer.customStops) : undefined,
  }))
}

// The part of a gradient that a layer owns: which colors, which shape
export type GradientLook = Pick<
  GradientStore,
  | "colorScheme"
  | "isCustomMode"
  | "customStops"
  | "noiseScale"
  | "flowIntensity"
  | "thresholdMin"
  | "thresholdMax"
  | "seed"
>

type LayerSelection = {
  multiLayerMode?: boolean
  layers?: GradientLayer[]
  activeLayerId?: string
}

/** The layer the controls act on, or undefined when there is a single scene */
export function getActiveLayer(state: LayerSelection): GradientLayer | undefined {
  if (!state.multiLayerMode) return undefined
  return state.layers?.find((layer) => layer.id === state.activeLayerId) ?? state.layers?.[0]
}

/**
 * The look on the controls: the selected layer's in multi-layer mode, the
 * scene's otherwise. Also reads a snapshot, given the color schemes.
 *
 * Hands out the stored references, never copies: it is used as a selector, and a
 * new array per read would re-render forever.
 */
export function activeLook(
  state: GradientLook & LayerSelection & Pick<GradientStore, "colorSchemes">
): GradientLook {
  const layer = getActiveLayer(state)
  const source = layer ?? state
  return {
    colorScheme: source.colorScheme,
    // A layer without stops of its own draws its scheme, whatever the flag says
    isCustomMode: source.isCustomMode && source.customStops !== undefined,
    customStops: source.customStops ?? resolveLayerStops(source, state.colorSchemes),
    noiseScale: source.noiseScale,
    flowIntensity: source.flowIntensity,
    thresholdMin: source.thresholdMin,
    thresholdMax: source.thresholdMax,
    seed: source.seed,
  }
}

// Writes a look change where the controls are pointing. The scene is left alone
// in multi-layer mode: it is the gradient to go back to when layers are off.
function withLook(state: GradientStore, look: Partial<GradientLook>): Partial<GradientStore> {
  const target = getActiveLayer(state)
  if (!target) return look
  return {
    layers: state.layers.map((layer) => (layer.id === target.id ? { ...layer, ...look } : layer)),
  }
}

// The look copied from the single-layer scene…
function sceneLook(state: GradientLook): GradientLook {
  return {
    colorScheme: state.colorScheme,
    isCustomMode: state.isCustomMode,
    customStops: cloneStops(state.customStops),
    noiseScale: state.noiseScale,
    flowIntensity: state.flowIntensity,
    thresholdMin: state.thresholdMin,
    thresholdMax: state.thresholdMax,
    seed: [...state.seed] as [number, number],
  }
}

// …and back
function layerLook(layer: GradientLayer): Partial<GradientStore> {
  return {
    colorScheme: layer.colorScheme,
    isCustomMode: layer.isCustomMode && layer.customStops !== undefined,
    ...(layer.customStops ? { customStops: cloneStops(layer.customStops) } : {}),
    noiseScale: layer.noiseScale,
    flowIntensity: layer.flowIntensity,
    thresholdMin: layer.thresholdMin,
    thresholdMax: layer.thresholdMax,
    seed: [...layer.seed] as [number, number],
  }
}

function captureSnapshot(state: GradientStore): StateSnapshot {
  return {
    speed: state.speed,
    complexity: state.complexity,
    noiseScale: state.noiseScale,
    colorScheme: state.colorScheme,
    isCustomMode: state.isCustomMode,
    customStops: cloneStops(state.customStops),
    flowIntensity: state.flowIntensity,
    grainAmount: state.grainAmount,
    grainScale: state.grainScale,
    thresholdMin: state.thresholdMin,
    thresholdMax: state.thresholdMax,
    vibrance: state.vibrance,
    exposure: state.exposure,
    brightness: state.brightness,
    contrast: state.contrast,
    effect: state.effect,
    bloomThreshold: state.bloomThreshold,
    bloomIntensity: state.bloomIntensity,
    bloomRadius: state.bloomRadius,
    asciiColumns: state.asciiColumns,
    asciiBackground: state.asciiBackground,
    asciiRampContrast: state.asciiRampContrast,
    blendSpace: state.blendSpace,
    seed: [...state.seed] as [number, number],
    loopDuration: state.loopDuration,
    multiLayerMode: state.multiLayerMode,
    layers: cloneLayers(state.layers),
    activeLayerId: state.activeLayerId,
  }
}

// Turns a snapshot into a state patch. Old snapshots (presets saved before
// layers joined the snapshot) carry no `layers`; in that case the current layers
// are preserved rather than wiped.
function snapshotToState(
  snapshot: StateSnapshot,
  currentActiveLayerId?: string
): Partial<GradientStore> {
  const patch: Partial<GradientStore> = {
    speed: snapshot.speed,
    complexity: snapshot.complexity,
    noiseScale: snapshot.noiseScale,
    colorScheme: snapshot.colorScheme,
    isCustomMode: snapshot.isCustomMode,
    customStops: cloneStops(snapshot.customStops),
    flowIntensity: snapshot.flowIntensity,
    grainAmount: snapshot.grainAmount,
    grainScale: snapshot.grainScale,
    thresholdMin: snapshot.thresholdMin,
    thresholdMax: snapshot.thresholdMax,
    vibrance: snapshot.vibrance,
    // Presets written before the tone controls fall back to neutral rather than
    // to NaN — a snapshot is data from an older version, not a promise
    exposure: snapshot.exposure ?? defaultState.exposure,
    brightness: snapshot.brightness ?? defaultState.brightness,
    contrast: snapshot.contrast ?? defaultState.contrast,
    effect: snapshot.effect ?? defaultState.effect,
    bloomThreshold: snapshot.bloomThreshold ?? defaultState.bloomThreshold,
    bloomIntensity: snapshot.bloomIntensity ?? defaultState.bloomIntensity,
    bloomRadius: snapshot.bloomRadius ?? defaultState.bloomRadius,
    asciiColumns: snapshot.asciiColumns ?? defaultState.asciiColumns,
    asciiBackground: snapshot.asciiBackground ?? defaultState.asciiBackground,
    asciiRampContrast: snapshot.asciiRampContrast ?? defaultState.asciiRampContrast,
    blendSpace: snapshot.blendSpace,
    seed: [...snapshot.seed] as [number, number],
    loopDuration: snapshot.loopDuration,
  }

  if (snapshot.multiLayerMode !== undefined) patch.multiLayerMode = snapshot.multiLayerMode
  if (snapshot.layers && snapshot.layers.length > 0) {
    const layers = cloneLayers(snapshot.layers)
    patch.layers = layers
    patch.multiLayerMode = snapshot.multiLayerMode ?? false
    // Keeps the selected layer when it survives the restored snapshot; otherwise
    // goes back to the one selected then. The controls edit the selected layer, so
    // undoing "Add layer" must not leave them pointing at a third one.
    const has = (id?: string) => layers.some((layer) => layer.id === id)
    patch.activeLayerId = [currentActiveLayerId, snapshot.activeLayerId].find(has) ?? layers[0].id
  }

  return patch
}

// Define the store type
export type GradientStore = {
  // Animation parameters
  isPlaying: boolean
  speed: number
  complexity: number
  noiseScale: number
  colorScheme: string
  menuOpen: boolean
  isCustomMode: boolean
  customStops: ColorStop[]

  // Advanced parameters
  advancedMode: boolean
  flowIntensity: number
  grainAmount: number
  grainScale: number
  thresholdMin: number
  thresholdMax: number
  vibrance: number
  // Tone. Exposure is light (linear multiply, in stops); brightness and contrast
  // move Oklab lightness, so they never drag hue with them.
  exposure: number
  brightness: number
  contrast: number
  // Post-processing. Bloom sums the halo in linear light, which is why the
  // gradient hands the chain unencoded values (see lib/post-chain.ts).
  effect: GradientEffect
  bloomThreshold: number
  bloomIntensity: number
  bloomRadius: number
  // Characters across the image, not a cell size in pixels: the same setting has
  // to compose the same picture at preview size and at export size
  asciiColumns: number
  asciiBackground: number
  asciiRampContrast: number
  blendSpace: ColorBlendSpace
  // Loop duration in animation seconds. 0 = free animation (drifts without
  // repeating); > 0 brings the drawing back exactly to the start over that
  // period, which is what allows seamless video export.
  loopDuration: number
  // Offset into the noise field: decides *which* organic shape gets drawn. Kept
  // in snapshots and links, so a good result is reproducible.
  seed: [number, number]

  // Artboard (composition ratio and export target)
  artboardId: string
  showSafeAreas: boolean

  // Multi-layer support
  multiLayerMode: boolean
  layers: GradientLayer[]
  activeLayerId: string

  // Color schemes
  colorSchemes: {
    [key: string]: ColorScheme
  }

  // Undo/Redo
  past: StateSnapshot[]
  future: StateSnapshot[]

  // Full presets and randomizer history
  savedPresets: GradientPreset[]
  randomHistory: StateSnapshot[]

  // Actions
  setIsPlaying: (value: boolean) => void
  setSpeed: (value: number) => void
  setComplexity: (value: number) => void
  setNoiseScale: (value: number) => void
  setColorScheme: (value: string) => void
  toggleMenu: () => void
  setCustomMode: (value: boolean) => void
  setStopColor: (index: number, color: GradientColor) => void
  setStopPosition: (index: number, position: number) => void
  setStops: (stops: ColorStop[]) => void
  addStop: () => void
  removeStop: (index: number) => void
  saveCustomScheme: (name: string) => void
  resetToDefaults: () => void
  importSettings: (settings: ShareableGradient) => void
  applyAnimationPreset: (presetId: string) => void
  randomize: () => void

  // Advanced controls
  setAdvancedMode: (value: boolean) => void
  setFlowIntensity: (value: number) => void
  setGrainAmount: (value: number) => void
  setGrainScale: (value: number) => void
  setThresholdMin: (value: number) => void
  setThresholdMax: (value: number) => void
  setVibrance: (value: number) => void
  setExposure: (value: number) => void
  setBrightness: (value: number) => void
  setContrast: (value: number) => void
  setEffect: (value: GradientEffect) => void
  setBloomThreshold: (value: number) => void
  setBloomIntensity: (value: number) => void
  setBloomRadius: (value: number) => void
  setAsciiColumns: (value: number) => void
  setAsciiBackground: (value: number) => void
  setAsciiRampContrast: (value: number) => void
  setBlendSpace: (value: ColorBlendSpace) => void
  setLoopDuration: (value: number) => void
  shuffleSeed: () => void
  setArtboard: (id: string) => void
  setShowSafeAreas: (value: boolean) => void

  // Multi-layer actions
  setMultiLayerMode: (value: boolean) => void
  setActiveLayer: (id: string) => void
  addLayer: () => void
  removeLayer: (id: string) => void
  updateLayer: (id: string, updates: Partial<GradientLayer>) => void
  moveLayer: (id: string, direction: "up" | "down") => void
  reorderLayers: (ids: string[]) => void

  // Undo/Redo actions
  pushHistory: () => void
  undo: () => void
  redo: () => void
  // Puts back a state read earlier, `past` and `future` included, as if the
  // edits made since then had never happened
  rollBack: (before: Partial<GradientStore>) => void

  // Presets and randomizer history
  saveCurrentPreset: (name: string) => void
  exportLibrary: () => string
  importLibrary: (json: string) => { presets: number; schemes: number }
  applyPreset: (id: string) => void
  deletePreset: (id: string) => void
  applySnapshot: (snapshot: StateSnapshot) => void
}

// Define the type for actions to omit them from defaultState
type StoreActions = Pick<
  GradientStore,
  | "setIsPlaying"
  | "setSpeed"
  | "setComplexity"
  | "setNoiseScale"
  | "setColorScheme"
  | "toggleMenu"
  | "setCustomMode"
  | "setStopColor"
  | "setStopPosition"
  | "setStops"
  | "addStop"
  | "removeStop"
  | "saveCustomScheme"
  | "resetToDefaults"
  | "importSettings"
  | "applyAnimationPreset"
  | "randomize"
  | "setAdvancedMode"
  | "setFlowIntensity"
  | "setGrainAmount"
  | "setGrainScale"
  | "setThresholdMin"
  | "setThresholdMax"
  | "setVibrance"
  | "setExposure"
  | "setBrightness"
  | "setContrast"
  | "setEffect"
  | "setBloomThreshold"
  | "setBloomIntensity"
  | "setBloomRadius"
  | "setAsciiColumns"
  | "setAsciiBackground"
  | "setAsciiRampContrast"
  | "setBlendSpace"
  | "setLoopDuration"
  | "shuffleSeed"
  | "setArtboard"
  | "setShowSafeAreas"
  | "setMultiLayerMode"
  | "setActiveLayer"
  | "addLayer"
  | "removeLayer"
  | "updateLayer"
  | "moveLayer"
  | "reorderLayers"
  | "pushHistory"
  | "undo"
  | "redo"
  | "rollBack"
  | "saveCurrentPreset"
  | "exportLibrary"
  | "importLibrary"
  | "applyPreset"
  | "deletePreset"
  | "applySnapshot"
>

// Default state
const defaultState: Omit<GradientStore, keyof StoreActions> = {
  isPlaying: true,
  speed: 1.0,
  // First visit: Shape → Complexity starts at 2, Noise Scale at 0.6.
  // Returning users keep the values already saved in localStorage.
  complexity: 2,
  noiseScale: 0.6,
  colorScheme: "redBlue",
  menuOpen: true,
  isCustomMode: false,
  customStops: stopsFromColors([
    [0.9, 0.1, 0.1],
    [0.0, 0.0, 0.9],
    [0.5, 0.0, 0.5],
  ]),

  advancedMode: false,
  flowIntensity: 0.3,
  grainAmount: 0.05,
  // First visit: Grain → Scale starts at 780. Returning users keep the
  // value already saved in localStorage.
  grainScale: 780,
  thresholdMin: 0.3,
  thresholdMax: 0.7,
  // Neutral vibrance by default: the HEX picked in the picker is exactly the
  // exported pixel. Anyone who wants more saturation raises it deliberately.
  vibrance: 0,
  // Neutral tone, for the same reason as vibrance: untouched, the pipeline hands
  // back exactly the color that went in
  exposure: 0,
  brightness: 0,
  contrast: 1,
  // No chain by default: the gradient draws straight to the screen, which is
  // both the cheapest path and the one whose pixels are the picked colors
  effect: "none",
  // In linear light, between the 0.22 of a mid tone and the 0.79 of a saturated
  // primary: the pure ends of a gradient glow and the muddle between them does
  // not, which is where bloom reads as light rather than as a brightness slider
  bloomThreshold: 0.6,
  bloomIntensity: 0.8,
  bloomRadius: 1,
  asciiColumns: 80,
  // A little of the source behind the glyphs: on pure black the composition is
  // only legible through the characters, which loses the gradient the tool exists
  // to make
  asciiBackground: 0.12,
  // Above 1 by default: the ramp would otherwise sit unused at both ends
  asciiRampContrast: 2.5,
  blendSpace: "oklab",
  loopDuration: 0,
  seed: [0, 0],

  artboardId: defaultArtboardId,
  showSafeAreas: false,

  multiLayerMode: false,
  layers: [createDefaultLayer(generateLayerId())],
  activeLayerId: "",

  past: [],
  future: [],

  savedPresets: [],
  randomHistory: [],

  // Default schemes. The even positions reproduce the three-color shader's
  // distribution, so the historical look is preserved.
  colorSchemes: {
    redBlue: {
      stops: stopsFromColors([
        [0.9, 0.1, 0.1],
        [0.0, 0.0, 0.9],
        [0.5, 0.0, 0.5],
      ]),
      name: "Red & Blue",
    },
    greenPurple: {
      stops: stopsFromColors([
        [0.1, 0.9, 0.1],
        [0.7, 0.0, 0.7],
        [0.0, 0.4, 0.8],
      ]),
      name: "Green & Purple",
    },
    multiColor: {
      stops: stopsFromColors([
        [1.0, 0.2, 0.8],
        [0.1, 0.9, 1.0],
        [0.5, 1.0, 0.2],
      ]),
      name: "Multicolor",
    },
    neon: {
      stops: stopsFromColors([
        [1.0, 0.6, 0.0],
        [0.0, 1.0, 1.0],
        [0.8, 0.0, 1.0],
      ]),
      name: "Neon",
    },
    yellowPink: {
      stops: stopsFromColors([
        [1.0, 0.9, 0.1],
        [1.0, 0.1, 0.5],
        [1.0, 0.5, 0.1],
      ]),
      name: "Yellow & Pink",
    },
  },
}

// Resolves the active color stops with a safe fallback — the scheme name can
// come from a shared URL or from a persisted store pointing at a scheme that no
// longer exists
export function resolveActiveStops(
  state: Pick<GradientStore, "isCustomMode" | "customStops" | "colorScheme" | "colorSchemes">
): ColorStop[] {
  return resolveLayerStops(state, state.colorSchemes)
}

/** Same for a layer, whose stops may be missing even in custom mode */
export function resolveLayerStops(
  layer: Pick<GradientLayer, "isCustomMode" | "customStops" | "colorScheme">,
  colorSchemes: GradientStore["colorSchemes"]
): ColorStop[] {
  if (layer.isCustomMode && layer.customStops) return layer.customStops
  const scheme =
    (Object.prototype.hasOwnProperty.call(colorSchemes, layer.colorScheme) ? colorSchemes[layer.colorScheme] : undefined) ??
    colorSchemes.redBlue ??
    defaultState.colorSchemes.redBlue
  return scheme.stops
}

// ─── Persistence migration ───────────────────────────────────────────────────
// Without a version + migration, a localStorage entry written by an earlier
// version reaches the app with fields missing, and the code needs `?? fallback`
// sprinkled over every read to survive. Migration normalizes once, on hydration.

export const PERSIST_VERSION = 1

function migrateSeed(seed: unknown): [number, number] {
  return Array.isArray(seed) &&
    typeof seed[0] === "number" &&
    Number.isFinite(seed[0]) &&
    typeof seed[1] === "number" &&
    Number.isFinite(seed[1])
    ? [seed[0], seed[1]]
    : [0, 0]
}

// Schemes stored in the three-color format (color1/color2/color3) become stops at
// 0, 0.5 and 1 — the same distribution the old shader used
function migrateScheme(scheme: unknown): ColorScheme | undefined {
  if (!scheme || typeof scheme !== "object") return undefined
  const source = scheme as Record<string, unknown>

  const legacy = legacyColorsToStops(source as never)
  const stops = normalizeStops(source.stops, legacy ?? [])
  if (stops.length < 2) return undefined

  return typeof source.name === "string" ? { stops, name: source.name } : { stops }
}

function migrateLayer(layer: unknown): GradientLayer {
  const source = layer && typeof layer === "object" && !Array.isArray(layer)
    ? layer as Record<string, unknown> : {}
  const defaults = createDefaultLayer(typeof source.id === "string" ? source.id : generateLayerId())
  const number = (key: keyof GradientLayer, min: number, max: number) => {
    const value = source[key]
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value)) : defaults[key] as number
  }
  const thresholdMin = number("thresholdMin", 0.1, 0.8)
  const legacy = legacyColorsToStops(source.customColors as never)
  return {
    ...defaults,
    opacity: number("opacity", 0, 1),
    noiseScale: number("noiseScale", 0.5, 5),
    flowIntensity: number("flowIntensity", 0.1, 1),
    thresholdMin,
    thresholdMax: Math.max(number("thresholdMax", 0.2, 0.9), thresholdMin + 0.1),
    visible: typeof source.visible === "boolean" ? source.visible : defaults.visible,
    isCustomMode: typeof source.isCustomMode === "boolean" ? source.isCustomMode : defaults.isCustomMode,
    colorScheme: typeof source.colorScheme === "string" ? source.colorScheme : defaults.colorScheme,
    blendMode: typeof source.blendMode === "string" && Object.prototype.hasOwnProperty.call(blendModes, source.blendMode)
      ? source.blendMode : defaults.blendMode,
    seed: migrateSeed(source.seed),
    ...(source.customStops !== undefined || legacy || source.isCustomMode === true
      ? { customStops: normalizeStops(source.customStops ?? legacy, defaultState.customStops) } : {}),
  }
}

function migrateSnapshot(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== "object") return snapshot
  const source = normalizePersistedState({ ...(snapshot as Record<string, unknown>), savedPresets: undefined, randomHistory: undefined }) as Record<string, unknown>
  const legacy = legacyColorsToStops(source.customColors as never)
  const customStops = normalizeStops(
    source.customStops ?? legacy,
    legacy ?? defaultState.customStops
  )
  return {
    ...source,
    vibrance: typeof source.vibrance === "number" ? source.vibrance : defaultState.vibrance,
    exposure: typeof source.exposure === "number" ? source.exposure : defaultState.exposure,
    brightness:
      typeof source.brightness === "number" ? source.brightness : defaultState.brightness,
    contrast: typeof source.contrast === "number" ? source.contrast : defaultState.contrast,
    effect:
      typeof source.effect === "string" && Object.prototype.hasOwnProperty.call(effects, source.effect)
        ? source.effect
        : defaultState.effect,
    bloomThreshold:
      typeof source.bloomThreshold === "number"
        ? source.bloomThreshold
        : defaultState.bloomThreshold,
    bloomIntensity:
      typeof source.bloomIntensity === "number"
        ? source.bloomIntensity
        : defaultState.bloomIntensity,
    bloomRadius:
      typeof source.bloomRadius === "number" ? source.bloomRadius : defaultState.bloomRadius,
    asciiColumns:
      typeof source.asciiColumns === "number" ? source.asciiColumns : defaultState.asciiColumns,
    asciiBackground:
      typeof source.asciiBackground === "number"
        ? source.asciiBackground
        : defaultState.asciiBackground,
    asciiRampContrast:
      typeof source.asciiRampContrast === "number"
        ? source.asciiRampContrast
        : defaultState.asciiRampContrast,
    blendSpace:
      typeof source.blendSpace === "string" && Object.prototype.hasOwnProperty.call(colorBlendSpaces, source.blendSpace)
        ? source.blendSpace
        : defaultState.blendSpace,
    seed: migrateSeed(source.seed),
    loopDuration:
      typeof source.loopDuration === "number" && Number.isFinite(source.loopDuration)
        ? source.loopDuration
        : defaultState.loopDuration,
    customStops,
    customColors: undefined,
    ...(Array.isArray(source.layers) ? { layers: source.layers.map(migrateLayer) } : {}),
  }
}

// Normalizes a persisted state into the current format: fills what is missing
// (stops, seed, color pipeline parameters) and drops what is invalid. It is
// idempotent on purpose — it runs on every hydration, not only on a version
// change (see the persist `merge` option below).
export function normalizePersistedState(persisted: unknown): unknown {
  if (!persisted || typeof persisted !== "object") return persisted
  const state = { ...(persisted as Record<string, unknown>) }
  // Hydration may be partial; only repair numeric fields that were actually stored.
  const ranges: Record<string, [number, number]> = {
    speed: [0.1, 3], complexity: [1, 10], noiseScale: [0.5, 5],
    flowIntensity: [0.1, 1], grainAmount: [0, 0.2], grainScale: [50, 1500],
    thresholdMin: [0.1, 0.8], thresholdMax: [0.2, 0.9], vibrance: [-1, 1],
    exposure: [-2, 2], brightness: [-0.3, 0.3], contrast: [0.5, 2],
    bloomThreshold: [0, 3], bloomIntensity: [0, 3], bloomRadius: [0.5, 3],
    asciiColumns: [10, 300], asciiBackground: [0, 1], asciiRampContrast: [0.5, 6], loopDuration: [0, 120],
  }
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (key in state) {
      const value = state[key]
      state[key] = typeof value === "number" && Number.isFinite(value)
        ? Math.min(max, Math.max(min, value)) : defaultState[key as keyof typeof defaultState]
    }
  }
  if (typeof state.thresholdMin === "number" && typeof state.thresholdMax === "number")
    state.thresholdMax = Math.max(state.thresholdMax, state.thresholdMin + 0.1)


  if (typeof state.vibrance !== "number") state.vibrance = defaultState.vibrance
  if (typeof state.exposure !== "number") state.exposure = defaultState.exposure
  if (typeof state.brightness !== "number") state.brightness = defaultState.brightness
  if (typeof state.contrast !== "number") state.contrast = defaultState.contrast
  if (typeof state.effect !== "string" || !(Object.prototype.hasOwnProperty.call(effects, state.effect))) {
    state.effect = defaultState.effect
  }
  if (typeof state.bloomThreshold !== "number") {
    state.bloomThreshold = defaultState.bloomThreshold
  }
  if (typeof state.bloomIntensity !== "number") {
    state.bloomIntensity = defaultState.bloomIntensity
  }
  if (typeof state.bloomRadius !== "number") state.bloomRadius = defaultState.bloomRadius
  if (typeof state.asciiColumns !== "number") state.asciiColumns = defaultState.asciiColumns
  if (typeof state.asciiBackground !== "number") {
    state.asciiBackground = defaultState.asciiBackground
  }
  if (typeof state.asciiRampContrast !== "number") {
    state.asciiRampContrast = defaultState.asciiRampContrast
  }
  if (typeof state.blendSpace !== "string" || !(Object.prototype.hasOwnProperty.call(colorBlendSpaces, state.blendSpace))) {
    state.blendSpace = defaultState.blendSpace
  }
  if (typeof state.loopDuration !== "number" || !Number.isFinite(state.loopDuration)) {
    state.loopDuration = defaultState.loopDuration
  }
  state.seed = migrateSeed(state.seed)
  if (typeof state.artboardId !== "string" || getArtboard(state.artboardId).id !== state.artboardId) {
    state.artboardId = defaultArtboardId
  }
  if (typeof state.showSafeAreas !== "boolean") state.showSafeAreas = false

  const legacyStops = legacyColorsToStops(state.customColors as never)
  state.customStops = normalizeStops(
    state.customStops ?? legacyStops,
    legacyStops ?? defaultState.customStops
  )
  delete state.customColors

  if (state.colorSchemes && typeof state.colorSchemes === "object") {
    state.colorSchemes = Object.fromEntries(
      Object.entries(state.colorSchemes as Record<string, unknown>).flatMap(
        ([key, scheme]) => {
          if (["__proto__", "constructor", "prototype"].includes(key)) return []
          const migrated = migrateScheme(scheme)
          return migrated ? [[key, migrated]] : []
        }
      )
    )
  }

  if ("layers" in state) {
    const layers = Array.isArray(state.layers) && state.layers.length > 0
      ? state.layers.map(migrateLayer) : defaultState.layers.map(migrateLayer)
    state.layers = layers
    if (!layers.some(layer => layer.id === state.activeLayerId)) state.activeLayerId = layers[0].id
  }
  if ("multiLayerMode" in state && typeof state.multiLayerMode !== "boolean") state.multiLayerMode = false

  if (Array.isArray(state.savedPresets)) {
    state.savedPresets = state.savedPresets.filter((preset) => preset && typeof preset === "object" && validSnapshot((preset as Record<string, unknown>).snapshot)).map((preset) =>
      preset && typeof preset === "object"
        ? { ...preset, snapshot: migrateSnapshot((preset as Record<string, unknown>).snapshot) }
        : preset
    )
  }

  if (Array.isArray(state.randomHistory)) {
    state.randomHistory = state.randomHistory.filter(validSnapshot).map(migrateSnapshot)
  }

  return state
}

export function migratePersistedState(persisted: unknown, version: number): unknown {
  // v0 → v1: color pipeline (vibrance + blend space), reproducible seed, color
  // stops and a per-layer seed
  const from = typeof version === "number" && Number.isFinite(version) ? version : 0
  return from < PERSIST_VERSION ? normalizePersistedState(persisted) : persisted
}

// Create the store with persistence
export const useGradientStore = create<GradientStore>()(
  persist(
    (set, get) => {
      // Takes a snapshot before the first edit of a continuous sequence (e.g.
      // dragging a slider). Edits of the same control inside the coalescing
      // window do not create new snapshots.
      const recordEdit = (key: string) => {
        const now = Date.now()
        if (key !== lastHistoryKey || now - lastHistoryTime > HISTORY_COALESCE_MS) {
          get().pushHistory()
        }
        lastHistoryKey = key
        lastHistoryTime = now
      }

      const editLook = (look: Partial<GradientLook>) => set((state) => withLook(state, look))

      // Continuous edit of a look value. The layer is part of the key: the same
      // slider moved on two layers in a row is two steps to undo, not one.
      const dragLook = (control: string, look: Partial<GradientLook>) => {
        const layer = getActiveLayer(get())
        recordEdit(layer ? `layer:${layer.id}:${control}` : control)
        editLook(look)
      }

      return {
      ...defaultState,
      activeLayerId: defaultState.layers[0].id,

      // ─── Undo/Redo ────────────────────────────────────────────────────────

      pushHistory: () => {
        const state = get()
        const snapshot = captureSnapshot(state)
        const newPast = [...state.past, snapshot].slice(-50)
        lastHistoryKey = null
        set({ past: newPast, future: [] })
      },

      undo: () => {
        const state = get()
        if (state.past.length === 0) return
        const current = captureSnapshot(state)
        const newPast = state.past.slice(0, -1)
        const prev = state.past[state.past.length - 1]
        lastHistoryKey = null
        set({
          ...snapshotToState(prev, state.activeLayerId),
          past: newPast,
          future: [current, ...state.future],
        })
      },

      redo: () => {
        const state = get()
        if (state.future.length === 0) return
        const current = captureSnapshot(state)
        const [next, ...remainingFuture] = state.future
        lastHistoryKey = null
        set({
          ...snapshotToState(next, state.activeLayerId),
          past: [...state.past, current],
          future: remainingFuture,
        })
      },

      rollBack: (before) => {
        // The snapshot of the last edit is gone with the history, so the next
        // edit of that same control has to take its own
        lastHistoryKey = null
        set(before)
      },

      // ─── Full presets and randomizer history ─────────────────────────────

      applySnapshot: (snapshot) => {
        if (!validSnapshot(snapshot)) return
        get().pushHistory()
        set(snapshotToState(migrateSnapshot(snapshot) as StateSnapshot, get().activeLayerId))
      },

      saveCurrentPreset: (name) =>
        set((state) => {
          const preset: GradientPreset = {
            id: nextId("preset"),
            name,
            createdAt: Date.now(),
            snapshot: captureSnapshot(state),
          }
          return { savedPresets: [preset, ...state.savedPresets] }
        }),

      applyPreset: (id) => {
        const preset = get().savedPresets.find((p) => p.id === id)
        if (preset) get().applySnapshot(preset.snapshot)
      },

      deletePreset: (id) =>
        set((state) => ({
          savedPresets: state.savedPresets.filter((p) => p.id !== id),
        })),

      exportLibrary: () => serializeLibrary(get().savedPresets, get().colorSchemes),

      // Presets and schemes from the file go through the same normalization as an
      // old localStorage entry: a file exported by an earlier version gets
      // migrated instead of rejected
      importLibrary: (json) => {
        const { presets, colorSchemes } = parseLibrary(json)

        if (presets.some(preset => !validSnapshot((preset as GradientPreset).snapshot))) {
          throw new Error("Invalid library: incomplete preset snapshot")
        }
        const importedPresets = presets.map((preset) => {
          const source = preset as GradientPreset
          return {
            ...source,
            // Fresh ids: importing twice neither overwrites nor collides
            id: nextId("preset"),
            snapshot: migrateSnapshot(source.snapshot) as StateSnapshot,
          }
        })

        const importedSchemes = Object.fromEntries(
          Object.entries(colorSchemes).flatMap(([key, scheme]) => {
            if (["__proto__", "constructor", "prototype"].includes(key)) return []
            const migrated = migrateScheme(scheme)
            return migrated ? [[key, migrated]] : []
          })
        )

        set((state) => ({
          savedPresets: [...importedPresets, ...state.savedPresets],
          colorSchemes: { ...state.colorSchemes, ...importedSchemes },
        }))

        return {
          presets: importedPresets.length,
          schemes: Object.keys(importedSchemes).length,
        }
      },

      // ─── Animation parameters ─────────────────────────────────────────────

      setIsPlaying: (value) => set({ isPlaying: value }),
      setSpeed: (value) => {
        recordEdit("speed")
        set({ speed: value })
      },
      setComplexity: (value) => {
        recordEdit("complexity")
        set({ complexity: value })
      },
      setNoiseScale: (value) => {
        dragLook("noiseScale", { noiseScale: value })
      },

      setColorScheme: (value) => {
        get().pushHistory()
        editLook({ colorScheme: value })
      },

      toggleMenu: () => set((state) => ({ menuOpen: !state.menuOpen })),

      setCustomMode: (value) => {
        get().pushHistory()
        // A layer may never have had stops of its own: custom mode starts from the
        // colors it is showing
        editLook(
          value
            ? { isCustomMode: true, customStops: cloneStops(activeLook(get()).customStops) }
            : { isCustomMode: false }
        )
      },

      // ─── Advanced controls ─────────────────────────────────────────────────

      setAdvancedMode: (value) => set({ advancedMode: value }),
      setFlowIntensity: (value) => {
        dragLook("flowIntensity", { flowIntensity: value })
      },
      setGrainAmount: (value) => {
        recordEdit("grainAmount")
        set({ grainAmount: value })
      },
      setGrainScale: (value) => {
        recordEdit("grainScale")
        set({ grainScale: value })
      },
      setThresholdMin: (value) => {
        dragLook("thresholdMin", { thresholdMin: value })
      },
      setThresholdMax: (value) => {
        dragLook("thresholdMax", {
          thresholdMax: Math.max(value, activeLook(get()).thresholdMin + 0.1),
        })
      },
      setVibrance: (value) => {
        recordEdit("vibrance")
        set({ vibrance: value })
      },
      setExposure: (value) => {
        recordEdit("exposure")
        set({ exposure: value })
      },
      setBrightness: (value) => {
        recordEdit("brightness")
        set({ brightness: value })
      },
      setContrast: (value) => {
        recordEdit("contrast")
        set({ contrast: value })
      },
      setEffect: (value) => {
        get().pushHistory()
        set({ effect: value })
      },
      setBloomThreshold: (value) => {
        recordEdit("bloomThreshold")
        set({ bloomThreshold: value })
      },
      setBloomIntensity: (value) => {
        recordEdit("bloomIntensity")
        set({ bloomIntensity: value })
      },
      setBloomRadius: (value) => {
        recordEdit("bloomRadius")
        set({ bloomRadius: value })
      },
      setAsciiColumns: (value) => {
        recordEdit("asciiColumns")
        set({ asciiColumns: Math.max(1, Math.round(value)) })
      },
      setAsciiBackground: (value) => {
        recordEdit("asciiBackground")
        set({ asciiBackground: value })
      },
      setAsciiRampContrast: (value) => {
        recordEdit("asciiRampContrast")
        set({ asciiRampContrast: value })
      },
      setBlendSpace: (value) => {
        get().pushHistory()
        set({ blendSpace: value })
      },
      setLoopDuration: (value) => {
        get().pushHistory()
        set({ loopDuration: Math.max(0, value) })
      },
      shuffleSeed: () => {
        get().pushHistory()
        editLook({ seed: generateSeed() })
      },

      // The artboard is framing, not part of the gradient's look: it stays out of
      // history and presets, like an editor's zoom level
      setArtboard: (id) => set({ artboardId: getArtboard(id).id }),
      setShowSafeAreas: (value) => set({ showSafeAreas: value }),

      // ─── Color stops ───────────────────────────────────────────────────────

      setStopColor: (index, color) => {
        dragLook(`stopColor:${index}`, {
          customStops: updateStopColor(activeLook(get()).customStops, index, color),
        })
      },

      setStopPosition: (index, position) => {
        dragLook(`stopPosition:${index}`, {
          customStops: updateStopPosition(activeLook(get()).customStops, index, position),
        })
      },

      // Used by harmonies, palette extraction and presets: replaces the whole
      // palette at once, as a single history step
      setStops: (stops) => {
        get().pushHistory()
        editLook({
          customStops: sortStops(normalizeStops(stops, activeLook(get()).customStops)),
        })
      },

      addStop: () => {
        get().pushHistory()
        editLook({ customStops: insertStop(activeLook(get()).customStops, get().blendSpace) })
      },

      removeStop: (index) => {
        get().pushHistory()
        editLook({ customStops: removeStopAt(activeLook(get()).customStops, index) })
      },

      // ─── Save custom scheme ────────────────────────────────────────────────

      saveCustomScheme: (name) =>
        set((state) => {
          const key = nextId("custom")
          return {
            colorSchemes: {
              ...state.colorSchemes,
              [key]: { stops: cloneStops(activeLook(state).customStops), name },
            },
            ...withLook(state, { colorScheme: key, isCustomMode: false }),
          }
        }),

      // ─── Reset to defaults ─────────────────────────────────────────────────

      // Restores only the animation parameters and colors, on the controls' target:
      // in multi-layer mode the selected layer goes back to the default look and
      // the rest of the stack stays, as do user-saved schemes and UI state.
      resetToDefaults: () => {
        get().pushHistory()
        if (get().multiLayerMode) editLook(sceneLook(defaultState))
        set({
          isPlaying: defaultState.isPlaying,
          speed: defaultState.speed,
          complexity: defaultState.complexity,
          noiseScale: defaultState.noiseScale,
          colorScheme: defaultState.colorScheme,
          isCustomMode: defaultState.isCustomMode,
          customStops: cloneStops(defaultState.customStops),
          flowIntensity: defaultState.flowIntensity,
          grainAmount: defaultState.grainAmount,
          grainScale: defaultState.grainScale,
          thresholdMin: defaultState.thresholdMin,
          thresholdMax: defaultState.thresholdMax,
          vibrance: defaultState.vibrance,
          exposure: defaultState.exposure,
          brightness: defaultState.brightness,
          contrast: defaultState.contrast,
          effect: defaultState.effect,
          bloomThreshold: defaultState.bloomThreshold,
          bloomIntensity: defaultState.bloomIntensity,
          bloomRadius: defaultState.bloomRadius,
          asciiColumns: defaultState.asciiColumns,
          asciiBackground: defaultState.asciiBackground,
          asciiRampContrast: defaultState.asciiRampContrast,
          blendSpace: defaultState.blendSpace,
          loopDuration: defaultState.loopDuration,
          seed: [...defaultState.seed] as [number, number],
        })
      },

      // ─── Import settings ───────────────────────────────────────────────────

      importSettings: (settings: ShareableGradient) => {
        if (!isValidShareableGradient(settings)) return
        // Shared URLs can reference a scheme that does not exist in this client
        // (e.g. another user's custom scheme)
        const colorScheme =
          Object.prototype.hasOwnProperty.call(get().colorSchemes, settings.colorScheme) ? settings.colorScheme : "redBlue"

        const clampNum = (n: unknown, min: number, max: number, fallback: number) =>
          typeof n === "number" && Number.isFinite(n)
            ? Math.min(Math.max(n, min), max)
            : fallback

        const validateSeed = (seed: unknown): [number, number] =>
          Array.isArray(seed) && seed.length >= 2
            ? [clampNum(seed[0], -1000, 1000, 0), clampNum(seed[1], -1000, 1000, 0)]
            : [0, 0]

        const validatedSettings: Partial<GradientStore> = {
          flowIntensity: defaultState.flowIntensity, grainAmount: defaultState.grainAmount,
          grainScale: defaultState.grainScale, thresholdMin: defaultState.thresholdMin,
          thresholdMax: defaultState.thresholdMax, vibrance: defaultState.vibrance,
          exposure: defaultState.exposure, brightness: defaultState.brightness, contrast: defaultState.contrast,
          effect: defaultState.effect, bloomThreshold: defaultState.bloomThreshold,
          bloomIntensity: defaultState.bloomIntensity, bloomRadius: defaultState.bloomRadius,
          asciiColumns: defaultState.asciiColumns, asciiBackground: defaultState.asciiBackground,
          asciiRampContrast: defaultState.asciiRampContrast, blendSpace: defaultState.blendSpace,
          seed: [...defaultState.seed], loopDuration: defaultState.loopDuration,
          multiLayerMode: false, artboardId: defaultArtboardId,
          speed: Math.min(Math.max(settings.speed, 0.1), 3.0),
          complexity: Math.min(Math.max(Math.round(settings.complexity), 1), 10),
          noiseScale: Math.min(Math.max(settings.noiseScale, 0.5), 5.0),
          colorScheme,
          isCustomMode: Boolean(settings.isCustomMode),
          // v3 links carry stops with positions; earlier ones only three colors
          customStops: normalizeStops(
            settings.stops ?? legacyColorsToStops(settings.customColors),
            defaultState.customStops
          ),
        }

        // Advanced parameters (v2 links) — old links omit them, so they only
        // override when present
        if (settings.flowIntensity !== undefined)
          validatedSettings.flowIntensity = clampNum(settings.flowIntensity, 0.1, 1.0, 0.3)
        if (settings.grainAmount !== undefined)
          validatedSettings.grainAmount = clampNum(settings.grainAmount, 0, 0.2, 0.05)
        if (settings.grainScale !== undefined)
          validatedSettings.grainScale = clampNum(settings.grainScale, 50, 1500, defaultState.grainScale)
        if (settings.thresholdMin !== undefined || settings.thresholdMax !== undefined) {
          const tMin = clampNum(settings.thresholdMin, 0.1, 0.8, 0.3)
          const tMax = clampNum(settings.thresholdMax, tMin + 0.1, 0.9, 0.7)
          validatedSettings.thresholdMin = tMin
          validatedSettings.thresholdMax = Math.max(tMax, tMin + 0.1)
        }
        if (settings.vibrance !== undefined)
          validatedSettings.vibrance = clampNum(settings.vibrance, -1, 1, 0)
        if (settings.exposure !== undefined)
          validatedSettings.exposure = clampNum(settings.exposure, -2, 2, 0)
        if (settings.brightness !== undefined)
          validatedSettings.brightness = clampNum(settings.brightness, -0.3, 0.3, 0)
        if (settings.contrast !== undefined)
          validatedSettings.contrast = clampNum(settings.contrast, 0.5, 2, 1)
        if (settings.effect !== undefined)
          validatedSettings.effect =
            Object.prototype.hasOwnProperty.call(effects, settings.effect) ? (settings.effect as GradientEffect) : "none"
        if (settings.bloomThreshold !== undefined)
          validatedSettings.bloomThreshold = clampNum(settings.bloomThreshold, 0, 3, 0.8)
        if (settings.bloomIntensity !== undefined)
          validatedSettings.bloomIntensity = clampNum(settings.bloomIntensity, 0, 3, 0.8)
        if (settings.bloomRadius !== undefined)
          validatedSettings.bloomRadius = clampNum(settings.bloomRadius, 0.5, 3, 1)
        if (settings.asciiColumns !== undefined)
          validatedSettings.asciiColumns = Math.round(
            clampNum(settings.asciiColumns, 10, 300, 80)
          )
        if (settings.asciiBackground !== undefined)
          validatedSettings.asciiBackground = clampNum(settings.asciiBackground, 0, 1, 0.12)
        if (settings.asciiRampContrast !== undefined)
          validatedSettings.asciiRampContrast = clampNum(settings.asciiRampContrast, 0.5, 6, 2.5)
        if (settings.blendSpace !== undefined)
          validatedSettings.blendSpace =
            Object.prototype.hasOwnProperty.call(colorBlendSpaces, settings.blendSpace)
              ? (settings.blendSpace as ColorBlendSpace)
              : "oklab"
        if (settings.seed !== undefined)
          validatedSettings.seed = validateSeed(settings.seed)
        if (settings.loopDuration !== undefined)
          validatedSettings.loopDuration = clampNum(settings.loopDuration, 0, 120, 0)

        // Layers (v2 links with multi-layer on): validates each layer and
        // regenerates ids so they cannot collide with local layers
        if (settings.multiLayerMode && Array.isArray(settings.layers) && settings.layers.length > 0) {
          const validatedLayers: GradientLayer[] = settings.layers.map((layer, index) => ({
            id: `${generateLayerId()}_${index}`,
            opacity: clampNum(layer?.opacity, 0, 1, 1),
            blendMode: typeof layer?.blendMode === "string" && Object.prototype.hasOwnProperty.call(blendModes, layer.blendMode)
              ? layer.blendMode
              : "normal",
            visible: layer?.visible !== false,
            colorScheme:
              typeof layer?.colorScheme === "string" && Object.prototype.hasOwnProperty.call(get().colorSchemes, layer.colorScheme)
                ? layer.colorScheme
                : "redBlue",
            isCustomMode: Boolean(layer?.isCustomMode),
            // Layers in v2 links carried three colors; v3 carries stops
            customStops: (() => {
              const source = layer as Record<string, unknown> | undefined
              const legacy = legacyColorsToStops(source?.customColors as never)
              const stops = source?.customStops ?? legacy
              return stops ? normalizeStops(stops, defaultState.customStops) : undefined
            })(),
            noiseScale: clampNum(layer?.noiseScale, 0.5, 5.0, defaultState.noiseScale),
            flowIntensity: clampNum(layer?.flowIntensity, 0.1, 1.0, 0.3),
            thresholdMin: clampNum(layer?.thresholdMin, 0.1, 0.8, 0.3),
            thresholdMax: Math.max(clampNum(layer?.thresholdMax, 0.2, 0.9, 0.7), clampNum(layer?.thresholdMin, 0.1, 0.8, 0.3) + 0.1),
            seed: validateSeed(layer?.seed),
          }))
          validatedSettings.multiLayerMode = true
          validatedSettings.layers = validatedLayers
          validatedSettings.activeLayerId = validatedLayers[0].id
        }

        if (typeof settings.artboardId === "string") {
          validatedSettings.artboardId = getArtboard(settings.artboardId).id
        }
        if (typeof settings.playbackTime === "number" && Number.isFinite(settings.playbackTime)) {
          validatedSettings.isPlaying = false
        }
        // A link replaces the whole composition, including one that was never
        // saved as a preset: undo has to be able to bring it back
        get().pushHistory()
        set(validatedSettings)
        if (typeof settings.playbackTime === "number" && Number.isFinite(settings.playbackTime)) {
          playback.set(Math.max(0, settings.playbackTime), get().loopDuration)
        }
      },

      // ─── Apply animation preset ────────────────────────────────────────────

      applyAnimationPreset: (presetId: string) => {
        const preset = animationPresets[presetId]
        if (preset) {
          get().pushHistory()
          set({
            speed: preset.speed,
            complexity: preset.complexity,
          })
          editLook({
            noiseScale: preset.noiseScale,
            colorScheme: preset.colorScheme,
            isCustomMode: false,
          })
        }
      },

      // ─── Randomize ─────────────────────────────────────────────────────────

      randomize: () => {
        get().pushHistory()
        const rand = (min: number, max: number) => Math.random() * (max - min) + min
        const randInt = (min: number, max: number) =>
          Math.floor(Math.random() * (max - min + 1)) + min

        const tMin = rand(0.1, 0.45)
        const tMax = Math.min(0.9, tMin + rand(0.2, 0.5))

        // Palette drawn in OKLCH by harmony: drawing R, G and B independently
        // almost always lands on desaturated colors with no relationship to each
        // other — visually, mud
        const palette = randomPalette({ count: randInt(2, 4) })

        // Shared by every layer, so rolling one layer leaves them alone — the rest
        // of the composition must not move
        if (!get().multiLayerMode) {
          set({
            speed: parseFloat(rand(0.2, 2.5).toFixed(1)),
            complexity: randInt(1, 8),
            grainAmount: parseFloat(rand(0, 0.15).toFixed(2)),
          })
        }

        editLook({
          noiseScale: parseFloat(rand(0.5, 4.5).toFixed(1)),
          flowIntensity: parseFloat(rand(0.1, 0.9).toFixed(2)),
          thresholdMin: parseFloat(tMin.toFixed(2)),
          thresholdMax: parseFloat(tMax.toFixed(2)),
          // Draw the shape too, not just the colors and the rhythm
          seed: generateSeed(),
          isCustomMode: true,
          customStops: stopsFromColors(palette.map(oklchToSrgb)),
        })

        // Keeps the result in the randomizer history so a good roll is not lost
        // on the next click
        const rolled = captureSnapshot(get())
        set((state) => ({
          randomHistory: [rolled, ...state.randomHistory].slice(0, RANDOM_HISTORY_LIMIT),
        }))
      },

      // ─── Multi-layer actions ───────────────────────────────────────────────

      // Layers join the history: removing a layer by accident is exactly the kind
      // of action that needs Ctrl+Z
      //
      // While there is a single layer, it and the single-layer scene are the same
      // gradient: the look follows the switch in both directions, so flipping it
      // never swaps the image for another one. With two or more layers the stack
      // is its own composition and is left alone.
      setMultiLayerMode: (value) => {
        if (value === get().multiLayerMode) return
        get().pushHistory()
        set((state) => {
          const [layer] = state.layers
          // Earlier versions turned the mode on with a default layer and left the
          // gradient behind. Until that layer is edited, the scene still holds
          // the only work there is, and must not be overwritten on the way out.
          const nothingToBringBack = !value && hasDefaultLook(layer)
          if (state.layers.length !== 1 || nothingToBringBack) return { multiLayerMode: value }
          return value
            ? {
                multiLayerMode: true,
                layers: [
                  { ...layer, ...sceneLook(state), opacity: 1, blendMode: "normal", visible: true },
                ],
              }
            : { multiLayerMode: false, ...layerLook(layer) }
        })
      },

      // Selecting a layer is navigation, not editing — outside the history
      setActiveLayer: (id) => set({ activeLayerId: id }),

      addLayer: () => {
        get().pushHistory()
        set((state) => {
          const activeIndex = Math.max(
            0,
            state.layers.findIndex((layer) => layer.id === state.activeLayerId)
          )
          const [source] = cloneLayers([state.layers[activeIndex]])
          // Same look with its own seed: a different shape in the same palette,
          // instead of stacking the same image. It goes right above the active
          // layer (layers[0] is the topmost) and half transparent: below, an
          // opaque layer would hide it; opaque, it would hide what is there.
          const newLayer: GradientLayer = {
            ...source,
            id: generateLayerId(),
            seed: generateSeed(),
            opacity: 0.5,
            blendMode: "normal",
            visible: true,
          }
          const layers = [...state.layers]
          layers.splice(activeIndex, 0, newLayer)
          return { layers, activeLayerId: newLayer.id }
        })
      },

      removeLayer: (id) => {
        if (get().layers.length <= 1) return
        get().pushHistory()
        set((state) => {
          const newLayers = state.layers.filter((layer) => layer.id !== id)
          const newActiveId =
            id === state.activeLayerId ? newLayers[0].id : state.activeLayerId
          return { layers: newLayers, activeLayerId: newActiveId }
        })
      },

      updateLayer: (id, updates) => {
        // Coalescing per layer+property: dragging one layer's opacity slider
        // produces a single snapshot, not one per event
        recordEdit(`layer:${id}:${Object.keys(updates).sort().join(",")}`)
        set((state) => ({
          layers: state.layers.map((layer) =>
            layer.id === id ? { ...layer, ...updates } : layer
          ),
        }))
      },

      moveLayer: (id, direction) => {
        get().pushHistory()
        set((state) => {
          const index = state.layers.findIndex((layer) => layer.id === id)
          if (index === -1) return state
          const newLayers = [...state.layers]
          if (direction === "up" && index > 0) {
            ;[newLayers[index], newLayers[index - 1]] = [
              newLayers[index - 1],
              newLayers[index],
            ]
          } else if (direction === "down" && index < newLayers.length - 1) {
            ;[newLayers[index], newLayers[index + 1]] = [
              newLayers[index + 1],
              newLayers[index],
            ]
          }
          return { layers: newLayers }
        })
      },

      reorderLayers: (ids: string[]) => {
        get().pushHistory()
        set((state) => {
          const layerMap = new Map(state.layers.map((l) => [l.id, l]))
          const newLayers = ids
            .map((id) => layerMap.get(id))
            .filter((l): l is GradientLayer => l !== undefined)
          return { layers: newLayers }
        })
      },
      }
    },
    {
      name: "gradient-store",
      version: PERSIST_VERSION,
      migrate: migratePersistedState,
      // zustand only calls `migrate` when the stored JSON has a numeric
      // `version` — and earlier versions persisted without that field, so real
      // user localStorage would slip past migration and reach the shader without
      // stops. `merge` runs on every hydration and is where the (idempotent)
      // normalization actually catches those states.
      merge: (persisted, current) =>
        ({
          ...current,
          ...(normalizePersistedState(persisted) as Partial<GradientStore>),
        }) as GradientStore,
      partialize: (state: GradientStore) => ({
        speed: state.speed,
        complexity: state.complexity,
        noiseScale: state.noiseScale,
        colorScheme: state.colorScheme,
        isCustomMode: state.isCustomMode,
        customStops: state.customStops,
        colorSchemes: state.colorSchemes,
        flowIntensity: state.flowIntensity,
        grainAmount: state.grainAmount,
        grainScale: state.grainScale,
        thresholdMin: state.thresholdMin,
        thresholdMax: state.thresholdMax,
        vibrance: state.vibrance,
        exposure: state.exposure,
        brightness: state.brightness,
        contrast: state.contrast,
        effect: state.effect,
        bloomThreshold: state.bloomThreshold,
        bloomIntensity: state.bloomIntensity,
        bloomRadius: state.bloomRadius,
        asciiColumns: state.asciiColumns,
        asciiBackground: state.asciiBackground,
        asciiRampContrast: state.asciiRampContrast,
        blendSpace: state.blendSpace,
        loopDuration: state.loopDuration,
        seed: state.seed,
        artboardId: state.artboardId,
        showSafeAreas: state.showSafeAreas,
        multiLayerMode: state.multiLayerMode,
        layers: state.layers,
        activeLayerId: state.activeLayerId,
        savedPresets: state.savedPresets,
        randomHistory: state.randomHistory,
        // past/future are NOT persisted
      }),
    }
  )
)
