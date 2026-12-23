// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest"
import { renderHook } from "@testing-library/react"
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts"

function createHandlers() {
  return {
    onPlayPause: vi.fn(),
    onReset: vi.fn(),
    onFullscreen: vi.fn(),
    onSave: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
  }
}

function press(key: string, modifiers: Partial<KeyboardEventInit> = {}, target: EventTarget = window) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  })
  target.dispatchEvent(event)
  return event
}

describe("useKeyboardShortcuts", () => {
  let handlers: ReturnType<typeof createHandlers>

  beforeEach(() => {
    handlers = createHandlers()
    document.body.innerHTML = ""
  })

  it("space triggers play/pause and prevents page scroll", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    const event = press(" ")
    expect(handlers.onPlayPause).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it("space is left to a focused control instead of toggling playback", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    const button = document.createElement("button")
    const toggle = document.createElement("span")
    toggle.setAttribute("role", "switch")
    document.body.append(button, toggle)

    const onButton = press(" ", {}, button)
    press(" ", {}, toggle)

    expect(handlers.onPlayPause).not.toHaveBeenCalled()
    // Not prevented: the browser still has to activate the control
    expect(onButton.defaultPrevented).toBe(false)
  })

  it("r/f/s trigger reset, full screen and save (uppercase too)", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    press("r")
    press("R")
    press("f")
    press("S")
    expect(handlers.onReset).toHaveBeenCalledTimes(2)
    expect(handlers.onFullscreen).toHaveBeenCalledTimes(1)
    expect(handlers.onSave).toHaveBeenCalledTimes(1)
  })

  it("Ctrl+Z and Cmd+Z trigger undo", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    const ctrlZ = press("z", { ctrlKey: true })
    press("z", { metaKey: true })
    expect(handlers.onUndo).toHaveBeenCalledTimes(2)
    expect(ctrlZ.defaultPrevented).toBe(true)
  })

  it("Ctrl+Y and Ctrl+Shift+Z trigger redo", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    press("y", { ctrlKey: true })
    press("z", { ctrlKey: true, shiftKey: true })
    expect(handlers.onRedo).toHaveBeenCalledTimes(2)
    expect(handlers.onUndo).not.toHaveBeenCalled()
  })

  it("ignores other Ctrl shortcuts (e.g. the browser's Ctrl+S)", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    press("s", { ctrlKey: true })
    press("r", { ctrlKey: true })
    expect(handlers.onSave).not.toHaveBeenCalled()
    expect(handlers.onReset).not.toHaveBeenCalled()
  })

  it.each(["combobox", "listbox", "menu"])("leaves typed letters to a %s", (role) => {
    renderHook(() => useKeyboardShortcuts(handlers))
    const list = document.createElement("div")
    list.setAttribute("role", role)
    const option = document.createElement("div")
    list.append(option)
    document.body.append(list)

    press("s", {}, option)
    press("r", {}, list)
    press("f", {}, list)
    expect(handlers.onSave).not.toHaveBeenCalled()
    expect(handlers.onReset).not.toHaveBeenCalled()
    expect(handlers.onFullscreen).not.toHaveBeenCalled()

    // Focus sits on the trigger right after a choice: undo has to work there
    press("z", { ctrlKey: true }, list)
    expect(handlers.onUndo).toHaveBeenCalledTimes(1)
  })

  it("ignores keys while focus is in a text field", () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    const input = document.createElement("input")
    const textarea = document.createElement("textarea")
    document.body.append(input, textarea)

    press(" ", {}, input)
    press("r", {}, textarea)
    press("z", { ctrlKey: true }, input)

    expect(handlers.onPlayPause).not.toHaveBeenCalled()
    expect(handlers.onReset).not.toHaveBeenCalled()
    expect(handlers.onUndo).not.toHaveBeenCalled()
  })

  it("remove o listener ao desmontar", () => {
    const { unmount } = renderHook(() => useKeyboardShortcuts(handlers))
    unmount()
    press(" ")
    expect(handlers.onPlayPause).not.toHaveBeenCalled()
  })
})

 it("leaves keys inside a dialog to its controls", () => {
   const handlers = createHandlers()
   renderHook(() => useKeyboardShortcuts(handlers))
   const dialog = document.createElement("div")
   dialog.setAttribute("role", "dialog")
   const button = document.createElement("button")
   dialog.appendChild(button)
   document.body.appendChild(dialog)
   const event = press(" ", {}, button)
   press("r", {}, button)
   expect(handlers.onPlayPause).not.toHaveBeenCalled()
   expect(handlers.onReset).not.toHaveBeenCalled()
   expect(event.defaultPrevented).toBe(false)
   dialog.remove()
 })
