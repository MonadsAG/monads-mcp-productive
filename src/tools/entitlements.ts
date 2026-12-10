/**
 * Entitlement tools: read, change and grant time-off allowances ("Ferienguthaben").
 *
 * Both writes are confirm-gated: the first call previews old and new values with
 * the person and type named, only `confirm: true` writes. Absence types are read
 * at runtime via `GET /events`, never hardcoded. Arithmetic lives in
 * src/api/entitlements.ts; the definitions in ./entitlement-definitions.ts.
 */
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { ProductiveAPIClient } from '../api/client.js';
import type { ProductiveEntitlement, ProductiveEvent } from '../api/types.js';
import {
  balanceOf,
  entitlementEventId,
  entitlementPersonId,
  entitlementUnit,
  formatAmount,
  includedPersonName,
  periodsOverlap,
  pickCovering,
  resolveNewAllocated,
  toStoredAmount,
  validateAllocated,
  type EntitlementUnit,
} from '../api/entitlements.js';
import { parseDate } from './time-entries.js';
import {
  coerceBoolean,
  describePerson,
  matchEvent,
  resolvePersonId,
  rethrowToolError,
  toNumericId,
  type ToolResult,
} from './tool-helpers.js';

type Config = { PRODUCTIVE_USER_ID?: string };

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });

function invalid(message: string): never {
  throw new McpError(ErrorCode.InvalidParams, message);
}

/** Validation errors from the pure helpers are the caller's fault. */
function asInvalid<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error));
  }
}

function eventOf(events: ProductiveEvent[], ent: ProductiveEntitlement): ProductiveEvent | null {
  const id = entitlementEventId(ent);
  return events.find((e) => e.id === id) ?? null;
}

function unitLabel(unit: EntitlementUnit): string {
  return unit === 'minutes' ? 'hours' : 'days';
}

function describeLine(
  ent: ProductiveEntitlement,
  event: ProductiveEvent | null,
  who: string,
): string {
  const unit = event ? entitlementUnit(event) : 'days';
  const b = balanceOf(ent);
  const f = (v: number) => formatAmount(v, unit);
  const pending = b.pending ? ` (of which ${f(b.pending)} pending approval)` : '';
  const note = ent.attributes.note ? `\n  Note: ${ent.attributes.note}` : '';
  return `- ${event?.attributes.name ?? 'Unknown type'} · ${who}
  Period: ${ent.attributes.start_date} to ${ent.attributes.end_date} · ID ${ent.id}
  Allowance: ${f(b.allocated)} · taken: ${f(b.used)}${pending} · remaining: ${f(b.remaining)}${note}`;
}

// --- list_entitlements -------------------------------------------------------

const listSchema = z.object({
  person_id: z.string().optional(),
  absence_type: z.string().optional(),
  date: z.string().optional(),
  include_all_periods: coerceBoolean.optional().default(false),
});

export async function listEntitlementsTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: Config,
): Promise<ToolResult> {
  try {
    const params = listSchema.parse(args);
    const personId = params.person_id ? resolvePersonId(params.person_id, config) : undefined;
    const events = (await client.listEvents()).data ?? [];
    const event = params.absence_type
      ? matchEvent(events, { absence_type: params.absence_type, includeArchived: true })
      : null;
    const date = params.include_all_periods ? undefined : parseDate(params.date ?? 'today');

    const response = await client.listEntitlements({
      person_id: personId,
      event_id: event?.id,
      date,
    });
    const rows = response.data ?? [];
    const scope = date ? `covering ${date}` : 'in any period';

    if (rows.length === 0) {
      return text(
        `No allowances found ${scope}. Note: a token without time-off admin rights may only see its own allowances.`,
      );
    }

    const lines = rows.map((e) =>
      describeLine(
        e,
        eventOf(events, e),
        includedPersonName(response.included, entitlementPersonId(e)),
      ),
    );
    const overlapHint =
      date && hasDoubles(rows)
        ? '\n\nSeveral allowances of one type cover this date for the same person; Productive draws from the one that ends first.'
        : '';
    return text(
      `Time-off allowances ${scope} (${rows.length}):\n\n${lines.join('\n\n')}${overlapHint}`,
    );
  } catch (error) {
    rethrowToolError(error);
  }
}

function hasDoubles(rows: ProductiveEntitlement[]): boolean {
  const keys = rows.map((e) => `${entitlementPersonId(e)}:${entitlementEventId(e)}`);
  return new Set(keys).size !== keys.length;
}

// --- update_entitlement ------------------------------------------------------

const updateSchema = z.object({
  entitlement_id: z.string().optional(),
  person_id: z.string().optional(),
  absence_type: z.string().optional(),
  date: z.string().optional(),
  allocated: z.coerce.number().optional(),
  adjust_by: z.coerce.number().optional(),
  start_date: z.string().optional(),
  end_date: z.string().optional(),
  note: z.string().optional(),
  confirm: coerceBoolean.optional().default(false),
});
type UpdateParams = z.infer<typeof updateSchema>;

async function findTarget(
  client: ProductiveAPIClient,
  params: UpdateParams,
  events: ProductiveEvent[],
  config?: Config,
): Promise<{ ent: ProductiveEntitlement; who: string }> {
  if (params.entitlement_id) {
    const r = await client.getEntitlement(params.entitlement_id);
    return { ent: r.data, who: includedPersonName(r.included, entitlementPersonId(r.data)) };
  }
  if (!params.person_id || !params.absence_type) {
    invalid('Pass entitlement_id, or person_id together with absence_type (and optionally date).');
  }
  const personId = resolvePersonId(params.person_id, config);
  const event = matchEvent(events, { absence_type: params.absence_type });
  const date = parseDate(params.date ?? 'today');
  const r = await client.listEntitlements({ person_id: personId, event_id: event.id, date });
  const covering = pickCovering(r.data ?? [], date);
  if (covering.length === 0) {
    invalid(
      `No ${event.attributes.name} allowance covers ${date} for person ${personId}. Use create_entitlement to grant one.`,
    );
  }
  if (covering.length > 1) {
    const ids = covering.map(
      (e) => `${e.id} (${e.attributes.start_date} to ${e.attributes.end_date})`,
    );
    invalid(
      `Several allowances cover ${date}: ${ids.join(', ')}. Pass entitlement_id to pick one.`,
    );
  }
  return { ent: covering[0], who: includedPersonName(r.included, personId) };
}

function buildChanges(params: UpdateParams, ent: ProductiveEntitlement, unit: EntitlementUnit) {
  const attrs: {
    allocated?: number;
    start_date?: string;
    end_date?: string;
    note?: string | null;
  } = {};
  if (params.allocated !== undefined || params.adjust_by !== undefined) {
    attrs.allocated = asInvalid(() => resolveNewAllocated(balanceOf(ent), params, unit));
  }
  if (params.start_date) attrs.start_date = parseDate(params.start_date);
  if (params.end_date) attrs.end_date = parseDate(params.end_date);
  if (params.note !== undefined) attrs.note = params.note === '' ? null : params.note;
  const start = attrs.start_date ?? ent.attributes.start_date ?? '';
  const end = attrs.end_date ?? ent.attributes.end_date ?? '';
  if (start && end && end < start) invalid(`end_date (${end}) is before start_date (${start}).`);
  if (Object.keys(attrs).length === 0) {
    invalid('Nothing to change: pass allocated, adjust_by, start_date, end_date or note.');
  }
  return attrs;
}

function previewUpdate(
  ent: ProductiveEntitlement,
  attrs: ReturnType<typeof buildChanges>,
  unit: EntitlementUnit,
  header: string,
): string {
  const b = balanceOf(ent);
  const f = (v: number) => formatAmount(v, unit);
  const lines = [header];
  if (attrs.allocated !== undefined) {
    lines.push(`Allowance: ${f(b.allocated)} -> ${f(attrs.allocated)}`);
    lines.push(
      `Remaining: ${f(b.remaining)} -> ${f(attrs.allocated - b.used)} (taken: ${f(b.used)})`,
    );
  }
  if (attrs.start_date || attrs.end_date) {
    const s = attrs.start_date ?? ent.attributes.start_date;
    const e = attrs.end_date ?? ent.attributes.end_date;
    lines.push(
      `Period: ${ent.attributes.start_date} to ${ent.attributes.end_date} -> ${s} to ${e}`,
    );
  }
  if (attrs.note !== undefined)
    lines.push(`Note: ${ent.attributes.note ?? '(none)'} -> ${attrs.note ?? '(none)'}`);
  return lines.join('\n');
}

export async function updateEntitlementTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: Config,
): Promise<ToolResult> {
  try {
    const params = updateSchema.parse(args);
    const events = (await client.listEvents()).data ?? [];
    const { ent, who } = await findTarget(client, params, events, config);
    const event = eventOf(events, ent);
    const unit = event ? entitlementUnit(event) : 'days';
    const attrs = buildChanges(params, ent, unit);
    const header = `${event?.attributes.name ?? 'Allowance'} of ${who} · ID ${ent.id}`;

    if (!params.confirm) {
      return text(
        `${previewUpdate(ent, attrs, unit, header)}\n\nAmounts are in ${unitLabel(unit)}. Call again with "confirm": true and the same arguments to apply.`,
      );
    }

    const updated = await client.updateEntitlement(ent.id, {
      data: { type: 'entitlements', attributes: attrs },
    });
    const after = balanceOf(updated.data);
    if (attrs.allocated !== undefined && after.allocated !== attrs.allocated) {
      throw new McpError(
        ErrorCode.InternalError,
        `Productive answered without error but stores ${formatAmount(after.allocated, unit)} instead of ${formatAmount(attrs.allocated, unit)}. Check the allowance in Productive.`,
      );
    }
    return text(`Updated.\n\n${describeLine(updated.data, event, who)}`);
  } catch (error) {
    rethrowToolError(error);
  }
}

// --- create_entitlement ------------------------------------------------------

const createSchema = z.object({
  person_id: z.string().min(1, 'person_id is required'),
  absence_type: z.string().min(1, 'absence_type is required'),
  start_date: z.string().min(1, 'start_date is required'),
  end_date: z.string().min(1, 'end_date is required'),
  allocated: z.coerce.number(),
  note: z.string().optional(),
  allow_overlap: coerceBoolean.optional().default(false),
  confirm: coerceBoolean.optional().default(false),
});

export async function createEntitlementTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: Config,
): Promise<ToolResult> {
  try {
    const params = createSchema.parse(args);
    const personId = resolvePersonId(params.person_id, config);
    const events = (await client.listEvents()).data ?? [];
    const event = matchEvent(events, { absence_type: params.absence_type });
    const unit = entitlementUnit(event);
    const start = parseDate(params.start_date);
    const end = parseDate(params.end_date);
    if (end < start) invalid(`end_date (${end}) is before start_date (${start}).`);
    // Productive stores an allowance for an unlimited type without a word; it
    // would then sit there doing nothing, so refuse it here.
    if (unit === 'unlimited') {
      invalid(
        `${event.attributes.name} is not capped, so it takes no allowance. Absences of this type can be booked directly.`,
      );
    }
    const allocated = toStoredAmount(params.allocated, unit);
    asInvalid(() => validateAllocated(allocated, unit));

    const clash = await overlapping(client, personId, event.id, start, end);
    if (clash.length > 0 && !params.allow_overlap) {
      const list = clash.map(
        (e) =>
          `${e.id} (${e.attributes.start_date} to ${e.attributes.end_date}, ${formatAmount(balanceOf(e).allocated, unit)})`,
      );
      invalid(
        `This person already has a ${event.attributes.name} allowance in that period: ${list.join(', ')}. ` +
          'Productive would accept a second one and count both. To change the existing one use update_entitlement; pass allow_overlap: true only if a second allowance is intended (e.g. carried-over days).',
      );
    }

    const who = await describePerson(client, personId);
    const summary = `${event.attributes.name} allowance for ${who}
Period: ${start} to ${end}
Allowance: ${formatAmount(allocated, unit)}${params.note ? `\nNote: ${params.note}` : ''}`;
    if (!params.confirm) {
      return text(
        `${summary}\n\nAmounts are in ${unitLabel(unit)}. Call again with "confirm": true to create it.`,
      );
    }

    const created = await client.createEntitlement({
      data: {
        type: 'entitlements',
        attributes: {
          start_date: start,
          end_date: end,
          allocated,
          event_id: toNumericId(event.id, 'event_id'),
          ...(params.note ? { note: params.note } : {}),
        },
        relationships: { person: { data: { type: 'people', id: personId } } },
      },
    });
    return text(`Created.\n\n${describeLine(created.data, event, who)}`);
  } catch (error) {
    rethrowToolError(error);
  }
}

async function overlapping(
  client: ProductiveAPIClient,
  personId: string,
  eventId: string,
  start: string,
  end: string,
): Promise<ProductiveEntitlement[]> {
  const existing =
    (await client.listEntitlements({ person_id: personId, event_id: eventId })).data ?? [];
  return existing.filter((e) => {
    const s = e.attributes.start_date;
    const t = e.attributes.end_date;
    return !!s && !!t && periodsOverlap({ start, end }, { start: s, end: t });
  });
}
