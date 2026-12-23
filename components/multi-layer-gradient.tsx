"use client"

import { Fragment, useCallback, useEffect, useMemo } from "react"
import { Canvas, createPortal, useFrame, useThree } from "@react-three/fiber"
import * as THREE from "three"
import { useShallow } from "zustand/react/shallow"
import { useGradientStore } from "@/lib/store"
import type { GradientLayer } from "@/lib/layer-utils"
import type { ColorStop } from "@/lib/color-stops"
import { OrganicGradientShader } from "@/components/organic-gradient-shader"
import { useDeviceOptimizations } from "@/hooks/use-device-optimizations"
import { CaptureHelper } from "@/components/capture-helper"
import { registerFrameRenderer } from "@/lib/capture"
import { PostChain } from "@/lib/post-chain"
import {
  blendModeToShaderIndex,
  compositeFragmentShader,
  compositeVertexShader,
} from "@/lib/shaders/composite"

function createRenderTarget() {
  return new THREE.WebGLRenderTarget(1, 1, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    stencilBuffer: false,
  })
}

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
  colorSchemes: Record<string, { stops: ColorStop[] }>
}) {
  const gl = useThree((state) => state.gl)
  const camera = useThree((state) => state.camera)
  const invalidate = useThree((state) => state.invalidate)

  // Draw order: bottom to top. layers[0] is the topmost layer in the UI.
  const visibleLayers = useMemo(
    () => [...layers].reverse().filter((layer) => layer.visible),
    [layers]
  )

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

  const targets = useMemo(
    () => ({
      layer: createRenderTarget(),
      accumulation: createRenderTarget(),
      swap: createRenderTarget(),
    }),
    []
  )

  const composite = useMemo(() => {
    const material = new THREE.ShaderMaterial({
      vertexShader: compositeVertexShader,
      fragmentShader: compositeFragmentShader,
      uniforms: {
        uBase: { value: null },
        uLayer: { value: null },
        uOpacity: { value: 1 },
        uBlendMode: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
    })
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material)
    mesh.frustumCulled = false
    const scene = new THREE.Scene()
    scene.add(mesh)
    // The compositing vertex shader writes gl_Position straight from `position`,
    // so any camera works
    return { scene, material, camera: new THREE.Camera() }
  }, [])

  // Built only while the effect is on, and torn down when it goes off: a
  // composition with no effect should not hold a pyramid of render targets
  const effectOn = globals.effect !== "none"
  const chain = useMemo(() => (effectOn ? new PostChain(gl) : null), [effectOn, gl])
  useEffect(() => () => chain?.dispose(), [chain])

  useEffect(
    () => () => {
      targets.layer.dispose()
      targets.accumulation.dispose()
      targets.swap.dispose()
      composite.material.dispose()
    },
    [targets, composite]
  )

  const renderComposition = useCallback(() => {
    if (layerScenes.length === 0) {
      const previousTarget = gl.getRenderTarget()
      const previousColor = gl.getClearColor(new THREE.Color())
      const previousAlpha = gl.getClearAlpha()
      gl.setRenderTarget(null)
      gl.setClearColor(0x000000, 1)
      gl.clear(true, false, false)
      gl.setClearColor(previousColor, previousAlpha)
      gl.setRenderTarget(previousTarget)
      return
    }
    const size = gl.getDrawingBufferSize(new THREE.Vector2())
    const width = Math.max(1, Math.floor(size.x))
    const height = Math.max(1, Math.floor(size.y))

    // Follows the drawing buffer size, including when the export resizes it to
    // the final resolution
    for (const target of [targets.layer, targets.accumulation, targets.swap]) {
      if (target.width !== width || target.height !== height) {
        target.setSize(width, height)
      }
    }

    const previousTarget = gl.getRenderTarget()
    const previousClear = gl.getClearColor(new THREE.Color())
    const previousClearAlpha = gl.getClearAlpha()

    // Black backdrop: layers blend against it, exactly as they did against the
    // page background in the previous mode
    gl.setClearColor(0x000000, 1)
    gl.setRenderTarget(targets.accumulation)
    gl.clear(true, false, false)

    let accumulation = targets.accumulation
    let swap = targets.swap

    visibleLayers.forEach((layer, index) => {
      gl.setRenderTarget(targets.layer)
      gl.clear(true, false, false)
      gl.render(layerScenes[index], camera)

      composite.material.uniforms.uBase.value = accumulation.texture
      composite.material.uniforms.uLayer.value = targets.layer.texture
      composite.material.uniforms.uOpacity.value = layer.opacity
      composite.material.uniforms.uBlendMode.value = blendModeToShaderIndex(layer.blendMode)

      gl.setRenderTarget(swap)
      gl.render(composite.scene, composite.camera)
      ;[accumulation, swap] = [swap, accumulation]
    })

    // Result to the screen — or into the effect chain, when there is one
    composite.material.uniforms.uBase.value = accumulation.texture
    composite.material.uniforms.uLayer.value = accumulation.texture
    composite.material.uniforms.uOpacity.value = 1
    composite.material.uniforms.uBlendMode.value = 0
    // Sized before the composition is drawn into it, not after: `apply` would
    // otherwise resize the target out from under the image it is about to read
    chain?.prepare(gl)
    gl.setRenderTarget(chain ? chain.sceneRenderTarget : null)
    gl.render(composite.scene, composite.camera)

    if (chain) {
      // The composition arrives encoded, not as linear light, and that is on
      // purpose: the blend modes are the Compositing and Blending Level 1
      // formulas, which are defined on encoded values — blending in linear would
      // silently change what every existing "multiply" looks like. The chain
      // decodes it to sum the halo. The cost is that a layered composition has
      // no headroom above 1.0 for bloom to feed on, since the compositor clamped
      // it; grain is likewise already baked into each layer, so the resolve pass
      // must not add a second helping.
      chain.apply(gl, camera, {
        effect: globals.effect as "bloom" | "ascii",
        threshold: globals.bloomThreshold,
        intensity: globals.bloomIntensity,
        radius: globals.bloomRadius,
        columns: globals.asciiColumns,
        background: globals.asciiBackground,
        rampContrast: globals.asciiRampContrast,
        grainAmount: 0,
        grainScale: globals.grainScale,
        seed: globals.seed,
        sceneIsSrgb: true,
      })
    }

    gl.setRenderTarget(previousTarget)
    gl.setClearColor(previousClear, previousClearAlpha)
  }, [gl, camera, visibleLayers, layerScenes, targets, composite, chain, globals])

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

  const layerStops = (layer: GradientLayer): ColorStop[] => {
    if (layer.isCustomMode && layer.customStops) return layer.customStops
    return (colorSchemes[layer.colorScheme] ?? colorSchemes.redBlue).stops
  }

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
            stops={layerStops(layer)}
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
