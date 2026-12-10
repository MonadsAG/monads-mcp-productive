# get_utilization — specification

Utilization KPIs per employee and period, computed in the MCP server and
returned as structured JSON (`structuredContent`, validated by the tool's
`outputSchema`). Built for the utilization cockpit of the Monads operations hub:
the dashboard queries the tool live and only displays what it returns.

**Binding implementation.** The KPI definitions come from the hub's KPI doc
(`hub/02-kpi-definitionen.md`, chapters 2.1–2.7 and 5.1) and the requirement
"Productive-MCP – Tool `get_utilization`" (draft v0.1, 2026-12-10). Where this
file and the code differ from those documents, the code and its tests are
authoritative; `meta.definition_version` (currently **0.3**) names the revision
implemented. The deviations from v0.1 are listed below.

**No configuration.** Everything the report needs — who is an employee, who may
see the team, which absences are remote work — is read from Productive at
runtime. The only setting is `PRODUCTIVE_TIMEZONE` (default `Europe/Zurich`),
which decides "today" and `generated_at`.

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
| `absence_h`            | Approved time-off absences, **booked public holidays included**. Remote work excluded                                                                                                                                                                   |
| `capacity_net_h`       | `gross − absence`                                                                                                                                                                                                                                       |
| `booked_h`             | Sum of `time` of the time entries                                                                                                                                                                                                                       |
| `billable_h`           | Sum of `billable_time` of the same entries                                                                                                                                                                                                              |
| `nonbillable_h`        | `booked − billable`. Negative when billable time was rounded up above tracked time — not clamped                                                                                                                                                        |
| `utilization_total`    | `booked / net`                                                                                                                                                                                                                                          |
| `utilization_billable` | `billable / net`                                                                                                                                                                                                                                        |
| `completeness`         | `(booked + absence) / gross`                                                                                                                                                                                                                            |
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

1. **No `holidays_h`; public holidays are part of `absence_h`.** At Monads a
   holiday reduces capacity only when it is booked as an absence, and Productive
   marks no absence type as "holiday": the event carries no such attribute, the
   bookings are entered by hand, and the holiday calendar is empty in the
   sandbox despite `autogenerate_holidays: true`. Telling the two apart would
   need name matching or a configured id. Net capacity, utilization and
   completeness are the same either way.
2. **No transition rule for absences booked as time** (and no
   `absence_booked_as_time` flag). Absence services are only recognisable by
   name or id, too, and absences are to be recorded as absences only from now on
   (requirement, chapter 9). Time on such a service counts as booked time.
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
- **Visibility from Productive permissions.** The Worker calls Productive with
  the caller's own token (BYOT), so Productive already limits what can be read.
  A regular user still sees colleagues as people without seeing their time,
  which would report them at 0 %. So the tool asks Productive whether the caller
  holds `time_entries_view_all` and `time_off_bookings_view_all` (plus
  `service_bookings_view_all` with `include_forecast`), via `filter[permissions]`
  on `/people`. With them the caller gets the team; without them their own row
  and the warning `restricted_to_caller`. The "restricted" variants (only some
  projects or subordinates) do not qualify. In the sandbox the admins and
  managers qualify, staff and contractors do not. The caller is
  `PRODUCTIVE_USER_ID` (Worker: resolved from the Entra e-mail); without it the
  tool refuses.

## Data-quality flags

| Flag                          | When                                                                |
| ----------------------------- | ------------------------------------------------------------------- |
| `no_working_pattern`          | no readable pattern — all `capacity_*` and ratios `null`            |
| `implausible_working_pattern` | gross below 10 % of 8 h × covered weekdays (e.g. 0 h, 30 min/month) |
| `pending_absences`            | an absence in the period awaits approval                            |
| `incomplete_timesheet`        | `completeness < 0.95`, only for periods already over                |
| `entry_or_exit_in_period`     | the pattern starts or ends inside the period                        |

## Meta and warnings

`meta.truncated` is true only when a sweep hit its page ceiling (25 × 200 time
entries, 10 × 200 bookings, 5 × 200 people). Warning codes: `truncated`,
`count_mismatch` (rows read ≠ `meta.total_count`, a page boundary moved) and
`restricted_to_caller`. Absence notes and types are never put into the output;
only hour sums leave the server.

## Verification

- `tests/unit/utilization.test.ts` — the arithmetic, AC4–7 and 10, flags,
  forecast; every expected number counted by hand from the calendar.
- `tests/unit/utilization-tool.test.ts` — AC1 (validated with the SDK's own
  Ajv validator, as a client would), AC8, AC9 (permission-based), AC12,
  determinism, input errors.
- `tests/unit/client-employees.test.ts` — the real `/people` query strings.
- `tests/integration/utilization.integration.test.ts` — AC2/AC3 against
  Productive's time report, AC5 against the raw time-off bookings, the team view
  from permissions, response time. Runs with nothing configured.

AC11 (absence services) no longer applies, see deviation 2. Open: the **golden
set** (3–5 reference cases from production 11/2026, taken by hand from the
Productive reports) needs production data and is still to be added as a fixture.
