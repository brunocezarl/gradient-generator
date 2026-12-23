"use client"

import { Eye } from "lucide-react"
import { useShallow } from "zustand/react/shallow"
import { Button } from "@/components/ui/button"
import { GradientSwatch } from "@/components/gradient-swatch"
import { TooltipHelp } from "@/components/tooltip-help"
import { getActiveLayer, resolveLayerStops, useGradientStore } from "@/lib/store"

/** "Layer 2" while the controls act on a layer; null in the single-layer scene */
export function useEditedLayerName(): string | null {
  return useGradientStore((state) => {
    const layer = getActiveLayer(state)
    return layer ? `Layer ${state.layers.indexOf(layer) + 1}` : null
  })
}

/** What "Restore Defaults" just did, for its toast */
export function resetDescription(layerName: string | null): string {
  return layerName
    ? `${layerName} and the shared settings are back to their defaults. Other layers were kept.`
    : "Every setting is back to its default value."
}

/**
 * Says which layer the controls below are editing, and switches it. It sticks to
 * the top of the panel: the color and shape sections are taller than the panel,
 * and the layer list lives further down.
 */
export function LayerTarget() {
  const { multiLayerMode, layers, activeLayerId, colorSchemes, blendSpace } = useGradientStore(
    useShallow((state) => ({
      multiLayerMode: state.multiLayerMode,
      layers: state.layers,
      activeLayerId: state.activeLayerId,
      colorSchemes: state.colorSchemes,
      blendSpace: state.blendSpace,
    }))
  )
  const setActiveLayer = useGradientStore((state) => state.setActiveLayer)
  const updateLayer = useGradientStore((state) => state.updateLayer)
  const name = useEditedLayerName()

  const active = getActiveLayer({ multiLayerMode, layers, activeLayerId })
  if (!active) return null

  return (
    <section
      aria-label="Layer being edited"
      className="sticky top-0 z-10 -mx-4 border-b border-neutral-800/80 bg-neutral-950 px-4 py-2"
    >
      <div className="flex items-center gap-2">
        <p className="shrink-0 text-xs text-neutral-400" aria-live="polite">
          Editing <span className="font-medium text-white">{name}</span>
        </p>
        <TooltipHelp
          side="bottom"
          content="Color, shape, flow and Randomize act on this layer. Blend space, complexity, speed, finish and adjustments are shared by all of them."
        />
        {layers.length > 1 && (
          <div className="ml-auto flex min-w-0 gap-1.5 overflow-x-auto p-0.5">
            {layers.map((layer, index) => (
              <button
                key={layer.id}
                type="button"
                onClick={() => setActiveLayer(layer.id)}
                aria-pressed={layer.id === active.id}
                aria-label={`Edit layer ${index + 1}`}
                title={`Edit layer ${index + 1}`}
                className={`relative h-6 w-8 shrink-0 overflow-hidden rounded ring-1 transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 ${
                  layer.id === active.id ? "ring-2 ring-white" : "ring-white/20 hover:ring-white/50"
                }`}
              >
                <GradientSwatch
                  stops={resolveLayerStops(layer, colorSchemes)}
                  blendSpace={blendSpace}
                  className={`h-full w-full rounded-none ${layer.visible ? "" : "opacity-30"}`}
                />
                <span className="absolute bottom-0 right-0 rounded-tl bg-black/70 px-1 text-[10px] leading-3 text-white">
                  {index + 1}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Without this, dragging a slider that changes nothing on screen looks broken */}
      {!active.visible && (
        <div className="mt-1 flex items-center justify-between text-xs text-amber-300">
          Hidden layer: edits will not show.
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-neutral-200 hover:text-white"
            onClick={() => updateLayer(active.id, { visible: true })}
          >
            <Eye className="mr-1 h-3 w-3" />
            Show
          </Button>
        </div>
      )}
    </section>
  )
}

/** Marks a control that sits among the layer's own but changes every layer */
export function SharedByLayers() {
  const multiLayerMode = useGradientStore((state) => state.multiLayerMode)
  if (!multiLayerMode) return null
  return <span className="ml-auto text-[11px] text-neutral-400">All layers</span>
}
