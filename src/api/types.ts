export interface ProductiveCompany {
  id: string;
  type: 'companies';
  attributes: {
    name: string;
    billing_name?: string;
    vat?: string;
    default_currency?: string;
    company_code?: string;
    domains?: string[];
    tag_list?: string[];
    created_at: string;
    [key: string]: any;
  };
  relationships?: {
    [key: string]: any;
  };
}

export interface ProductiveProject {
  id: string;
  type: 'projects';
  attributes: {
    name: string;
    // Archived projects carry a timestamp here, active ones null. The spec also
    // lists `status` (1 = active, 2 = archived), but live responses omit it.
    archived_at?: string | null;
    status?: 1 | 2;
    created_at: string;
    [key: string]: any;
  };
  relationships?: {
    company?: {
      data: {
        id: string;
        type: 'companies';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveTask {
  id: string;
  type: 'tasks';
  attributes: {
    title: string;
    description?: string;
    status?: number; // 1 = open, 2 = closed (for API requests)
    closed?: boolean; // false = open, true = closed (from API responses)
    due_date?: string;
    created_at: string;
    updated_at: string;
    [key: string]: any;
  };
  relationships?: {
    project?: {
      data: {
        id: string;
        type: 'projects';
      };
    };
    assignee?: {
      data: {
        id: string;
        type: 'people';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveIncludedResource {
  id: string;
  type: string;
  attributes: Record<string, any>;
  relationships?: Record<string, any>;
}

export interface ProductiveResponse<T> {
  data: T[];
  included?: ProductiveIncludedResource[];
  links?: {
    first?: string;
    last?: string;
    prev?: string;
    next?: string;
  };
  meta?: {
    current_page?: number;
    total_pages?: number;
    total_count?: number;
  };
}

export interface ProductiveBoard {
  id: string;
  // Wire value is 'folders' -- this tenant's REST route for this resource is
  // /api/v2/folders (verified working), even though the API's relationship
  // type for a board reference elsewhere (ProductiveTask.board,
  // ProductiveTaskList.board) is 'boards'. Do not "fix" this to 'boards'.
  type: 'folders';
  attributes: {
    name: string;
    position?: number;
    placement?: number;
    archived_at?: string | null;
    hidden?: boolean;
    [key: string]: any;
  };
  relationships?: {
    project?: {
      data: {
        id: string;
        type: 'projects';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveTaskCreate {
  data: {
    type: 'tasks';
    attributes: {
      title: string;
      description?: string;
      due_date?: string;
      status?: number;
      custom_fields?: Record<string, string | number | boolean | string[] | null>;
    };
    relationships?: {
      project?: {
        data: {
          id: string;
          type: 'projects';
        };
      };
      board?: {
        data: {
          id: string;
          type: 'boards';
        };
      };
      task_list?: {
        data: {
          id: string;
          type: 'task_lists';
        };
      };
      assignee?: {
        data: {
          id: string;
          type: 'people';
        };
      };
    };
  };
}

export interface ProductiveTaskList {
  id: string;
  type: 'task_lists';
  attributes: {
    name: string;
    position?: number;
    [key: string]: any;
  };
  relationships?: {
    board?: {
      data: {
        id: string;
        type: 'boards';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveTaskListCreate {
  data: {
    type: 'task_lists';
    attributes: {
      name: string;
      description?: string;
      position?: number;
      project_id: string;
    };
    relationships: {
      board: {
        data: {
          id: string;
          type: 'boards';
        };
      };
    };
  };
}

export interface ProductiveTaskUpdate {
  data: {
    type: 'tasks';
    id: string;
    attributes?: {
      title?: string;
      description?: string;
      due_date?: string;
      status?: number;
      custom_fields?: Record<string, string | number | boolean | string[] | null>;
    };
    relationships?: {
      assignee?: {
        data: {
          id: string;
          type: 'people';
        } | null;
      };
      workflow_status?: {
        data: {
          id: string;
          type: 'workflow_statuses';
        };
      };
      task_list?: {
        data: {
          id: string;
          type: 'task_lists';
        };
      };
    };
  };
}

export interface ProductiveSingleResponse<T> {
  data: T;
  included?: ProductiveIncludedResource[];
}

/**
 * The link between the authenticated user and an organization. Only the person
 * relationship is modelled: it is what identifies the token owner (see
 * `listOwnOrganizationMemberships`). It carries `data` only when the request
 * adds `?include=person`; a plain GET returns a stub.
 */
export interface ProductiveOrganizationMembership {
  id: string;
  type: 'organization_memberships';
  relationships?: {
    person?: {
      data?: { id: string; type: 'people' } | null;
    };
  };
}

export interface ProductivePerson {
  id: string;
  type: 'people';
  attributes: {
    /**
     * Contracted working pattern.
     *
     * The live API sends a JSON *string*; the official spec's example shows a
     * nested array instead. Left untyped on purpose -- `parseAvailabilities`
     * (api/capacity.ts) takes `unknown` and handles both.
     */
    availabilities?: unknown;
    email: string;
    first_name: string;
    last_name: string;
    title?: string;
    avatar_url?: string;
    created_at: string;
    /** null while the person is active. There is no `is_active` attribute. */
    deactivated_at?: string | null;
    [key: string]: any;
  };
  relationships?: {
    company?: {
      data: {
        id: string;
        type: 'companies';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveActivity {
  id: string;
  type: 'activities';
  attributes: {
    event: string; // 'create', 'update', 'delete', etc.
    item_type: string; // 'Task', 'Project', 'Workspace', etc.
    item_id: string;
    created_at: string;
    /** Changed fields as `[before, after]` pairs -- see formatChangeset(). */
    changeset?: Array<Record<string, unknown>>;
    [key: string]: any;
  };
  relationships?: {
    organization?: {
      data: {
        id: string;
        type: 'organizations';
      };
    };
    creator?: {
      data: {
        id: string;
        type: 'people';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveComment {
  id: string;
  type: 'comments';
  attributes: {
    /** Comment body HTML; null for body-less comments (e.g. attachment-only or system-generated). */
    body: string | null;
    commentable_type: string;
    created_at: string;
    updated_at: string;
    deleted_at?: string;
    draft?: boolean;
    edited_at?: string;
    hidden?: boolean;
    pinned_at?: string;
    reactions?: Record<string, any>;
    version_number?: number;
    [key: string]: any;
  };
  relationships?: {
    creator?: {
      data: {
        id: string;
        type: 'people';
      };
    };
    task?: {
      data: {
        id: string;
        type: 'tasks';
      };
    };
    [key: string]: any;
  };
}

export interface ProductiveCommentCreate {
  data: {
    type: 'comments';
    attributes: {
      body: string;
      hidden?: boolean;
    };
    relationships: {
      task: {
        data: {
          id: string;
          type: 'tasks';
        };
      };
    };
  };
}

export interface ProductiveWorkflowStatus {
  id: string;
  type: 'workflow_statuses';
  attributes: {
    name: string;
    color_id: number;
    position: number;
    category_id: number; // 1=not started, 2=started, 3=closed
    [key: string]: any;
  };
  relationships?: {
    workflow?: {
      data: {
        id: string;
        type: 'workflows';
      };
    };
    [key: string]: any;
  };
}

/**
 * Service entity interface for Productive API
 * Services represent billable activities/work types in Productive
 */
export interface ProductiveService {
  id: string;
  type: 'services';
  attributes: {
    name: string;
    description?: string;
    updated_at: string;
    [key: string]: any;
  };
  relationships?: {
    company?: {
      data: {
        id: string;
        type: 'companies';
      };
    };
    [key: string]: any;
  };
}

/**
 * Time entry entity interface for Productive API
 * Represents logged time against tasks or projects
 */
export interface ProductiveTimeEntry {
  id: string;
  type: 'time_entries';
  attributes: {
    date: string; // ISO date format (YYYY-MM-DD)
    time: number; // Time in minutes
    billable_time?: number; // Billable time in minutes, defaults to time value
    note?: string; // Description of work performed
    created_at: string;
    updated_at: string;
    approved?: boolean;
    approved_at?: string | null;
    rejected?: boolean;
    rejected_reason?: string | null;
    rejected_at?: string | null;
    submitted?: boolean;
    [key: string]: any;
  };
  relationships?: {
    person?: {
      data: {
        id: string;
        type: 'people';
      };
    };
    service?: {
      data: {
        id: string;
        type: 'services';
      };
    };
    task?: {
      data: {
        id: string;
        type: 'tasks';
      };
    };
    /** Nullable, unlike person/task -- API returns `{ data: null }` until someone approves. */
    approver?: {
      data: { id: string; type: 'people' } | null;
    };
    project?: {
      data: {
        id: string;
        type: 'projects';
      };
    };
    [key: string]: any;
  };
}

/**
 * Deal/Budget entity representing project budgets or deals
 */
export interface ProductiveDeal {
  id: string;
  type: 'deals';
  attributes: {
    name: string;
    created_at?: string;
    /** true = production budget, false = sales deal. Replaces `budget_type`. */
    budget?: boolean;
    /** Total value in cents -- a number here, though other resources send amounts as strings. `deal_value` is unreliable (usually "0.0"). */
    deal_value_total?: number | string;
    currency?: string;
    [key: string]: any;
  };
  relationships?: {
    project?: {
      data?: {
        id: string;
        type: 'projects';
      };
    };
    services?: {
      data?: Array<{
        id: string;
        type: 'services';
      }>;
    };
    [key: string]: any;
  };
}

export interface ProductiveDealCreate {
  data: {
    type: 'deals';
    attributes: {
      name: string;
      deal_type_id: number;
      date: string;
      currency: string;
      budget: boolean; // createBudgetTool always passes true; kept boolean so
      // test setup can create a plain (budget:false) origin deal
      end_date?: string;
      deal_value?: number;
      purchase_order_number?: string;
      budget_warning?: number;
      // Only required by Productive when budget:false (a plain deal is on
      // the sales pipeline) — budgets skip this validation.
      probability?: number;
    };
    relationships: {
      company: { data: { id: string; type: 'companies' } };
      responsible: { data: { id: string; type: 'people' } };
      project?: { data: { id: string; type: 'projects' } };
      // Only required alongside `probability` when budget:false.
      deal_status?: { data: { id: string; type: 'deal_statuses' } };
    };
  };
}

export interface ProductiveDealUpdate {
  data: {
    type: 'deals';
    id: string;
    attributes?: {
      name?: string;
      date?: string;
      end_date?: string;
      currency?: string;
      deal_value?: number;
      purchase_order_number?: string;
      budget_warning?: number;
    };
  };
}

export interface ProductiveDealFromOrigin {
  data: {
    type: 'deals';
    attributes: {
      origin_deal_id: number;
      name?: string;
      date?: string;
      end_date?: string;
    };
    relationships: {
      project: { data: { id: string; type: 'projects' } };
    };
  };
}

export interface ProductiveServiceCreate {
  data: {
    type: 'services';
    attributes: {
      name: string;
      unit_id: number;
      billing_type_id: number;
      description?: string;
      price?: number;
      quantity?: number;
      budgeted_time?: number;
      // Flat attribute, as in the spec's request body (verified live). The tools
      // still read the service back to confirm it took effect.
      section_id?: number;
    };
    relationships: {
      // A Service references its parent budget/deal via `deal`, not `budget_id` --
      // verified live, since Services and Budgets share the deals resource.
      deal: { data: { id: string; type: 'deals' } };
    };
  };
}

export interface ProductiveServiceUpdate {
  data: {
    type: 'services';
    id: string;
    attributes?: {
      name?: string;
      description?: string;
      price?: number;
      quantity?: number;
      unit_id?: number;
      billing_type_id?: number;
      budgeted_time?: number;
      // No `null`: Productive refuses to take a service out of every section
      // (422 "attribute is invalid (data/attributes/section)", verified live).
      section_id?: number;
    };
  };
}

/**
 * A to-one relationship as Productive returns it: the linkage (`data`) is only
 * present when the request asked for it with `?include=`, otherwise the
 * relationship is a stub carrying `meta.included: false` and no id.
 */
export interface ProductiveToOneRelationship<TType extends string> {
  data?: { id: string; type: TType } | null;
  meta?: { included?: boolean };
}

/**
 * A section groups the services of one deal/budget, e.g. by project phase.
 * Which section a service belongs to is stored on the service (`section`
 * relationship), not on the section.
 */
export interface ProductiveSection {
  id: string;
  type: 'sections';
  attributes: {
    name: string;
    position?: number | null;
    [key: string]: unknown;
  };
  relationships?: {
    deal?: ProductiveToOneRelationship<'deals'>;
    [key: string]: unknown;
  };
}

export interface ProductiveSectionCreate {
  data: {
    type: 'sections';
    attributes: {
      name: string;
      // The spec's request body names the budget as a flat, required `deal_id`
      // attribute (unlike services, which are linked via a `deal` relationship);
      // verified live.
      deal_id: number;
    };
  };
}

export interface ProductiveSectionUpdate {
  data: {
    type: 'sections';
    id: string;
    attributes: { name: string };
  };
}

/**
 * Time entry creation interface for Productive API
 * Used when creating new time entries via POST requests
 */
export interface ProductiveTimeEntryCreate {
  data: {
    type: 'time_entries';
    attributes: {
      date: string; // ISO date format (YYYY-MM-DD)
      time: number; // Time in minutes (required)
      billable_time?: number; // Billable time in minutes, defaults to time value
      note?: string; // Description of work performed
    };
    relationships: {
      person: {
        data: {
          id: string;
          type: 'people';
        };
      };
      service: {
        data: {
          id: string;
          type: 'services';
        };
      };
      task?: {
        data: {
          id: string;
          type: 'tasks';
        };
      };
    };
  };
}

/**
 * Time entry update interface for Productive API
 * Used for PATCH requests to update time entry attributes
 */
export interface ProductiveTimeEntryUpdate {
  data: {
    type: 'time_entries';
    id: string;
    attributes?: {
      date?: string;
      time?: number;
      billable_time?: number;
      note?: string;
    };
    relationships?: {
      service?: {
        data: {
          id: string;
          type: 'services';
        };
      };
    };
  };
}

/**
 * Timer entity interface for Productive API
 * Represents a time tracking session on a time entry
 */
export interface ProductiveTimer {
  id: string;
  type: 'timers';
  attributes: {
    person_id: number;
    started_at: string;
    stopped_at: string | null;
    total_time: number;
  };
  relationships?: {
    organization?: {
      data: {
        id: string;
        type: 'organizations';
      };
    };
    time_entry?: {
      meta?: { included: boolean };
      data?: {
        id: string;
        type: 'time_entries';
      };
    };
  };
}

/**
 * Timer creation interface for Productive API
 * Requires either a time_entry or service relationship
 */
export interface ProductiveTimerCreate {
  data: {
    type: 'timers';
    attributes: Record<string, never>;
    relationships: {
      time_entry?: {
        data: {
          id: string;
          type: 'time_entries';
        };
      };
      service?: {
        data: {
          id: string;
          type: 'services';
        };
      };
    };
  };
}

// ---- Board types ----
// (Productive's UI/tool-facing name for this resource is "folder"; see
// src/tools/folders.ts. The API relationship type is "boards".)

export interface ProductiveBoardCreate {
  data: {
    type: 'folders';
    attributes: { name: string };
    relationships: {
      project: { data: { id: string; type: 'projects' } };
    };
  };
}

export interface ProductiveBoardUpdate {
  data: {
    type: 'folders';
    id: string;
    attributes?: { name?: string };
  };
}

// ---- Task List Update ----

export interface ProductiveTaskListUpdate {
  data: {
    type: 'task_lists';
    id: string;
    attributes?: { name?: string };
  };
}

// ---- Todo types ----

export interface ProductiveTodo {
  id: string;
  type: 'todos';
  attributes: {
    description: string;
    closed?: boolean;
    closed_at?: string;
    due_date?: string;
    due_time?: string;
    created_at: string;
    todoable_type?: string;
    position?: number;
    [key: string]: unknown;
  };
  relationships?: {
    task?: { data: { id: string; type: 'tasks' } };
    deal?: { data: { id: string; type: 'deals' } };
    assignee?: { data: { id: string; type: 'people' } };
    [key: string]: unknown;
  };
}

export interface ProductiveTodoCreate {
  data: {
    type: 'todos';
    attributes: {
      description: string;
      due_date?: string;
    };
    relationships: {
      task?: { data: { id: string; type: 'tasks' } };
      deal?: { data: { id: string; type: 'deals' } };
      assignee?: { data: { id: string; type: 'people' } };
    };
  };
}

export interface ProductiveTodoUpdate {
  data: {
    type: 'todos';
    id: string;
    attributes?: {
      description?: string;
      closed?: boolean;
      due_date?: string;
    };
  };
}

// ---- Page types ----

export interface ProductivePage {
  id: string;
  type: 'pages';
  attributes: {
    title: string;
    /** JSON string holding a Productive Document Format document (`{"type":"doc","content":[...]}`). */
    body?: string;
    public_access?: boolean;
    version_number?: number;
    parent_page_id?: number;
    root_page_id?: number;
    /** Display order among siblings. Not sortable server-side (`sort=position` is a 400). */
    position?: number;
    created_at: string;
    updated_at: string;
    edited_at?: string;
    last_activity_at?: string;
    [key: string]: unknown;
  };
  relationships?: {
    project?: { data: { id: string; type: 'projects' } };
    parent_page?: { data: { id: string; type: 'pages' } };
    creator?: { data: { id: string; type: 'people' } };
    [key: string]: unknown;
  };
}

/**
 * Pages are created through `pages/create_with_markdown`: the body is written as
 * `markdown` (never as `body`, which is a Productive Document Format document,
 * not text), and `project_id` is an attribute rather than a relationship. It may
 * only be set on root pages -- combining it with parent_page_id/root_page_id is
 * rejected with `page_project_root_page_only`.
 */
export interface ProductivePageCreate {
  data: {
    type: 'pages';
    attributes: {
      title: string;
      markdown?: string;
      project_id?: number;
      parent_page_id?: number;
      root_page_id?: number;
    };
  };
}

/** Only the title goes through the plain PATCH; the body has its own routes. */
export interface ProductivePageUpdate {
  data: {
    type: 'pages';
    id: string;
    attributes?: {
      title?: string;
    };
  };
}

// ---- Comment Update ----

export interface ProductiveCommentUpdate {
  data: {
    type: 'comments';
    id: string;
    attributes?: {
      body?: string;
    };
  };
}

// ---- Task Dependency types ----

export interface ProductiveTaskDependency {
  id: string;
  type: 'task_dependencies';
  attributes: {
    type_id: number;
    created_at?: string;
    updated_at?: string;
    [key: string]: unknown;
  };
  relationships?: {
    task?: { data: { id: string; type: 'tasks' } };
    dependent_task?: { data: { id: string; type: 'tasks' } };
    reverse_dependency?: { data: { id: string; type: 'task_dependencies' } };
    [key: string]: unknown;
  };
}

export interface ProductiveTaskDependencyCreate {
  data: {
    type: 'task_dependencies';
    attributes: {
      task_id: string;
      dependent_task_id: string;
      type_id: string;
    };
  };
}

// ---- Custom Field types ----

/**
 * Custom field definition for Productive API.
 *
 * NOTE: the generated OpenAPI spec for this resource does not document exact
 * attribute names. Verified against a live organization (2026-07) — there is
 * NO `field_type` or plain `archived` boolean attribute; the real keys are
 * `data_type_id` (numeric, undocumented enum) and `archived_at` (nullable
 * timestamp; `filter[archived]=true|false` still works server-side even
 * though the attribute itself is a timestamp). `customizable_type` values
 * observed in the wild are lowercase plural, e.g. "tasks", "employees",
 * "project_expenses", "invoices" — NOT "Task".
 * Observed (unconfirmed/inferred) `data_type_id` values: 1 = text, 3 = single
 * select (has custom_field_options), 4 = date, 7 = file attachment.
 */
export interface ProductiveCustomField {
  id: string;
  type: 'custom_fields';
  attributes: {
    name: string;
    data_type_id?: number;
    formatting_type_id?: number | null;
    aggregation_type_id?: number | null;
    customizable_type?: string;
    required?: boolean;
    description?: string | null;
    global?: boolean;
    archived_at?: string | null;
    position?: number;
    show_in_add_edit_views?: boolean;
    sensitive?: boolean;
    quick_add_enabled?: boolean;
    created_at?: string;
    updated_at?: string;
    [key: string]: any;
  };
}

/**
 * Custom field option (e.g. one dropdown/multi-select choice) for Productive API.
 * Verified against a live organization (2026-07): `name`, `archived_at`
 * (nullable timestamp), `position`, and `color_id` are the real attributes.
 */
export interface ProductiveCustomFieldOption {
  id: string;
  type: 'custom_field_options';
  attributes: {
    name?: string;
    archived_at?: string | null;
    position?: number;
    color_id?: string | null;
    [key: string]: any;
  };
  relationships?: {
    custom_field?: {
      data: {
        id: string;
        type: string;
      };
    };
  };
}

// ---- Error types ----

export interface ProductiveError {
  errors: Array<{
    status?: string;
    title?: string;
    detail?: string;
    source?: {
      pointer?: string;
      parameter?: string;
    };
  }>;
}

/**
 * Task reposition interface for Productive API
 * Used when repositioning tasks in a task list
 */
export interface TaskReposition {
  move_before_id?: string; // Move task before specified task ID
  move_after_id?: string; // Move task after specified task ID
  placement?: number; // Legacy parameter, not recommended
}

export interface ProductiveDocumentType {
  id: string;
  type: 'document_types';
  attributes: {
    name: string;
    status?: string;
    [key: string]: any;
  };
}

export interface ProductiveTaxRate {
  id: string;
  type: 'tax_rates';
  attributes: {
    name: string;
    primary_component_value: string;
    primary_component_name?: string;
    secondary_component_value?: string | null;
    secondary_component_name?: string | null;
    archived_at?: string | null;
    [key: string]: any;
  };
}

export interface ProductiveInvoice {
  id: string;
  type: 'invoices';
  attributes: {
    number?: string;
    subject?: string;
    invoiced_on?: string;
    pay_on?: string;
    delivery_on?: string;
    paid_on?: string;
    sent_on?: string | null;
    finalized_at?: string;
    currency?: string;
    amount?: string;
    amount_with_tax?: string;
    amount_paid?: string;
    amount_unpaid?: string;
    amount_tax?: string;
    invoice_type_id?: number;
    note?: string;
    footer?: string;
    payment_terms?: number;
    export_invoice_url?: string;
    exported?: boolean;
    created_at: string;
    updated_at: string;
    [key: string]: any;
  };
  relationships?: {
    company?: { data: { id: string; type: 'companies' } };
    document_type?: { data: { id: string; type: 'document_types' } };
    [key: string]: any;
  };
}

export interface ProductiveInvoiceCreate {
  data: {
    type: 'invoices';
    attributes: {
      invoiced_on: string;
      currency: string;
      pay_on?: string;
      delivery_on?: string;
      subject?: string;
      note?: string;
      footer?: string;
      payment_terms?: number;
      purchase_order_number?: string;
    };
    relationships: {
      company: { data: { id: string; type: 'companies' } };
      document_type: { data: { id: string; type: 'document_types' } };
      subsidiary?: { data: { id: string; type: 'subsidiaries' } };
    };
  };
}

export interface ProductiveLineItem {
  id: string;
  type: 'line_items';
  attributes: {
    description?: string;
    /**
     * Decimal *string* on the wire (`"191.25"`), despite reading like a number.
     * Unlike `amount`/`unit_price` it is not in cents -- it is the quantity as
     * shown on the invoice. Parse it, never consume it raw.
     */
    quantity?: string | number;
    unit_price?: string;
    amount?: string;
    discount?: string;
    position?: number;
    /**
     * Billing unit: 1=Hour, 2=Piece, 3=Day. Only `1` makes `quantity` a number
     * of hours -- a piece line item quantity of `1` is one item, not one hour,
     * and summing it into an hour total is a silent error (live: invoice
     * 1439185 carries both kinds).
     */
    unit_id?: number;
    [key: string]: any;
  };
}

/** Flat payload — this endpoint does NOT use JSON API envelope */
export interface ProductiveLineItemGenerate {
  data: {
    invoice_id: number;
    budget_ids: number[];
    tax_rate_id: number;
    invoicing_method: string;
    display_format: string;
    date_from?: string;
    date_to?: string;
    invoicing_by?: string;
    locale?: string;
  };
}

export interface ProductiveInvoiceUpdate {
  data: {
    type: 'invoices';
    id: string;
    attributes?: {
      subject?: string;
      note?: string;
      footer?: string;
      invoiced_on?: string;
      pay_on?: string;
      delivery_on?: string;
      currency?: string;
      payment_terms?: number;
      number?: string;
      purchase_order_number?: string;
      sent_on?: string;
    };
  };
}

export interface ProductivePaymentCreate {
  data: {
    type: 'payments';
    attributes: {
      amount: string;
      paid_on: string;
      note?: string;
    };
    relationships: {
      invoice: { data: { id: string; type: 'invoices' } };
    };
  };
}
/**
 * Absence type definition ("event" in the API's vocabulary).
 *
 * These are org-configured categories (vacation, sick leave, ...). Their names
 * and IDs are deliberately never hardcoded in tools -- read them at runtime via
 * listEvents() instead. See docs/resource-management-spec.md.
 */
export interface ProductiveEvent {
  id: string;
  type: 'events';
  attributes: {
    name: string;
    absence_type?: string;
    /** 1 = Paid, 2 = Unpaid */
    event_type_id?: number;
    /** 2 = Limited by days, 3 = Limited by hours, 4 = Unlimited by hours */
    limitation_type_id?: number;
    half_day_bookings?: boolean;
    description?: string;
    archived_at?: string | null;
    [key: string]: unknown;
  };
}

/**
 * Time-off allowance of one person for one absence type over a period.
 *
 * `allocated`, `used` and `pending` arrive as decimal strings ("11.5"), never as
 * numbers. `used` already contains `pending`, so what is left is
 * `allocated - used`. The unit follows the event's `limitation_type_id`: days
 * (2, whole and half days only) or minutes (3, per the spec). `used`/`pending`
 * are maintained by Productive from the absence bookings and are read-only.
 * See docs/resource-management-journal.md, section 15.
 */
export interface ProductiveEntitlement {
  id: string;
  type: 'entitlements';
  attributes: {
    start_date: string | null;
    end_date: string | null;
    allocated: string | null;
    used: string;
    pending: string;
    note: string | null;
    [key: string]: unknown;
  };
  relationships?: {
    event?: { data?: { type: 'events'; id: string } | null; meta?: { included: false } };
    person?: { data?: { type: 'people'; id: string } | null; meta?: { included: false } };
    [key: string]: unknown;
  };
}

/** Writable entitlement attributes; `used` and `pending` are computed by Productive. */
export interface ProductiveEntitlementAttributes {
  start_date?: string;
  end_date?: string;
  allocated?: number;
  note?: string | null;
}

/**
 * POST /entitlements. The person is a JSON:API relationship (required); the
 * event goes in as the flat `event_id` attribute. Both forms of the event were
 * accepted live, the attribute keeps the payload symmetric with bookings.
 */
export interface ProductiveEntitlementCreate {
  data: {
    type: 'entitlements';
    attributes: ProductiveEntitlementAttributes & {
      start_date: string;
      end_date: string;
      allocated: number;
      event_id: number;
    };
    relationships: { person: { data: { type: 'people'; id: string } } };
  };
}

export interface ProductiveEntitlementUpdate {
  data: { type: 'entitlements'; attributes: ProductiveEntitlementAttributes };
}

/**
 * Booking entity -- a *planned* assignment in the resource schedule.
 *
 * Two mutually exclusive flavours, distinguished by which relationship is set:
 *   - absence  -> `event` is set, `service` is null
 *   - capacity -> `service` is set, `event` is null
 *
 * A booking is planning, not logged time; see ProductiveTimeEntry for the latter.
 */
export interface ProductiveBooking {
  id: string;
  type: 'bookings';
  attributes: {
    started_on: string;
    ended_on: string;
    /** Hours per day (booking_method_id 1) */
    hours?: number | null;
    /** Minutes per day (booking_method_id 1) */
    time?: number | null;
    /** Allocation percentage (booking_method_id 2) */
    percentage?: number | null;
    /** Total minutes over the whole period (booking_method_id 3) */
    total_time?: number | null;
    /** 1 = Hours per day, 2 = Percentage, 3 = Total hours */
    booking_method_id?: number;
    total_working_days?: number;
    note?: string | null;
    approved?: boolean;
    approved_at?: string | null;
    rejected?: boolean;
    rejected_at?: string | null;
    rejected_reason?: string | null;
    canceled?: boolean;
    canceled_at?: string | null;
    draft?: boolean;
    /** 1 = Deal, 2 = Budget -- only meaningful on capacity bookings */
    stage_type?: number | null;
    created_at?: string;
    updated_at?: string;
    [key: string]: unknown;
  };
  relationships?: {
    person?: { data: { id: string; type: 'people' } | null };
    event?: { data: { id: string; type: 'events' } | null };
    service?: { data: { id: string; type: 'services' } | null };
    approver?: { data: { id: string; type: 'people' } | null };
    creator?: { data: { id: string; type: 'people' } | null };
    approval_statuses?: { data?: Array<{ id: string; type: 'approval_statuses' }> };
    [key: string]: unknown;
  };
}

/**
 * Create payload for POST /bookings.
 *
 * Note the deviation from JSON:API used elsewhere in this repo: person_id,
 * event_id and service_id go in `attributes` as flat values, NOT under
 * `relationships`. Sending them as relationships fails with 422.
 */
export interface ProductiveBookingCreate {
  data: {
    type: 'bookings';
    attributes: {
      person_id: number;
      event_id?: number;
      service_id?: number;
      started_on: string;
      ended_on: string;
      booking_method_id: number;
      hours?: number;
      time?: number;
      percentage?: number;
      total_time?: number;
      note?: string;
    };
  };
}

/** Update payload for PATCH /bookings/{id} -- every attribute optional. */
export interface ProductiveBookingUpdate {
  data: {
    type: 'bookings';
    id: string;
    attributes: Partial<ProductiveBookingCreate['data']['attributes']>;
  };
}
