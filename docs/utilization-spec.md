# get_utilization — specification

Utilization KPIs per employee and period, computed in the MCP server and
returned as structured JSON (`structuredContent`, validated by the tool's
`outputSchema`). Built for the utilization cockpit of the Monads operations hub:
the dashboard queries the tool live and only displays what it returns.

**Binding implementation.** The KPI definitions come from the hub's KPI doc
(`hub/02-kpi-definitionen.md`, chapters 2.1–2.7 and 5.1) and the requirement
"Productive-MCP – Tool `get_utilization`" (draft v0.1, 2026-12-10). Where this
file and the code differ from those documents, the code and its tests are
authoritative; `meta.definition_version` (currently **0.2**) names the revision
implemented. The deviations from v0.1 are listed below.

## Layers

| Layer       | File                              | Role                                                     |
| ----------- | --------------------------------- | -------------------------------------------------------- |
| Domain      | `src/api/utilization.ts`          | KPI arithmetic and flags. Pure, no I/O, no clock         |
| Domain      | `src/api/utilization-periods.ts`  | Period split (ISO week / month), "today" in a timezone   |
| API adapter | `src/tools/utilization-data.ts`   | Audience, three paged sweeps (people, entries, bookings) |
| MCP handler | `src/tools/utilization.ts`        | Input parsing, wiring, tool definition                   |
| Contract    | `src/tools/utilization-schema.ts` | Input and output JSON Schema                             |

## Input

| Parameter          | Type                        | Default  | Notes                                        |
| ------------------ | --------------------------- | -------- | -------------------------------------------- |
| `date_from`        | `YYYY-MM-DD`                | –        | inclusive, must be a real calendar date      |
| `date_to`          | `YYYY-MM-DD`                | –        | inclusive; at most 366 days per call         |
| `group_by`         | `person` \| `person_period` | `person` |                                              |
| `period`           | `week` \| `month`           | `month`  | ISO weeks Mon–Sun; first/last period clipped |
| `person_ids`       | string[] or comma-separated | all      | narrows the team view                        |
| `include_forecast` | boolean                     | `false`  |                                              |

`company` from the requirement is **not implemented yet**: the sandbox has a
single subsidiary ("Monads"), and whether Valuelink AG is a subsidiary in
production is still open. Every row carries the person's subsidiary in
`company`, so a filter can be added without changing the schema.

## Definitions (per person and period)

| Field                  | Rule                                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capacity_gross_h`     | Working pattern (`availabilities`) evaluated day by day. Days outside every slice count 0, so an entry or exit inside the period pro-rates automatically. An exit is the person's `deactivated_at`; open slices are cut there. `null` without a pattern |
| `holidays_h`           | Approved absences whose type is in `PRODUCTIVE_HOLIDAY_EVENT_IDS`                                                                                                                                                                                       |
| `absence_h`            | All other approved time-off absences, plus time entries on `PRODUCTIVE_ABSENCE_SERVICE_IDS`                                                                                                                                                             |
| `capacity_net_h`       | `gross − holidays − absence`                                                                                                                                                                                                                            |
| `booked_h`             | Sum of `time` of the time entries, without absence services                                                                                                                                                                                             |
| `billable_h`           | Sum of `billable_time` of the same entries                                                                                                                                                                                                              |
| `nonbillable_h`        | `booked − billable`. Negative when billable time was rounded up above tracked time — not clamped                                                                                                                                                        |
| `utilization_total`    | `booked / net`                                                                                                                                                                                                                                          |
| `utilization_billable` | `billable / net`                                                                                                                                                                                                                                        |
| `completeness`         | `(booked + holidays + absence) / gross`                                                                                                                                                                                                                 |
| `forecast_booked_h`    | Booked time before today + firm project bookings from today to period end. Equals `booked_h` for a past period                                                                                                                                          |
| `forecast_utilization` | `forecast_booked / net`                                                                                                                                                                                                                                 |

All ratios are unrounded and `null` when the denominator is `null` or ≤ 0 —
never a division by zero. Hours are decimal, cut to four places.

Absence and booking amounts are pro-rated onto the period with the existing
capacity arithmetic (`bookedMinutes` in `src/api/capacity.ts`). Remote work is
presence and never deducted. Cancelled and rejected bookings count for nothing.
Absences not yet approved are not deducted but set `pending_absences`. Forecast
bookings exclude tentative (draft) ones.

### Deviations from requirement v0.1

1. **Public holidays are absences, not calendar days.** At Monads a holiday
   reduces capacity only when it is booked as an absence of the holiday type;
   Productive's holiday calendar is not read. (The sandbox calendar holds a
   single holiday anyway, despite `autogenerate_holidays: true`.)
2. **`completeness` counts holidays** as covered time. v0.1 had
   `(booked + absence) / gross`, which would make every month with a holiday
   look incomplete once holidays are reported separately.
3. **`billable_h` is the entry's `billable_time`.** It is what Productive's own
   time report sums (verified to the minute against `reports/time_entry_reports`
   for 11/2026), so no fallback to the service's billing type is needed.
4. **Forecast** is "booked so far + planned from today", not planned time alone,
   so it answers "where will this period land".

## Who is reported on

- **Employees only:** `hrm_type_id = 1` (filtered server-side), never a
  placeholder. Contacts have `hrm_type_id = 2`, placeholders none — an explicit
  field, no name logic, no new custom field needed. A private double account
  set up as a contact is excluded by the same rule.
- **Deactivated people** stay in when they left on or after `date_from`.
- **Visibility:** the Worker calls Productive with the caller's own token
  (BYOT), so Productive already limits what can be read. A regular user still
  sees colleagues as people without seeing their time, which would report them
  at 0 %. Therefore only callers whose Productive `role_id` is in
  `PRODUCTIVE_TEAM_VIEW_ROLE_IDS` get the team; everyone else gets their own
  row and the warning `restricted_to_caller`. Unset means everyone is
  restricted. The caller is `PRODUCTIVE_USER_ID` (Worker: resolved from the
  Entra e-mail); without it the tool refuses.

## Data-quality flags

| Flag                          | When                                                                |
| ----------------------------- | ------------------------------------------------------------------- |
| `no_working_pattern`          | no readable pattern — all `capacity_*` and ratios `null`            |
| `implausible_working_pattern` | gross below 10 % of 8 h × covered weekdays (e.g. 0 h, 30 min/month) |
| `pending_absences`            | an absence in the period awaits approval                            |
| `absence_booked_as_time`      | time on an absence service was moved to `absence_h`                 |
| `incomplete_timesheet`        | `completeness < 0.95`, only for periods already over                |
| `entry_or_exit_in_period`     | the pattern starts or ends inside the period                        |

## Meta and warnings

`meta.truncated` is true only when a sweep hit its page ceiling (25 × 200 time
entries, 10 × 200 bookings, 5 × 200 people). Warning codes: `truncated`,
`count_mismatch` (rows read ≠ `meta.total_count`, a page boundary moved),
`holiday_types_not_configured`, `restricted_to_caller`. Absence notes and reasons
are never read into the output; only hour sums leave the server.

## Configuration

| Variable                         | Meaning                                                    |
| -------------------------------- | ---------------------------------------------------------- |
| `PRODUCTIVE_TEAM_VIEW_ROLE_IDS`  | Role ids that see every employee (unset: own row only)     |
| `PRODUCTIVE_HOLIDAY_EVENT_IDS`   | Absence types that are public holidays (unset: in absence) |
| `PRODUCTIVE_ABSENCE_SERVICE_IDS` | Services absences are still booked on as time              |
| `PRODUCTIVE_TIMEZONE`            | Decides "today" and `generated_at` (default Europe/Zurich) |

All comma-separated ids, read from Productive (`list_absence_types`,
`list_services`, a person's `role_id`). Nothing org-specific is hardcoded in
this public package. In the sandbox: holiday type 136900 ("Public holidays").

## Verification

- `tests/unit/utilization.test.ts` — the arithmetic, AC4–7, 10, 11, flags,
  forecast; every expected number counted by hand from the calendar.
- `tests/unit/utilization-tool.test.ts` — AC1 (validated with the SDK's own
  Ajv validator, as a client would), AC8, AC9, AC12, determinism, input errors.
- `tests/unit/client-employees.test.ts` — the real `/people` query string.
- `tests/integration/utilization.integration.test.ts` — AC2/AC3 against
  Productive's time report, AC5 against raw holiday bookings, response time.

Open: the **golden set** (3–5 reference cases from production 11/2026, taken by
hand from the Productive reports) needs production data and is still to be
added as a fixture.
