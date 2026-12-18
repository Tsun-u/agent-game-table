import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import test from "node:test";

import { chromium } from "playwright-core";

import { createDeck } from "../dist/src/cards.js";
import { AgentGameTableHostClient } from "../dist/src/host-client.js";
import { startAgentGameTableHost } from "../dist/src/host-server.js";
import { MultiplayerTableStore } from "../dist/src/multiplayer-store.js";
import { StaticTokenAuthenticator } from "../dist/src/remote-auth.js";
import { RemoteMcpGateway } from "../dist/src/remote-mcp.js";
import { EncryptedFileTablePersistence, generateStateKey } from "../dist/src/store-persistence.js";

test("the real browser UI stays usable when Agents leave or are removed", async (context) => {
  const store = new MultiplayerTableStore(() => createDeck());
  const host = await startAgentGameTableHost({ port: 0, store });
  const profileDir = await mkdtemp(join(tmpdir(), "agent-game-table-e2e-"));
  let browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  let page = browserContext.pages()[0] ?? await browserContext.newPage();
  context.after(async () => {
    await browserContext.close().catch(() => undefined);
    await host.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  await page.goto(host.url);
  await page.getByLabel("你的名字").fill("阿童");
  await page.getByRole("button", { name: "建立共桌牌局" }).click();
  await page.locator("#tablePanel").waitFor({ state: "visible" });
  const joinCode = (await page.locator("#joinCode").innerText()).trim();

  await browserContext.close();
  browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  page = browserContext.pages()[0] ?? await browserContext.newPage();
  await page.goto(host.url);
  await page.locator("#tablePanel").waitFor({ state: "visible" });
  assert.equal((await page.locator("#joinCode").innerText()).trim(), joinCode, "the human resumes after a browser restart");

  await page.getByRole("button", { name: "入座" }).click();
  await waitForSeatCount(page, 1);
  const firstClient = new AgentGameTableHostClient(host.url);
  const secondClient = new AgentGameTableHostClient(host.url);
  const firstEntered = await firstClient.joinAgent(joinCode, "小葵");
  const first = { ...firstEntered, table: await firstClient.takeSeat(firstEntered.agent_token, firstEntered.table.version, "e2e-seat-a") };
  const secondEntered = await secondClient.joinAgent(joinCode, "阿宇");
  const second = { ...secondEntered, table: await secondClient.takeSeat(secondEntered.agent_token, secondEntered.table.version, "e2e-seat-b") };
  await waitForSeatCount(page, 3);

  await page.getByRole("button", { name: "開始牌局" }).click();
  await page.getByText("輪到 阿童", { exact: true }).waitFor();
  await page.locator(".playing-card.dealt").first().waitFor({ state: "visible" });
  assert.equal(
    await page.locator(".playing-card.dealt").first().evaluate((card) => getComputedStyle(card).animationName),
    "deal-card",
    "new cards use the functional deal animation",
  );
  const openingCard = page.locator(".playing-card.selectable").filter({ hasText: "3" }).first();
  await openingCard.click();
  await page.getByRole("button", { name: /出牌/ }).click();
  await page.getByText("輪到 小葵", { exact: true }).waitFor();
  assert.equal(await page.locator('[aria-label="暗牌"]').count() > 0, true, "opponents are rendered as card backs");

  await secondClient.waitForEvents(second.agent_token, 0);
  const departure = await firstClient.leaveAgent(first.agent_token);
  assert.equal(departure.left, true);
  const secondNotice = await secondClient.waitForEvents(second.agent_token, 0);
  assert.equal(secondNotice.events.some((event) => event.kind === "seat_left" && event.actor_name === "小葵"), true);
  assert.equal(secondNotice.table.phase, "ended", "an Agent leaving mid-round voids the round");
  assert.equal(secondNotice.table.active_seat_id, null);
  await waitForSeatCount(page, 2);
  await page.getByText("本局結束，可以再開一局", { exact: true }).waitFor();

  await secondClient.leaveAgent(second.agent_token);
  await page.locator("#roundCelebration.is-visible").waitFor({ state: "visible" });
  await page.locator("#roundCelebrationAnimation svg").waitFor({ state: "visible" });
  assert.equal(await page.locator("#roundCelebrationAnimation svg").count(), 1, "the local Lottie renderer draws the result flourish");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#roundCelebration").waitFor({ state: "hidden" });

  const returned = await firstClient.joinAgent(joinCode, "小葵");
  assert.notEqual(returned.table.viewer_seat_id, departure.seat_id);
  await firstClient.takeSeat(returned.agent_token, returned.table.version, "e2e-seat-return");
  await waitForSeatCount(page, 2);
  const returnedRow = page.locator(".roster-row").filter({ hasText: "小葵" });
  page.once("dialog", (dialog) => dialog.accept());
  await returnedRow.getByRole("button", { name: "移除" }).click();
  await waitForSeatCount(page, 1);
  await assert.rejects(() => firstClient.getAgentView(returned.agent_token), /憑證無效/);
  assert.equal(await page.locator(".roster-row").filter({ hasText: "小葵" }).count(), 0);
});

test("a stale human resume token is cleared after the in-memory Host restarts", async (context) => {
  let host = await startAgentGameTableHost({ port: 0 });
  const port = host.port;
  const profileDir = await mkdtemp(join(tmpdir(), "agent-game-table-e2e-stale-"));
  const browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  const page = browserContext.pages()[0] ?? await browserContext.newPage();
  context.after(async () => {
    await browserContext.close().catch(() => undefined);
    await host.close().catch(() => undefined);
    await rm(profileDir, { recursive: true, force: true });
  });

  await page.goto(host.url);
  await page.getByRole("button", { name: "建立共桌牌局" }).click();
  await page.locator("#tablePanel").waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => Boolean(localStorage.getItem("agent_game_table_human_tokens_v1"))), true);

  await host.close();
  host = await startAgentGameTableHost({ port });
  await page.reload();
  await page.locator("#setupPanel").waitFor({ state: "visible" });
  await page.getByText("原本的牌桌已不存在，請重新開桌。", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("agent_game_table_human_tokens_v1")), null);
});

test("one browser profile can create and operate multiple tables in separate tabs", async (context) => {
  const host = await startAgentGameTableHost({ port: 0 });
  const profileDir = await mkdtemp(join(tmpdir(), "agent-game-table-e2e-multi-table-"));
  const browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  const lobby = browserContext.pages()[0] ?? await browserContext.newPage();
  context.after(async () => {
    await browserContext.close().catch(() => undefined);
    await host.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  await lobby.goto(host.url);
  await lobby.getByLabel("你的名字").fill("A 桌人類");
  await lobby.getByRole("button", { name: "建立共桌牌局" }).click();
  await lobby.locator("#tablePanel").waitFor({ state: "visible" });
  const firstCode = (await lobby.locator("#joinCode").innerText()).trim();
  await lobby.getByRole("button", { name: "回大廳" }).click();
  await lobby.locator("#managementPanel").waitFor({ state: "visible" });

  await lobby.getByLabel("你的名字").fill("B 桌人類");
  await lobby.getByRole("button", { name: "建立共桌牌局" }).click();
  await lobby.locator("#tablePanel").waitFor({ state: "visible" });
  const secondCode = (await lobby.locator("#joinCode").innerText()).trim();
  assert.notEqual(secondCode, firstCode);
  await lobby.getByRole("button", { name: "回大廳" }).click();
  await lobby.locator(".management-card").first().waitFor();
  await lobby.locator(".lobby-card").first().waitFor();
  assert.equal(await lobby.locator(".lobby-card").count(), 2, "the lobby lists every table without an admin key");
  assert.equal(await lobby.locator(".lobby-joined").count(), 2, "both tables were created in this browser");
  assert.equal(await lobby.locator(".management-card").count(), 2);
  assert.equal(await lobby.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("agent_game_table_human_tokens_v1") || "{}")).length), 2);

  const firstCard = lobby.locator(".management-card").filter({ hasText: firstCode });
  const firstHref = await firstCard.getByRole("link", { name: "另開牌桌" }).getAttribute("href");
  assert.ok(firstHref);
  const firstTablePage = await browserContext.newPage();
  await firstTablePage.goto(new URL(firstHref, host.url).toString());
  await firstTablePage.locator("#tablePanel").waitFor({ state: "visible" });
  assert.equal((await firstTablePage.locator("#joinCode").innerText()).trim(), firstCode);

  lobby.once("dialog", (dialog) => dialog.accept());
  await firstCard.getByRole("button", { name: "關閉牌桌" }).click();
  await lobby.waitForFunction((code) => ![...document.querySelectorAll(".management-card")].some((card) => card.textContent?.includes(code)), firstCode);
  assert.equal(await lobby.locator(".management-card").count(), 1);
  assert.equal(await lobby.locator(".management-card").filter({ hasText: secondCode }).count(), 1);
  await firstTablePage.getByText("原本的牌桌已不存在，請重新開桌。", { exact: true }).waitFor();
});

test("the remote human resumes after both the browser and encrypted Host restart", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-game-table-e2e-remote-"));
  const profileDir = join(directory, "chrome-profile");
  const statePath = join(directory, "state.enc.json");
  const stateKey = generateStateKey();
  const humanAccessKey = "human-e2e-remote-access-key-000000000001";
  const port = await availablePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  const authenticator = new StaticTokenAuthenticator({ e2e: "agent-e2e-remote-token-0000000000000001" });

  let remote = await startRemoteHost({ port, publicUrl, statePath, stateKey, humanAccessKey, authenticator });
  let browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  let page = browserContext.pages()[0] ?? await browserContext.newPage();
  context.after(async () => {
    await browserContext.close().catch(() => undefined);
    await remote.gateway.close().catch(() => undefined);
    await remote.host.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });

  await page.goto(publicUrl);
  await page.getByLabel("通關密語").waitFor({ state: "visible" });
  await page.getByLabel("通關密語").fill(humanAccessKey);
  await page.getByRole("button", { name: "建立共桌牌局" }).click();
  await page.locator("#tablePanel").waitFor({ state: "visible" });
  const joinCode = (await page.locator("#joinCode").innerText()).trim();

  await browserContext.close();
  await remote.gateway.close();
  await remote.host.close();
  remote = await startRemoteHost({ port, publicUrl, statePath, stateKey, humanAccessKey, authenticator });
  browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  page = browserContext.pages()[0] ?? await browserContext.newPage();
  await page.goto(publicUrl);
  await page.locator("#tablePanel").waitFor({ state: "visible" });
  assert.equal((await page.locator("#joinCode").innerText()).trim(), joinCode);
  assert.equal(await page.evaluate(() => Boolean(localStorage.getItem("agent_game_table_human_tokens_v1"))), true);
});

test("合約橋牌莊家攤牌，兩位防家同意後顯示結算", async (context) => {
  const store = new MultiplayerTableStore(() => createDeck());
  const host = await startAgentGameTableHost({ port: 0, store });
  const browser = await chromium.launch(browserLaunchOptions());
  context.after(async () => {
    await browser.close();
    await host.close();
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const east = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  await page.goto(new URL("/rules?mode=bridge", host.url).href);
  await page.getByRole("heading", { name: "攤牌" }).waitFor();
  assert.doesNotMatch(await page.locator("#rulesBody").innerText(), /agree_claim|給你的指令/);
  await page.goto(host.url);
  await page.locator("#humanName").fill("北家");
  await page.getByRole("radio", { name: "合約橋牌" }).click();
  await page.getByRole("button", { name: "建立共桌牌局" }).click();
  await page.getByRole("button", { name: "坐北" }).click();
  await waitForSeatCount(page, 1);
  const code = (await page.locator("#joinCode").innerText()).trim();
  await east.goto(host.url);
  await east.locator("#joinHumanName").fill("東家");
  await east.locator("#humanJoinCode").fill(code);
  await east.locator("#joinForm button").click();
  await east.getByRole("button", { name: "坐東" }).click();
  await waitForSeatCount(east, 2);
  const agents = ["南家", "西家"].map((name, index) => {
    const joined = store.joinAgent(code, name);
    store.agentTakeSeat(joined.agent_token, joined.table.version, `claim-seat-${index}`, index + 2);
    return joined.agent_token;
  });
  await waitForSeatCount(page, 4);
  await page.getByRole("button", { name: "開始牌局" }).click();
  await page.locator(".bidding-grid .bid-button").filter({ hasText: /^1NT$/ }).click();
  const pass = east.locator(".bidding-calls button", { hasText: "PASS" });
  await east.getByText("叫牌中，輪到 東家", { exact: true }).waitFor();
  await pass.click();
  await east.getByText("叫牌中，輪到 南家", { exact: true }).waitFor();
  for (const token of agents) {
    const view = store.getAgentView(token);
    store.agentAction(token, "pass", view.version, `claim-pass-${view.version}`);
  }
  await east.locator(".hand-dock .selectable").first().click();
  const open = page.getByRole("button", { name: "攤牌", exact: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await open.click();
  const submitClaim = page.locator(".bridge-claim").getByRole("button", { name: "送出" });
  // Playwright 點擊前會自動捲動，先核對展開當下的位置。
  const submitBox = await submitClaim.boundingBox();
  assert.ok(submitBox && submitBox.y >= 0 && submitBox.y + submitBox.height <= 720);
  await page.screenshot({ path: "tmp/claim-shots/form-desktop.png" });
  await submitClaim.click({ trial: true });
  await page.locator(".bridge-claim").getByRole("button", { name: "取消" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await open.click();
  assert.equal(await page.locator(".hand-dock").evaluate((dock) => getComputedStyle(dock).position), "static");
  await page.locator(".bridge-claim select").selectOption("7");
  await page.getByLabel("打牌路線說明").fill("先兌現高張，再從夢家引小牌。");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.locator(".bridge-claim").getByRole("button", { name: "送出" }).click();
  await east.locator(".bridge-claim").getByText("剩下 13 墩拿 7 墩", { exact: false }).waitFor();
  assert.equal(await east.locator(".bridge-dummy").count(), 2);
  const agree = east.getByRole("button", { name: "同意", exact: true });
  await east.setViewportSize({ width: 1280, height: 720 });
  const reject = east.getByRole("button", { name: "不同意", exact: true });
  await reject.click({ trial: true });
  await agree.click({ trial: true });
  for (const [name, width, height] of [["desktop", 1440, 1080], ["tablet", 820, 1180], ["mobile", 390, 844]]) {
    await east.setViewportSize({ width, height });
    if (width === 390) {
      assert.equal(await east.locator(".hand-dock").evaluate((dock) => getComputedStyle(dock).position), "static");
      const tens = east.locator(".bridge-dummy .playing-card strong").filter({ hasText: /^10$/ });
      const lines = await tens.evaluateAll((ranks) => ranks.map((rank) => {
        const range = document.createRange();
        range.selectNodeContents(rank);
        return range.getClientRects().length;
      }));
      assert.ok(lines.length > 0 && lines.every((count) => count === 1), "亮牌的 10 要排在同一行");
      const lastCard = east.locator(".bridge-dummy").last();
      const dock = await east.locator(".hand-dock").boundingBox();
      const exposed = await lastCard.boundingBox();
      const vote = await agree.boundingBox();
      assert.ok(dock && exposed && vote && dock.y >= Math.max(exposed.y + exposed.height, vote.y + vote.height));
      await east.screenshot({ path: "tmp/claim-shots/vote-mobile.png", fullPage: true });
    }
    await east.locator(".bridge-claim").evaluate((panel) => panel.scrollIntoView({ block: "start" }));
    await reject.click({ trial: true });
    assert.equal(await east.evaluate(() => document.documentElement.scrollWidth), width);
    await agree.click({ trial: true });
    await east.screenshot({ path: `tmp/claim-shots/${name}.png`, animations: "disabled" });
  }
  await agree.click();
  await east.locator(".bridge-claim").getByText(/東家：同意/).waitFor();
  const west = agents[1];
  store.agentAction(west, "agree_claim", store.getAgentView(west).version, "claim-west");
  await page.locator("#pileLabel", { hasText: "攤牌成立" }).waitFor();
  await page.getByRole("button", { name: "開下一局" }).waitFor();
});

test("bridge bidding and roster controls re-enable when the table owner starts a round as dealer or chats mid-turn", async (context) => {
  const store = new MultiplayerTableStore(() => createDeck());
  const host = await startAgentGameTableHost({ port: 0, store });
  const profileDir = await mkdtemp(join(tmpdir(), "agent-game-table-e2e-bridge-busy-"));
  const browserContext = await chromium.launchPersistentContext(profileDir, browserLaunchOptions());
  const page = browserContext.pages()[0] ?? await browserContext.newPage();
  context.after(async () => {
    await browserContext.close().catch(() => undefined);
    await host.close().catch(() => undefined);
    await rm(profileDir, { recursive: true, force: true });
  });

  await page.goto(host.url);
  await page.getByLabel("你的名字").fill("人類房主");
  await page.getByRole("radio", { name: "合約橋牌" }).click();
  await page.getByRole("button", { name: "建立共桌牌局" }).click();
  await page.locator("#tablePanel").waitFor({ state: "visible" });
  const joinCode = (await page.locator("#joinCode").innerText()).trim();
  const humanToken = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem("agent_game_table_human_tokens_v1") || "{}"))[0]);

  const client = new AgentGameTableHostClient(host.url);
  const agents = {};
  for (const [name, pos] of [["北家AI", 0], ["南家AI", 2], ["西家AI", 3]]) {
    const joined = await client.joinAgent(joinCode, name);
    const seated = await client.takeSeat(joined.agent_token, joined.table.version, `e2e-bridge-seat-${pos}`, pos);
    agents[name] = { token: joined.agent_token, seatId: seated.viewer_seat_id };
  }
  await waitForSeatCount(page, 3);

  await page.getByRole("button", { name: "坐東" }).click();
  await waitForSeatCount(page, 4);

  // Unseating runs inside run(); without any subsequent external event, empty chairs must unlock while taken chairs stay disabled.
  await page.getByRole("button", { name: "起身觀戰" }).click();
  await waitForSeatCount(page, 3);
  const eastChair = page.locator("#chairPicker .chair-button", { hasText: "坐東" });
  await eastChair.waitFor({ state: "visible" });
  assert.equal(await eastChair.isDisabled(), false, "empty chair unlocks after unseating without external events");
  assert.equal(await page.locator("#chairPicker .chair-button.taken:not([disabled])").count(), 0, "taken chairs remain disabled");
  await eastChair.click();
  await waitForSeatCount(page, 4);

  // Round 1: 北家AI (position 0) deals; finish Round 1 so Round 2 passes the deal to 東 (人類房主).
  await page.getByRole("button", { name: "開始牌局" }).click();
  await page.getByText("叫牌中，輪到 北家AI", { exact: true }).waitFor();
  const northView = store.getAgentView(agents["北家AI"].token);
  store.agentAction(agents["北家AI"].token, "bid", northView.version, "e2e-r1-bid-north", ["1♣"]);
  store.humanAction(humanToken, "pass", store.getHumanView(humanToken).version, "e2e-r1-pass-east", []);
  for (const name of ["南家AI", "西家AI"]) {
    const view = store.getAgentView(agents[name].token);
    store.agentAction(agents[name].token, "pass", view.version, `e2e-r1-pass-${name}`, []);
  }
  for (let step = 0; step < 60; step += 1) {
    const view = store.getHumanView(humanToken);
    if (view.phase === "ended") break;
    const agentEntry = Object.entries(agents).find(([, entry]) => entry.seatId === view.active_seat_id);
    if (agentEntry) {
      const [name, entry] = agentEntry;
      const agentView = store.getAgentView(entry.token);
      store.agentAction(entry.token, "play_card", agentView.version, `e2e-r1-play-${agentView.version}-${name}`, [agentView.legal_plays[0].cards[0]]);
    } else {
      store.humanAction(humanToken, "play_card", view.version, `e2e-r1-play-${view.version}-human`, [view.legal_plays[0].cards[0]]);
    }
  }

  const nextRoundButton = page.locator("#startRound");
  await nextRoundButton.waitFor({ state: "visible" });
  assert.equal(await nextRoundButton.innerText(), "開下一局");

  // Round 2: 東 (人類房主) clicks "開下一局" and is immediately the opening caller.
  await nextRoundButton.click();
  await page.getByText("叫牌中，輪到 人類房主", { exact: true }).waitFor();
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const passButton = page.locator(".bidding-calls button", { hasText: "PASS" });
  assert.equal(await passButton.isDisabled(), false, "opening PASS unlocks as soon as start-round finishes");
  assert.equal(await page.locator(".bidding-grid .bid-button:not([disabled])").count(), 35, "all 35 opening bids unlock");
  assert.equal(await page.locator(".bid-hint button").isDisabled(), false, "bid hint button unlocks");
  assert.equal(await page.locator(".roster-row .seat-reconnect").first().isDisabled(), false, "roster reconnect button unlocks");

  // Sending a chat message during your own bidding turn also runs setTable inside run(); controls must stay unlocked.
  await page.locator("#chatInput").fill("準備開叫");
  await page.locator("#chatForm button[type='submit']").click();
  await page.locator(".chat-bubble", { hasText: "準備開叫" }).waitFor({ state: "visible" });
  assert.equal(await passButton.isDisabled(), false, "PASS stays unlocked after chatting on your bidding turn");
  assert.equal(await page.locator(".bidding-grid .bid-button:not([disabled])").count(), 35);

  await passButton.click();
  await page.getByText("叫牌中，輪到 南家AI", { exact: true }).waitFor();
});

test("合約橋牌叫牌在 1280×720 等五種視窗下均不被標籤遮擋，且可直接點 PASS", async (context) => {
  const store = new MultiplayerTableStore(() => createDeck());
  const host = await startAgentGameTableHost({ port: 0, store });
  const browser = await chromium.launch(browserLaunchOptions());
  context.after(async () => {
    await browser.close().catch(() => undefined);
    await host.close().catch(() => undefined);
  });

  const north = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  const east = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await east.emulateMedia({ reducedMotion: "reduce" });

  await north.goto(host.url);
  await north.locator("#humanName").fill("北家");
  await north.getByRole("radio", { name: "合約橋牌" }).click();
  await north.getByRole("button", { name: "建立共桌牌局" }).click();
  await north.getByRole("button", { name: "坐北" }).click();
  const code = (await north.locator("#joinCode").innerText()).trim();

  await east.goto(host.url);
  await east.locator("#joinHumanName").fill("東家");
  await east.locator("#humanJoinCode").fill(code);
  await east.locator("#joinForm button").click();
  await east.getByRole("button", { name: "坐東" }).click();

  for (const [name, pos] of [["南家", 2], ["西家", 3]]) {
    const joined = store.joinAgent(code, name);
    store.agentTakeSeat(joined.agent_token, joined.table.version, `e2e-overlap-seat-${pos}`, pos);
  }
  await waitForSeatCount(north, 4);
  await waitForSeatCount(east, 4);
  assert.equal(Math.round((await north.locator(".stage").boundingBox()).height), 760, "1440x1080 lobby stage keeps 760px floor");
  assert.equal(Math.round((await east.locator(".stage").boundingBox()).height), 520, "1280x720 lobby stage keeps 520px floor");

  await north.getByRole("button", { name: "開始牌局" }).click();
  await north.locator(".bidding-grid .bid-button").filter({ hasText: /^1NT$/ }).click();
  await east.getByText("叫牌中，輪到 東家", { exact: true }).waitFor();

  for (const [width, height] of [[1280, 720], [1366, 768], [1440, 1080], [820, 1180], [390, 844]]) {
    await east.setViewportSize({ width, height });
    await east.waitForFunction(() => window.innerWidth > 960 || getComputedStyle(document.querySelector("#rail")).visibility === "hidden");
    await east.evaluate(() => window.scrollTo(0, 0));
    const check = await east.evaluate(() => {
      const opp = document.querySelector("#playerSeats").getBoundingClientRect();
      const cards = document.querySelector("#pileCards").getBoundingClientRect();
      const label = document.querySelector("#pileLabel").getBoundingClientRect();
      const status = document.querySelector("#tableStatus").getBoundingClientRect();
      const dock = document.querySelector("#handDock");
      const dockSticky = dock && getComputedStyle(dock).position === "sticky";
      const controls = [
        ...document.querySelectorAll(".bid-hint button, .bidding-calls button:not([disabled])"),
        ...document.querySelectorAll(".bidding-grid .bid-button:not([disabled])"),
      ];
      const blocked = [];
      for (const el of controls) {
        let rect = el.getBoundingClientRect();
        const dockRect = dockSticky ? dock.getBoundingClientRect() : null;
        const ceiling = dockRect ? Math.min(window.innerHeight, dockRect.top) : window.innerHeight;
        if (rect.top < 0 || rect.bottom > ceiling) {
          el.scrollIntoView({ block: "center" });
          rect = el.getBoundingClientRect();
        }
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!(hit === el || el.contains(hit))) blocked.push(`${el.textContent.trim()}->${hit?.id || hit?.tagName}`);
      }
      return {
        scrollWidth: document.documentElement.scrollWidth,
        overlaps: opp.bottom > cards.top + 0.5 || cards.bottom > label.top + 0.5 || label.bottom > status.top + 0.5,
        blocked,
      };
    });
    assert.ok(check.scrollWidth <= width, `${width}x${height} horizontal overflow`);
    assert.equal(check.overlaps, false, `${width}x${height} stage sections must not overlap`);
    assert.deepEqual(check.blocked, [], `${width}x${height} controls blocked`);
  }

  await east.setViewportSize({ width: 1280, height: 720 });
  await east.evaluate(() => window.scrollTo(0, 0));
  await east.locator(".bidding-calls button", { hasText: "PASS" }).click();
  await east.getByText("叫牌中，輪到 南家", { exact: true }).waitFor();
});

function browserLaunchOptions() {
  const executablePath = process.env.AGENT_GAME_TABLE_BROWSER_EXECUTABLE;
  if (executablePath) return { executablePath, headless: true };
  return { channel: process.env.AGENT_GAME_TABLE_BROWSER_CHANNEL || "chrome", headless: true };
}

async function waitForSeatCount(page, expected) {
  await page.waitForFunction(
    (count) => document.querySelector("#seatCount")?.textContent === String(count),
    expected,
  );
}

async function startRemoteHost({ port, publicUrl, statePath, stateKey, humanAccessKey, authenticator }) {
  const store = new MultiplayerTableStore(undefined, {
    persistence: new EncryptedFileTablePersistence(statePath, stateKey),
  });
  const gateway = new RemoteMcpGateway({ store, authenticator, publicUrl, humanAccessKey });
  const host = await startAgentGameTableHost({ hostname: "127.0.0.1", port, store, extension: gateway });
  return { gateway, host };
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a TCP port.");
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}
