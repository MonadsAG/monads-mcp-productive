# Finance tools — specification

Three read-only tools for the cockpits of the Monads operations hub, built on
the pattern of `get_utilization`: structured JSON (`structuredContent`,
validated by each tool's `outputSchema`), computed in the server, unrounded.

| Tool                | KPI (hub doc «KPI-Definitionen» v0.2) | Question it answers               |
| ------------------- | ------------------------------------- | --------------------------------- |
| `get_receivables`   | 4.4 open items / aging, 4.5 DSO       | Who owes us what, and since when? |
| `get_budget_status` | 3.1 consumption, 3.2 reach and alarm  | Which budget runs out, and when?  |
| `get_unbilled_time` | 3.3 work in progress                  | What can we invoice?              |

Requirement: change request «Productive MCP – strukturierte Tools für den
Operations Hub» v1.0 (2026-12-10). **The code is binding**: where this file
and the code differ, the code and its tests win. `meta.definition_version`
names the revision implemented; it is bumped on every change of the logic
and the change is listed under [Changelog](#changelog).

Every behaviour below that depends on the API was measured against the
sandbox (org 43059) on 2026-12-10, not taken from the spec — a documented
filter can be accepted and do nothing (see CLAUDE.md, `filter[booking_type]`).

## Layers

| Layer       | File                                | Role                                           |
| ----------- | ----------------------------------- | ---------------------------------------------- |
| Domain      | `src/api/finance-common.ts`         | cents, dates, cursor paging, names. Pure       |
| Domain      | `src/api/receivables.ts`            | due date, open amount, aging, DSO. Pure        |
| Domain      | `src/api/budget-status.ts`          | consumption, basis, burn, forecast. Pure       |
| Domain      | `src/api/unbilled.ts`               | base set and grouping of unbilled time. Pure   |
| API adapter | `src/tools/finance-data.ts`         | audience, organization filter, sweeps, mapping |
| MCP handler | `src/tools/receivables.ts` etc.     | input parsing, wiring, tool definition         |
| Contract    | `src/tools/finance-schema.ts`       | input and output JSON Schema of all three      |
| Envelope    | `src/tools/finance-tool-helpers.ts` | `meta` block, paging, `structuredContent`      |

## Common conventions

- **Answer**: `{ meta, rows }`. `meta` carries `schema_version` (1.0),
  `definition_version`, `as_of`, `generated_at` (ISO with offset),
  `timezone`, `currency`, `truncated`, `next_cursor`, `warnings`.
- **`truncated`** means data is really missing (a sweep hit its ceiling of
  25 pages × 200 rows). It is not "there are more rows" — that is
  `next_cursor`.
- **Paging**: the rows are computed in full, sorted by a stable key and then
  sliced; `cursor` is the offset of the next row. `limit` 1–500, default 200.
- **Names before ids**: every `*_id` comes with its `*_name` (an invoice with
  `invoice_number`). A referenced resource whose name is missing or blank is
  shown as e.g. `Company 969666` and the row carries `name_missing` — never an
  empty string, never a bare id.
- **Numbers**: amounts and hours are decimals, ratios 0–n, nothing rounded.
  The only rounding is of hour-priced values to the Rappen (cents), the
  currency's own resolution. IDs are strings.
- **`null` vs `0`**: `null` = not determinable, `0` = really zero.
- **Dates**: `YYYY-MM-DD`; "today" in `PRODUCTIVE_TIMEZONE` (default Europe/Zurich).
- **`organization`**: the Productive **subsidiary** of the invoice or budget
  (sandbox: one, «Monads»). The `organization` filter takes the subsidiary's
  name, case-insensitive; an unknown name is an error that lists the known ones.
- **Data quality**: rows are never dropped for oddities;
  `data_quality_flags` says what is odd.
- **Errors**: MCP errors with a plain message (`InvalidParams` for bad
  input, `InvalidRequest` when the caller cannot be resolved).

## Rights

Every read runs with the caller's own token, so Productive already returns
only what the caller may see. On top of that:

| Tool                | Rule                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `get_receivables`   | No narrowing. Warning `restricted_view` when the role lacks `invoices_view_all` (totals partial).                |
| `get_budget_status` | Without `budgets_view_all`: only budgets the caller is **responsible** for, warning `restricted_to_own_budgets`. |
| `get_unbilled_time` | Same as `get_budget_status`.                                                                                     |

The permission slugs were probed live with `filter[permissions]` on `/people`
(an unknown slug is rejected): `budgets_view_all`, `deals_view_all`,
`invoices_view_all` and `payments_view` exist; `invoices_view`,
`financials_view_all` and similar do not.

## `get_receivables`

**Base set**: finalized invoices (`filter[invoice_state]=2`) dated up to
`as_of`. Drafts never. Payments are their own objects (`/payments`, one per
receipt, a write-off is a payment with `written_off_on`).

| Field                  | Rule                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `payment_terms_days`   | `payment_terms_days`, else `payment_terms` of the invoice (the newer invoices fill only the second)       |
| `due_date`             | `pay_on` of the invoice, else invoice date + terms, else `null`                                           |
| `amount_net/tax/gross` | `amount`, `amount_tax`, `amount_with_tax` (cents / 100)                                                   |
| `amount_paid`          | Sum of the payments with `paid_on ≤ as_of`                                                                |
| `amount_open`          | gross − credited (`amount_credited_with_tax`) − payments and write-offs dated `≤ as_of`                   |
| `amount_open_net`      | `amount_open × net / gross`                                                                               |
| `payment_status`       | `paid` when nothing is open, `partially_paid` when something was paid, else `unpaid`                      |
| `last_payment_date`    | Latest payment `≤ as_of` (write-offs excluded)                                                            |
| `days_overdue`         | `max(0, as_of − due_date)`; without a due date counted from the invoice date (due at once); `0` when paid |
| `aging_bucket`         | `0` → `not_due`, 1–30 → `1_30`, 31–60 → `31_60`, more → `over_60`                                         |
| `days_to_payment`      | Paid only: `last_payment_date − invoice_date`                                                             |

`status=open` keeps `unpaid` and `partially_paid`, `paid` keeps `paid`, `all`
both. `paid_from` keeps paid invoices whose last payment is on or after it
(the DSO window); open invoices are kept with `all`.

When Productive reports a paid amount but holds no payment object, the
invoice's own `paid_on` stands in as the payment date, so the invoice is not
reported as open.

Flags: `no_payment_terms`, `paid_without_payment_date`, `amount_mismatch`
(payment objects do not add up to Productive's paid + written off),
`due_date_differs_from_terms`, `written_off`, `credit_note`, `no_budget`,
`paid_before_invoice_date` (seen live: a payment 2 days before the invoice
date), `name_missing`.

Budgets: from the invoice's `invoice_attributions.budget`, sideloaded in the
same request.

## `get_budget_status`

**Base set**: budgets (`/deals`, `filter[type]=2`), open by default
(`filter[budget_status]=1`), of client projects by default.
`budget_type=internal` means Productive project type 1 (`project_type_id`,
live: «Admin Monads» = 1, client projects = 2); a budget without a project
counts as client and is flagged `no_project`.

**Consumption comes from Productive's running totals**, so a reference date
of today matches the Productive UI exactly; only entries dated after `as_of`
are read and taken off. That keeps a call to a handful of requests instead of
a budget's whole history.

| Field                        | Rule                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing_model`              | From the billable services' `billing_type_id`: all actuals (2) → `time_and_materials`, all fixed (1) or percentage (4) → `fixed_price`, both → `mixed`, none → `none` |
| `basis`                      | `hours` for `time_and_materials` with an hour cap, or when only an hour cap exists; otherwise `amount`. A mixed budget is measured in money                           |
| `cap_h` / `cap_amount`       | `budgeted_time` / 60 and `budget_total` / 100; `0` or missing → `null`                                                                                                |
| `used_h`                     | `worked_time` − time of entries dated after `as_of`                                                                                                                   |
| `used_amount`                | Σ over hour-priced billable services: approved billable time × price − value of approved entries dated after `as_of`                                                  |
| `remaining_*`                | cap − used; `null` without cap                                                                                                                                        |
| `burn_ratio`                 | used / cap on `basis`; `null` without a cap                                                                                                                           |
| `avg_weekly_burn`            | Consumption in the `burn_window_weeks` up to `as_of` ÷ weeks, on `basis` (all tracked time, approved or not: the pace, not the booking state)                         |
| `forecast_exhaustion_date`   | `as_of + ceil(remaining / avg_weekly_burn × 7)` days; `as_of` when already exhausted; `null` without cap or burn                                                      |
| `days_exhaustion_before_end` | `end_date − forecast_exhaustion_date`                                                                                                                                 |
| `invoiced_amount`            | Net of the attributions of finalized invoices dated `≤ as_of`                                                                                                         |
| `unbilled_amount`            | As `get_unbilled_time`, entries on no invoice, summed per budget                                                                                                      |
| `planned_h_next_4w`          | Firm project bookings (not draft, not cancelled) of the budget in the 28 days from `as_of`, prorated on the booked person's working pattern                           |

A **fixed-price budget measured in money** has no hour-based consumption to
set against its cap: `remaining_amount`, `burn_ratio`, `avg_weekly_burn` and
the forecast are `null` and the row is flagged `not_hour_based` (so is every
budget with a service whose value cannot be read off the time tracked).

Flags: `no_cap`, `no_end_date`, `bookings_after_end`,
`service_without_billable_flag` (a client budget with a non-billable service),
`ended_but_open`, `no_project`, `not_hour_based`, `name_missing`.

## `get_unbilled_time`

**Base set**: time entries dated up to `date_to` (and from `date_from`) on
services with `billable: true`, that are on no **finalized** invoice. Closed
budgets are included — unbilled time on a closed budget is still money not
asked for.

| Field                     | Rule                                                              |
| ------------------------- | ----------------------------------------------------------------- |
| `unbilled_h`              | Σ `billable_time` of entries on no invoice (`invoicing_status` 1) |
| `unbilled_amount`         | `unbilled_h × price` for hour-priced services; 0 otherwise        |
| `on_draft_h/amount`       | The same for entries on a draft invoice (`invoicing_status` 2)    |
| `approved_h/unapproved_h` | `unbilled_h` split by the entries' `approved`                     |
| `oldest_entry_date`       | Oldest entry on no invoice                                        |

Flags: `fixed_price_budget` (the group has time on a service not billed by the
hour: fixed price, percentage, or a piece/day price), `no_price_on_service`,
`name_missing`.

## Live findings (sandbox, 2026-12-10)

- **`invoicing_status` on time entries**: 1 = on no invoice, 2 = on a draft,
  3 = on a finalized invoice. Measured by creating a draft for budget 3463286,
  generating its line items, reading the entries and deleting the draft
  again: 49 entries moved from 1 to 2 and back. **`invoiced` turns `true`
  already on a draft**, so it cannot tell drafts from finalized invoices. The
  filter takes comma-separated lists.
- **Productive's budget consumption counts approved time only**: a service's
  `billable_time` (70110 min) was exactly the approved share of its entries'
  billable time (73410 min); `budget_used` = that × price. `worked_time`
  counts every entry.
- **Only `unit_id` 1 makes a price an hourly price.** Live there are actuals
  services priced per piece (`unit_id` 2, price 190, quantity 16); valuing
  their hours at that price was wrong by orders of magnitude.
- **Payment terms**: the newer invoices have `payment_terms_days: null` and
  carry the days in `payment_terms` (30); `pay_on` is always set on finalized
  invoices and equals invoice date + terms on all 109 sandbox invoices. The
  budget's own `payment_terms` was `null` on every sampled budget; the
  company carries `due_days`.
- **`/services`**: `filter[projectless_budgets]=true` returned a subset (37 of 80) for the same budgets, not a superset; both are read and merged.
- **Sort keys**: `sort=id` is rejected on `/invoices`, `/payments`, `/deals`
  and `/services` (400). The sweeps sort by `invoiced_on`, `paid_on`, `name`,
  `date` and deduplicate by id plus the `meta.total_count` check.

## Answers to the open points of the change request

1. **Where is the payment term leading?** On the **invoice**. Productive
   copies it there at creation (`payment_terms`, `pay_on`); budgets carry
   none in practice, the company only a default. `due_date` is therefore
   Productive's `pay_on`, and only without it invoice date + terms.
2. **How are partial payments represented?** As several payment objects,
   each with `paid_on` and `amount`; a write-off is a payment object with
   `written_off_on`. That is what makes `amount_open` as of a past date
   computable.
3. **Mixed budgets (fixed + actuals)?** Exist live (e.g. a fixed
   «Quartalsplanung» next to an hourly consultant service). `billing_model`
   = `mixed`, `basis` = `amount`, flag `not_hour_based`: the ratios cover the
   hour-based part only, which the flag says.
4. **`organization`?** The Productive **subsidiary** (`subsidiary`
   relationship on invoices and budgets, `filter[subsidiary_id]` verified).
   Whether Valuelink is a subsidiary in production is still open; the
   sandbox has only «Monads».

## Known limits

- `invoiced_amount` and the receivables honour `as_of` fully. Consumption for
  a past `as_of` is exact for hour-priced time; it cannot undo approvals
  given after `as_of` (Productive keeps no approval history per date).
- `unbilled_amount` reflects today's invoicing state of the entries even for
  a past `as_of`: an entry invoiced after `as_of` no longer counts as unbilled.
- Rights were verified with an admin token only; the narrowing for a role
  without `budgets_view_all` is covered by unit tests, not yet by a live
  non-admin account (acceptance criterion 4 needs one).

## Changelog

| definition_version | Date       | Change          |
| ------------------ | ---------- | --------------- |
| 1.0 (all three)    | 2026-12-10 | First revision. |
