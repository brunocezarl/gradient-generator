import * as THREE from "three"
import type { PostChain, PostParams } from "@/lib/post-chain"
import {
  blendModeToShaderIndex,
  compositeFragmentShader,
  compositeVertexShader,
} from "@/lib/shaders/composite"

export interface CompositeLayer {
  opacity: number
  blendMode: string
  /** Draws the layer, fully opaque, into the render target already bound */
  draw: () => void
}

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

/**
 * Stacks layers in a single WebGL context: each one is drawn into a render
 * target and combined in the shader. The live canvas, the exports and the preset
 * thumbnails all go through here, so they cannot disagree about what a
 * composition looks like.
 */
export class LayerCompositor {
  private readonly layerTarget = createRenderTarget()
  private readonly accumulationTarget = createRenderTarget()
  private readonly swapTarget = createRenderTarget()
  private readonly material = new THREE.ShaderMaterial({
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
  private readonly quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material)
  private readonly scene = new THREE.Scene()
  // The compositing vertex shader writes gl_Position straight from `position`, so
  // any camera works
  private readonly camera = new THREE.Camera()

  constructor() {
    this.quad.frustumCulled = false
    this.scene.add(this.quad)
  }

  private blend(
    renderer: THREE.WebGLRenderer,
    base: THREE.Texture,
    layer: THREE.Texture,
    opacity: number,
    blendMode: string
  ) {
    const { uniforms } = this.material
    uniforms.uBase.value = base
    uniforms.uLayer.value = layer
    uniforms.uOpacity.value = opacity
    uniforms.uBlendMode.value = blendModeToShaderIndex(blendMode)
    renderer.render(this.scene, this.camera)
  }

  /**
   * Draws the stack to the screen, through the effect chain when there is one.
   * `layers` goes bottom to top; `camera` is the one the layers are drawn with.
   */
  render(
    renderer: THREE.WebGLRenderer,
    camera: THREE.Camera,
    layers: readonly CompositeLayer[],
    post?: { chain: PostChain; params: Omit<PostParams, "grainAmount" | "sceneIsSrgb"> } | null
  ) {
    const previousTarget = renderer.getRenderTarget()
    const previousClear = renderer.getClearColor(new THREE.Color())
    const previousClearAlpha = renderer.getClearAlpha()

    // Black backdrop: layers blend against it, exactly as they did against the
    // page background when each one had its own canvas
    renderer.setClearColor(0x000000, 1)

    if (layers.length === 0) {
      renderer.setRenderTarget(null)
      renderer.clear(true, false, false)
    } else {
      // Follows the drawing buffer size, including when the export resizes it to
      // the final resolution
      const size = renderer.getDrawingBufferSize(new THREE.Vector2())
      const width = Math.max(1, Math.floor(size.x))
      const height = Math.max(1, Math.floor(size.y))
      for (const target of [this.layerTarget, this.accumulationTarget, this.swapTarget]) {
        if (target.width !== width || target.height !== height) target.setSize(width, height)
      }

      let accumulation = this.accumulationTarget
      let swap = this.swapTarget
      renderer.setRenderTarget(accumulation)
      renderer.clear(true, false, false)

      for (const layer of layers) {
        renderer.setRenderTarget(this.layerTarget)
        renderer.clear(true, false, false)
        layer.draw()

        renderer.setRenderTarget(swap)
        this.blend(
          renderer,
          accumulation.texture,
          this.layerTarget.texture,
          layer.opacity,
          layer.blendMode
        )
        ;[accumulation, swap] = [swap, accumulation]
      }

      // Sized before the composition is drawn into it, not after: `apply` would
      // otherwise resize the target out from under the image it is about to read
      post?.chain.prepare(renderer)
      renderer.setRenderTarget(post ? post.chain.sceneRenderTarget : null)
      this.blend(renderer, accumulation.texture, accumulation.texture, 1, "normal")

      // The composition arrives encoded, not as linear light, and that is on
      // purpose: the blend modes are the Compositing and Blending Level 1
      // formulas, which are defined on encoded values — blending in linear would
      // silently change what every existing "multiply" looks like. The chain
      // decodes it to sum the halo. The cost is that a layered composition has no
      // headroom above 1.0 for bloom to feed on, since the compositor clamped it;
      // grain is likewise already baked into each layer, so the resolve pass must
      // not add a second helping.
      post?.chain.apply(renderer, camera, { ...post.params, grainAmount: 0, sceneIsSrgb: true })
    }

    renderer.setRenderTarget(previousTarget)
    renderer.setClearColor(previousClear, previousClearAlpha)
  }

  dispose() {
    this.layerTarget.dispose()
    this.accumulationTarget.dispose()
    this.swapTarget.dispose()
    this.quad.geometry.dispose()
    this.material.dispose()
  }
}
