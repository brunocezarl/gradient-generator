import { expect, test, type Page } from "@playwright/test"
import {
  canvasPixels,
  difference,
  expectFreshRender,
  greenYellow,
  layer,
  mean,
  openEditor,
  openSection,
  storedState,
} from "./helpers"

const stack = {
  multiLayerMode: true,
  activeLayerId: "top",
  layers: [
    layer("top", { opacity: 0.4, noiseScale: 1.4 }),
    layer("bottom", { colorScheme: "neon", noiseScale: 2.2, seed: [9, 9] }),
  ],
}

const layers = async (page: Page) => (await storedState(page)).layers
const noise = (page: Page) => page.getByRole("slider", { name: "Noise scale" })

/** The preset thumbnail over the square the artboard shows, as canvasPixels reads it */
async function thumbnailPixels(page: Page, preset: string) {
  const image = page.getByRole("button", { name: `Apply preset ${preset}` }).locator("div").first()
  await expect(image).toHaveAttribute("style", /data:image\/png/)
  return image.evaluate(async (element) => {
    const source = new Image()
    source.src = getComputedStyle(element).backgroundImage.slice(5, -2)
    await source.decode()
    const small = document.createElement("canvas")
    small.width = small.height = 64
    const context = small.getContext("2d")!
    const side = source.height
    context.drawImage(source, (source.width - side) / 2, 0, side, side, 0, 0, 64, 64)
    return Array.from(context.getImageData(0, 0, 64, 64).data).filter((_, i) => i % 4 !== 3)
  })
}

async function savePreset(page: Page, name: string) {
  await page.getByRole("button", { name: "Save current" }).click()
  await page.getByLabel("Preset name").fill(name)
  await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click()
}

test("the panel edits the layer picked at its top", async ({ page }) => {
  await openEditor(page, stack)
  await openSection(page, "Shape")
  const [top] = await layers(page)
  await expect(noise(page)).toHaveAttribute("aria-valuenow", "1.4")

  await page.getByRole("button", { name: "Edit layer 2" }).click()
  await expect(noise(page)).toHaveAttribute("aria-valuenow", "2.2")
  await expect(page.getByLabel("Layer being edited")).toContainText("Editing Layer 2")

  const controls = page.locator("#editor-controls")
  const steps: [string, () => Promise<void>][] = [
    ["noise scale", () => noise(page).press("PageUp")],
    ["threshold", () => page.getByRole("slider", { name: "Threshold maximum" }).press("Home")],
    ["roll shape", () => controls.getByRole("button", { name: "Roll Shape" }).click()],
    ["randomize", () => page.getByRole("button", { name: "Randomize Layer 2" }).click()],
  ]
  for (const [name, act] of steps) {
    const before = await canvasPixels(page)
    await act()
    const after = await expectFreshRender(page)
    expect(difference(before, after), name).toBeGreaterThan(0.5)
  }

  expect((await layers(page))[0]).toEqual(top)
})

test("each layer has its own palette", async ({ page }) => {
  await openEditor(page, stack)
  await page.getByRole("button", { name: "Edit layer 2" }).click()
  await page.getByRole("button", { name: "Edit Colors" }).click()
  const before = await canvasPixels(page)
  await page.getByLabel("Stop 2 position in percent").fill("90")
  expect(difference(before, await expectFreshRender(page))).toBeGreaterThan(0.5)

  await page.getByRole("button", { name: "Edit layer 1" }).click()
  await expect(page.getByRole("switch", { name: "Custom Mode" })).not.toBeChecked()
  expect(await layers(page)).toMatchObject([
    { colorScheme: "redBlue", isCustomMode: false },
    { isCustomMode: true, customStops: [{ position: 0 }, { position: 0.9 }, { position: 1 }] },
  ])
})

test("a hidden layer says why edits do not show", async ({ page }) => {
  const [top, bottom] = stack.layers
  await openEditor(page, { ...stack, layers: [{ ...top, visible: false }, bottom] })
  await expect(page.getByText("Hidden layer: edits will not show")).toBeVisible()
  await page.getByRole("button", { name: "Show", exact: true }).click()
  await expect(page.getByText("Hidden layer: edits will not show")).toBeHidden()
  expect((await layers(page))[0].visible).toBe(true)
})

test("a preset thumbnail shows the composition, not the scene behind it", async ({ page }) => {
  await openEditor(page, { ...stack, isCustomMode: true, customStops: greenYellow })
  await openSection(page, "Presets")
  await savePreset(page, "Stack")
  const onScreen = await canvasPixels(page)
  expect(difference(await thumbnailPixels(page, "Stack"), onScreen)).toBeLessThan(2)

  // Only the layers change between the two presets
  await openSection(page, "Layers")
  await page.getByRole("button", { name: "Hide layer" }).last().click()
  await savePreset(page, "Top only")
  const topOnly = await thumbnailPixels(page, "Top only")
  expect(difference(topOnly, await expectFreshRender(page))).toBeLessThan(2)
  expect(difference(topOnly, onScreen)).toBeGreaterThan(10)
})

test("a layered preset thumbnail includes the effect", async ({ page }) => {
  await openEditor(page, { ...stack, effect: "bloom" })
  await openSection(page, "Presets")
  await savePreset(page, "Glow")
  await openSection(page, "Finish · Effects")
  await page.getByRole("button", { name: "None", exact: true }).click()
  await savePreset(page, "Plain")

  // The halo is weaker at thumbnail size, with or without layers, so this checks
  // that the light is added rather than how much of it
  const plain = await thumbnailPixels(page, "Plain")
  expect(mean(await thumbnailPixels(page, "Glow"))).toBeGreaterThan(mean(plain) + 20)
})

test("tokens carry the colors of the selected layer", async ({ page }) => {
  const [top, bottom] = stack.layers
  await openEditor(page, {
    ...stack,
    layers: [top, { ...bottom, isCustomMode: true, customStops: greenYellow }],
  })
  const tokens = page.getByRole("dialog").locator("pre")
  await page.getByRole("button", { name: "Export Image" }).click()
  await expect(tokens).toContainText(/#e61a1a/i)
  await page.keyboard.press("Escape")

  await page.getByRole("button", { name: "Edit layer 2" }).click()
  await page.getByRole("button", { name: "Export Image" }).click()
  await expect(tokens).toContainText(/#00994d/i)
  await expect(page.getByRole("dialog")).toContainText("Colors of Layer 2")
})

test("previewing a custom preset gives everything back", async ({ page }) => {
  await openEditor(page, stack)
  const { layers: before, speed } = await storedState(page)
  await openSection(page, "Presets")
  await page.getByRole("button", { name: "Animation Presets" }).click()
  await page.getByRole("tab", { name: "Custom" }).click()
  await page.getByRole("slider", { name: "Preset speed" }).press("End")

  await page.getByRole("button", { name: "Preview (5s)" }).click()
  await expect.poll(async () => (await layers(page))[0].noiseScale).toBe(2)
  await page.getByRole("button", { name: "Stop preview" }).click()

  await expect.poll(() => storedState(page)).toMatchObject({ layers: before, speed })
  await page.keyboard.press("Escape")
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled()
})

test("an edit right after a preview can be undone", async ({ page }) => {
  // A stopped clock: the edit always falls in the window that merges quick edits
  await page.addInitScript(() => {
    const start = Date.now()
    Date.now = () => start
  })
  await openEditor(page, stack)
  await openSection(page, "Presets")
  await page.getByRole("button", { name: "Animation Presets" }).click()
  await page.getByRole("tab", { name: "Custom" }).click()
  await page.getByRole("button", { name: "Preview (5s)" }).click()
  await page.getByRole("button", { name: "Stop preview" }).click()
  await page.keyboard.press("Escape")

  // The last value the preview sets, and so the control its history ended on
  await openSection(page, "Shape")
  await page.getByRole("slider", { name: "Threshold maximum" }).press("End")
  await expect.poll(async () => (await layers(page))[0].thresholdMax).not.toBe(0.7)
  await page.getByRole("button", { name: "Undo", exact: true }).click()
  await expect.poll(async () => (await layers(page))[0].thresholdMax).toBe(0.7)
})

test("a preset picked during a preview stays", async ({ page }) => {
  await openEditor(page, stack)
  await openSection(page, "Presets")
  await page.getByRole("button", { name: "Animation Presets" }).click()
  await page.getByRole("tab", { name: "Custom" }).click()
  await page.getByRole("button", { name: "Preview (5s)" }).click()
  await page.getByRole("tab", { name: "Presets" }).click()
  await page.getByRole("heading", { name: "Chaotic" }).click()

  // Past the end of the preview
  await page.waitForTimeout(5500)
  expect(await storedState(page)).toMatchObject({
    speed: 2.5,
    layers: [{ noiseScale: 4, colorScheme: "multiColor" }, stack.layers[1]],
  })
})
