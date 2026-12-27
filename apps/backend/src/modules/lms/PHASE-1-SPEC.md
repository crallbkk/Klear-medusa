# LMS phase 1 — job card, scan, station queues, 24-hour clock

Status: **approved for build** (Chris, 2026-12-08). Built in four PRs: PR 1 the lens SKU, power, PD and tolerances (2.1, 2.2, 6.3.1.1 without the trace slot, 6.3.1.2, 6.3.6.4); PR 2 the readiness holds, the card and printing; PR 3 the stations and scanning (5, 6.1 to 6.5; what was settled while building is in 6.8); PR 4 the clock and the board. Lens lots (6.7) wait for Operations PR A.
Revision 8 (2026-12-07): the lens scan at Pick moves into phase 1 (6.5); the frame's edger trace slot (2.5); "Shipped today" on the board (6.6); lens lots, from the Operations handoff (6.7); a failed QC job is decided at QC, and lens spoiled is not offered there (6.1); the writer refuses the forward steps (including `SENT_TO_LAB`) for a lens from a held lot, which is pulled by its own step, `LOT_PULLED` (6.7.5.2); system holds swap kind in one write, key on the job's event count and check it under the lock (2.5.5). Revision 7 had six independent review rounds against the code; revision 8 had ten more. The lot push contract (6.7.2) is a draft to settle with Operations PR A. Added 2026-12-08: the lensmeter panel at Pick, Edge and QC (6.3.6), and Chris's answers of that day (section 11, items 12 to 19).

Decisions this rests on are in the storefront repo's `DECISIONS.md`,
"LMS scope for the next phase" (2026-12-05). In short:

1. In-house bench only. Nothing is outsourced today.
2. Every step is logged in the LMS. The only paper is the job card, printed
   at the start and kept in the job tray.
3. Every order ships within 24 hours of payment. The clock never pauses: no
   cutoff, nights and weekends count.
4. The job card prints by itself the moment the order is paid, at any hour.
5. Target volume about 1,000 pairs a week, several technicians.
6. The Supore machines (ALE-1200 edger, ST-1200 PLUS tracer, LM-700
   lensmeter) take no data from the LMS. PD and height are typed in; the
   axis is set by marking the lens on the LM-700 (6.3.2.2).

Background: `README.md` in this folder (what is built) and
`Klear-accounting/LENGOLF research/LAB-LMS-UX-RESEARCH.md` (why stations and
scanning).

---

## 1. What phase 1 delivers

1. A **lens SKU for each eye**, worked out from the prescription.
2. A **job card** with a barcode, printed **automatically** when a job can be
   made.
3. **Scan to open**: scanning a card opens that job at the station you are at.
4. **Station queues**: each station sees only its own jobs, earliest due
   first, coloured against the 24-hour clock, with one big button to move the
   job on.
5. **The 24-hour clock** replaces the per-stage overdue placeholders.
6. **A lens scan at Pick**: each lens's shelf or box label is scanned, and
   the writer refuses a SKU that is not this job's (6.5). **Decided (Chris, 2026-12-07)**: in
   phase 1, not phase 2.
7. **The frame's edger trace slot** on the card and the Edge screen; a frame
   with no slot holds the job (2.5).
8. **Lens lots**: the lot of every lens piece is recorded at Pick, a held
   lot holds or flags the jobs it touches, and a recall screen finds the
   customers (6.7).

Not in phase 1 (phase 2 or later): QC readings with an automatic tolerance
check, fixed reason codes, undo of a step, an owner dashboard. Phase 1 must
not make these harder.

---

## 2. Lens SKU for each eye

### 2.1 The SKU naming (agreed, Chris 2026-12-05 and 2026-12-08)

Before this format, `klear_lens_order_001.csv` listed
index, sph and cyl with no code (and is still at index 1.60), and Klear
Operations stores lens SKUs as free text (its tests use `LENS-SV-150-M200`,
which has no cylinder). Agreed (Chris, 2026-12-05; reconfirmed
2026-12-08):

`LENS-SV-<index>-<sph>-<cyl>`

1. `<index>`: the index without the dot: `156`, `167`.
2. `<sph>`: `P` (plus) or `M` (minus), then hundredths of a dioptre, three
   digits: `+2.25` → `P225`, `-0.50` → `M050`, `0.00` → `P000`. From
   10.00 D it takes four: `-10.00` → `M1000` (the writer's `SKU` rule
   allows it; 2026-12-09, build).
3. `<cyl>`: always minus cylinder, written the same way: `-0.50` → `M050`,
   `0.00` → `M000`.
4. Example: 1.56, −2.25 / −0.50 → `LENS-SV-156-M225-M050`.

It matches the SKU rule the production writer already enforces (`SKU` in
`production.ts`). A stock single-vision lens fits either eye, so the SKU has
no R or L; one job can issue the same SKU twice.

The same strings are used in Klear Operations' `stock_item` (kind `lens`),
on the shelf labels and on the card.

**The SKU reveals the power.** A lens SKU next to a job is prescription
data (the README already treats a lens SKU beside a job id as sensitive).
So it is never stored on the job row and never shown without a recorded
packet view (2.4).

### 2.2 The rule

A pure function in this module, `lensSkuForEye(index, lensType, sph, cyl, axis, add)`:

1. **Plus cylinder is converted to minus cylinder.** The prescription is
   stored "as written": the storefront accepts cylinder from −2.00 to +2.00
   and nothing converts it today (`schema.ts` on the storefront, and
   `types.ts` here). The standard conversion: new sph = sph + cyl, new cyl =
   −cyl, new axis = axis ± 90 (kept within 1–180). The card and the screens
   show the **converted** prescription, labelled "minus cylinder" (for
   readers also "readers: SPH includes ADD", 3.2.2), because
   that is the lens that is cut and the axis the lens is marked at.
2. **Cylinder in 0.25 steps is stocked, never rounded** (Chris,
   2026-12-05). Every cylinder on the 0.25 grid has its own SKU, e.g.
   `LENS-SV-156-M100-M075`. Whether that SKU is carried is the stocked list
   (2.3), not this function.
3. Sphere or cylinder off the 0.25 grid, or for `readers` an ADD off it,
   is a data fault with a plain reason.
4. **Readers** (Chris, 2026-12-08): for lens type `readers`, the eye's own
   ADD (`add_right` / `add_left`; none counts as 0) is added to the sphere
   (before or after step 1, the result is the same); cylinder and axis are
   unchanged. The result is a single-vision SKU like any other.
5. Returns the SKU, or a reason it has none.

Steps 1 and 4 are one pure helper, `lensPowerForEye(lensType, sph, cyl,
axis, add)`, which returns the **as-cut power**: minus cylinder, and
sph + ADD for readers. `lensSkuForEye` uses it, and so do the packet
route's computed prescription (6.3.1.1), the card's table (3.2.2), the
screens and the lensmeter panel (6.3.6.2): every place that shows the
power a lens should read shows this one. For a fault (step 3) it returns
the same reason, and the screens show the fault, not a power.

A second pure helper, `pdForEye(lensType, pd)`, returns the **PD to edge
at**: the packet's monocular PD, or for `readers` the near PD, that PD
less `READERS_NEAR_PD_OFFSET_MM` per eye (a constant in this module,
1.5 mm, so 3 mm for the pair; **confirmed by Chris, 2026-12-08**,
within the "about 3 to 4 mm for the pair" he accepted). It applies to
every readers order, whatever its ADD. Every LMS prescription table (the
card, the Edge screen, Pick, QC and the ops job page) shows this value,
never the distance PD for readers.

ADD changes the SKU only for readers; PD never does.

Only `single_vision` and `readers` are cut from a stock single-vision lens,
so only they get a `LENS-SV-` SKU. Progressives and polarised sport have no
stock SKU format yet (the storefront sells single vision only, DECISIONS
"Lens SKU format"); `lensSkuForEye` answers with a reason for them, so such
a job would be held as "Lens not stocked" until a format is agreed. Found
at build (2026-12-08); to settle before either type goes on sale.

### 2.3 What Klear stocks

1. **The stocked range is a list in this module**: the SKUs Klear carries,
   per index, kept in code from the opening lens order. **The order is not
   placed yet** (Chris, 2026-12-08), so the build ships a provisional list
   and replaces it when the order is made (rewritten for 1.56 /
   1.67, on a 0.25 cylinder grid, from the new supplier). The provisional
   list (`STOCKED_RANGES` in `readiness.ts`, 2026-12-09, build): 1.56 and
   1.67, sphere −8.00 to +6.00, cylinder 0 to −2.00. The readers
   plus powers (2.2.4) are added to it when readers go on sale. It is not taken
   from the stock snapshot (`lens_lot_snapshot` once 6.7 ships), which is
   replaced whole on each sync; an empty or late snapshot must not stop
   every card.
2. A SKU not on the list holds the job (2.3.5), shows it in a new
   exception column, **"Lens not stocked"**, and no card prints.
3. On-hand reaching zero does **not** block in phase 1 (the snapshot is a
   day old at best). The job screen shows the figure as information.
4. The storefront checks a prescription against a rectangle of limits, not
   the stocked grid, and send-later or reused prescriptions are not checked
   at all (storefront BACKLOG H7, H8). So paid orders **can** reach this
   column, though it should be rare.
5. **Decided (Chris, 2026-12-05): hold and alert.** Ops then sort it out
   with the customer (change or refund, over LINE), outside the LMS.
   1. **Who holds it.** A scheduled job, `lab-readiness`, every minute (not
      the print agent's poll, so it works while the printer is offline).
      For each job at `ready`, not on hold, whose packet the packet route
      would show and for which an eye has no stocked SKU, it records `HOLD`
      through the writer with the system actor, `detail: { reason: "lens
      not stocked", kind: "lens_not_stocked" }` (HOLD already requires
      `reason`; the detail is fixed, so a replay hashes the same), and the
      key `hold-unstocked:<job id>:<event_seq>` (2.5.5.2a: the job's
      event count at the read, so a later change that is also unstocked
      is held again; a key per job alone would replay forever). HOLD needs no `expected_version` and is
      allowed at `ready`. A `conflict` (2.5.5.2a.1) or `not_allowed`
      answer because a person held the job at the same moment is harmless:
      the job is looked at again next minute.
   2. **A held job's kind is kept on the job** (`lab_job.hold_kind`,
      nullable), so the board can tell this hold from a person's hold.
      1. The writer (`applyProductionAction`, beside its
         `SYSTEM_ONLY_ACTIONS` check) refuses with `invalid_detail` a
         person's HOLD that sends `kind`, whether from ops
         (`/ops-actions`) or a lab account (the lab-jobs route), so a
         person cannot fake this hold. `decide`, which does not see the
         actor, then copies `detail.kind` into the patch (`hold_kind` is
         added to `PATCHABLE` and `JobState`).
      2. It is cleared everywhere `on_hold` is cleared: RELEASE **and**
         CANCELLED (a refund cancels the job). It is added to the writer's
         patch types and column lists.
      3. Tests: a system HOLD stores the kind; a person's HOLD with `kind`
         is refused; RELEASE and CANCELLED while held both clear it.
   3. **One rule for the column.** A job is in "Lens not stocked" when it
      is at `ready` and the packet check (2.4) says an eye has no stocked
      SKU, **or** when it is on hold with `hold_kind = lens_not_stocked`.
      `boardColumn` checks this after `packet_failed` and `waiting_rx`
      and before `on_hold`, and runs the packet check only when
      `packetProblem` is null, so a stale packet in the
      changed-prescription window is never read. So a job that ops
      release without fixing anything stays in the column and in the
      count (the system does not hold it again, 2.5.5.2b); it never drops
      into plain `ready` where nobody would see it.
      1. The other way round: if a held unstocked job gets a new
         prescription that is stocked, `lab-readiness` releases its own
         hold (system `RELEASE`, key `release-unstocked:<job id>:<event_seq>`;
         or swaps the kind if another applies, 2.5.5.2), so the job leaves the column and the alert closes
         without anyone having to notice. It releases only holds with
         `hold_kind = lens_not_stocked`, never a person's hold.
   4. **The alert, in the LMS:** the "jobs need ops" count on every lab
      screen.
   5. **The alert, in Klear Operations.** Medusa never writes into
      Operations; Operations pulls (`api/ops-feed/README.md`). So this is a
      new pull feed, `GET /ops-feed/lab-alerts` (same bearer secret as the
      other feeds). Unlike the other feeds it has no cursor: each call
      returns the full current list of open alerts (jobs in the column of
      item 3, not cancelled), with the order id, the job id, the kind
      (`lens_not_stocked`, or `frame_not_traced` from 2.5) and since when (the time of the latest
      `HOLD` event with that kind; for a job released without a fix,
      the same event, since the hold it records is why it is still
      there). An alert closes by dropping out
      of the list. No prescription and no SKU. It goes in the README's
      routes table. It is
      a new integration contract, written in the accounting repo's
      `integration-contracts/` beside the others, and Operations needs a
      matching poller and an entry in its exceptions list. Both are part of
      phase 1.

### 2.4 When the SKU is worked out

From the packet, when it is read: in the packet route (a recorded view),
in building the card for the printer (section 4), and in the board's check
for "Lens not stocked". The board keeps only the yes or no, never the SKU.

### 2.5 The frame's edger trace slot

The ALE-1200 takes no data from the LMS (heading, item 6), but it keeps
frame shapes in numbered memory slots. The technician recalls the shape by
its slot, then enters PD and height (6.3.2.2.3); the axis comes from the
marking.

1. **Traced once per frame model, not per job.** Klear sells stock frame
   models; every frame of one model has the same shape, whatever its
   colour. When a new model arrives, someone traces it on the ST-1200
   PLUS, saves it to an edger slot, and records the slot on the frame's
   **product** (not each colour variant) in Medusa admin: product metadata
   `edger_trace_slot`, a whole number from 1 to the edger's slot count.
   The edger holds 500 slots (Chris, 2026-12-08; to check on the machine
   when it arrives); the upper bound is a setting.
2. **Which product.** The packet's `frame_sku` can come from line metadata
   (`klear_sku`) rather than the variant (`build-packet.ts`), so the slot
   is not looked up by SKU. The packet build already has the frame line;
   it records `frameLine.product_id` on the job
   (`lab_job.frame_product_id`, text, nullable; not prescription data).
   **Jobs from before this:** a module migration cannot use Query, so
   there is no migration. `lab-readiness` fills a missing
   `frame_product_id` first, reading the order the way build-packet does
   (the order module's `retrieveOrder`) and using build-packet's own
   frame-line choice (exactly one line with `metadata.klear_kind =
   "frame"`, quantity 1; shared as a function, not copied), and only then
   checks the slot.
   `ensureCards` does the same before it decides. A job whose frame line
   cannot be found stays null and is held, which is right.
   1. The slot is read from that product through Query wherever it is
      needed: `lab-readiness`, `ensureCards` (3.1), the packet route and
      the card build. It is never stored on the job, so recording a slot
      later fixes every waiting job.
   2. `boardColumn` stays pure: its callers read the slots and the lot
      state for the jobs they list and pass `frame_traced`,
      `lot_available` and `pull_eyes` (6.7.5.2.3) in, as they pass the packet check. The callers are
      `GET /admin/lab-queue`, `GET /admin/lab-stations/:station`, the
      "jobs need ops" count, so a held job never leaks into a station
      queue. `isOverdue` calls it too; its row type gains the same
      fields.
   3. No `frame_product_id`, a product that no longer exists, missing
      metadata, a non-number and a number out of range all mean "no
      slot".
3. **No slot holds the job**, by the same machinery as an unstocked lens
   (2.3.5): `lab-readiness` records a system `HOLD` with `detail: { reason:
   "frame not traced", kind: "frame_not_traced" }` and the key
   `hold-untraced:<job id>:<event_seq>`, and releases its own hold (key
   `release-untraced:<job id>:<event_seq>`) once a slot is recorded. No
   card prints without a slot (3.1.1), so the card cannot race the hold.
4. **A new exception column, "Frame not traced"**, by the same rule as
   2.3.5.3: at `ready` with no slot, or on hold with `hold_kind =
   frame_not_traced`. `boardColumn` checks it right after "Lens not
   stocked", under the same `packetProblem` guard. It counts in "jobs need
   ops" and in the ops alert feed (kind `frame_not_traced`: a frame model
   reveals no prescription).
5. **System holds, all kinds** (`lens_not_stocked`, `frame_not_traced`,
   `lot_on_hold` from 6.7; a lens from a held lot is not a hold, 6.7.5.2):
   1. **Precedence**: lens, then frame, then lot. A job is held for the
      first kind that applies.
   2. **Re-checked while held.** `lab-readiness` also looks at jobs held
      by the system (2.3.5.1 and 2.3.5.3.1 run through this check too).
      If no kind applies, it releases. If another kind now applies (a
      changed prescription that is unstocked, say, or a frame slot
      removed), it does **not** release and hold again: that would leave
      the job at `ready` with no hold between the two writes, where a card
      could print or Pick could record `PRINTED`. Instead one system `HOLD`
      on a job the system already holds **swaps `hold_kind`** inside the
      writer's row lock, in one write.
      1. The rule in terms `decide` can see (it does not see the actor; a
         HOLD with `detail.kind` can only come from the system, 2.3.5.2.1):
         HOLD on a held job is allowed only when it sends `kind`, the job's
         `hold_kind` is **not null**, and `kind` differs from it. A system
         HOLD on a person's hold (`hold_kind` null) stays `not_allowed`,
         as today, so a person's hold never becomes a system hold.
         `hold_kind` is in `JobState` (2.3.5.2.1). Test: a person holds a
         job a moment before the system's HOLD; the system's is refused
         and a later system RELEASE cannot release the person's hold.
   2a. **Keys carry the job's `event_seq`.** Every system key is
      `<prefix>:<job id>:<event_seq at the read>` (`hold-unstocked:`,
      `release-unstocked:`, `hold-untraced:`, `release-untraced:`,
      `hold-lot:`, `release-lot:`, and `swap-hold:<kind>:`, with the kind
      so two runs choosing different kinds never reuse one key), not the
      packet hash.
      A slot edited on the product or a SKU dropped from the stocked list
      changes the condition with the same packet, so a packet-hash key
      would replay the old result and write nothing. `event_seq` moves on
      every event, so a key is new whenever anything happened to the job
      since, and a replay within one run still writes once.
      1. **The read is checked under the lock.** Every `lab-readiness`
         write sends `detail.read_seq`, the `event_seq` it read. The
         writer, inside the row lock, **after** the replay lookup (so a
         replay still returns its earlier result) and beside the
         `expected_version` check, answers `conflict` when it differs
         from the job's `event_seq`; `lab-readiness` skips the job and
         looks again next minute. So a slow or overlapping run can never
         act on a job that changed since it looked (a person's release or
         hold in between is never undone). HOLD and RELEASE are note
         actions with no `expected_version`, so this is a new check, not
         the existing one. `key_reused` is skipped too, but logged as an
         error: it means a key was built from changing input, and the job
         would otherwise be skipped every minute without a word.
   2b. **A person's release stands.** `lab-readiness` does not hold a job
      again when the job's latest `HOLD` or `RELEASE` event is a person's
      `RELEASE` and no `RX_CHANGED` has been recorded since it. Ops
      released it knowingly; the column rules (2.3.5.3, 2.5.4, 6.7.5.1.2)
      keep it visible, and the card rule (3.1.1) and the writer (6.5.4,
      6.7.4) still stop the work. Only a changed prescription re-arms the
      hold; other system events (a printed card, say) do not.
   3. **The self-release is checked under the lock.** A system `RELEASE`
      sends `detail.kind`; the writer, inside the job's row lock, refuses
      it with `not_allowed` unless that equals the job's `hold_kind`. A
      person's hold that lands between `lab-readiness` reading the job and
      releasing it is then never released by the system. A person's
      `RELEASE` sends no kind and releases any hold, as today.
   4. The writer's refusal of a person's HOLD that sends `kind`
      (2.3.5.2.1) covers every kind.

---

## 3. The job card

### 3.1 When it prints

1. A job **can have a card** when the packet route would show it
   (`packetProblem` is null, which covers `queued`, `submitting`,
   `submitted`, and not blanked), both lens SKUs are on the stocked list
   (2.3), the frame has an edger trace slot (2.5), and each lens SKU has a
   lot available (6.7.5; not checked while the lot list is absent or
   empty, 6.7.5.1.1). The first
   card is printed when, in addition, the stage is `ready`, the job is not on
   hold and no cut question is open.
2. **What queues a card.** One function, `ensureCards`, run at the start of
   every `GET /lab-print/pending` (so every 10 seconds while the agent is
   up). It finds every job at `ready` that can have a card and has no card
   for its **current packet** (4.4), and queues one: `auto` if the job never
   had a card, `replacement` if it had one for an older packet. No hook on
   READY or on a rebuild is needed (a rebuild of a job already in production
   does not record READY again), so no path can forget to queue. Warranty
   remakes and reprints are queued by their own routes.
3. For a normal order that is seconds after payment.
4. For a send-later order it is when the prescription arrives and the heal
   sweep (every 30 minutes) builds the packet. Until then the job waits in
   "Waiting for prescription". Its clock starts then (7.1).
5. **Printing does not start production.** The print records
   `PACKET_PRINTED` only. The job stays at `ready` until a person takes the
   card at Pick (section 6). Today `PRINTED` tells the customer the order
   was "sent to lab" (`projection.ts`); recording it at 3 am, seconds after
   payment, would tell them production began, and may close their cancel
   window. With this rule nothing changes for the customer until someone is
   at the bench.
6. **New cards** are queued for:
   1. A changed prescription (back to `ready` with a new packet): queued by
      `ensureCards` as a `replacement`, marked "REPLACES EARLIER CARD". The
      old card must be found and shredded; the board shows the job in
      "Replace card" until someone scans the new card at Pick.
   2. A warranty remake (from `labelled` or `delivered`, job now at
      `printed`): queued by the warranty-remake route. The first card was
      shredded at Pack.
   3. A reprint asked for by hand (lost, damaged), at any stage from
      `ready` to `qc_passed`.
7. **No new card** for a remake after QC failure, a spoiled lens, a
   lens pulled from a held lot (`LOT_PULLED`) or rework: the card is still
   in the tray.

### 3.2 What is on it

A thermal label, 4 × 6 inches (100 × 150 mm), black only, so it fits a
006L tray and the printer is a common model. The top part readable from
about 1 m.

1. **Top**: the job reference (section 5) as a Code 128 barcode and in
   large text; due time, e.g. "Due SAT 14:05".
2. **Prescription table**, R row above L row, R always first, the same as
   every LMS screen: SPH, CYL, AXIS (the as-cut power, 2.2: minus
   cylinder; for readers, sph + ADD, labelled "readers: SPH includes ADD",
   and the ADD column shows "(included)"), ADD if any, PD per eye
   (`pdForEye`, 2.2: monocular, as in the packet; for readers the near PD,
   labelled "near PD").
3. **Lens per eye**: SKU as text and barcode, and its shelf position if one
   is recorded.
4. **Frame**: frame SKU and name, and the edger trace slot in large type,
   e.g. "Trace #017" (2.5).
5. **Lens type, index and coatings**, as in the packet.
6. Small print: when it was printed, and "Replaces earlier card" when it
   does.

**Not on the card**: the customer's name, phone, address, order number. The
card sits in an open tray and is thrown away; the parcel label comes from
Medusa at Pack. **Decided (Chris, 2026-12-05).**

### 3.3 Disposal

The card carries a prescription. At Pack it is shredded, not binned. The
Pack view shows "Shred the card" before Done (a reminder, not a check). A
cancelled job whose card was printed appears in "Pull and shred card" until
someone confirms it with a new note action, `CARD_DESTROYED` (a structured
step, not free text, so the board can tell it apart). The same step clears
"Replace card" for the old card of a changed prescription.

---

## 4. Printing by itself

A browser cannot print without a person. So:

1. **A print agent**: a small program on an always-on computer in the lab
   (a mini PC or a Raspberry Pi) with a thermal printer on USB or the
   network. It restarts by itself.
2. **It pulls.** Every 10 seconds it asks the backend for cards. The lab
   computer needs no open port.
3. **Its own secret.** `LMS_PRINT_AGENT_SECRET` (at least 32 characters),
   bearer token, on new routes outside `/admin`; unset means 503, like the
   ops feed:
   1. `GET /lab-print/pending`: up to 20 waiting cards, oldest first. Each
      is a print id and the card content, built at that moment from the
      current packet.
   2. `POST /lab-print/:print_id/done`
   3. `POST /lab-print/:print_id/failed` with a code (`paper_out`,
      `offline`, `other`), never free text.
4. **A card is bound to the packet it was made from.** A `lab_print` row
   stores a **packet hash**: SHA-256 of the stored packet in its canonical
   form (the existing `stableJson`), **leaving out `submitted_at`**, which
   is set to the time of each build; otherwise every Retry would void a good
   card and print a needless replacement. Computed when the card is queued. Not the row's `updated_at`: unrelated writes move that
   (the automatic hand-off attempt rewrites the row twice right after the
   job reaches `ready`, and Retry rewrites it too), and a card bound to it
   would be voided before it ever printed. The hash changes only when the
   packet does, whichever path wrote it (the writer, a rebuild, the
   retention job's blanking), so no path needs to remember to void cards.
5. **When a card is not sent.** At each `pending`, and every minute from
   the readiness job (the agent does not poll while its printer is down), a
   waiting, fetched or failed card, and a printed card of a job at `ready`,
   is checked against its job:
   1. Packet hash differs, the prescription was blanked, or the job is
      cancelled: the card is **voided** and never sent again. (A changed
      prescription then gets a replacement from `ensureCards`.)
   2. Job on hold, a cut question open, or a packet the route would refuse
      only for now (hand-off failed, or `pending_rx` while a changed
      prescription is rebuilt): the card is **held back**, not voided. It
      prints once that clears; a Retry that stores the same packet keeps it.
      (Changed in review: voiding here asked for a good card to be
      replaced, and could leave a job with no card.)
      **Except a changed prescription (Chris, 2026-12-12):** `RX_CHANGED`
      itself voids every card of the job, so "Pull the old card" shows
      while the packet is still being rebuilt, not only once it lands. A
      new card prints afterwards even if the packet comes out the same.
   3. An `auto` or `replacement` card whose job has left `ready` (only
      possible if someone moved it on with no card): voided, or closed as
      printed if it may already be in the tray.
   Stage moves up to QC do not void `warranty_remake` or `reprint` cards;
   once the job is packed one is voided and never printed (one whose
   `done` lands after Pack is voided and flagged to shred). A claim checks
   all of these again in the same statement, and sends one card of a job
   at a time.
   4. **Order inside `pending`:** first void stale cards, then run
      `ensureCards`, then pick the cards to send. A new card is inserted with
      "on conflict do nothing", so a race or a leftover live card can never
      make the poll fail; a failing poll would stop every card in the lab.
   5. **A card reported `failed`** (`paper_out`, `offline`, `other`) is
      offered again on the next poll, after the agent says the printer is
      ready. Failures with code `other` count toward 5 attempts; a printer
      offline or out of paper does not use them up. No card is sent more
      than 10 times in all (a printer that took it and timed out may have
      printed it). After either limit it waits for a person: "Card not
      printed" on the board, with the failure code, and "Reprint card".
6. **Recorded before the paper exists.** As today's "Print packet" records
   the print before the dialog opens, the print agent's print is recorded
   when the card content leaves the server, in `pending`: one writer call,
   `PACKET_PRINTED`, with the system actor
   (`{ type: "system", id: "print-agent" }`) and the key `print:<print_id>`
   (a system key; persons' keys may not contain a colon). A card re-offered
   after a timeout uses the same key, so it is recorded once. `done` only
   marks the `lab_print` row; a card voided after it was fetched is already
   on record, and the job shows "A voided card may have printed: find and
   shred it" until `CARD_DESTROYED`.
   **The README rule changes on purpose:** "a look at a prescription is
   recorded against a person" becomes "against a person, or the print agent
   for a card it was sent".
7. **Retries.** A card fetched but not confirmed within 2 minutes is offered
   again, unless voided or held back. A crash between printing and
   confirming can give two copies of the same card. Accepted: they are
   identical and both go in the same tray.
7. **Nothing goes missing silently.**
   1. The board shows **"Card not printed"** for a job printable for more
      than 5 minutes with no confirmed card.
   2. If the agent has not asked for work in 5 minutes, every lab screen
      shows "The card printer has been offline since 03:12."
8. **Reprint by hand**: "Reprint card" on the job screen (reason from a
   fixed list: lost, damaged) queues a card through the same path.
9. **What the agent's secret exposes**: the card content of waiting cards,
   prescriptions included. Stored on the lab computer only; rotated if the
   computer is lost or replaced.

The agent (a short Node program writing ZPL or ESC/POS, run as a service)
is part of phase 1. The printer is chosen when building: a 4 × 6 thermal
label printer with crisp barcodes.

---

## 5. The job reference and scanning

1. **The reference is the job's id** (`labjob_…`). It is unique and
   indexed, and does not contain the order id. The packet's own `job_ref`
   (`klear-<order id>`) is **never** printed or shown to the lab. On screen
   and on the card, the short form a lab account already sees
   (`lab-<last 8 characters>`) is printed large; the barcode carries the
   full id.
2. A USB scanner that types like a keyboard sends the id and Enter.
3. Every lab screen listens for a scan: a burst of characters ending in
   Enter within about 100 ms, starting with `labjob_` (a job card) or, at
   Pick, `LENS-` (a lens, 6.5). Typing in a text box
   is not a scan.
4. A scan opens the job **at the current station** (6.3) through the
   existing `GET /admin/lab-jobs/:id`. No new lookup route is needed.
5. A job that is not at this station opens with a banner: "This job is at
   EDGE, not at MOUNT." No Done button. Phase 1 does not let a stage be
   skipped.
6. An unknown scan: an error sound and a red flash; nothing opens.

---

## 6. Station queues

### 6.1 Stations

| Station | Jobs at stage | Done records | Moves to |
|---|---|---|---|
| Pick | `ready` with a printed card, and `printed` | `PRINTED` (if at `ready`), then `LENS_ISSUED` with the SKUs as scanned (6.5) | `lens_issued` |
| Edge | `lens_issued` | `EDGED` | `edged` |
| Mount | `edged` (includes rework from QC) | `MOUNTED` | `mounted` |
| QC | `mounted`, and `qc_failed` | `QC_PASSED`, or `QC_FAILED` with a typed reason; at `qc_failed`, `REWORK` or `REMAKE_STARTED` | `qc_passed` / `qc_failed`; then `edged` (Mount) or `printed` (Pick) |
| Pack | `qc_passed` | `PACKED` | `packed` |

0. **No card, no start (Chris, 2026-12-12).** `PRINTED` is refused unless a
   card has printed for the job's current packet (confirmed by the agent,
   not voided, not shredded at Pack). A job no card prints for by itself
   (released with its lens not stocked or frame not traced) needs "Reprint
   card" first.
1. **Pick starts production.** Done at Pick records `PRINTED` (card taken,
   production begins, the customer is told) and then `LENS_ISSUED`, each
   with its own key. If the second fails, the job is at `printed` and still
   in the Pick queue.
2. **Rework** (`REWORK`) goes from `qc_failed` to `edged`, so a reworked job
   reappears at **Mount**, not Edge (`production.ts`). If a lens must be
   edged again it is a spoiled lens or a remake, which goes back to Pick.
3. `qc_failed` jobs stay in the QC queue as "Failed QC, decide":
   **rework** (`REWORK`: the same lenses go back to Mount) or **remake**
   (`REMAKE_STARTED`: back to Pick for new lenses, one or both). Lens
   spoiled is **not** offered here: `decide` allows `LENS_SPOILED` only at
   `lens_issued`, `edged` and `mounted`, so a lens found spoiled at QC is a
   remake. (Revision 7 said lens spoiled was offered at `qc_failed`; the
   code does not allow it.) The reason for `QC_FAILED` is typed (free
   text); fixed reason codes are phase 2. (A lens pulled because its lot
   is held uses its own step, `LOT_PULLED`, 6.7.5.2.)
4. Outside-lab stages have no station. Jobs in them still show on the
   overview board, which stays.
5. The person picks a station once; the browser remembers it. A switch at
   the top changes it.

### 6.2 The queue

1. Only that station's jobs, earliest due first.
2. Each row: the short job reference, time left, and a colour (section 7).
   **No prescription data in the list**: no lens SKU, no power. The frame
   SKU is packet data too, so it is not in the list either. What a station
   needs appears after a scan, which records a view.
3. Held jobs and exception columns (packet failed, waiting for
   prescription, lens not stocked, frame not traced, lot on hold, pull the lens, card not printed, replace card, pull and
   shred, cut question) do not appear in station queues. Every station shows
   a count at the top: "3 jobs need ops".
4. Refreshes every 15 seconds and after every step.

### 6.3 The station view of one job

1. Opened by a scan or a tap. It shows the packet, so it goes through the
   packet route and is **recorded** as a view, as today. It checks the
   job's status before showing anything (README: a job at `ready` with
   status `pending_rx` holds an old packet).
   1. The packet route gains computed fields: a `lens` object holding,
      per eye, the lens SKU, the as-cut prescription (`lensPowerForEye`,
      2.2: minus cylinder, and sph + ADD for readers) and the PD to edge
      at (`pdForEye`, 2.2), each with the reason when it cannot be
      worked out; and (PR 2) the frame's edger trace slot (2.5). Both are
      added to the named list a lab
      account is given (`LAB_SEES_OF_PACKET` in `production-http.ts`).
   2. **The lab screens drop the customer's name, phone and address too**
      (Chris, 2026-12-05). They are removed from the named list a lab
      account is given; ops accounts still see them. The bench never needs
      them: the parcel label comes from Medusa at Pack. This changes three
      existing things, all part of phase 1:
      1. The job page reads them without a check
         (`admin/routes/lab/[id]/page.tsx`, the delivery address and the
         name and phone lines). It must show them only when present, or a
         lab account's page breaks when it opens a packet.
      2. `screen-routes.unit.spec.ts` asserts a lab account receives
         `customer`; it changes to assert the opposite.
      3. The README's "Lab accounts" section says the lab is shown them
         because it needs them; it changes to say why it no longer is.
2. What the station needs, large, R always on the left:
   1. Pick: the two lens SKUs and shelf positions, the frame SKU, and a
      tick per eye as each lens is scanned (6.5), and the lot list per
      piece (6.7). After each lens scan, the lensmeter panel (6.3.6,
      single-power types) for that eye, so the technician can read the
      uncut lens before it goes in the tray.
   2. Edge: the edger trace slot first (2.5), then three machine steps,
      each with a drawing of that machine's screen (as 6.3.6):
      1. LM-700: mark each lens. With cylinder, turn the lens until A
         reads the job's axis (S and C as expected), then press the
         marking pins; without, centre it and mark. The lensmeter panel
         (6.3.6.3.2) shows the target reading. The types without the panel
         (6.3.6.1) get the prescription table only: `non_prescription`
         is centred and marked; progressives are marked
         from the lens's own engravings (to check when the machines arrive,
         section 11 item 15).
      2. ST-1200 PLUS: block the lens, box mode, with the marking dots on
         the horizontal line; mark R and L.
      3. ALE-1200: recall the trace slot and enter PD per eye (20.00 to
         40.00) and height. The PD shown is `pdForEye` (2.2): for
         `readers`, the near PD, as on the card. The height is the boxed
         centre, 0.00, until the open question below is decided. PD and
         height can instead be entered on the ST-1200, which passes them
         to the edger with the shape.

         **Sphere, cylinder and axis are not typed into either
         machine:** the axis is set by the marking and the blocking.
         Source: the seller's ALE-1200 operation video (YouTube
         `MldGjPCm32U`, 5:10 to 5:45). **To verify when the machines
         arrive** (not here yet, Chris 2026-12-08): the build follows
         this, and the Edge and lensmeter screens are adjusted after the
         first jobs on the real machines.

         **No OC height:** the packet has none (`PrescriptionData` holds
         SPH, CYL, AXIS, ADD and PD). **Default (Chris, 2026-12-08):**
         the boxed centre, the edger's default, for every type; whether a
         fitting height is collected later stays open.
   3. Mount: the frame.
   4. QC: the prescription to compare with the LM-700 reading (the
      as-cut power, 2.2: minus cylinder, sph + ADD for readers), and the
      lensmeter panel (6.3.6, single-power types) for each eye. The
      technician compares by eye in phase 1; the
      panel shows the axis tolerance under the screen (6.3.6.4). At
      `qc_failed`, the rework and remake choices (6.1.3).
   5. Pack: "Shred the card".
3. One primary button, "Done → MOUNT" (the next station). No status
   dropdown.
4. Other steps the job page already offers (hold, note, lens spoiled, frame
   damaged, QC failed) behind a "Problem" button.
5. The screen holds no rules: it asks the job route what is offered
   (`decide`, `alsoOffered`), and steps go through
   `POST /admin/lab-jobs/:id/actions` with the same key and
   `expected_version` handling as the job page.
6. **The lensmeter panel** (Chris, 2026-12-08). A drawing of the LM-700's
   measuring screen showing what it should read for one eye, so the
   technician matches picture to picture instead of reading a table. The
   layout copies the real screen, taken from a seller's LM-700 demo video
   (hyvisionstar.com, `LM-700-C.mp4`, at 2:06; the same model name as
   the lab's Supore unit; to check when it arrives, section 11 item 15): a blue screen, the round
   target with a yellow crosshair, the eye letter (R or L) top right, then
   boxes for S, C, A, H and V, "MARKING OK" under the target, and the
   bottom buttons drawn but inactive.
   1. **Which jobs get it:** the single-power types, `single_vision`,
      `polarised_sport` and `readers`. A readers lens is a single-vision
      lens of power sph + ADD (2.2.4; Chris, 2026-12-08), so its panel
      shows sph + ADD, same cylinder and axis. None for the progressive
      types (the panel would need the distance reference point, not
      shown) or `non_prescription` (no prescription). Jobs without the
      panel keep the prescription table alone.
   2. **The values** come from the per-eye as-cut prescription
      (`lensPowerForEye`, 2.2; sph + ADD for readers) the packet route
      already gives a lab account (6.3.1.1), so the panel
      adds no data to what the lab sees. They are written the way the
      LM-700 writes them: two decimals, an ASCII minus sign ("-"), a plus
      sign on zero ("+0.00").
   3. **What to match is highlighted** (yellow boxes):
      1. At Pick (uncut lens): S and C. A shows "---" whatever the
         cylinder: an uncut lens reads its axis wherever it sits until it
         is marked at Edge.
      2. At Edge, before marking: S, C and A, with A the job's axis: the
         technician turns the lens until A reads it, then marks
         (6.3.2.2.1).
      3. At QC (mounted lens): S, C and A. With no cylinder, A shows 180,
         not highlighted (to confirm on the unit, 6.3.6.6).
      4. H and V (prism) are left empty and not checked in phase 1.
   4. **Tolerance** (agreed, Chris 2026-12-08): the ISO standards rather
      than the US ANSI Z80.1: ISO 8980-1 for the uncut lens at Pick, ISO
      21987 for the mounted lens at QC. The values come from published
      summaries, not the ISO text (Chris, 2026-12-08: "find tolerances
      online somewhere and let's use those"); code: `powerTolerance` and
      `axisTolerance` in `lens-sku.ts`.
      1. **Power** (ISO 8980-1 Table 1, as tabled in the ABDO "Ophthalmic
         Standards Optical Tolerances" sheet, from Essilor's Product
         Information Guide 2019; the mounted standard uses the same power
         values). The band is set by the meridian of highest absolute
         power:

         | Highest meridian | Each meridian | Cyl ≤ 0.75 | Cyl ≤ 4.00 | Cyl ≤ 6.00 | Cyl > 6.00 |
         |---|---|---|---|---|---|
         | ≤ 3.00 | ±0.12 | ±0.09 | ±0.12 | ±0.18 | ±0.25 |
         | ≤ 6.00 | ±0.12 | ±0.12 | ±0.12 | ±0.18 | ±0.25 |
         | ≤ 9.00 | ±0.12 | ±0.12 | ±0.18 | ±0.18 | ±0.25 |
         | ≤ 12.00 | ±0.18 | ±0.12 | ±0.18 | ±0.25 | ±0.25 |
         | ≤ 20.00 | ±0.25 | ±0.18 | ±0.25 | ±0.25 | ±0.25 |
         | > 20.00 | ±0.37 | ±0.25 | ±0.25 | ±0.37 | ±0.37 |

      2. S and C at the LM-700: the reading at 0.25 steps must show the
         expected value. A reading one step off, and every reading of a
         lens whose cylinder tolerance is ±0.09 (most of Klear's low
         powers), is re-centred and read again at 0.01 steps: it passes
         within the tolerance above, otherwise it fails.
      3. A (QC only), ISO 21987 as in the AS/NZS ISO 21987:2011 abridged
         table: ±16° for a cylinder of 0.125 to 0.25, ±9° to 0.50, ±6° to
         0.75, ±4° to 1.50, ±3° to 2.50, ±2° above; no axis check below
         0.125. Wider than ISO 8980's, to allow for mounting. The panel
         states it under the screen and treats 180 and 1 as neighbours.
         The 2017 edition's table was not seen.
      4. An automatic check stays phase 2 (1, "Not in phase 1").
   5. **A reading that does not match:**
      1. At Pick: the eye's tick is only on the screen until Done, so the
         technician unticks that eye (6.5.3.5) and puts the lens in the
         **ops tray**, not back on the shelf: its shelf or box label
         scanned as the right SKU, so the lens was filed in the wrong bin
         or its envelope is mislabelled, and the next job would pick it.
         Then Problem, note, naming the eye and the lot
         number **printed on the envelope** (the lot field holds only the
         prefill). Ops reports it to Operations, which decides whether to
         hold the lot (6.7): if the envelope's printed power is wrong (not
         just the bin), one mislabelled envelope may mean a mislabelled
         lot. No issue is recorded until `LENS_ISSUED`.
         **Accepted limit for phase 1:** the LMS has no quarantine record;
         the lens stays in the on-hand count until the next count, and
         the ops tray is checked daily (proposed).
      2. At QC: `QC_FAILED` (6.1).
      3. Either way the typed text names what is off ("L axis", "R
         sphere"), never the numbers: event detail is free text, and
         nothing blanks prescription numbers there when the prescription
         is blanked.
   6. **The LM-700 must be set to minus cylinder, 0.25 steps** (except
      the re-measure in 6.3.6.4.1), or the
      numbers will not match even for the right lens. The panel says so
      under the screen. **To set and check when the LM-700 arrives** (a
      menu setting; not here yet, Chris 2026-12-08): that
      it is set this way (the demo video does not show the mode), that it
      shows A as 180 with no cylinder (not blank or the last axis), and
      that it shows a zero cylinder as "+0.00".
   7. The panel is a picture with a text alternative ("Expected LM-700
      reading, left lens: S -2.00, C -0.50"). It records nothing; the
      lensmeter takes no data from the LMS (decisions at the top, item 6).

### 6.4 Screen basics

1. Touch targets at least 48 px; key text readable from about 1 m.
2. A sound and a flash for a refused scan or step. A refused lens scan
   at Pick is shown large across the top of the job view, not only next
   to the scan box (Chris, 2026-12-08): the technician is looking at the
   lens, not the box (6.5.3.1).
3. Works on a tablet at the bench and on a desktop.

### 6.5 The lens scan at Pick

**Decided (Chris, 2026-12-07): in phase 1.** A wrong lens found at QC
costs an edged lens and hours of the 24; found at Pick it costs a scan.

1. **What is scanned:** the lens's SKU barcode (Code 128 of the SKU in
   2.1). `production.ts` already calls the issued SKUs "the SKU on each
   lens envelope"; in the build that text becomes "the SKU on the shelf or
   box label". **Decided (Chris, 2026-12-08): the technician scans the
   shelf or box label;** envelopes are not labelled at goods-in. The scan
   proves the right bin, not the right envelope. For single-vision,
   polarised sport and readers lenses, the lensmeter panel at Pick (6.3.6) lets the
   technician catch a lens of the wrong power in the right bin; for the
   other types, it is first caught at QC. A lens of the wrong index or
   material but the right power reads the same on the lensmeter and is
   not caught at any station in phase 1: the accepted cost of not
   labelling envelopes. A refused scan means the wrong bin was scanned;
   the lens may not have left the shelf yet.
2. **Each piece has an eye.** `LENS_ISSUED` sends `detail.lenses` as
   `[{ eye: "R" | "L", sku, lot_id }]` (lot from 6.7), and each `lab_usage`
   row gets `eye` and `lot_id`. The eyes to issue are both at a first
   issue; after `LENS_SPOILED` or `REMAKE_STARTED` they are the eyes that
   step names: both steps gain `detail.eyes` (`["R"]`, `["L"]` or both;
   required), stored on the job as `lab_job.reissue_eyes` and cleared by
   `LENS_ISSUED`. A **first issue** is `reissue_eyes` null, which means
   both eyes. `LOT_PULLED` adds eyes to it (6.7.5.2.4).
   1. `RX_CHANGED` and `LENS_CUT_CONFIRMED` clear it (both eyes): after a
      new prescription the uncut eye from the old one is wrong too.
      `CANCELLED` and `SENT_TO_LAB` clear it. The outside lab always
      makes both lenses: `decide`'s `SENT_TO_LAB` case refuses it while an
      eye is in the tray (`reissue_eyes` set and not both eyes), so no
      in-house lens goes out with a job. A job with both eyes to reissue
      (both pulled, both spoiled) may go out. **Accepted limit for phase
      1:** a one-eye reissue whose SKU has no lot available cannot go to
      the outside lab; it waits in "Lot on hold" for a lot (a receipt or a
      release), or is cancelled. Tests: both eyes pulled, then
      `SENT_TO_LAB` allowed; one eye in the tray, refused. `RX_CHANGED` at `printed` with `reissue_eyes`
      set also sets `next_issue_reason` to `remake` (today it does so only
      for the stages in `LENS_CUT`), since the other eye's lens was issued
      for the old prescription. Accepted: that lens may be uncut, and one
      reason books both eyes of the next issue, so the spoiled eye's
      replacement is booked as a remake too. Test: a one-eye spoil, then
      `RX_CHANGED`, then issue must take both eyes, booked as a remake.
3. **On the screen.** After the card scan, Pick shows each eye to issue,
   with its expected SKU, shelf position, lot list (6.7.3) and an empty
   tick. A lens scan (5.3) fills the tick of an eye still waiting for that
   SKU, R first. The same SKU for both eyes needs two scans.
   1. A SKU that fits no waiting eye: the refusal sound and a large red
      "WRONG LENS" alert at the top of the job view, naming the SKU that
      was scanned: "This is the wrong lens. Put it back on its shelf."
      It clears on the next lens or card scan, a typed SKU, Untick, Done,
      or when the job closes. Nothing is recorded.
   2. A lens scan with no job open is refused with the same sound and a
      large alert across the top of Pick: "No job open. Scan the job card
      first."
   3. A damaged label: the SKU may be typed in the same box, and is
      checked the same way.
   4. Done is offered only when every eye to issue is ticked.
   5. A tick can be cleared before Done ("Untick"), for a lens whose
      lensmeter reading does not match (6.3.6.5). It is screen state only.
      Unticking also resets that eye's lot choice to the prefill (6.7.3);
      the technician then chooses the lot printed on the replacement
      envelope, and tells ops if it is the set-aside lens's lot.
4. **The writer enforces it**; the screen only helps (6.3.5).
   1. **Parsing.** `decide` parses the new shape with a new parser,
      `pieceList`, of `{ eye, sku, lot_id }` (one piece per eye, no eye
      twice); `skuList` is left for `FRAME_DAMAGED`-style uses, and
      `LENS_RETURNED_UNUSED` gets its own parser (6.7.4.3). `UsageLine`
      and the usage insert gain `eye` and `lot_id`. A bare string is
      refused.
   1a. **Everything that sends or reads these steps changes with it**, or
      the job page breaks:
      1. `SAMPLE_DETAIL` (production.ts): `LENS_ISSUED` becomes `{ lenses:
         [{ eye: "R", sku: "SAMPLE", lot_id: "SAMPLE" }] }`, and
         `LENS_SPOILED` and `REMAKE_STARTED` gain `eyes: ["R"]`, and
         `LENS_RETURNED_UNUSED` becomes `{ eyes: ["R"] }`. Without this
         `wouldAccept` re-throws `invalid_detail` and `offeredActions`
         fails for every job (for a return, on exactly the jobs with a
         cut question open).
      2. The warranty-remake route forwards `eyes` with `cause`.
      3. The admin job page forms (`lib/lab.ts`) send `eyes` for spoil,
         remake and return (the return form today is `lensPair`, SKUs),
         and the piece shape for issue. `Effect.return_lenses` becomes the
         returned eyes.
      4. `eventSummary` (`lib/lab.ts`) reads both shapes: old events keep
         string arrays, new ones are pieces (shown as "R: <SKU>"); it
         shows `eyes` on spoil, remake, return and lot-pull events.
      5. `reissue_eyes` is added to `JobState`, `PATCHABLE` and the
         `Effect.patch` type.
   2. **Checking.** `applyProductionAction`, before `decide`, works out the
      job's SKU per eye from the stored packet (2.4) and refuses with
      `invalid_detail` unless the pieces are exactly the eyes to issue
      (item 2) and each piece's SKU is that eye's SKU. The refusal says
      "not this job's lens" and never names the expected SKU.
   3. A packet the packet route would not show (`packetProblem` not null)
      refuses the step with `not_allowed`.
   4. The check reads the packet as part of the step and adds no view
      record. `decide` stays pure.
5. The outside-lab path (`SENT_TO_LAB`) takes no lens scan; it is refused
   while an in-house lens is in the tray (6.5.2.1).

### 6.6 Shipped jobs on the overview board

1. `GET /admin/lab-queue` already leaves out delivered and cancelled jobs.
   It also leaves out a `labelled` job, except on the day it was labelled
   (Asia/Bangkok, from midnight) and while it is overdue
   (`OVERDUE_AFTER_HOURS.labelled`: no delivery 72 hours after labelling),
   so a lost parcel still shows.
   1. The filter is in `listQueue`'s query, not applied after it: old
      `labelled` jobs sort first (oldest `stage_since`) and would
      otherwise fill `QUEUE_LIMIT`.
   2. The board shows them in a column keyed `shipped_today`, titled
      "Shipped today" (overdue ones too, flagged). `boardColumn` still
      returns `labelled`; the board maps it.
2. **A search box** on the board opens any job, shown or not. New route
   `GET /admin/lab-jobs/find?q=`: a full reference (`labjob_…`) or short
   reference (`lab-` and 8 characters) for any account; an order id for
   ops accounts only. A lab account's order-id search answers "not found",
   the same as no match, so it cannot confirm an order-to-job link.
   1. The path `/admin/lab-jobs/find` also matches the existing
      `/admin/lab-jobs/:id` route and gate pattern. Before build: confirm
      Medusa's router serves the fixed path before `[id]` (else name it
      `/admin/lab-job-search`). It is added to `LAB_MAY_REACH` on its own
      line, and the gate test checks both it and `:id`.

### 6.7 Lens lots

**Decided (Chris, 2026-12-07): build lot traceability, stock side in
Klear Operations and customer side here.** Why: the MOPH quality system
for medical devices (2566) requires traceability by lot (clause 3.6.2, in
force) and a recall procedure (Chapter 4, in force 1 January 2027). Design:
`Klear-accounting/LENGOLF research/LENS-LOT-TRACEABILITY-DESIGN.md`,
section 4 is this part. Lenses only; frames are not a medical device here.

1. **Order of work.** Operations PR A (lots, receiving, holds, the per-lot
   push, ingest of feed v1 and v2) ships first; this part deploys after it;
   then Operations refuses v1 for lenses. Both must be live before the
   first lens receipt, so there is nothing to backfill.
2. **What Operations sends: two pushes, three tables.** It replaces
   `lens_stock_snapshot`. One lot can cover several SKUs.

   > **Draft, to settle with Operations PR A (decided 2026-12-07).** This
   > item 2 is the push contract between Operations and Medusa. Operations
   > owns half of it, and it still has the open conflict in 2.1. Ten
   > review rounds checked revision 8; the last three kept finding new
   > gaps in this contract, and the round-10 fixes in it are not
   > reviewed. Settle it with Operations and review it again before
   > build. The rest of 6.7 (the bench rules, the writer's refusals, the
   > pull step and the recall screen) found no path for a held-lot lens
   > to reach a customer in rounds 8 to 10.
   1. **Conflict to settle with Operations before build.** The design has
      Operations push on every receipt, hold and release, during the day.
      The current snapshot route refuses that: `as_of` must be a closed
      day (`not_yet_closed`) that ends a release window (`not_a_release`),
      because on-hand is only true at a window's end. Proposal: split the
      push.
      1. **The lot list** (`POST /ops-sync/lens-lots`, section 9), any
         time, with a whole-number `version`: Operations sends max(now
         in milliseconds, last accepted + 1), so versions only rise, even
         within one millisecond or after a clock step. Each push is the
         whole state. Two arrays:
         1. `lots`: the lots **with stock**, one row per (lot, SKU):
            `lot_id` (the Operations lot id), `sku`, `lot_no`,
            `manufacturer`, `first_received_at`, `held`.
         2. `held_status`: per lot, `lot_id` and `held`, for every lot
            ever held that has no stock left. It updates `lens_lot.held`
            and never `lens_lot_sku`, so a used-up lot is never offered at
            Pick but its release still arrives. It follows the same
            `held_version` rule as `lots` and sets it. A row for a lot not
            in `lens_lot` stores nothing and is listed in the answer as
            `unknown_lots`. A lot in both arrays is refused (the push).
            `lots: []` with `held_status` is accepted, and counts as an
            empty list for 6.7.5.1.1.
         2a. A lot that leaves both arrays keeps its stored `held`.
         3. A lower version is refused with `409` carrying
            `stored_version`; an equal version with the same content hash
            answers success (a retry after a lost response), with
            different content it is refused. The hash is over a canonical
            sorted form of the rows. **On any refusal Operations re-pushes
            its current full state at `stored_version + 1` at once**, and
            alerts if that also fails; it also pushes its full state on a
            schedule, so a lost push heals itself. The version and content hash are kept in a one-row
            table, `lens_lot_list_state`, written in the same transaction.
         4. Only a disagreement on `held` among one lot's rows refuses
            the push. For `lot_no`, `manufacturer` and `first_received_at`
            (defined as the lot's earliest receipt, lot level), the push is
            applied, the stored values are kept when they differ, and the
            lot is listed in the answer for an alert. So a recall by the
            stored lot number always works, and a cosmetic fault never
            stops a hold.
         5. No fixed row cap below what Operations can hold: the cap is a
            setting, and a refusal for size alerts like any other.
      2. **On-hand per lot** (the existing lens-stock route, changed): rows
         of (`lot_id`, `sku`, `on_hand`), keeping today's `as_of` rules,
         with the window. No `held`. Rows whose (lot, SKU) is not in
         `lens_lot_sku` are dropped, stored nothing, and listed in the
         answer as `unknown_lots`; Operations alerts on them. A push with
         every row dropped keeps the previous snapshot and answers
         `422`. Dropping is
         safe: the lot shows "not yet counted" until the next push.
   2. **The three tables.**
      1. `lens_lot` (durable): one row per lot, id, lot number,
         manufacturer, first received, `held` and `held_version`. Upserted
         from every lot-list push (`held` only when the push's version is
         higher than `held_version`), never deleted or blanked. The recall
         (item 6) resolves a lot number through it.
      2. `lens_lot_sku`: the (lot, SKU) pairs of the latest `lots`
         array, replaced whole by each lot-list push. This is **"the
         current list"** wherever the spec says so (Pick's list, item 4.1,
         6.7.5.1).
      3. `lens_lot_snapshot`: (lot, SKU, `on_hand`, `as_of`), replaced
         whole by each on-hand push, as today. `lensStock()` works per lot:
         the snapshot plus usage since `as_of`. A pair with no on-hand row
         shows "not yet counted".
   3. **One writer per table, under a lock.** The lot-list push writes
      `lens_lot`, `lens_lot_sku` and `lens_lot_list_state` in one
      transaction under an advisory lock (as `replaceLensSnapshot` is today), with the version check, so
      two pushes at once cannot commit out of order (refusals as item
      2.1.1.4). Pick's list (`lens_lot_sku`
      joined to `lens_lot`, left-joined to on-hand), the issue check
      (item 4.1), `lot_on_hold` and `heldLotEyes` all read `held` from
      `lens_lot`, so they never disagree. A lot received this morning is
      pickable at once, with an on-hand of "not yet counted".
3. **Pick records a lot per piece.** Beside each eye's SKU, shelf position
   and scan tick (6.5), a list of that SKU's available lots (item 3.1),
   oldest `first_received_at` first, prefilled with the first. Lot number and
   received date are shown. The lot is **chosen from the list, never
   typed**: a typed lot number is the error this prevents. The job card is
   unchanged (it prints before Pick).
   1. **Available** means: in the current list and not held. The count
      is not part of it, because it can be low while lenses are on the
      shelf (a return not booked back, 6.7.4.3; a second receipt before
      the next window; a count correction). `lot_on_hold` (5.1), the card
      rule (3.1.1) and the writer use this test.
      1. Pick lists every available lot: those not counted out (counted
         figure, snapshot plus usage since, above 0, or not yet counted)
         oldest first, then counted-out lots, marked "counted 0". It
         prefills the oldest that is not counted out. Any listed lot can
         be chosen, so the lot on the envelope in hand is always
         recordable.
4. **The writer** (pieces as in 6.5.2).
   1. Refused (`invalid_detail`): a lot that is held, a lot not in the
      current list, or a lot with no row for that piece's SKU.
   2. Not refused: a lot counted at zero (item 3.1.1; the count can lag,
      2.3.3).
   3. `LENS_RETURNED_UNUSED` takes `detail.eyes` (its own parser; no SKU
      and no lot sent). The returnable eyes are the pieces of the job's
      **latest `LENS_ISSUED` event**, as `service.ts` already allows only
      that event's pieces. This keeps a gap the code already has: after a
      one-eye spoil at `lens_issued`, the other eye's first-issue piece may
      still be uncut, but cannot be returned, so stock and its lot are off
      by one piece until a count. Accepted for phase 1. Each
      returned piece goes back with the SKU and `lot_id` on its own usage
      row. An eye not in that event is refused.
   4. Spoilage and remakes need no new rule: the spoiled piece's lot is
      on its own row, and the replacement issue picks a lot again.
5. **A lot on hold, effects on open jobs.**
   1. **Lot on hold** (system hold, kind `lot_on_hold`, after lens and
      frame in 2.5.5). `lab-readiness` scans jobs at `ready` **and**
      `printed` with an eye to issue (6.5.2), which includes a job back at
      `printed` after a spoil. A job is held when an eye to issue has a
      SKU with no lot available (item 3.1: every listed lot of it held,
      or none listed),
      with keys `hold-lot:<job id>:<event_seq>` and
      `release-lot:<job id>:<event_seq>` (2.5.5.2a), and released when a
      lot is available again.
      1. **No list, no lot holds.** While the lot list is absent or empty
         (before the first push, or a fault), no job is held for lots and
         "jobs need ops" shows "Lot list missing". Issue is refused
         meanwhile (item 4.1), which the banner explains.
      2. **Column rule**, as 2.3.5.3: a job is in **"Lot on hold"** when
         it is at `ready` or `printed` with an eye to issue, the list is
         present
         and an eye has no lot available, **or** it is held with
         `hold_kind = lot_on_hold`. So a job a person releases without a
         fix stays visible, not lost in Pick where every issue is refused.
      3. The 24-hour clock keeps running (7.4): overdue is the truth.
   2. **Pull the lens, issue again.** Not a hold: **the writer stops the
      lens**, and the board shows the job.
      1. **Which eyes.** At `printed` with `reissue_eyes` set, or at
         `lens_issued`, `edged`, `mounted`, `qc_failed` or `qc_passed`: an
         eye **in the tray** whose lens came from a lot that is held. An
         eye is in the tray when it is not in `reissue_eyes` and it has a
         latest issue row after the job's latest `SENT_TO_LAB`. This
         includes the eye a one-eye warranty remake keeps from the
         returned glasses (a one-eye warranty remake always takes the
         glasses back; Klear never sends a customer a single lens, Chris
         2026-12-08): that lens is
         going back to the customer, so a
         held lot stops it too. Outside-lab stages are not checked, but
         `SENT_TO_LAB` itself is blocked (item 2), so no job leaves for
         the outside lab with a held-lot lens.
         1. **The latest issue row** of an eye: among the job's
            `lab_usage` rows written by a `LENS_ISSUED` event, with qty -1
            and a non-null `eye` and `lot_id`, the one with the highest
            event `seq`. Rows from before this change (no eye, no lot),
            `FRAME_DAMAGED` rows and returns are skipped; old rows can
            carry no lot (6.7.1), so nothing is missed.
         2. One shared, pure helper, `heldLotEyes(job, latest issue rows,
            seq of the latest SENT_TO_LAB, held lots)`, answers this for the writer, the production route
            and every `boardColumn` caller.
         3. **Held lots are read from `lens_lot`** (6.7.2.2.1), which is
            never emptied. So a missing or empty lot list (6.7.5.1.1) never
            makes a held lot look released.
      2. **The writer refuses forward steps.** Under the row lock, while
         `heldLotEyes` is not empty, it refuses with `not_allowed` ("pull
         the lens first: L") `LENS_ISSUED`, `EDGED`, `MOUNTED`,
         `QC_PASSED`, `QC_FAILED`, `REWORK`, `PACKED` and `SENT_TO_LAB`
         (one shared list, `BLOCKED_BY_LOT`). This holds from the moment
         the lot's hold reaches Medusa, needs no `lab-readiness` run, and
         does not depend on any hold or release a person made. The check
         sits after the replay lookup, beside `expected_version`, so a
         step that committed before the hold arrived still replays.
         1. Still allowed: `LOT_PULLED`; `LENS_SPOILED`; `REMAKE_STARTED`
            from `qc_failed`, which the writer refuses (`invalid_detail`;
            the screens walk's `GOOD.REMAKE_STARTED` names both eyes)
            unless its `eyes`
            cover `heldLotEyes` (the form prefills them; a QC failure is
            still booked as a remake); `HOLD`, `RELEASE`, `RX_CHANGED`,
            `CANCELLED` and the notes.
         2. **Offers match.** `offeredActions` gains a `pull_eyes` input
            and leaves out `BLOCKED_BY_LOT` when it is not empty; the
            production route passes it, and the screens walk gains a
            held-lot case that passes the same input, so the job page
            offers only what the writer records.
      3. **On the board.** `boardColumn` gains an input, `pull_eyes` (the
         helper's answer), passed by the same callers as `frame_traced`
         (2.5.2.2). A job with `pull_eyes` not empty is in the new
         exception column **"Pull the lens"**, before "Lot on hold" and
         `on_hold` (so a job that is also held, or also waiting for a lot,
         shows the step ops can take now), counted in "jobs need ops", and kept out of station
         queues (6.2.3).
      4. **The step, `LOT_PULLED`**, not `LENS_SPOILED`: the reason is not
         typed, so nobody can type "lot on hold" to skip a remake.
         1. A **stage action** (`STAGE_ACTIONS`, so it needs
            `expected_version` and bumps `stage_version`), from the five
            stages above **and** `printed`, always to `printed` (at
            `printed` a same-stage move, which still bumps the version, so
            an open Pick screen reloads). `detail.eyes` names the eyes;
            `decide` parses them and sets `reissue_eyes` to the existing
            `reissue_eyes` (null counting as none here) plus the named
            eyes.
         1a. **Exempt from the on-hold guard.** It only takes a lens out
            and never moves the job forward, and its patch does not touch
            `on_hold`, so a held job stays held. Without this, a job held
            for `lot_on_hold` with a held-lot lens in the tray could not be
            pulled until a person released the system hold, which 2.5.5.2b
            would then disarm. The "refuses every step while on hold" test
            carves it out.
         2. The writer checks, under the row lock and after `decide` (as it
            reads the write-off quote, service.ts), that each named eye is
            in `heldLotEyes`, else `not_allowed`.
         3. **Offered only when `heldLotEyes` is not empty.**
            `offeredActions` leaves it out, as it leaves out `PACKET_*`;
            the two board tests that tie offers to `decide` carve it out,
            and `screens.db-suite` puts it in `NEEDS_OTHER_ROWS`. The
            production route passes `heldLotEyes` into `alsoOffered` (new
            argument) as `lot_pull: ["L"]` or null, given to lab accounts
            too: eye letters only, no lot and no SKU. It joins
            `LAB_ACTIONS` only (one door per action, as the routes test
            requires); ops use it from the job page like any lab action.
         4. **Effects.** `remake_count` unchanged; `next_issue_reason` =
            `spoilage_replacement`, the same as `LENS_SPOILED` today, even
            inside a warranty remake (a stock reason, not what the customer
            sees). No new card (3.1.7). Lot pulls are told apart from
            spoilage in the reports by the `LOT_PULLED` event.
         5. **The customer is not told.** A new case in `projectedState`:
            `printed` via `LOT_PULLED` is null (today `printed` gives
            `sent_to_lab` for anything but `REMAKE_STARTED`), so nothing
            new is sent; the next step (`LENS_ISSUED`) sends "in
            production". A customer who had seen "QC passed" sees "in
            production" again, which is true.
         6. **Where it is done.** From the job page, or by scanning the
            card at any station, which shows "Pull the lens: L" and the
            steps still allowed (item 2.1). A same-stage pull at `printed`
            resets `stage_since`; accepted, since overdue uses `due_at`
            (7.5).
         7. **Pick after the pull.** `reissue_eyes` joins `LAB_SEES`
            (8.5), so Pick shows exactly the eyes to issue.
      5. Tests: with a lot held and no `lab-readiness` run, `QC_PASSED`
         and `PACKED` are refused at once; a person's earlier hold and
         release change nothing; an empty lot list does not release a held
         lot; `REMAKE_STARTED` at `qc_failed` covering the held eye is
         allowed and counts as a remake; the pull is refused for an eye not
         in `heldLotEyes`; at `printed` after a one-eye spoil, `LENS_ISSUED`
         is refused until the other eye is pulled, and the pull adds it and
         bumps the version; a one-eye warranty remake whose kept eye is
         from a held lot cannot be packed until that eye is pulled;
         `SENT_TO_LAB` is refused with a held-lot lens in the tray; a job
         held for `lot_on_hold` can still be pulled and stays held; an older
         lot-list version, or two pushes at once, never un-hold a lot; a
         `PACKED` replayed after the hold arrived returns its result; a
         lot held then released at zero stock is released in Medusa; a
         push whose rows for one lot disagree on `held` is refused; an
         on-hand push arriving after the lot list does not remove a lot
         received this morning;
         `REMAKE_STARTED` not covering the held eye is refused;
         `remake_count` unchanged; no
         customer message; the transition table lists it; the job page
         offers no blocked step; `alsoOffered`'s test gains `lot_pull`; the
         admin lab test gains its form and label.
      6. 6.1.3 stands: `LENS_SPOILED` is not offered at `qc_failed`, and
         its stages do not change.
   3. A job at `packed`, `labelled` or `delivered` goes on the recall list
      (item 6).
   4. **Not in the ops alert feed.** "Lot on hold" and "Pull the lens" do
      not go to `/ops-feed/lab-alerts`. Operations knows each lot's SKUs,
      so an order id next to a lot would reveal that order's power. Lot
      problems are seen in the LMS and on the recall screen.
6. **Recall screen, ops only** (not in `LAB_MAY_REACH`; a lab account is
   refused). `GET /admin/lens-recall?lot=<lot number or lot id>`, resolved
   through `lens_lot` (item 2.2).
   1. Output, for every job with a usage row of that lot: job id, order
      id, stage, delivered date, the pieces as **eye, reason and count**
      (order, spoilage replacement, remake), and the order's email and
      phone from the Medusa order. **No SKU**: the SKU reveals the power
      (2.1). Exportable as CSV for recall letters.
   2. **Every query and every export is recorded** (`lab_recall_access`:
      who, when, the lot, export or not), because the result joins
      customers to a medical-device lot.
   3. It reads `lab_usage`, `lens_lot` and the order, never the
      prescription, so it works after the lab copy is blanked at 60 days
      (`rx-retention.ts`, which blanks only `packet_snapshot`). `lab_usage`
      and `lens_lot` rows are kept at least 2 years. **Default (Chris,
      2026-12-08): nothing is deleted** until the MOPH retention period
      and what a PDPA erasure request inside it does are decided.
7. **Release feed v2.** Usage rows carry `lots: [{ lot_id, net_qty }]`
   adding up to the row's `net_qty`, still weekly, still with no job,
   order, eye, day or time. Contract text:
   `integration-contracts/production-usage-v2.md` (written in Operations
   PR A).
8. **Who may hold and release a lot: Chris only** (2026-12-08), in
   Operations. The retention period: the default above (6.7.6.3).

### 6.8 Settled while building the stations (PR 3, 2026-12-26)

1. **Order of a station's list:** the oldest order first, until PR 4 gives
   each job its due time.
2. **No shelf position at Pick** (6.3.2.1, 6.5.3): nothing records where a
   lens is kept. Pick shows the SKU, which is what the shelf label says.
3. **No lot** (`lot_id`, lot list) anywhere yet: it comes with 6.7.
4. **Plano jobs** have no SKU to compare a scan with. Pick and the writer
   take any lens SKU without a power, and refuse one with a power.
5. **What a scan is** (5.3): keys at most 100 ms apart, each from the last,
   ended by Enter. The physical key is read, so Thai input and Caps Lock do
   not matter.
6. **The job is opened through `GET /admin/lab-jobs/:id/production`**, not
   `GET /admin/lab-jobs/:id` (5.4): it says which steps the job offers.
7. **Pack makes no packet view.** It shows nothing of the packet.
8. **The same label read twice** says "ALREADY SCANNED", not "WRONG LENS":
   the lens in hand is the right one.
9. **A bad or blanked packet** (6.5.4.3) is refused by `packetForbids`, so
   the job page and the stations never offer the issue either.
10. **At Edge after a one-eye remake**, the screen says which lens was
   issued this time; the other is edged only if it has not been cut. The LMS
   does not record which lens has been cut.
11. **One lens alone is refused for a type with no stock SKU**
    (progressives): it could be neither issued here nor sent out while the
    other is in the tray. Both are replaced.
12. **A warranty remake that fetches the prescription again** (blanked 60
    days after delivery) replaces both lenses: the customer's prescription
    may have changed since the first pair, and nothing is left to compare
    the kept lens with. Within the 60 days one lens can be replaced.
13. **Plano at the edger:** the order has no PD, and a lens without a power
    needs none. The screen says to leave the PD the edger shows.
14. **Jobs in production before this is deployed:** a job already back at
    Pick for one lens has no eye recorded, so it asks for both. Lenses
    issued before this have no eye; a return of both leaves it empty.

---

## 7. The 24-hour clock

1. **Due** = the moment the payment succeeded + 24 hours.
   1. Medusa does not know that moment. The storefront takes the money at
      Opn, then completes the cart with Medusa's placeholder payment
      provider (`pp_system_default`), so Medusa's payment record and the
      order's `created_at` hold the time the order was made. If completing
      the cart fails, a later sweep makes the order, possibly hours later.
   2. **So the storefront stamps it** (new storefront code, part of phase
      1): `klear_paid_at`, an ISO time, from the Opn charge's own `paid_at`.
      The storefront does not keep that time today (its records stamp when
      the order was made, and the webhook checks only that the charge is
      paid), so both cart-completion paths (the payment webhook and the
      late-completion sweep, which re-fetches the charge) read it from the
      charge. It is written to the **cart's** metadata before
      `cart.complete`, so it arrives on the order the same way the other
      `klear_*` keys do, and no later update can overwrite other metadata.
      **To prove in a test during build:** that this cart key is on the
      order. It joins the wire contract in the README ("Order-level
      metadata").
   3. A job whose order has no `klear_paid_at` (older orders, or a fault)
      falls back to the order's `created_at`, and the job screen says
      "due time estimated". The board counts how many jobs use the
      fallback, so a broken stamp is visible.
   4. **Send-later orders (Chris, 2026-12-05):** the clock starts when the
      prescription has arrived and the packet is usable (the first moment
      the job could be worked on, or found unstocked), not at payment. Until then the job is in
      "Waiting for prescription", showing time since payment, and is not
      counted in the on-time figures.
2. Stored on the job as `due_at`: at creation, or for a send-later order
   by the writer, in the same write in which the packet build records
   `READY` for a job whose `due_at` is still empty. Not by a scheduled
   job: a card can be picked within seconds of `READY`, before a
   once-a-minute job would run, and a job left with no `due_at` looks like
   an old one (item 5). A changed prescription, a
   remake or a hold does not move it: the customer's wait does not reset.
3. **Due soon** when under 6 hours are left; **overdue** after `due_at`.
   Both are settings.
4. Never pauses. A held job **is** shown as overdue once past `due_at`
   (today `isOverdue` never flags a held job; that changes, because the
   clock rule is the customer's wait).
5. `board.ts`: `isOverdue` uses `due_at` for every job before `labelled`.
   The per-stage hours stay only for `labelled` and for jobs created before
   `due_at` existed.
6. The lab reports gain one number per week: the share of jobs packed
   before `due_at`. Packed, not delivered: the target is shipping.

---

## 8. Data changes

1. `lab_job.due_at` (timestamp, nullable for old jobs and for send-later
   jobs still waiting) and `due_at_estimated` (boolean), set as in 7.2.
   `lab_job.hold_kind` (text, nullable; `lens_not_stocked`,
   `frame_not_traced` or `lot_on_hold`; 2.3.5, 2.5, 6.7).
   A migration fills them for open jobs.
2. `lab_print` (new): id, job id, kind (`auto`, `replacement`,
   `warranty_remake`, `reprint`), reprint reason (fixed list), status
   (`waiting`, `fetched`, `done`, `failed`, `void`), packet hash, fetched
   at, done at, failure code. At most one live (`waiting` or `fetched`) card
   per job and kind, by a partial unique index, so two `pending` calls at
   once cannot queue two. **No card content and no SKU is stored**: the
   content is built from the packet when fetched, so the prescription stays
   only where the retention job already blanks it. The packet hash is a
   one-way digest of the whole packet, not of the prescription alone.
3. No lens SKU columns on `lab_job` (2.1).
4. A new stage action, `LOT_PULLED` (6.7.5.2.4), in `production.ts` with
   its rules, the writer's `BLOCKED_BY_LOT` refusal, its `projectedState`
   case and tests (6.7.5.2.5).
4a. A new note action, `CARD_DESTROYED` (3.3; the `ACTIONS` count test
   moves from `+ 10` to `+ 11`), in `production.ts` with its
   rules and tests.
5. `LAB_SEES` gains `due_at`, `due_at_estimated`, `reissue_eyes` (6.5.2)
   and the card flags, so a
   lab account sees time left.
6. Storefront: `klear_paid_at` on order metadata (7.1).
7. Frame products (not variants): `edger_trace_slot` in product metadata
   (2.5). No migration; it is entered in Medusa admin.
8. Lots (6.7.2): `lens_lot` (durable, never deleted), `lens_lot_sku`
   (the current list) and `lens_lot_snapshot` (on-hand) replace
   `lens_stock_snapshot`; the lot list's `version`;
   `lab_usage.lot_id` and `lab_usage.eye` (nullable columns, because of
   old rows; the writer requires both on every new lens issue row);
   `lens_lot_list_state` (version, content hash); `lab_recall_access`; `hold_kind` gains `lot_on_hold`; `lens_lot.held`
   and `lens_lot.held_version`.
9. `lab_job.reissue_eyes` (text array, nullable; 6.5.2) and
   `lab_job.frame_product_id` (text, nullable; 2.5.2), the latter filled
   for older jobs by `lab-readiness` and `ensureCards`, not a migration.

All go through `medusa db:generate` and the module snapshot.

---

## 9. Routes

New:

| Route | What | Who |
|---|---|---|
| `GET /lab-print/pending` | Cards to print | print agent secret |
| `POST /lab-print/:id/done` | A card printed | print agent secret |
| `POST /lab-print/:id/failed` | A card failed | print agent secret |
| `GET /admin/lab-stations/:station` | One station's queue (no packet data) | lab and ops |
| `POST /admin/lab-jobs/:id/reprint` | Queue a reprint with a reason | lab and ops |
| `GET /admin/lens-recall?lot=` | Jobs and contacts for a lot, CSV export, every use recorded (6.7.6) | ops only, never lab |
| `GET /admin/lab-jobs/find?q=` | Open a job by reference; order id for ops only (6.6.2) | lab and ops |
| `POST /ops-sync/lens-lots` | The lot list with its `version`, any time (6.7.2.1); the on-hand route changes with it | a new secret, `KLEAR_LENS_LOTS_SECRET`: unset answers `503`, and each lens secret is refused on the other route (tested) |

1. The `/admin` routes join the lab gate's list (`LAB_MAY_REACH`) and both
   of its tests.
2. Lab accounts get jobs cut down through `jobFor` / `LAB_SEES`, as today.
3. `GET /admin/lab-queue` gains the new columns and `due_at`, and drops
   `labelled` jobs as in 6.6.
4. The station view uses the existing job, production and packet routes.

---

## 10. How we know it works

1. `lensSkuForEye`: a table test over the stocked list, plus-to-minus
   conversion (including axis wrap at 90 and 180), zero cylinder, `-0.00`,
   0.25-step cylinder gets its own SKU, off-grid sphere, both indexes;
   `readers` adds each eye's ADD (no ADD counts as 0; off-grid ADD is a
   fault), other types ignore ADD. `lensPowerForEye`: a readers packet's
   computed prescription, card table and panel values equal sph + ADD.
   `pdForEye`: a readers job's card and Edge screen show the same PD,
   distance PD less the offset per eye; other types show the packet PD.
2. Print flow, database tests:
   1. A paid order gets exactly one card, which survives the automatic
      hand-off attempt and a Retry (the row rewrites that do not change the
      packet).
   2. Two `pending` calls at once queue one card.
   3. The print is recorded once, at fetch, even when re-offered after a
      timeout; `done` twice changes nothing more.
   4. A changed packet, a cancel or a blanking voids the card; a hold, a
      failed hand-off or a changed prescription still being rebuilt holds
      it back, and it prints after release.
   5. The old packet can never be printed in the changed-prescription window
      (job at `ready`, status `pending_rx`), and a replacement card is
      queued once the new packet is stored.
   6. A warranty remake and a reprint print at their stages.
   7. A send-later job gets a card only after its prescription lands.
   8. Printing leaves the job at `ready`; nothing is projected to the
      storefront until Pick.
3. Storefront: `klear_paid_at` is stamped on both cart-completion paths,
   with the Opn paid time, not the time of completion.
4. Lab gate: both existing tests pass with the new routes, and the print
   routes refuse every admin session and any wrong secret.
5. Board: `due_at`, due soon, overdue while held, old jobs without
   `due_at`, and the new columns.
6. Screens: the station screens offer no step the writer refuses (the same
   walk the job page has today), and the queue lists carry no packet field.
7. End to end on staging with a real printer and scanner: pay a test order
   at night, the card prints with nobody at the lab computer, scan it
   through every station to Pack, scanning both lenses at Pick.
8. Lens scan (6.5), writer tests: a wrong SKU, a piece on the wrong eye,
   a pair with one right and one wrong, one lens at a first issue, and the
   other eye's lens after a one-eye spoil (its lot not held, 6.7.5.2) are
   refused, leave the job at
   `printed`, book no usage and do not name the expected SKU; the pair, a
   pair of the same SKU, and the right eye after a one-eye remake are
   accepted; `wouldAccept` still works with the new sample detail; a bare
   SKU string is refused.
9. Trace slot and system holds (2.5): no slot holds the job and no card
   prints, even before `lab-readiness` runs; recording the slot on the
   product releases it and the card prints; a frame whose `klear_sku`
   differs from its variant SKU still finds its slot; a job unstocked and
   untraced is held for the lens first, then the frame; a held job whose
   new prescription is unstocked moves to the lens kind in **one** write
   (no moment at `ready` unheld, so no card and no `PRINTED` in between);
   a slot removed after a system release holds the job again (the key
   has moved on with `event_seq`); a person's release is not undone by the
   system; a system `RELEASE` whose kind does not match the job's is
   refused under the lock, so a person's hold placed meanwhile survives;
   a SKU off the stocked list prints no card; an old job with no
   `frame_product_id` is filled before its slot is checked, so none is
   held at deploy; a system write whose `read_seq` is stale gets
   `conflict` and is skipped; a person's hold is never swapped.
10. Board (6.6): a job labelled today shows, one labelled yesterday does
    not, one overdue does; the search opens a job that is not shown.
11. Lots (6.7): a held lot, an unknown lot and a lot of another SKU are
    refused at issue; zero on hand is not; the prefilled lot is the oldest
    available; a released, used-up lot (in `held_status` only) is neither
    listed, prefilled nor counted as available; an equal-version retry
    with the same content succeeds and with different content is
    refused; an on-hand row for an unknown pair is dropped and reported;
    a one-eye reissue cannot be sent out and a both-eyes one can; a counted-0 lot is listed last and can be
    chosen; a `held_status` release for an unknown lot is reported, not
    refused; a reordered retry succeeds; a held lot moving from `lots` to
    `held_status` stays held; an all-dropped on-hand push keeps the
    previous snapshot; a return takes eyes, only of the latest `LENS_ISSUED`
    event, each to its row's lot; an eye from an earlier issue is
    refused; every
    lot of a SKU held holds an unissued job at `ready` or `printed`, and
    releasing a lot releases it; a person's release leaves it in "Lot on
    hold"; an absent list holds nothing; a lot list with an older version
    is refused; a held lot flags an issued, unpacked job until that eye is
    pulled (`LOT_PULLED` cases in 6.7.5.2.5); an empty list is
    treated as absent; neither lot
    column reaches the ops alert feed; the recall
    finds every job and contact for a lot after the prescription is
    blanked and after the lot has left the snapshot, shows no SKU, records
    each query, and refuses a lab account; feed v2 rows add up per lot.
12. Search (6.6.2): a lab account's order-id search answers "not found";
    the gate test covers `/admin/lab-jobs/find` and `:id`.
13. Eyes (6.5.2): `offeredActions` works on every stage with the new
    sample details, including a job with a cut question open;
    `eventSummary` shows old string events and new piece events; the
    warranty remake sends `eyes`; a one-eye spoil then `RX_CHANGED` issues
    both eyes.

---

## 11. Questions — answers (2026-12-05)

1. **Cylinder in 0.25 steps:** stocked, never rounded (2.2.2).
2. **Send-later orders:** counted only once the prescription has arrived
   and the packet is usable (7.1.4).
3. **No customer name, phone, address or order number on the card, and
   none on the lab screens:** agreed (3.2, 6.3.1.2).
4. **A power Klear does not stock:** hold and alert (2.3.5).
5. **Lens SKU format** `LENS-SV-156-M225-M050`: agreed.
6. **Due soon** at 6 hours left: agreed.
7. **Printer:** none bought. Use phenol-free direct thermal stock (no BPA
   or BPS developer), as plain tags without adhesive since the card sits
   in a tray. Choose the printer and stock together when building.
8. **Lens scan at Pick:** in phase 1 (6.5). (2026-12-07)
9. **Edger trace slot** per frame model, on the card and the Edge screen;
   no slot holds the job (2.5). (2026-12-07)
10. **"Shipped today"** on the board until midnight (6.6). (2026-12-07)
11. **Lens lots**: build traceability by lot, both sides (6.7). (2026-12-07)
12. **Pick scans the shelf or box label**; envelopes are not labelled
    (6.5.1). (2026-12-08)
13. **Lot hold and release:** Chris only (6.7.8). (2026-12-08)
14. **Edger slots:** 500 (2.5.1). (2026-12-08)
15. **Machines:** not here yet. The Edge workflow (including how
    progressives are marked), the LM-700 screen and settings, and the
    edger's slot count are checked when they arrive, after the build
    (2.5.1, 6.3.2.2, 6.3.6, 6.3.6.6). (2026-12-08)
16. **Readers:** picked as a single-vision lens of sph + ADD, edged on
    the near PD (2.2.4, 6.3.2.2.3, 6.3.6.1). (2026-12-08) The near-PD
    amount, 1.5 mm per eye, was confirmed by Chris the same day (2.2).
17. **QC tolerances:** ISO 8980-1 at Pick, ISO 21987 at QC, values
    copied from the standards before build (6.3.6.4). (2026-12-08)
18. **One-eye warranty remake:** the glasses always come back; Klear
    never sends a single lens (6.7.5.2.1). (2026-12-08)
19. **Build approved** (2026-12-08). Tolerances from published summaries
    of the ISO tables (6.3.6.4); the stocked list is provisional until the
    lens order is placed (2.3.1); safe defaults for the open questions:
    the boxed centre for edge height (6.3.2.2.3), nothing deleted for lot
    retention (6.7.6.3).

---

## 12. Out of scope

1. Orders with more than one pair. One pair per order is enforced today
   (storefront DECISIONS, "One pair per order"); the card, the clock and
   the stations assume it.
2. Outside-lab jobs, the lab provider hand-off and edger data links.
