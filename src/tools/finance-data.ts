/**
 * Productive API adapter shared by the finance tools: who may see what, the
 * organization filter, and turning budgets, services and time entries into
 * the plain facts the domain layer (src/api/budget-status.ts, unbilled.ts)
 * works on. No arithmetic here.
 */
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../api/client.js';
import type {
  ProductiveDeal,
  ProductiveIncludedResource,
  ProductiveService,
  ProductiveTimeEntry,
} from '../api/types.js';
import { collectPages, type CollectedPages } from '../api/invoice-time-entries.js';
import {
  displayName,
  hasCents,
  indexIncluded,
  isoDateOf,
  nameOf,
  relationshipId,
  sameName,
} from '../api/finance-common.js';
import type { BudgetFacts } from '../api/budget-status.js';
import type { BudgetRef, EntryFacts, ServiceFacts } from '../api/unbilled.js';

export const PAGE_SIZE = 200;
/** Page ceilings per sweep: 5000 rows of each kind. */
export const MAX_SWEEP_PAGES = 25;

export type FinanceWarningCode =
  | 'truncated'
  | 'count_mismatch'
  | 'restricted_view'
  | 'restricted_to_own_budgets'
  | 'mixed_currencies';

export const FINANCE_WARNING_CODES: FinanceWarningCode[] = [
  'truncated',
  'count_mismatch',
  'restricted_view',
  'restricted_to_own_budgets',
  'mixed_currencies',
];

export interface FinanceWarning {
  code: FinanceWarningCode;
  message: string;
}

/** Productive's project type for internal projects (live: "Admin Monads" = 1, client projects = 2). */
const INTERNAL_PROJECT_TYPE = 1;

/** Warnings for a sweep that hit its page ceiling or lost rows on the way. */
export function sweepWarnings<T>(what: string, sweep: CollectedPages<T>): FinanceWarning[] {
  if (sweep.truncated) {
    return [
      {
        code: 'truncated',
        message: `Not every ${what} could be read (page ceiling reached); all figures are partial. Narrow the filters.`,
      },
    ];
  }
  if (typeof sweep.expected === 'number' && sweep.expected !== sweep.rows.length) {
    return [
      {
        code: 'count_mismatch',
        message: `Productive reported ${sweep.expected} ${what}s but ${sweep.rows.length} were read; a page boundary moved during the read. Run again.`,
      },
    ];
  }
  return [];
}

/**
 * The subsidiary id behind an organization name ("Monads", "Valuelink"), or
 * undefined when no filter was asked for. An unknown name is a caller error
 * that lists the names Productive knows.
 */
export async function resolveSubsidiary(
  client: ProductiveAPIClient,
  organization: string | undefined,
): Promise<string | undefined> {
  if (!organization || organization.trim() === '') return undefined;
  const subsidiaries = (await client.listSubsidiaries()).data ?? [];
  const match = subsidiaries.find((s) => sameName(nameOf(s), organization));
  if (match) return match.id;
  const known = subsidiaries.map((s) => nameOf(s) ?? s.id).join(', ');
  throw new McpError(
    ErrorCode.InvalidParams,
    `Unknown organization "${organization}". Known organizations: ${known || 'none'}.`,
  );
}

/** The caller's person id, required where the answer depends on who asks. */
export function requireCaller(tool: string, callerId: string | undefined): string {
  if (!callerId) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `${tool} needs to know who is calling (PRODUCTIVE_USER_ID could not be resolved), because it decides which budgets may be shown.`,
    );
  }
  return callerId;
}

/**
 * Whose budgets the caller may see. Productive scopes every read to the
 * caller's token already; a role without `budgets_view_all` is narrowed
 * further to the budgets the caller is responsible for, so a partial view of
 * a colleague's budget is never reported as if it were the whole budget.
 */
export async function budgetAudience(
  client: ProductiveAPIClient,
  callerId: string,
): Promise<{ responsibleId?: string; warnings: FinanceWarning[] }> {
  if (await client.personHasPermissions(callerId, ['budgets_view_all'])) return { warnings: [] };
  return {
    responsibleId: callerId,
    warnings: [
      {
        code: 'restricted_to_own_budgets',
        message:
          'Only budgets the caller is responsible for are reported: their Productive role lacks budgets_view_all.',
      },
    ],
  };
}

export interface BudgetRead {
  facts: BudgetFacts;
  ref: BudgetRef;
}

function minutesOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function centsOrNull(value: unknown): number | null {
  return hasCents(value) ? Number(value) : null;
}

/** Display names and ids of a budget's references. */
interface BudgetNames {
  companyId: string;
  projectId: string | null;
  responsibleId: string | null;
  budget: string;
  company: string;
  project: string | null;
  responsible: string | null;
  organization: string;
  internal: boolean;
  missing: boolean;
}

/** The names behind a budget's references, each filled in from its id when missing. */
function budgetNames(
  deal: ProductiveDeal,
  index: Map<string, ProductiveIncludedResource>,
): BudgetNames {
  const rel = deal.relationships as Record<string, unknown> | undefined;
  const companyId = relationshipId(rel, 'company') ?? '';
  const projectId = relationshipId(rel, 'project');
  const responsibleId = relationshipId(rel, 'responsible');
  const subsidiaryId = relationshipId(rel, 'subsidiary');
  const project = projectId ? index.get(`projects:${projectId}`) : undefined;
  const raw = deal.attributes.name;

  const company = displayName(index.get(`companies:${companyId}`), 'Company', companyId);
  const projectName = projectId ? displayName(project, 'Project', projectId) : null;
  const responsible = responsibleId
    ? displayName(index.get(`people:${responsibleId}`), 'Person', responsibleId)
    : null;
  const organization = subsidiaryId
    ? displayName(index.get(`subsidiaries:${subsidiaryId}`), 'Organization', subsidiaryId)
    : { name: 'unknown', missing: true };
  const budget =
    typeof raw === 'string' && raw.trim() !== ''
      ? { name: raw.trim(), missing: false }
      : { name: `Budget ${deal.id}`, missing: true };
  return {
    companyId,
    projectId,
    responsibleId,
    budget: budget.name,
    company: company.name,
    project: projectName?.name ?? null,
    responsible: responsible?.name ?? null,
    organization: organization.name,
    internal: project?.attributes?.project_type_id === INTERNAL_PROJECT_TYPE,
    missing: [company, projectName, responsible, organization, budget].some((n) => n?.missing),
  };
}

/** Budget facts and the reference other rows carry, from one deal and its sideloads. */
export function toBudget(
  deal: ProductiveDeal,
  index: Map<string, ProductiveIncludedResource>,
): BudgetRead {
  const a = deal.attributes;
  const n = budgetNames(deal, index);
  const { companyId, projectId, responsibleId } = n;
  const nameMissing = n.missing;
  const currency = typeof a.currency === 'string' ? a.currency : 'CHF';

  const facts: BudgetFacts = {
    id: deal.id,
    name: n.budget,
    organization: n.organization,
    companyId,
    companyName: n.company,
    projectId,
    projectName: n.project,
    responsibleId,
    responsibleName: n.responsible,
    internal: n.internal,
    open: !a.closed_at,
    startDate: isoDateOf(a.date),
    endDate: isoDateOf(a.end_date),
    currency,
    capCents: centsOrNull(a.budget_total),
    capMinutes: minutesOrNull(a.budgeted_time),
    workedMinutes: minutesOrNull(a.worked_time) ?? 0,
    nameMissing,
  };
  const ref: BudgetRef = {
    id: deal.id,
    name: facts.name,
    organization: facts.organization,
    companyId,
    companyName: facts.companyName,
    currency,
    nameMissing,
  };
  return { facts, ref };
}

export function toServiceFacts(service: ProductiveService): ServiceFacts | null {
  const budgetId = relationshipId(service.relationships as Record<string, unknown>, 'deal');
  if (!budgetId) return null;
  const a = service.attributes;
  const price = centsOrNull(a.price);
  return {
    id: service.id,
    name:
      typeof a.name === 'string' && a.name.trim() !== '' ? a.name.trim() : `Service ${service.id}`,
    budgetId,
    billable: a.billable === true,
    billingTypeId: typeof a.billing_type_id === 'number' ? a.billing_type_id : null,
    priceCents: price,
    unitId: typeof a.unit_id === 'number' ? a.unit_id : null,
    billableMinutesTotal: minutesOrNull(a.billable_time) ?? 0,
  };
}

export function toEntryFacts(entry: ProductiveTimeEntry): EntryFacts | null {
  const rel = entry.relationships as Record<string, unknown> | undefined;
  const serviceId = relationshipId(rel, 'service');
  if (!serviceId) return null;
  const a = entry.attributes as Record<string, unknown>;
  return {
    id: entry.id,
    date: String(a.date),
    serviceId,
    personId: relationshipId(rel, 'person'),
    minutes: minutesOrNull(a.time) ?? 0,
    billableMinutes: minutesOrNull(a.billable_time) ?? minutesOrNull(a.time) ?? 0,
    approved: a.approved === true,
    invoicingStatus: typeof a.invoicing_status === 'number' ? a.invoicing_status : 1,
  };
}

/** Every service of the given budgets, both variants of the projectless flag merged. */
export async function fetchServices(
  client: ProductiveAPIClient,
  budgetIds: string[],
): Promise<{ services: Map<string, ServiceFacts>; warnings: FinanceWarning[] }> {
  const services = new Map<string, ServiceFacts>();
  if (budgetIds.length === 0) return { services, warnings: [] };
  const sweeps = await Promise.all(
    [false, true].map((projectless) =>
      collectPages<ProductiveService>(
        (page) =>
          client.listServicesOfBudgets({
            budget_ids: budgetIds,
            projectless_budgets: projectless,
            limit: PAGE_SIZE,
            page,
          }),
        MAX_SWEEP_PAGES,
        PAGE_SIZE,
      ),
    ),
  );
  for (const s of sweeps) {
    for (const row of s.rows) {
      const facts = toServiceFacts(row);
      if (facts) services.set(facts.id, facts);
    }
  }
  return { services, warnings: sweeps.flatMap((s) => sweepWarnings('service', s)) };
}

/** Person names from sideloaded people. */
export function personNames(included: ProductiveIncludedResource[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const r of included) {
    if (r.type !== 'people') continue;
    const name = nameOf(r);
    if (name) names.set(r.id, name);
  }
  return names;
}

export { indexIncluded };

/** Budget ids per request: keeps the filter list, and so the URL, short. */
const IDS_PER_REQUEST = 100;

export function chunk<T>(items: T[], size: number = IDS_PER_REQUEST): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface BudgetFilter {
  includeClosed: boolean;
  companyId?: string;
  subsidiaryId?: string;
  responsibleId?: string;
}

/** Every budget matching the filter, as facts plus the reference rows carry. */
export async function fetchBudgets(
  client: ProductiveAPIClient,
  filter: BudgetFilter,
): Promise<{ budgets: BudgetRead[]; truncated: boolean; warnings: FinanceWarning[] }> {
  const sweep = await collectPages<ProductiveDeal>(
    (page) =>
      client.listBudgetsForStatus({
        budget_status: filter.includeClosed ? undefined : 1,
        company_id: filter.companyId,
        subsidiary_id: filter.subsidiaryId,
        responsible_id: filter.responsibleId,
        limit: PAGE_SIZE,
        page,
      }),
    MAX_SWEEP_PAGES,
    PAGE_SIZE,
  );
  const index = indexIncluded(sweep.included);
  return {
    budgets: sweep.rows.map((deal) => toBudget(deal, index)),
    truncated: sweep.truncated,
    warnings: sweepWarnings('budget', sweep),
  };
}

export interface EntrySweep {
  entries: EntryFacts[];
  names: Map<string, string>;
  truncated: boolean;
  warnings: FinanceWarning[];
}

/** Time entries of the given budgets, one sweep per chunk of budget ids. */
export async function fetchEntries(
  client: ProductiveAPIClient,
  budgetIds: string[],
  options: { after?: string; before?: string; invoicingStatus?: string },
): Promise<EntrySweep> {
  const sweeps = await Promise.all(
    chunk(budgetIds).map((ids) =>
      collectPages<ProductiveTimeEntry>(
        (page) =>
          client.listTimeEntriesOfBudgets({
            budget_ids: ids,
            after: options.after,
            before: options.before,
            invoicing_status: options.invoicingStatus,
            limit: PAGE_SIZE,
            page,
          }),
        MAX_SWEEP_PAGES,
        PAGE_SIZE,
      ),
    ),
  );
  const entries = new Map<string, EntryFacts>();
  for (const s of sweeps) {
    for (const row of s.rows) {
      const facts = toEntryFacts(row);
      if (facts) entries.set(facts.id, facts);
    }
  }
  return {
    entries: [...entries.values()],
    names: personNames(sweeps.flatMap((s) => s.included)),
    truncated: sweeps.some((s) => s.truncated),
    warnings: sweeps.flatMap((s) => sweepWarnings('time entry', s)),
  };
}

/** Services of many budgets, chunked like the entries. */
export async function fetchServicesChunked(
  client: ProductiveAPIClient,
  budgetIds: string[],
): Promise<{ services: Map<string, ServiceFacts>; warnings: FinanceWarning[] }> {
  const parts = await Promise.all(chunk(budgetIds).map((ids) => fetchServices(client, ids)));
  const services = new Map<string, ServiceFacts>();
  for (const part of parts) for (const [id, s] of part.services) services.set(id, s);
  return { services, warnings: parts.flatMap((p) => p.warnings) };
}

/** Keep the budgets of the requested kind: client, internal, or both. */
export function ofType(budgets: BudgetRead[], type: 'client' | 'internal' | 'all'): BudgetRead[] {
  if (type === 'all') return budgets;
  return budgets.filter((b) => b.facts.internal === (type === 'internal'));
}
