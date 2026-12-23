import { expect, type Page } from "@playwright/test"

export type Pixels = number[]

export const greenYellow = [
  { color: [0, 0.6, 0.3], position: 0 },
  { color: [1, 0.9, 0.2], position: 1 },
]

export function layer(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    opacity: 1,
    blendMode: "normal",
    visible: true,
    colorScheme: "redBlue",
    isCustomMode: false,
    noiseScale: 1,
    flowIntensity: 0.3,
    thresholdMin: 0.3,
    thresholdMax: 0.7,
    seed: [0, 0],
    ...overrides,
  }
}

/** Opens the editor on a stored composition (or as a first visit, without one) */
export async function openEditor(page: Page, state?: Record<string, unknown>, url = "/") {
  if (state) {
    await page.goto("/icon.svg")
    await page.evaluate(
      (value) => localStorage.setItem("gradient-store", value),
      JSON.stringify({ state: { artboardId: "square", grainAmount: 0, ...state }, version: 1 })
    )
  }
  await page.goto(url)
  // The first page of a cold browser compiles the shaders in software, which
  // takes several seconds with other workers doing the same
  await expect.poll(() => brightness(page), { timeout: 20_000 }).toBeGreaterThan(5)
}

export async function storedState(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("gradient-store")!).state)
}

/** The image on the artboard, reduced to 64×64 RGB */
export async function canvasPixels(page: Page): Promise<Pixels> {
  return page.evaluate(() => {
    const source = document.querySelector("canvas")
    if (!source || source.width === 0) return []
    const small = document.createElement("canvas")
    small.width = small.height = 64
    const context = small.getContext("2d")!
    context.drawImage(source, 0, 0, 64, 64)
    return Array.from(context.getImageData(0, 0, 64, 64).data).filter((_, i) => i % 4 !== 3)
  })
}

export function mean(pixels: Pixels): number {
  return pixels.length ? pixels.reduce((sum, value) => sum + value, 0) / pixels.length : 0
}

const brightness = async (page: Page) => mean(await canvasPixels(page))

/** Mean absolute difference per channel, 0-255 */
export function difference(a: Pixels, b: Pixels): number {
  if (a.length === 0 || a.length !== b.length) return Infinity
  return a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / a.length
}

/**
 * The live canvas has to show what a freshly opened editor draws from the same
 * stored composition. Returns that reference image.
 */
export async function expectFreshRender(page: Page): Promise<Pixels> {
  const fresh = await page.context().newPage()
  await openEditor(fresh)
  // Two equal reads in a row: the canvas has settled at its final size
  let reference: Pixels = []
  await expect
    .poll(async () => {
      const previous = reference
      reference = await canvasPixels(fresh)
      return difference(previous, reference)
    })
    .toBe(0)
  await fresh.close()

  await expect
    .poll(async () => difference(await canvasPixels(page), reference))
    .toBeLessThan(0.5)
  return reference
}

export async function openSection(page: Page, name: string) {
  await page.locator("#editor-controls").getByRole("button", { name, exact: true }).click()
}
