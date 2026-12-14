# Feature: Conversational Offer Assistant UI (095)

**GitHub Issue**: #226

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [ ] Implementation started
- [ ] Tests written
- [ ] Done

## Purpose
Users can only find offers through keyword search (`SearchDrawer`, `HeroSearch`)
and structured filters. Issue #226 asks for a chat-style assistant where a user
types e.g. *"cashback on electronics this weekend"*, gets an answer grounded
**only** in real offer data, and can ask follow-ups ("only HNB cards?").

Two specs already touch this area, so this spec's main job is to reconcile them:

| Spec | Issue | What it owns today | After this spec |
|------|-------|-------------------|-----------------|
| 087 | #188 | Embeddings, hybrid search, single-shot `POST /api/ask` **and** a home-page "Ask about offers" box (Stage 5) | Owns the retrieval + single-shot answer backend. Its Stage 5 home-page box is **replaced** by the assistant from this spec (see Open Question 2) |
| 088 | #190 | `POST /api/agent` tool-calling loop **and** an "Ask" tab in the `Ctrl+K` drawer | Owns only the agent backend. Its UI section is **superseded** by this spec: the agent plugs into the same `AssistantPanel` as a second backend |
| **095** | **#226** | — | The **one** conversational UI (multi-turn transcript, offer cards, fallback), multi-turn support on `/api/ask`, and the groundedness guard + eval |

**Blocked by #188 / spec 087.** Implementation must not start until spec 087
Stages 2, 4 and 5 (vector helper, hybrid `?q=`, `POST /api/ask`) have shipped.
None of them exist yet: there is no `src/app/api/ask/` route, and
`src/middleware.ts` only rate-limits `/api/offers` and `/api/search`.

## Scope

### In Scope
- **`AssistantPanel`** client component (`src/components/assistant/`) that
  renders a multi-turn transcript, an input, a loading/status line, cited
  offers as `OfferCardCompact` cards (`src/components/cards/OfferCardCompact.tsx`),
  suggested starter prompts, and a fallback state. It talks to the backend
  through a small `AssistantClient` interface so the same UI can later be
  pointed at `/api/agent` (spec 088) without UI changes:
  ```ts
  interface AssistantClient {
    send(messages: AssistantMessage[], signal: AbortSignal): Promise<AssistantReply>;
  }
  type AssistantMessage = { role: "user" | "assistant"; content: string };
  type AssistantReply =
    | { kind: "answer"; text: string; offerIds: string[] }
    | { kind: "clarify"; question: string }          // only the 088 agent emits this
    | { kind: "error"; code: "rate_limited" | "unavailable" | "timeout" | "invalid" };
  ```
  Phase 1 ships `askClient` (wraps `POST /api/ask`). Spec 088 later adds
  `agentClient`; the backend choice is a constant in one module, not a user toggle.
- **Integration point (recommended, see Open Question 1):** an **"Ask" tab**
  in the existing `Ctrl+K` `SearchDrawer` (`src/components/search/SearchDrawer.tsx`),
  next to today's search content, plus an "Ask AI" link under the home-page
  `HeroSearch` that opens the drawer directly on the Ask tab. No new page route.
- **Multi-turn `/api/ask`** (extends spec 087 Stage 5, backwards compatible):
  request body gains optional `history`
  (`{ role: "user" | "assistant"; content: string }[]`, max 6 items, each
  ≤ 1000 chars). Retrieval query = the current `question` plus the previous
  **user** turns, concatenated newest-first and truncated to 300 chars
  (deterministic; no extra LLM call for query rewriting — see Open Question 3).
  The LLM prompt includes `history` as conversation context and the retrieved
  offers as delimited untrusted data (spec 087 AC11 still applies).
  Without `history`, behaviour is exactly spec 087's.
- **Server-side groundedness guard** `checkGroundedness(answer, citedOffers)`
  in `src/lib/assistant/` run on every `/api/ask` answer before responding:
  - every citation `offerId` must be in the retrieved set and non-expired
    (already spec 087 AC8 — re-asserted here for the multi-turn path)
  - every percentage (`\d+(\.\d+)?\s?%`) and rupee amount
    (`Rs\.?\s?[\d,]+` / `LKR\s?[\d,]+`) appearing in the answer text must
    appear in the `discountLabel`, `title` or `description` of at least one
    cited offer (number-normalised: commas and spaces stripped)
  - bank names mentioned in the answer must be a `bankDisplayName` of a cited
    offer
  - on failure the LLM text is **discarded** and replaced with a templated
    answer: *"Here are offers that match your question:"* followed by the
    cited offers; the response gets `grounded: false` so it can be logged
- **Conversation state** held in React state inside the drawer only; it
  survives closing/reopening the drawer within the same page session and is
  cleared on reload (matches spec 088's "no server-side memory"). The client
  sends at most the last 6 messages as `history`.
- **Evaluation**: `crawler/enrichment/eval/assistantConversations.json` with
  ≥ 10 scripted conversations (≥ 4 multi-turn, ≥ 1 Sinhala or Tamil, ≥ 2 that
  should yield "no matching offers") and a script that reports, per
  conversation: citation precision against expected merchant+bank pairs,
  whether the final answer passed `checkGroundedness` without fallback, and
  the no-match accuracy. Reuses spec 087's labelling convention (merchant +
  bank, so labels survive re-scrapes).

### Out of Scope
- Embeddings, vector index, hybrid search and the single-shot `/api/ask`
  logic itself (spec 087 / #188)
- The tool-calling agent loop, `/api/agent`, and clarifying questions
  generated by the backend (spec 088 / #190) — this spec only reserves the
  `clarify` reply kind so the UI renders it when 088 lands
- User accounts, saved cards, server-side conversation history, sharing a
  conversation by URL
- Voice input, streaming token-by-token output (Phase 1 renders the full
  answer when it arrives; streaming arrives with 088's endpoint)
- New paid LLM providers — uses the spec-057 router
  (`crawler/enrichment/providers/router.ts`, Gemini → Groq)

## Data Contract
References: `specs/data/offer.schema.ts` — `OfferSchema` (read-only: `_id`,
`title`, `merchant`, `bankDisplayName`, `discountLabel`, `description`,
`validUntil`). No schema changes. Request/response Zod schemas for `/api/ask`
live next to the route and are extended, not replaced.

## API Contract

### Endpoints
```
POST /api/ask   (defined by spec 087 Stage 5; extended here)
```
Request:
```json
{ "question": "only HNB cards?", "history": [
  { "role": "user", "content": "cashback on electronics this weekend" },
  { "role": "assistant", "content": "Here are 3 offers ..." } ] }
```
- `question`: string, 3–300 chars (unchanged from 087)
- `history`: optional, ≤ 6 items, `content` ≤ 1000 chars each

Response 200 (087's shape + one field):
```json
{ "answer": "string", "citations": [{ "offerId": "…", "title": "…", "url": "/offers/…" }], "grounded": true }
```
Errors: 400 invalid body (incl. history too long), 429 rate limited,
503 `{ "error": "ask_unavailable" }` — all unchanged from 087.

`specs/api/openapi.yaml` must be updated by the implementing PR (add
`history` and `grounded` to the `/ask` schema 087 adds).

## UI Behaviour
- `SearchDrawer` gets two tabs (shadcn `tabs`): **Search**
  (`data-testid="search-mode-tab"`, today's content, default) and **Ask**
  (`data-testid="ask-mode-tab"`). Tab choice is not persisted.
- Ask tab, empty conversation: a short line explaining answers come only from
  current offers, and 3–4 starter prompts as buttons
  (`data-testid="assistant-starter-{index}"`) that submit immediately.
- Input: textarea (`data-testid="assistant-input"`), Enter submits,
  Shift+Enter inserts a newline, submit button
  (`data-testid="assistant-submit"`) disabled while a request is in flight or
  the input is < 3 chars. A "New chat" button
  (`data-testid="assistant-reset"`) clears the transcript.
- Transcript (`data-testid="assistant-transcript"`): user messages
  (`data-testid="assistant-msg-user"`) and assistant messages
  (`data-testid="assistant-msg-assistant"`). Under each assistant answer,
  cited offers render as `OfferCardCompact`, each wrapped in
  `data-testid="assistant-offer-{offerId}"` and linking to `/offers/{id}`.
- While waiting: a status line (`data-testid="assistant-status"`,
  "Searching offers…"); `aria-live="polite"` on the transcript so screen
  readers announce new answers.
- No-match answer: assistant message text from the backend, no cards, plus a
  "Search instead" link (`data-testid="assistant-search-instead"`) that
  switches to the Search tab with the last question pre-filled.
- Error (`rate_limited` / `unavailable` / `timeout` / network failure):
  banner `data-testid="assistant-fallback"` with the message and a
  "Search instead" action; the failed user message stays in the transcript
  so it can be retried (`data-testid="assistant-retry"`).
- Fallback answers (`grounded: false`) render exactly like normal answers —
  the user just sees the templated text plus cards.
- Home page: below `HeroSearch`, an "Ask AI about offers" link
  (`data-testid="hero-ask-ai"`) opens the drawer on the Ask tab.
- Respects `prefers-reduced-motion` (no typing animation); semantic tokens
  only; works at 360 px width (drawer is already full-width on mobile).

## Acceptance Criteria
- [ ] AC1: The `Ctrl+K` drawer has Search/Ask tabs; Search is default and its
  behaviour and existing `data-testid`s are unchanged
- [ ] AC2: Submitting a question in Ask renders the user message, a status line
  while in flight, then the assistant answer with one
  `assistant-offer-{offerId}` card per citation, each linking to `/offers/{offerId}`
- [ ] AC3: A follow-up question sends the previous turns as `history`
  (last ≤ 6 messages) and the response is rendered as a new turn below the
  previous ones
- [ ] AC4: `/api/ask` accepts an optional `history` (≤ 6 items, ≤ 1000 chars
  each) and returns 400 when it violates those limits; a request without
  `history` behaves exactly as in spec 087
- [ ] AC5: With `history`, the retrieval query is the current question plus
  previous user turns, newest-first, truncated to 300 chars
- [ ] AC6: Every citation in a `/api/ask` response (with or without
  `history`) is in that request's retrieved set and non-expired
- [ ] AC7: An answer containing a percentage, rupee amount or bank name not
  present in any cited offer is replaced by the templated answer with the same
  citations and `grounded: false`; a fully supported answer is returned as-is
  with `grounded: true`
- [ ] AC8: A no-match response renders the backend message, no cards, and a
  "Search instead" link that opens the Search tab pre-filled with the question
- [ ] AC9: 429/503/network errors render `assistant-fallback` with "Search
  instead" and Retry; Retry resends the same question and history
- [ ] AC10: "New chat" clears the transcript; reloading the page also starts
  an empty conversation; nothing is written to localStorage/sessionStorage
- [ ] AC11: `AssistantPanel` depends only on the `AssistantClient` interface;
  rendering a `clarify` reply shows it as an assistant message with no cards
  (ready for spec 088)
- [ ] AC12: Home page "Ask AI about offers" link opens the drawer on the Ask tab
- [ ] AC13: The eval script runs the ≥ 10 conversations in
  `assistantConversations.json` against a fixture corpus with a mocked LLM and
  reports citation precision, groundedness-pass rate and no-match accuracy;
  the live-run numbers are recorded in the implementing PR

## Test Cases

| Test | Type | AC |
|------|------|----|
| drawer renders Search (default) and Ask tabs; existing search testids still present | component (`SearchDrawer.test.tsx`) | AC1 |
| submit → user msg, `assistant-status`, then answer + `assistant-offer-{id}` cards with `/offers/{id}` hrefs (mocked client) | component (`AssistantPanel.test.tsx`) | AC2 |
| submit disabled while in flight and for < 3 chars; Enter submits, Shift+Enter newline | component | AC2 |
| starter prompt button submits its text | component | AC2 |
| second question calls client with prior messages; trims to last 6 | component | AC3 |
| `askClient` maps 200/429/503/network error to `AssistantReply` kinds | unit (`askClient.test.ts`, mocked fetch) | AC3, AC9 |
| `/api/ask` 400 on 7 history items / 1001-char content; no-history request unchanged | unit (`src/app/api/ask/route.test.ts`, mocked retrieval + LLM) | AC4 |
| `buildRetrievalQuery` newest-first concat + 300-char truncation; ignores assistant turns | unit (`buildRetrievalQuery.test.ts`) | AC5 |
| with history: LLM-cited id outside retrieved set dropped; expired dropped | unit (`route.test.ts`) | AC6 |
| `checkGroundedness`: supported %, unsupported %, unsupported Rs. amount (comma-normalised), unknown bank name, no numbers | unit (`checkGroundedness.test.ts`) | AC7 |
| route returns templated answer + `grounded: false` when guard fails; `grounded: true` otherwise | unit (`route.test.ts`) | AC7 |
| no-match reply → no cards, `assistant-search-instead` switches tab with pre-filled input | component | AC8 |
| error reply → `assistant-fallback`; `assistant-retry` resends same payload | component | AC9 |
| `assistant-reset` clears transcript; no storage writes (spy on Storage.prototype.setItem) | component | AC10 |
| `clarify` reply renders as assistant message without cards | component | AC11 |
| `hero-ask-ai` opens drawer on Ask tab | component (`HeroSearch.test.tsx`) | AC12 |
| eval script computes the three metrics on fixture corpus + canned LLM answers | unit (`assistantEval.test.ts`) | AC13 |
| Ctrl+K → Ask tab → question (mocked `/api/ask`) → offer card visible → click navigates to `/offers/{id}` (resilient SSR pattern on detail page) | e2e (`e2e/assistant.spec.ts`) | AC1, AC2 |
| follow-up question: intercepted request body contains `history` with the first turn | e2e | AC3 |
| mocked 429 → `assistant-fallback`; "Search instead" shows Search tab with text | e2e | AC9 |
| home `hero-ask-ai` → drawer open on Ask tab | e2e | AC12 |
| live eval against Atlas + Gemini/Groq | integration | AC13 — `// TODO: integration test needs real DB` |

## Edge Cases
- Prompt injection inside scraped offer text or inside `history` (a user can
  forge assistant turns): history is untrusted input; the server never trusts
  offer ids mentioned in history — citations come only from the current
  request's retrieval (AC6) and numeric claims are guarded (AC7)
- Follow-up that changes topic entirely ("forget that, hotels in Galle") →
  retrieval still includes the old user turn; acceptable in Phase 1 because
  the current question is first in the query (see Open Question 3)
- User closes the drawer mid-request → request aborted via `AbortSignal`;
  reopening shows the transcript without the pending answer and with Retry
- Off-topic question ("write me a poem") → backend's normal answer; with no
  relevant retrieval it is a no-match response (087 AC9) — no LLM call
- Cited offer expires between answer and click → detail page's existing
  not-found/expired handling
- Very long answer text → clamp to 1200 chars server-side before the guard
- Sinhala/Tamil questions → covered by at least one eval conversation; the
  number/bank guard works on digits and the English `bankDisplayName`

## Documentation Impact
- `README.md`: Features list (AI assistant in the search drawer), architecture
  section (`src/components/assistant/`, `src/lib/assistant/`), spec index row
  (added by this spec)
- `CLAUDE.md`: architecture tree if `src/lib/assistant/` is added; no new env
  vars
- `specs/api/openapi.yaml`: `history` + `grounded` on `/ask` (implementing PR)
- Specs 087 and 088: add a one-line note pointing their UI sections at this
  spec once Open Questions 1–2 are answered

## Open Questions
1. **Is #226 a duplicate of #190 / spec 088?** Spec 088 already describes an
   "Ask" tab in the drawer on top of an agent backend.
   **Recommendation:** keep both issues but split by layer — #226/spec 095 owns
   the conversational UI and multi-turn RAG (shippable right after 087), and
   #190/spec 088 is narrowed to the `/api/agent` backend that plugs into the
   same `AssistantPanel`. This gets a working assistant out without waiting for
   the riskier agent loop. (The spec-writer does not close or merge issues.)
2. **Where does the assistant live?** Options: (a) "Ask" tab in the `Ctrl+K`
   drawer + home-page link, (b) dedicated `/assistant` page, (c) 087's
   home-page "Ask about offers" box.
   **Recommendation: (a)** — it is already where 088 planned it, reachable from
   every page, needs no new route, and it means 087 Stage 5 should ship only
   the `/api/ask` backend and **drop its home-page `ask-box` UI**. If you prefer
   (b), the same `AssistantPanel` renders full-page and an
   `e2e/assistant.spec.ts` route test is added.
3. **Follow-up retrieval: deterministic concat vs. LLM query rewrite?**
   **Recommendation:** deterministic concat (AC5) for Phase 1 — no extra LLM
   call against free-tier quotas, fully unit-testable. Revisit if the eval's
   multi-turn citation precision is clearly below single-turn.
4. **Should the conversation survive a reload (sessionStorage)?**
   **Recommendation:** no (AC10), matching spec 088's "cleared on reload" and
   avoiding storing users' questions in the browser.
5. **Groundedness guard strictness** — replacing the whole answer on one
   unsupported number may hide useful text.
   **Recommendation:** keep the strict replace for launch, log `grounded:false`
   rate, and relax only if the eval shows a high false-positive rate.

## Notes
- Depends on spec 087 Stages 2, 4, 5 (#188). Related: 088 (#190), 057
  (provider router), 013 (Atlas Search), `src/components/search/SearchDrawer.tsx`,
  `src/components/search/HeroSearch.tsx`, `src/middleware.ts` (the `/api/ask`
  rate-limit bucket is added by 087).
