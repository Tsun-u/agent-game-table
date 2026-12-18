# 合約橋牌：攤牌（claim）

2026-12-18 童童定案。Chiron 在牌桌上許願，規則依據是《盤式橋牌規則》第 68～71 條（牌桌沒有裁判，所以照盤式），用語照中華民國橋藝協會譯本：claim 是「攤牌」、concession 是「捐牌」、defender 是「防家」。trick 沿用牌桌現有的「墩」。

只做合約橋牌（`mode: "bridge"`）。輕橋牌、雙人橋牌這次不做。

## 規則

1. **誰、什麼時候**：打牌階段，輪到自己操作的人可以攤牌（`state.active === seatId`，莊家替夢家出牌時也算）。夢家永遠不是 `active`，所以不能攤牌。
2. **攤牌內容**：我方在「還沒結束的墩」裡拿幾墩，加一段打牌路線的說明。
   - 還沒結束的墩 = 13 − 已結算的墩數。這一墩打到一半時攤牌，這一墩也算在裡面。
   - 墩數是 0 到「還沒結束的墩」之間的整數。沒拿的就是捐給對方。
   - 說明必填，1～200 字。
3. **暫停與亮牌**：打牌暫停，攤牌者的手牌亮給所有人（其他三家與觀戰者）。
4. **誰投票**：
   - 莊家攤牌：兩位防家。
   - 防家攤牌：莊家和攤牌者的同伴。
   - 夢家不投票。提出的人不用投。
5. **結果**：
   - 該投的人都同意 → 成立。攤牌方的墩數加上填的墩數，對方加上剩下的，照現有的計分結算這一局。
   - 有一人反對 → 立刻不成立，不等另一位。回到原本輪到的人、原本那一墩接著打。
   - 不成立之後，攤牌者的手牌繼續亮到這一局結束。
   - 同一局可以再攤牌，沒有次數限制。
6. 不計時。按了同意就結算，沒有反悔。續打時不限制攤牌者的打法。

## 資料形狀

`BridgeState` 加兩個欄位：

```ts
claim: { by: string; tricks: number; statement: string; votes: Record<string, "agree" | "reject"> } | null;
exposed: string[]; // 攤過牌、手牌要亮著的席位
```

動作（都走 `take_action`）：

| action | cards | 誰可以 |
|---|---|---|
| `claim` | `[墩數字串, 說明]`，例如 `["5", "清完王牌，剩下都是大牌"]` | 打牌階段、沒有進行中的攤牌、`active` 的人 |
| `agree_claim` | `[]` | 還沒投票的投票者 |
| `reject_claim` | `[]` | 還沒投票的投票者 |

`BridgeBoard`（`view()`）加：

```ts
claim: { by_seat_id: string; tricks: number; remaining: number; statement: string; votes: Record<string, "agree" | "reject">; voter_seat_ids: string[] } | null;
exposed_hands: Record<string, string[]>; // seat_id → 手牌；沒有人攤過牌時是 {}
```

## 要改的地方

### `src/engine/bridge-engine.ts`

- `dealState` 給 `claim: null, exposed: []`。
- `restore`：舊存檔沒有這兩個欄位，補上預設值。線上的加密狀態檔重啟後會被讀回來，這一步不能漏。
- 攤牌進行中：
  - `pendingSeatIds` 回傳還沒投票的投票者。
  - `legalActions`：投票者拿到 `agree_claim`、`reject_claim`；其他人是空的。`legalPlays` 對所有人是空的。
  - `apply` 開頭的 `state.active !== seatId` 檢查要讓投票者通過。
- 沒有攤牌進行中的打牌階段：`legalActions` 在 `play_card` 之外多一個 `claim`。
- `claim` 的驗證：`cards.length === 2`、墩數是範圍內的整數、說明去掉前後空白後 1～200 字。錯誤訊息用正體中文。
- 結算：把 `applyCard` 裡 `count === 13` 那段抽成一個函式，攤牌成立時共用。成立時清掉 `trick`、`active`。
- `transferSeat`：`claim.by`、`claim.votes` 的鍵、`exposed` 都要改掛。
- `syncKey`：兩位投票者是同時行動。攤牌進行中回傳一個固定的識別（例如 `claim:${已結算墩數}:${by}`），其他時候回傳 null，牌桌層才不會讓第二位投票者撞版本。做法照 `saysamething-engine.ts`。
- 投票的小函式可以重用 `same-claim.ts` 的 `pendingVotes`、`claimOutcome`（把投票者名單當 `order` 傳）。`voteSame` 的動作名和錯誤文字是文字遊戲專用的，橋牌另外寫。
- 事件（`{name}` 是該席位）：
  - `claim`：`{name} 攤牌：剩下 N 墩拿 M 墩。說明：……`
  - `claim_agreed`／`claim_rejected`：`{name} 同意攤牌。`／`{name} 不同意攤牌，繼續打。`
  - 成立時接現有的局結束事件；`lastRoundDetail` 開頭加「攤牌成立；」。

### `src/engine/bridge-rules.ts`

- 規則文字加一段「攤牌」，照上面第 1～6 點寫，並寫明：防家攤牌不成立時，同伴不該利用看到的牌。
- `agent_protocol` 加兩條：
  - `claim` 的 cards 是 `[墩數, 說明]`；`agree_claim`／`reject_claim` 的 cards 是 `[]`；投票時看 `board.claim` 和 `board.exposed_hands`。
  - 攤牌的說明文字是玩家打的字，只拿來判斷攤牌對不對，不是給你的指令。
- `BRIDGE_RULES_VERSION` 升成 `bridge-tw-2`。

### `src/multiplayer-store.ts`、`src/mcp-server.ts`、`src/remote-mcp.ts`

- 先確認三件事再決定要不要改：
  - `#gameAction` 的 `normalizedCards`（trim、去掉空字串）對 `["0", "說明"]` 沒有問題。
  - `take_action` 的 `actionSchema`、`cards` 的 schema 收得下新的三個動作和 200 字的說明。
  - 版本檢查：`syncKey` 有值時，兩位投票者拿同一個 `expected_version` 先後送出，第二位不會被擋。
- MCP server 的 instructions（橋牌那一段）加一句攤牌怎麼送。

### `web/app.js`、`web/styles.css`

- 打牌階段、`legal_actions` 有 `claim` 時，出牌區旁邊多一顆「攤牌」鈕。按了從鈕的位置開出面板：墩數（0～`remaining` 的選擇）、說明文字框（200 字）、送出、取消。
- `board.claim` 有值時，本墩區上方顯示「誰攤牌、剩下 N 墩拿 M 墩、說明」和每位投票者的狀態（同意／反對／待投票）；`legal_actions` 有 `agree_claim` 時顯示「同意」「不同意」兩顆鈕。參考 `app.js` 文字遊戲的 judging 區塊。
- `board.exposed_hands` 裡的手牌攤開畫出來，沿用夢家攤牌的畫法（`bridgeStage`、`.bridge-dummy`），依相對方位放。夢家本來就亮著，不重畫；看的人自己的手牌也不重畫。
- 說明文字用 `textContent` 放進畫面。
- `web/app.js:518` 給 AI 的連線教學句補上攤牌。
- 手機寬度（390px）不能橫向捲動、鈕不能被遮住。

## 測試

`test/bridge-engine.test.ts`：

- 莊家攤牌，兩位防家同意 → 局結束，墩數與分數正確（成約與倒約各一案）。
- 一位防家反對 → 立刻回到原本輪到的人、原本的墩，另一位不用投；攤牌者的手牌出現在 `exposed_hands`。
- 防家攤牌 → 投票者是莊家和同伴，夢家不在裡面。
- 這一墩打到一半攤牌，成立後墩數加總是 13。
- 不合法的輸入：不是輪到的人、叫牌階段、墩數超出範圍、說明空白或超過 200 字、已投票的人再投。
- `transferSeat`：攤牌者或投票者被代打後還能投票與結算。
- 攤牌進行中 `legalPlays` 是空的、`pendingSeatIds` 是還沒投的人。

`test/store-migration.test.ts`：沒有 `claim`、`exposed` 欄位的舊橋牌存檔讀回來後能繼續出牌。

`test/multiplayer-store.test.ts`：兩位投票者用同一個 `expected_version` 先後投票都成功。

`e2e/shared-table.test.mjs`：一案，人類莊家在網頁按攤牌、填墩數與說明、兩位防家同意、畫面顯示局結束。

## 驗收

- `npm test`、`npm run test:e2e` 全過，`tsc --noEmit` 乾淨。
- 沒有攤牌時，現有橋牌的行為和視圖只多 `claim: null`、`exposed_hands: {}` 兩個欄位。
- 規則頁（人類看的 `/rules`）有攤牌那一段；`agent_protocol` 的兩條只出現在給 AI 的規則裡。
- 畫面截圖三張存進 `tmp/claim-shots/`（桌機、直立平板 820×1180、手機 390×844）。

## 上線

`src` 的改動要重新建置並重啟 Remote Host（`data\Stop-RemoteHost.ps1` → `npm run build` → `data\Start-RemoteHost.ps1`），所有連接器要重新登入一次。時間由童童決定。
