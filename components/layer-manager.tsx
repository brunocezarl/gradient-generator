"use client"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Slider } from "@/components/ui/slider"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Layers, Plus, Trash2, Eye, EyeOff, GripVertical } from "lucide-react"
import { useShallow } from "zustand/react/shallow"
import { getActiveLayer, useGradientStore } from "@/lib/store"
import { blendModes } from "@/lib/layer-utils"
import { TooltipHelp } from "@/components/tooltip-help"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from "@dnd-kit/core"
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { GradientLayer } from "@/lib/layer-utils"

// ─── Draggable layer item ──────────────────────────────────────────────────

interface SortableLayerItemProps {
  layer: GradientLayer
  index: number
  isActive: boolean
  onSelect: () => void
  onToggleVisibility: () => void
  onRemove: () => void
  canRemove: boolean
}

function SortableLayerItem({
  layer,
  index,
  isActive,
  onSelect,
  onToggleVisibility,
  onRemove,
  canRemove,
}: SortableLayerItemProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: layer.id })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  }

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`flex items-center gap-1 px-2 py-2 rounded-md cursor-pointer transition-colors ${
        isActive
          ? "bg-white/10 ring-1 ring-inset ring-white/10"
          : "bg-transparent hover:bg-white/5"
      }`}
      onClick={onSelect}
    >
      {/* Drag handle */}
      <button
        {...attributes}
        {...listeners}
        className="cursor-grab active:cursor-grabbing text-neutral-500 hover:text-neutral-300 mr-1 touch-none"
        onClick={(e) => e.stopPropagation()}
        title="Drag to reorder"
        aria-label="Drag to reorder"
      >
        <GripVertical className="h-3 w-3" />
      </button>

      {/* Visibility toggle */}
      <Button
        variant="ghost"
        size="icon"
        className="h-6 w-6 text-neutral-400 hover:text-white"
        onClick={(e) => {
          e.stopPropagation()
          onToggleVisibility()
        }}
        title={layer.visible ? "Hide layer" : "Show layer"}
        aria-label={layer.visible ? "Hide layer" : "Show layer"}
      >
        {layer.visible ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
      </Button>

      <div className="flex-1 mx-2 truncate">
        <span className="text-sm text-white">Layer {index + 1}</span>
      </div>

      {/* Remove */}
      <Button
        variant="ghost"
        size="icon"
        className="h-6 w-6 text-neutral-400 hover:text-red-500"
        onClick={(e) => {
          e.stopPropagation()
          onRemove()
        }}
        disabled={!canRemove}
        title="Remove layer"
        aria-label="Remove layer"
      >
        <Trash2 className="h-3 w-3" />
      </Button>
    </div>
  )
}

// ─── Main component ────────────────────────────────────────────────────────

export function LayerManager() {
  const {
    multiLayerMode,
    setMultiLayerMode,
    layers,
    activeLayerId,
    setActiveLayer,
    addLayer,
    removeLayer,
    updateLayer,
    reorderLayers,
  } = useGradientStore(
    useShallow((state) => ({
      multiLayerMode: state.multiLayerMode,
      setMultiLayerMode: state.setMultiLayerMode,
      layers: state.layers,
      activeLayerId: state.activeLayerId,
      setActiveLayer: state.setActiveLayer,
      addLayer: state.addLayer,
      removeLayer: state.removeLayer,
      updateLayer: state.updateLayer,
      reorderLayers: state.reorderLayers,
    }))
  )

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIndex = layers.findIndex((l) => l.id === active.id)
    const newIndex = layers.findIndex((l) => l.id === over.id)
    if (oldIndex === -1 || newIndex === -1) return
    const newOrder = arrayMove(layers, oldIndex, newIndex).map((l) => l.id)
    reorderLayers(newOrder)
  }

  if (!multiLayerMode) {
    return (
      <div>
        <div className="flex items-center justify-between">
          <div className="flex items-center">
            <Layers className="h-4 w-4 mr-2 text-neutral-400" />
            <Label className="text-white">Multi-layer Mode</Label>
            <TooltipHelp content="Turn on to build and manage several gradient layers." />
          </div>
          <Switch checked={multiLayerMode} onCheckedChange={setMultiLayerMode} aria-label="Multi-layer Mode" />
        </div>
      </div>
    )
  }

  const activeLayer = getActiveLayer({ multiLayerMode, layers, activeLayerId })

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center">
          <Layers className="h-4 w-4 mr-2 text-neutral-400" />
          <Label className="text-white">Multi-layer Mode</Label>
          <TooltipHelp content="Turn off to go back to a single layer." />
        </div>
        <Switch checked={multiLayerMode} onCheckedChange={setMultiLayerMode} aria-label="Multi-layer Mode" />
      </div>

      <div className="space-y-5">
        {/* Layer list with drag and drop */}
        <div className="rounded-lg border border-white/5 bg-neutral-900/60 p-2.5">
          <div className="flex justify-between items-center mb-2">
            <Label className="text-white">Layers</Label>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-neutral-400 hover:text-white"
              onClick={addLayer}
              title="Add layer"
              aria-label="Add layer"
            >
              <Plus className="h-4 w-4" />
            </Button>
          </div>

          <ScrollArea className="h-40 pr-2">
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              <SortableContext
                items={layers.map((l) => l.id)}
                strategy={verticalListSortingStrategy}
              >
                <div className="space-y-1">
                  {layers.map((layer, index) => (
                    <SortableLayerItem
                      key={layer.id}
                      layer={layer}
                      index={index}
                      isActive={layer.id === activeLayer?.id}
                      onSelect={() => setActiveLayer(layer.id)}
                      onToggleVisibility={() =>
                        updateLayer(layer.id, { visible: !layer.visible })
                      }
                      onRemove={() => removeLayer(layer.id)}
                      canRemove={layers.length > 1}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          </ScrollArea>
        </div>

        {/* Active layer settings */}
        {activeLayer && (
          <div className="space-y-3">
            <h4 className="text-sm font-medium text-white">
              Layer {layers.indexOf(activeLayer) + 1} in the stack
            </h4>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-white">
                  Opacity: {Math.round(activeLayer.opacity * 100)}%
                </Label>
              </div>
              <Slider
                value={[activeLayer.opacity]}
                min={0}
                max={1}
                step={0.01}
                thumbLabel="Layer opacity"
                onValueChange={(value) => updateLayer(activeLayer.id, { opacity: value[0] })}
              />
            </div>

            <div className="space-y-2">
              <Label className="text-white">Blend Mode</Label>
              <Select
                value={activeLayer.blendMode}
                onValueChange={(value) => updateLayer(activeLayer.id, { blendMode: value })}
              >
                <SelectTrigger className="bg-neutral-900 border-neutral-700 text-white">
                  <SelectValue placeholder="Pick a blend mode" />
                </SelectTrigger>
                <SelectContent className="bg-neutral-900 border-neutral-700 text-white">
                  {Object.entries(blendModes).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
