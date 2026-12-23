"use client"

import * as THREE from "three"
import { LayerCompositor } from "@/lib/layer-compositor"
import { PostChain } from "@/lib/post-chain"
import {
  createGradientUniforms,
  MAX_COLOR_STOPS,
  organicGradientFragmentShader,
  organicGradientVertexShader,
} from "@/lib/shaders/organic-gradient"
import { srgbTripletToLinear } from "@/lib/color"
import { sortStops, type ColorStop } from "@/lib/color-stops"

// Thumbnails rendered by the shader itself.
//
// Thumbnails used to be CSS `linear-gradient`: they showed the colors but not
// the gradient. Two configurations with the same colors and completely different
// shapes looked identical in the gallery, which makes the gallery useless as a
// way to choose.
//
// A small shared WebGL renderer draws each thumbnail for real — same GLSL, same
// framing, a fraction of the cost.

export interface ThumbnailLook {
  stops: ColorStop[]
  noiseScale: number
  flowIntensity: number
  thresholdMin: number
  thresholdMax: number
  seed: [number, number]
}

export interface ThumbnailLayer extends ThumbnailLook {
  opacity: number
  blendMode: string
}

export interface ThumbnailParams extends ThumbnailLook {
  // Bottom to top. When present the thumbnail is this composition, and the look
  // above is ignored — an empty list is a composition with every layer hidden.
  layers?: ThumbnailLayer[]
  complexity: number
  grainAmount: number
  grainScale: number
  vibrance: number
  // Optional: presets written before the tone controls existed carry no value,
  // and an undefined uniform would render the thumbnail black
  exposure?: number
  brightness?: number
  contrast?: number
  // A preset carries its effect, so the thumbnail has to show it: two presets
  // with the same colors, one blooming, are not the same look
  effect?: "none" | "bloom" | "ascii"
  bloomThreshold?: number
  bloomIntensity?: number
  bloomRadius?: number
  asciiColumns?: number
  asciiBackground?: number
  asciiRampContrast?: number
  blendSpace: "oklab" | "linear"
  loopDuration: number
  time?: number
}

interface ThumbnailRenderer {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  material: THREE.ShaderMaterial
  // Built on first use: a gallery of gradients with no effect should not pay
  // for a pyramid of render targets
  bloom: PostChain | null
  // Same: only presets with layers need the extra targets
  compositor: LayerCompositor | null
}

let shared: ThumbnailRenderer | null = null
let unavailable = false

function getRenderer(width: number, height: number): ThumbnailRenderer | null {
  if (unavailable) return null

  if (!shared) {
    try {
      const renderer = new THREE.WebGLRenderer({
        antialias: false,
        preserveDrawingBuffer: true,
        alpha: false,
        powerPreference: "low-power",
      })
      renderer.setPixelRatio(1)

      const material = new THREE.ShaderMaterial({
        vertexShader: organicGradientVertexShader,
        fragmentShader: organicGradientFragmentShader,
        uniforms: createGradientUniforms(),
      })

      const scene = new THREE.Scene()
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(20, 20), material))

      // Same framing as the main scene, so the thumbnail shows what the artboard
      // would show
      const camera = new THREE.PerspectiveCamera(75, width / height, 0.1, 100)
      camera.position.set(0, 0, 5)

      shared = { renderer, scene, camera, material, bloom: null, compositor: null }
    } catch {
      // No WebGL context available (tab with too many canvases, blocked GPU):
      // the caller falls back to the CSS preview
      unavailable = true
      return null
    }
  }

  shared.renderer.setSize(width, height, false)
  shared.camera.aspect = width / height
  shared.camera.updateProjectionMatrix()
  return shared
}

/** Releases the shared renderer (used when the gallery unmounts) */
export function disposeThumbnailRenderer() {
  if (!shared) return
  shared.bloom?.dispose()
  shared.compositor?.dispose()
  shared.material.dispose()
  shared.renderer.dispose()
  shared = null
}

function applyLook(uniforms: THREE.ShaderMaterial["uniforms"], look: ThumbnailLook) {
  const stops = sortStops(look.stops)
  for (let index = 0; index < MAX_COLOR_STOPS; index++) {
    const stop = stops[Math.min(index, stops.length - 1)]
    if (!stop) continue
    const [r, g, b] = srgbTripletToLinear(stop.color)
    ;(uniforms.uStopColors.value[index] as THREE.Vector3).set(r, g, b)
    uniforms.uStopPositions.value[index] = stop.position
  }
  uniforms.uStopCount.value = Math.min(Math.max(stops.length, 2), MAX_COLOR_STOPS)
  uniforms.uNoiseScale.value = look.noiseScale
  uniforms.uFlowIntensity.value = look.flowIntensity
  uniforms.uThresholdMin.value = look.thresholdMin
  uniforms.uThresholdMax.value = look.thresholdMax
  uniforms.uSeed.value = [look.seed[0], look.seed[1]]
}

export function renderThumbnail(
  params: ThumbnailParams,
  width = 192,
  height = 120
): string | null {
  const context = getRenderer(width, height)
  if (!context) return null

  const { renderer, scene, camera, material } = context
  const uniforms = material.uniforms

  uniforms.uTime.value = params.time ?? 0
  uniforms.uComplexity.value = params.complexity
  uniforms.uGrainAmount.value = params.grainAmount
  uniforms.uGrainScale.value = params.grainScale
  uniforms.uVibrance.value = params.vibrance
  uniforms.uExposure.value = params.exposure ?? 0
  uniforms.uBrightness.value = params.brightness ?? 0
  uniforms.uContrast.value = params.contrast ?? 1
  uniforms.uOklabMix.value = params.blendSpace === "oklab" ? 1 : 0
  uniforms.uLoopDuration.value = params.loopDuration

  const effectOn = params.effect === "bloom" || params.effect === "ascii"
  const postParams = {
    effect: params.effect === "ascii" ? ("ascii" as const) : ("bloom" as const),
    threshold: params.bloomThreshold ?? 0.6,
    intensity: params.bloomIntensity ?? 0.8,
    radius: params.bloomRadius ?? 1,
    // Fewer columns than the artboard uses: at thumbnail size the composed
    // count would be sub-pixel cells and read as mush
    columns: Math.max(12, Math.round((params.asciiColumns ?? 80) / 3)),
    background: params.asciiBackground ?? 0.12,
    rampContrast: params.asciiRampContrast ?? 2.5,
    grainScale: params.grainScale,
    seed: params.seed,
  }

  try {
    if (effectOn && !context.bloom) context.bloom = new PostChain(renderer)
    const chain = effectOn ? context.bloom : null

    if (params.layers) {
      if (!context.compositor) context.compositor = new LayerCompositor()
      // Layers blend on encoded values, so they never render linear — with an
      // effect on, the chain is told to decode the composition instead
      uniforms.uOutputLinear.value = 0
      context.compositor.render(
        renderer,
        camera,
        params.layers.map((layer) => ({
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          draw: () => {
            applyLook(uniforms, layer)
            renderer.render(scene, camera)
          },
        })),
        chain && { chain, params: postParams }
      )
    } else {
      applyLook(uniforms, params)
      uniforms.uOutputLinear.value = chain ? 1 : 0
      if (chain) {
        // A thumbnail is a single render with no second chance, so the targets
        // have to be the right size before the scene goes into them
        chain.prepare(renderer)
        renderer.setRenderTarget(chain.sceneRenderTarget)
        renderer.clear(true, false, false)
        renderer.render(scene, camera)
        // Grain is off in thumbnails at this size either way
        chain.apply(renderer, camera, { ...postParams, grainAmount: 0 })
      } else {
        renderer.render(scene, camera)
      }
    }
    return renderer.domElement.toDataURL("image/png")
  } catch {
    return null
  } finally {
    // The next preset in the gallery would otherwise render off screen: the
    // chain hands back whatever target it found, which here is its own
    renderer.setRenderTarget(null)
  }
}
