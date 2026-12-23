"use client"

import type { ColorStop } from "@/lib/color-stops"

// A gradient layer.
//
// A layer owns *shape* (noise scale, flow, thresholds) and color; motion
// (play/pause, speed, complexity) and finishing (grain, vibrance, blend space)
// come from global state, so the whole composition moves together and gets the
// same color treatment.
export interface GradientLayer {
  id: string
  opacity: number
  blendMode: string
  visible: boolean
  colorScheme: string
  customStops?: ColorStop[]
  isCustomMode: boolean
  noiseScale: number
  flowIntensity: number
  thresholdMin: number
  thresholdMax: number
  // Offset into the noise field: without it, two layers with the same
  // parameters draw the exact same shape and the composition adds nothing
  seed: [number, number]
}

// Available blend modes
export const blendModes = {
  normal: "Normal",
  multiply: "Multiply",
  screen: "Screen",
  overlay: "Overlay",
  darken: "Darken",
  lighten: "Lighten",
  colorDodge: "Color Dodge",
  colorBurn: "Color Burn",
  hardLight: "Hard Light",
  softLight: "Soft Light",
  difference: "Difference",
  exclusion: "Exclusion",
}

// Visible layers in the order they are painted, bottom to top. layers[0] is the
// topmost one, as listed in the UI.
export function paintOrder(layers: readonly GradientLayer[]): GradientLayer[] {
  return [...layers].reverse().filter((layer) => layer.visible)
}

// Create a new layer with default settings.
// The default seed [0, 0] makes the first layer match the single-layer scene —
// turning multi-layer mode on does not change the image.
export function createDefaultLayer(
  id: string,
  seed: [number, number] = [0, 0]
): GradientLayer {
  return {
    id,
    opacity: 1.0,
    blendMode: "normal",
    visible: true,
    colorScheme: "redBlue",
    isCustomMode: false,
    // Same as Shape → Noise Scale on a first visit, so turning multi-layer
    // mode on does not jump the pattern size.
    noiseScale: 0.6,
    flowIntensity: 0.3,
    thresholdMin: 0.3,
    thresholdMax: 0.7,
    seed,
  }
}

// Noise scales a layer has been born with: 2.0 until the default became 0.6
const BIRTH_NOISE_SCALES = [0.6, 2.0]

// True for a layer still looking exactly as it was created, in this version or
// in an earlier one. Opacity, blend mode and visibility are not part of the look.
export function hasDefaultLook(layer: GradientLayer): boolean {
  const defaults = createDefaultLayer(layer.id)
  return (
    !layer.isCustomMode &&
    !layer.customStops &&
    layer.colorScheme === defaults.colorScheme &&
    BIRTH_NOISE_SCALES.includes(layer.noiseScale) &&
    layer.flowIntensity === defaults.flowIntensity &&
    layer.thresholdMin === defaults.thresholdMin &&
    layer.thresholdMax === defaults.thresholdMax &&
    layer.seed[0] === defaults.seed[0] &&
    layer.seed[1] === defaults.seed[1]
  )
}

// Generate a unique ID for a new layer
export function generateLayerId(): string {
  return `layer_${Date.now()}_${Math.floor(Math.random() * 1000)}`
}

// Random seed for a new layer, so shapes stay distinct
export function generateSeed(): [number, number] {
  return [Math.random() * 100, Math.random() * 100]
}
