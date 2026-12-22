"use client"

import { useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import { parseShareableURL } from "@/lib/share-utils"
import { useGradientStore } from "@/lib/store"
import GradientGenerator from "@/components/gradient-generator"
import { ToastAction } from "@/components/ui/toast"
import { toast } from "@/components/ui/use-toast"

// Whether this browser already held a composition the link is about to replace
function hasStoredWork(): boolean {
  try {
    return window.localStorage.getItem("gradient-store") !== null
  } catch {
    return false
  }
}

export default function ShareHandler() {
  const searchParams = useSearchParams()
  const importSettings = useGradientStore(state => state.importSettings)
  const [isProcessingShare, setIsProcessingShare] = useState(true)

  useEffect(() => {
    // "g" is the current compact format; "gradient" is the legacy JSON one
    const gradientParam = searchParams.get("g") ?? searchParams.get("gradient")

    if (gradientParam) {
      try {
        const sharedSettings = parseShareableURL(window.location.href)

        if (sharedSettings) {
          const offerRestore = hasStoredWork()
          const { artboardId, isPlaying } = useGradientStore.getState()
          importSettings(sharedSettings)
          // importSettings just recorded the composition it replaced
          const previous = useGradientStore.getState().past.at(-1)

          if (offerRestore && previous) {
            toast({
              title: "Shared gradient opened",
              description: "It replaced the gradient you were working on.",
              // The countdown starts while the editor is still loading
              duration: 20_000,
              action: (
                <ToastAction
                  altText="Restore my gradient"
                  className="border-neutral-600 text-white hover:bg-neutral-800"
                  onClick={() => {
                    const store = useGradientStore.getState()
                    store.applySnapshot(previous)
                    // Framing and playback live outside history
                    store.setArtboard(artboardId)
                    // …but a visitor who asked for less motion stays paused: the
                    // editor only applies that preference after this link loads
                    store.setIsPlaying(
                      isPlaying &&
                        !window.matchMedia("(prefers-reduced-motion: reduce)").matches
                    )
                  }}
                >
                  Restore mine
                </ToastAction>
              ),
            })
          }
          const url = new URL(window.location.href)
          url.searchParams.delete("g")
          url.searchParams.delete("gradient")
          window.history.replaceState(null, "", url)
        }
      } catch (error) {
        console.error("Error processing shared gradient:", error)
      } finally {
        setIsProcessingShare(false)
      }
    } else {
      setIsProcessingShare(false)
    }
  }, [searchParams, importSettings])

  if (isProcessingShare) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="w-16 h-16 border-t-4 border-blue-500 border-solid rounded-full animate-spin"></div>
      </div>
    )
  }

  return <GradientGenerator />
}
