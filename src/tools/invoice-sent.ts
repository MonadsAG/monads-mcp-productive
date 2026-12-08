import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { ProductiveAPIClient } from '../api/client.js';
import { ProductiveInvoice } from '../api/types.js';
import { toMcpError } from '../utils/errors.js';

// ─── mark_invoice_sent ───────────────────────────────────────────────────────

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date in YYYY-MM-DD format')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Not a valid calendar date');

const markInvoiceSentSchema = z.object({
  invoice_id: z.string().min(1),
  sent_on: isoDate.optional(),
});

type ToolResult = { content: Array<{ type: string; text: string }> };

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function label(invoice: ProductiveInvoice): string {
  const number = invoice.attributes.number;
  return number ? `${number} (ID: ${invoice.id})` : `ID ${invoice.id}`;
}

/**
 * Record the date an invoice was sent to the client (`sent_on`).
 *
 * Only writes the attribute: nothing is mailed. Drafts are refused, because a
 * draft cannot have been sent. The date is read back from the PATCH response
 * and a mismatch fails loudly, so an attribute the API ignores never reports
 * success.
 */
export async function markInvoiceSentTool(
  client: ProductiveAPIClient,
  args: unknown,
): Promise<ToolResult> {
  try {
    const params = markInvoiceSentSchema.parse(args);
    const sentOn = params.sent_on ?? today();

    const current = (await client.getInvoice(params.invoice_id)).data;
    if (!current.attributes.finalized_at) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invoice ${label(current)} is still a draft. Finalize it (finalize_invoice) before recording a sent date.`,
      );
    }

    const previous = current.attributes.sent_on;
    if (previous === sentOn) {
      return text(`Invoice ${label(current)} already has sent date ${sentOn}. Nothing changed.`);
    }

    const updated = (
      await client.updateInvoice(params.invoice_id, {
        data: { type: 'invoices', id: params.invoice_id, attributes: { sent_on: sentOn } },
      })
    ).data;

    const stored = updated.attributes.sent_on;
    if (stored !== sentOn) {
      throw new McpError(
        ErrorCode.InternalError,
        `Productive accepted the update but reports sent date ${stored ?? 'none'} instead of ${sentOn} for invoice ${label(current)}.`,
      );
    }

    return text(
      [
        `Sent date recorded for invoice ${label(updated)}.`,
        `  Sent on: ${sentOn}`,
        previous ? `  Previously: ${previous}` : null,
        ``,
        `No email was sent; only the date was stored.`,
      ]
        .filter((line) => line !== null)
        .join('\n'),
    );
  } catch (error) {
    throw toMcpError(error);
  }
}

function text(body: string): ToolResult {
  return { content: [{ type: 'text', text: body }] };
}

export const markInvoiceSentDefinition = {
  name: 'mark_invoice_sent',
  description:
    'Record the date a finalized invoice was sent to the client (sets sent_on). Does NOT email anything -- use it after sending the invoice yourself. Defaults to today; overwrites an existing sent date. Refuses draft invoices.',
  inputSchema: {
    type: 'object',
    properties: {
      invoice_id: {
        type: 'string',
        description: 'Internal ID of the invoice (not the invoice number)',
      },
      sent_on: {
        type: 'string',
        description: 'Sent date in YYYY-MM-DD format (defaults to today)',
      },
    },
    required: ['invoice_id'],
  },
  annotations: {
    title: 'Mark invoice sent',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};
