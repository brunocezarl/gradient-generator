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
  type Pixels,
} from "./helpers"

const stack = {
  multiLayerMode: true,
  activeLayerId: "top",
  layers: [layer("top"), layer("bottom", { colorScheme: "neon", seed: [9, 9] })],
}

async function expectChanged(page: Page, before: Pixels) {
  const after = await expectFreshRender(page)
  expect(difference(before, after)).toBeGreaterThan(2)
  return after
}

test("turning layers on and off keeps the gradient on screen", async ({ page }) => {
  await openEditor(page, {
    isCustomMode: true,
    customStops: greenYellow,
    noiseScale: 2.5,
    flowIntensity: 0.6,
    thresholdMin: 0.2,
    thresholdMax: 0.5,
    seed: [12, 5],
  })
  const before = await canvasPixels(page)
  await openSection(page, "Layers")
  const toggle = page.getByRole("switch", { name: "Multi-layer Mode" })

  await toggle.click()
  await expect(page.getByRole("button", { name: "Add layer" })).toBeVisible()
  expect(difference(before, await expectFreshRender(page))).toBeLessThan(0.5)

  await toggle.click()
  await expect(page.getByRole("button", { name: "Add layer" })).toBeHidden()
  expect(difference(before, await expectFreshRender(page))).toBeLessThan(0.5)
})

for (const effect of ["none", "bloom", "ascii"]) {
  test(`adding a layer changes the image (effect: ${effect})`, async ({ page }) => {
    await openEditor(page, {
      multiLayerMode: true,
      layers: [layer("only")],
      activeLayerId: "only",
      effect,
    })
    await openSection(page, "Layers")
    const before = await canvasPixels(page)

    await page.getByRole("button", { name: "Add layer" }).click()
    await expectChanged(page, before)
  })
}

test("adding a layer while the animation plays keeps drawing", async ({ page }) => {
  await openEditor(page, { ...stack, layers: [layer("top")] })
  await openSection(page, "Layers")
  await page.getByRole("button", { name: "Play animation" }).click()
  await page.getByRole("button", { name: "Add layer" }).click()
  await expect.poll(async () => (await storedState(page)).layers.length).toBe(2)
  await page.waitForTimeout(500)
  expect(mean(await canvasPixels(page))).toBeGreaterThan(20)
})

test("hiding, showing, removing and undoing redraw the stack", async ({ page }) => {
  await openEditor(page, stack)
  await openSection(page, "Layers")
  const start = await canvasPixels(page)

  await page.getByRole("button", { name: "Hide layer" }).first().click()
  const withoutTop = await expectChanged(page, start)

  await page.getByRole("button", { name: "Show layer" }).click()
  await expectChanged(page, withoutTop)

  await page.getByRole("button", { name: "Remove layer" }).first().click()
  const removed = await expectChanged(page, start)
  expect(difference(removed, withoutTop)).toBeLessThan(0.5)

  await page.getByRole("button", { name: "Undo", exact: true }).click()
  const undone = await expectChanged(page, removed)
  expect(difference(undone, start)).toBeLessThan(0.5)
})

test("reordering layers changes which one is on top", async ({ page }) => {
  await openEditor(page, stack)
  await openSection(page, "Layers")
  const before = await canvasPixels(page)

  const handles = page.getByRole("button", { name: "Drag to reorder" })
  await handles.first().scrollIntoViewIfNeeded()
  const from = (await handles.nth(0).boundingBox())!
  const to = (await handles.nth(1).boundingBox())!
  await page.mouse.move(from.x + 5, from.y + 5)
  await page.mouse.down()
  await page.mouse.move(from.x + 5, from.y + 20, { steps: 4 })
  await page.mouse.move(to.x + 5, to.y + 10, { steps: 6 })
  await page.mouse.up()

  await expect
    .poll(async () => (await storedState(page)).layers.map((l: { id: string }) => l.id))
    .toEqual(["bottom", "top"])
  await expectChanged(page, before)
})

test("the exported image matches the canvas after adding a layer", async ({ page }) => {
  await openEditor(page, { ...stack, layers: [layer("top")] })
  await openSection(page, "Layers")
  await page.getByRole("button", { name: "Add layer" }).click()
  const onScreen = await expectFreshRender(page)

  await page.getByRole("button", { name: "Export Image" }).click()
  const downloading = page.waitForEvent("download")
  await page.getByRole("dialog").getByRole("button", { name: "Export", exact: true }).click()
  const stream = await (await downloading).createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)

  const exported = await page.evaluate(async (base64) => {
    const image = new Image()
    image.src = `data:image/png;base64,${base64}`
    await image.decode()
    const small = document.createElement("canvas")
    small.width = small.height = 64
    const context = small.getContext("2d")!
    context.drawImage(image, 0, 0, 64, 64)
    return Array.from(context.getImageData(0, 0, 64, 64).data).filter((_, i) => i % 4 !== 3)
  }, Buffer.concat(chunks).toString("base64"))

  // Rendered at another resolution, so close rather than equal
  expect(difference(exported, onScreen)).toBeLessThan(3)
})
