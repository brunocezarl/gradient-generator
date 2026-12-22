import { expect, test } from "@playwright/test"
import {
  canvasPixels,
  difference,
  expectFreshRender,
  greenYellow,
  layer,
  openEditor,
  storedState,
} from "./helpers"

const mine = {
  isCustomMode: true,
  customStops: greenYellow,
  noiseScale: 4.2,
  artboardId: "square",
}

test("typing in an open select picks an option instead of firing shortcuts", async ({ page }) => {
  await openEditor(page, mine)
  const downloads: string[] = []
  page.on("download", (download) => downloads.push(download.suggestedFilename()))

  const select = page.getByRole("combobox", { name: "Artboard" })
  await select.click()
  await expect(page.getByRole("listbox")).toBeVisible()
  await page.keyboard.press("s")
  await page.keyboard.press("r")
  await page.keyboard.press("Escape")
  await expect(select).toBeFocused()
  await page.keyboard.press("s")
  await page.keyboard.press("r")
  await page.waitForTimeout(1000)

  expect(downloads).toEqual([])
  expect((await storedState(page)).noiseScale).toBe(4.2)
})

test("shortcuts still work outside of lists", async ({ page }) => {
  await openEditor(page, mine)
  await page.keyboard.press("r")
  await expect.poll(async () => (await storedState(page)).noiseScale).toBe(0.6)
})

test.describe("opening a shared link", () => {
  const link = async (page: import("@playwright/test").Page) => {
    await openEditor(page, { colorScheme: "neon", noiseScale: 1.5, artboardId: "story" })
    await page.getByRole("button", { name: "Share", exact: true }).click()
    return page.locator("#share-url").inputValue()
  }

  test("offers the replaced work back, framing and layers included", async ({ page }) => {
    const url = await link(page)
    const work = {
      ...mine,
      multiLayerMode: true,
      layers: [layer("a", { opacity: 0.5, noiseScale: 3 }), layer("b", { colorScheme: "neon" })],
      activeLayerId: "a",
    }
    await openEditor(page, work)
    const before = await expectFreshRender(page)

    await openEditor(page, undefined, url)
    expect(await storedState(page)).toMatchObject({ noiseScale: 1.5, artboardId: "story" })

    await page.getByRole("button", { name: "Restore mine" }).click()
    await expect.poll(() => storedState(page)).toMatchObject(work)
    expect(difference(before, await expectFreshRender(page))).toBeLessThan(0.5)
  })

  test("can be undone from the toolbar", async ({ page }) => {
    const url = await link(page)
    await openEditor(page, mine)
    await openEditor(page, undefined, url)
    await page.getByRole("button", { name: "Undo", exact: true }).click()
    await expect.poll(async () => (await storedState(page)).noiseScale).toBe(4.2)
  })

  test("stays quiet for a first visit", async ({ page, browser, baseURL }) => {
    const url = await link(page)
    const context = await browser.newContext({ baseURL, reducedMotion: "reduce" })
    const visitor = await context.newPage()
    await openEditor(visitor, undefined, url)
    expect((await canvasPixels(visitor)).length).toBeGreaterThan(0)
    await expect(visitor.getByText("Shared gradient opened")).toHaveCount(0)
    await context.close()
  })
})
