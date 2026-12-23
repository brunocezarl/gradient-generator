"use client"

import { Fragment, useCallback, useEffect, useMemo } from "react"
import { Canvas, createPortal, useFrame, useThree } from "@react-three/fiber"
import * as THREE from "three"
import { useShallow } from "zustand/react/shallow"
import { resolveLayerStops, useGradientStore, type GradientStore } from "@/lib/store"
import { paintOrder, type GradientLayer } from "@/lib/layer-utils"
import { OrganicGradientShader } from "@/components/organic-gradient-shader"
import { useDeviceOptimizations } from "@/hooks/use-device-optimizations"
import { CaptureHelper } from "@/components/capture-helper"
import { registerFrameRenderer } from "@/lib/capture"
import { PostChain } from "@/lib/post-chain"
import { LayerCompositor } from "@/lib/layer-compositor"

// Compositing N layers in a single WebGL context.
//
// Each layer used to have its own <Canvas> with blending done by CSS
// `mix-blend-mode`: one WebGL context per layer (a scarce, expensive resource),
// no control over the composition, and a second implementation — in canvas 2D —
// just for exporting. Here each layer is drawn into a render target and the
// layers are combined in the shader, with the same result on screen and in the
// file.
function LayeredComposition({
  layers,
  globals,
  colorSchemes,
}: {
  layers: GradientLayer[]
  globals: {
    complexity: number
    grainAmount: number
    grainScale: number
    vibrance: number
    exposure: number
    brightness: number
    contrast: number
    blendSpace: "oklab" | "linear"
    loopDuration: number
    effect: "none" | "bloom" | "ascii"
    bloomThreshold: number
    bloomIntensity: number
    bloomRadius: number
    asciiColumns: number
    asciiBackground: number
    asciiRampContrast: number
    seed: [number, number]
  }
  colorSchemes: GradientStore["colorSchemes"]
}) {
  const gl = useThree((state) => state.gl)
  const camera = useThree((state) => state.camera)
  const invalidate = useThree((state) => state.invalidate)

  const visibleLayers = useMemo(() => paintOrder(layers), [layers])

  // One scene per layer, fed through a portal — so each layer stays the same
  // shader component the single-layer mode uses.
  //
  // The scene belongs to the layer, not to its position in the list. Handing a
  // mounted portal a different scene leaves the new one empty, so scenes indexed
  // by position turned the canvas black whenever a layer was added or hidden,
  // and ignored reordering.
  const sceneByLayer = useMemo(() => new Map<string, THREE.Scene>(), [])
  const layerScenes = useMemo(
    () =>
      visibleLayers.map((layer) => {
        const existing = sceneByLayer.get(layer.id)
        if (existing) return existing
        const scene = new THREE.Scene()
        sceneByLayer.set(layer.id, scene)
        return scene
      }),
    [visibleLayers, sceneByLayer]
  )

  // Removed layers let go of their scene; hidden ones keep it
  useEffect(() => {
    const ids = new Set(layers.map((layer) => layer.id))
    for (const id of sceneByLayer.keys()) {
      if (!ids.has(id)) sceneByLayer.delete(id)
    }
  }, [layers, sceneByLayer])

  const compositor = useMemo(() => new LayerCompositor(), [])
  useEffect(() => () => compositor.dispose(), [compositor])

  // Built only while the effect is on, and torn down when it goes off: a
  // composition with no effect should not hold a pyramid of render targets
  const effectOn = globals.effect !== "none"
  const chain = useMemo(() => (effectOn ? new PostChain(gl) : null), [effectOn, gl])
  useEffect(() => () => chain?.dispose(), [chain])

  const renderComposition = useCallback(() => {
    compositor.render(
      gl,
      camera,
      visibleLayers.map((layer, index) => ({
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        draw: () => gl.render(layerScenes[index], camera),
      })),
      chain && {
        chain,
        params: {
          effect: globals.effect as "bloom" | "ascii",
          threshold: globals.bloomThreshold,
          intensity: globals.bloomIntensity,
          radius: globals.bloomRadius,
          columns: globals.asciiColumns,
          background: globals.asciiBackground,
          rampContrast: globals.asciiRampContrast,
          grainScale: globals.grainScale,
          seed: globals.seed,
        },
      }
    )
  }, [gl, camera, visibleLayers, layerScenes, compositor, chain, globals])

  // Priority > 0 takes over the render loop: react-three-fiber stops drawing the
  // root scene on its own and the composition controls the passes
  useFrame(renderComposition, 1)

  // Image and video export draw through here, so they get the full composition
  // instead of a single pass
  useEffect(() => {
    // A paused canvas needs a frame even when the last layer has unmounted.
    invalidate()
    return registerFrameRenderer(gl.domElement, renderComposition)
  }, [gl, invalidate, renderComposition])

  return (
    <>
      {/* The key belongs on the list item itself — the portal — not on the
          element rendered inside it */}
      {visibleLayers.map((layer, index) => (
        <Fragment key={layer.id}>
        {createPortal(
          <OrganicGradientShader
            complexity={globals.complexity}
            grainAmount={globals.grainAmount}
            grainScale={globals.grainScale}
            vibrance={globals.vibrance}
            exposure={globals.exposure}
            brightness={globals.brightness}
            contrast={globals.contrast}
            blendSpace={globals.blendSpace}
            loopDuration={globals.loopDuration}
            stops={resolveLayerStops(layer, colorSchemes)}
            noiseScale={layer.noiseScale}
            flowIntensity={layer.flowIntensity}
            thresholdMin={layer.thresholdMin}
            thresholdMax={layer.thresholdMax}
            seed={layer.seed}
          />,
          layerScenes[index]
        )}
        </Fragment>
      ))}
    </>
  )
}

export function MultiLayerGradient() {
  const layers = useGradientStore((state) => state.layers)
  const multiLayerMode = useGradientStore((state) => state.multiLayerMode)
  const colorSchemes = useGradientStore((state) => state.colorSchemes)
  const isPlaying = useGradientStore((state) => state.isPlaying)

  // Motion and finishing are global: the whole composition moves together and
  // gets the same color treatment. These values used to be hardcoded here, so
  // play/pause, speed and complexity had no effect at all in multi-layer mode.
  const globals = useGradientStore(
    useShallow((state) => ({
      complexity: state.complexity,
      grainAmount: state.grainAmount,
      grainScale: state.grainScale,
      vibrance: state.vibrance,
      exposure: state.exposure,
      brightness: state.brightness,
      contrast: state.contrast,
      blendSpace: state.blendSpace,
      loopDuration: state.loopDuration,
      effect: state.effect,
      bloomThreshold: state.bloomThreshold,
      bloomIntensity: state.bloomIntensity,
      bloomRadius: state.bloomRadius,
      asciiColumns: state.asciiColumns,
      asciiBackground: state.asciiBackground,
      asciiRampContrast: state.asciiRampContrast,
      seed: state.seed,
    }))
  )

  const { quality, pixelRatio, antialias } = useDeviceOptimizations()

  const glConfig = useMemo(
    () => ({
      preserveDrawingBuffer: true,
      antialias,
      powerPreference: (quality === "high"
        ? "high-performance"
        : "low-power") as WebGLPowerPreference,
      depth: false,
      stencil: false,
    }),
    [quality, antialias]
  )

  if (!multiLayerMode) {
    return null
  }

  return (
    <Canvas
      gl={glConfig}
      camera={{ position: [0, 0, 5] }}
      dpr={[1, pixelRatio]}
      frameloop={isPlaying ? "always" : "demand"}
    >
      <LayeredComposition layers={layers} globals={globals} colorSchemes={colorSchemes} />
      <CaptureHelper />
    </Canvas>
  )
}
