/**
 * Headless screenshots of the dashboard running on the MockAgentController (DEMO DATA).
 * Usage: npm run screenshots   (needs Chrome/Chromium; set CHROME_PATH to override)
 * Output: docs/screenshots/*.png
 */
import { existsSync, mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "playwright-core";
import { ChatService } from "../../src/server/chat/index.js";
import { createDashboardServer } from "../../src/server/http.js";
import { MockAgentController } from "../../src/server/mock/mockController.js";

const OUT = "docs/screenshots";
const candidates = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean) as string[];
const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) throw new Error("No Chrome/Chromium found; set CHROME_PATH");
mkdirSync(OUT, { recursive: true });

const ctrl = new MockAgentController({ logPath: "data/spread-log.jsonl", tickMs: 1000, seed: 133 });
const server = createDashboardServer({ controller: ctrl, chat: new ChatService(ctrl), demo: true, staticDir: "web/dist" });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });

async function chat(page: Page, msg: string): Promise<void> {
  const n = await page.locator(".msg-agent").count();
  await page.fill("#chat-input", msg);
  await page.press("#chat-input", "Enter");
  await page.waitForFunction((k) => document.querySelectorAll(".msg-agent").length > k, n);
}

try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  await page.goto(url);
  await page.waitForSelector("#decisions tr");
  await page.waitForTimeout(1500);
  await chat(page, "show pnl");
  await chat(page, "set slippage cap to 0.3%");
  await chat(page, "set max daily loss to 500");
  await chat(page, "why did you skip?");
  await page.waitForTimeout(3500); // let a few live ticks pick up the new slippage cap
  await page.locator("#decisions tr.drow").first().click();
  // hover the spread chart to show the crosshair tooltip
  const box = await page.locator("#chart-spread").boundingBox();
  if (box) await page.mouse.move(box.x + box.width * 0.72, box.y + box.height / 2);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/dashboard.png`, fullPage: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  const box2 = await page.locator("#chart-spread").boundingBox();
  if (box2) await page.mouse.move(box2.x + box2.width * 0.6, box2.y + box2.height / 2);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/dashboard-viewport.png` });
  await page.locator(".side").screenshot({ path: `${OUT}/chat-risk-panel.png` });
  await page.locator(".decisions-card").screenshot({ path: `${OUT}/decision-trail.png` });
  await page.locator(".trades-card").screenshot({ path: `${OUT}/trade-log.png` });

  await chat(page, "kill switch on");
  await page.waitForTimeout(1500);
  await page.mouse.move(5, 5);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${OUT}/kill-switch-on.png` });
  page.once("dialog", (d) => void d.accept());
  await page.click("#btn-kill"); // release via dashboard (chat may not release it)

  const narrow = await browser.newPage({ viewport: { width: 420, height: 900 }, deviceScaleFactor: 2 });
  await narrow.goto(url);
  await narrow.waitForSelector("#decisions tr");
  await narrow.waitForTimeout(800);
  await narrow.screenshot({ path: `${OUT}/mobile.png` });
  console.log(`screenshots written to ${OUT}/`);
} finally {
  await browser.close();
  ctrl.stop();
  server.closeAllConnections();
  server.close();
}
