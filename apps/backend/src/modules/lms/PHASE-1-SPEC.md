# LMS phase 1 — job card, scan, station queues, 24-hour clock

Status: **draft for Chris's review**, 2026-12-05. Nothing here is built.
Revision 7: Chris's answers of 2026-12-05 added, including 0.25-step cylinders. Six independent review rounds against the code; round 6 found no blockers or majors, and its minor findings are fixed.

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
   lensmeter) take no data from the LMS; values are typed into them.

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

Not in phase 1 (phase 2 or later): checking picked lenses by scanning shelf
labels, QC readings with an automatic tolerance check, fixed reason codes,
undo of a step, an owner dashboard. Phase 1 must not make these harder: the
card and the shelf labels carry the same SKU barcode so phase 2 can check a
pick by scanning.

---

## 2. Lens SKU for each eye

### 2.1 The SKU naming (needs Chris's OK)

There is no agreed lens SKU format yet. `klear_lens_order_001.csv` lists
index, sph and cyl with no code (and is still at index 1.60), and Klear
Operations stores lens SKUs as free text (its tests use `LENS-SV-150-M200`,
which has no cylinder). Proposed:

`LENS-SV-<index>-<sph>-<cyl>`

1. `<index>`: the index without the dot: `156`, `167`.
2. `<sph>`: `P` (plus) or `M` (minus), then hundredths of a dioptre, three
   digits: `+2.25` → `P225`, `-0.50` → `M050`, `0.00` → `P000`.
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

A pure function in this module, `lensSkuForEye(index, sph, cyl, axis)`:

1. **Plus cylinder is converted to minus cylinder.** The prescription is
   stored "as written": the storefront accepts cylinder from −2.00 to +2.00
   and nothing converts it today (`schema.ts` on the storefront, and
   `types.ts` here). The standard conversion: new sph = sph + cyl, new cyl =
   −cyl, new axis = axis ± 90 (kept within 1–180). The card and the screens
   show the **converted** prescription, labelled "minus cylinder", because
   that is the lens that is cut and the axis the edger is given.
2. **Cylinder in 0.25 steps is stocked, never rounded** (Chris,
   2026-12-05). Every cylinder on the 0.25 grid has its own SKU, e.g.
   `LENS-SV-156-M100-M075`. Whether that SKU is carried is the stocked list
   (2.3), not this function.
3. Sphere or cylinder off the 0.25 grid is a data fault with a plain reason.
4. Returns the SKU, or a reason it has none.

Add and PD do not change the SKU.

### 2.3 What Klear stocks

1. **The stocked range is a list in this module**: the SKUs Klear carries,
   per index, kept in code from the opening lens order (rewritten for 1.56 /
   1.67, on a 0.25 cylinder grid, from the new supplier). It is not taken from `lens_stock_snapshot`, which is replaced whole
   on each sync; an empty or late snapshot must not stop every card.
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
      key `hold-unstocked:<job id>:<packet hash>`. The packet hash is in
      the key so that, after ops release the job, a later changed
      prescription that is also unstocked is held again (a key per job
      alone would replay forever). HOLD needs no `expected_version` and is
      allowed at `ready`. A `not_allowed` answer because a person held the
      job at the same moment is harmless and is not retried.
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
      release without fixing anything (the same key replays and writes
      nothing) stays in the column and in the count; it never drops into
      plain `ready` where nobody would see it.
      1. The other way round: if a held unstocked job gets a new
         prescription that is stocked, `lab-readiness` releases its own
         hold (system `RELEASE`, key `release-unstocked:<job id>:<packet
         hash>`), so the job leaves the column and the alert closes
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
      (`lens_not_stocked`) and since when (the time of the latest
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

---

## 3. The job card

### 3.1 When it prints

1. A job **can have a card** when the packet route would show it
   (`packetProblem` is null, which covers `queued`, `submitting`,
   `submitted`, and not blanked) and both lens SKUs are found. The first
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
7. **No new card** for a remake after QC failure, a spoiled lens or
   rework: the card is still in the tray.

### 3.2 What is on it

A thermal label, 4 × 6 inches (100 × 150 mm), black only, so it fits a
006L tray and the printer is a common model. The top part readable from
about 1 m.

1. **Top**: the job reference (section 5) as a Code 128 barcode and in
   large text; due time, e.g. "Due SAT 14:05".
2. **Prescription table**, R row above L row, R always first, the same as
   every LMS screen: SPH, CYL, AXIS (minus cylinder, 2.2), ADD if any, PD
   per eye (monocular, as in the packet).
3. **Lens per eye**: SKU as text and barcode, and its shelf position if one
   is recorded.
4. **Frame**: frame SKU and name.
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
5. **When a card is not sent.** At each `pending`, a waiting or fetched card
   is checked against its job:
   1. Packet hash differs, the packet route would refuse the packet, or the
      job is cancelled: the card is **voided** and never sent again. (A
      changed prescription then gets a replacement from `ensureCards`.)
   2. Job on hold, or a cut question open: the card is **held back**, not
      voided, and prints after release.
   3. An `auto` or `replacement` card whose job has left `ready` (only
      possible if someone moved it on with no card): voided.
   Stage moves do not void `warranty_remake` or `reprint` cards.
   4. **Order inside `pending`:** first void stale cards, then run
      `ensureCards`, then pick the cards to send. A new card is inserted with
      "on conflict do nothing", so a race or a leftover live card can never
      make the poll fail; a failing poll would stop every card in the lab.
   5. **A card reported `failed`** (`paper_out`, `offline`, `other`) is
      offered again on the next poll, after the agent says the printer is
      ready, up to 5 times. After that it waits for a person: "Card not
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
   Enter within about 100 ms, starting with `labjob_`. Typing in a text box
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
| Pick | `ready` with a printed card, and `printed` | `PRINTED` (if at `ready`), then `LENS_ISSUED` with both SKUs prefilled | `lens_issued` |
| Edge | `lens_issued` | `EDGED` | `edged` |
| Mount | `edged` (includes rework from QC) | `MOUNTED` | `mounted` |
| QC | `mounted` | `QC_PASSED`, or `QC_FAILED` with a reason | `qc_passed` / `qc_failed` |
| Pack | `qc_passed` | `PACKED` | `packed` |

1. **Pick starts production.** Done at Pick records `PRINTED` (card taken,
   production begins, the customer is told) and then `LENS_ISSUED`, each
   with its own key. If the second fails, the job is at `printed` and still
   in the Pick queue.
2. **Rework** (`REWORK`) goes from `qc_failed` to `edged`, so a reworked job
   reappears at **Mount**, not Edge (`production.ts`). If a lens must be
   edged again it is a spoiled lens or a remake, which goes back to Pick.
3. `qc_failed` jobs show at QC as "Failed QC, decide": rework, lens spoiled
   or remake, as the job page offers today.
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
   prescription, lens not stocked, card not printed, replace card, pull and
   shred, cut question) do not appear in station queues. Every station shows
   a count at the top: "3 jobs need ops".
4. Refreshes every 15 seconds and after every step.

### 6.3 The station view of one job

1. Opened by a scan or a tap. It shows the packet, so it goes through the
   packet route and is **recorded** as a view, as today. It checks the
   job's status before showing anything (README: a job at `ready` with
   status `pending_rx` holds an old packet).
   1. The packet route gains two computed fields, the lens SKU per eye and
      the minus-cylinder prescription, added to the named list a lab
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
   1. Pick: the two lens SKUs and shelf positions, the frame SKU.
   2. Edge: SPH, CYL, AXIS (minus cylinder) and PD per eye to type into the
      ALE-1200, and "mark R and L before deblocking".
   3. Mount: the frame.
   4. QC: the prescription to compare with the LM-700 reading.
   5. Pack: "Shred the card".
3. One primary button, "Done → MOUNT" (the next station). No status
   dropdown.
4. Other steps the job page already offers (hold, note, lens spoiled, frame
   damaged, QC failed) behind a "Problem" button.
5. The screen holds no rules: it asks the job route what is offered
   (`decide`, `alsoOffered`), and steps go through
   `POST /admin/lab-jobs/:id/actions` with the same key and
   `expected_version` handling as the job page.

### 6.4 Screen basics

1. Touch targets at least 48 px; key text readable from about 1 m.
2. A sound and a flash for a refused scan or step.
3. Works on a tablet at the bench and on a desktop.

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
   `lab_job.hold_kind` (text, nullable; 2.3.5).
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
4. A new note action, `CARD_DESTROYED` (3.3), in `production.ts` with its
   rules and tests.
5. `LAB_SEES` gains `due_at`, `due_at_estimated` and the card flags, so a
   lab account sees time left.
6. Storefront: `klear_paid_at` on order metadata (7.1).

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

1. The `/admin` routes join the lab gate's list (`LAB_MAY_REACH`) and both
   of its tests.
2. Lab accounts get jobs cut down through `jobFor` / `LAB_SEES`, as today.
3. `GET /admin/lab-queue` gains the new columns and `due_at`.
4. The station view uses the existing job, production and packet routes.

---

## 10. How we know it works

1. `lensSkuForEye`: a table test over the stocked list, plus-to-minus
   conversion (including axis wrap at 90 and 180), zero cylinder, `-0.00`,
   0.25-step cylinder gets its own SKU, off-grid sphere, both indexes.
2. Print flow, database tests:
   1. A paid order gets exactly one card, which survives the automatic
      hand-off attempt and a Retry (the row rewrites that do not change the
      packet).
   2. Two `pending` calls at once queue one card.
   3. The print is recorded once, at fetch, even when re-offered after a
      timeout; `done` twice changes nothing more.
   4. A changed prescription, a cancel or a blanking voids the card; a hold
      holds it back and it prints after release.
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
   through every station to Pack.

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

---

## 12. Out of scope

1. Orders with more than one pair. One pair per order is enforced today
   (storefront DECISIONS, "One pair per order"); the card, the clock and
   the stations assume it.
2. Outside-lab jobs, the lab provider hand-off and edger data links.
