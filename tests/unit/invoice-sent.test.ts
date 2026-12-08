import { describe, it, expect, vi } from 'vitest';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../../src/api/client.js';
import { markInvoiceSentTool } from '../../src/tools/invoice-sent.js';

function invoice(attrs: Record<string, unknown> = {}) {
  return {
    id: '830456',
    type: 'invoices',
    attributes: {
      number: '2026-0042',
      finalized_at: '2026-12-01T10:00:00Z',
      sent_on: null,
      created_at: '2026-12-01T09:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
      ...attrs,
    },
  };
}

function mockClient(current = invoice(), echoed?: Record<string, unknown>) {
  return {
    getInvoice: vi.fn().mockResolvedValue({ data: current }),
    updateInvoice: vi.fn().mockImplementation(async (_id: string, body: any) => ({
      data: invoice(echoed ?? body.data.attributes),
    })),
  } as unknown as ProductiveAPIClient;
}

async function caught(promise: Promise<unknown>): Promise<McpError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

describe('markInvoiceSentTool', () => {
  it('writes only sent_on as a JSON:API attribute', async () => {
    const client = mockClient();

    const result = await markInvoiceSentTool(client, {
      invoice_id: '830456',
      sent_on: '2026-12-05',
    });

    expect(client.updateInvoice).toHaveBeenCalledWith('830456', {
      data: { type: 'invoices', id: '830456', attributes: { sent_on: '2026-12-05' } },
    });
    expect(result.content[0].text).toContain('2026-12-05');
    expect(result.content[0].text).toContain('2026-0042');
    expect(result.content[0].text).toMatch(/no email/i);
  });

  it('defaults to today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    try {
      const client = mockClient();
      await markInvoiceSentTool(client, { invoice_id: '830456' });
      expect(client.updateInvoice).toHaveBeenCalledWith(
        '830456',
        expect.objectContaining({
          data: expect.objectContaining({ attributes: { sent_on: '2026-12-08' } }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a draft without writing', async () => {
    const client = mockClient(invoice({ finalized_at: null }));

    const error = await caught(markInvoiceSentTool(client, { invoice_id: '830456' }));

    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(error.message).toMatch(/draft/i);
    expect(client.updateInvoice).not.toHaveBeenCalled();
  });

  it('does not write when the date is already set', async () => {
    const client = mockClient(invoice({ sent_on: '2026-12-05' }));

    const result = await markInvoiceSentTool(client, {
      invoice_id: '830456',
      sent_on: '2026-12-05',
    });

    expect(client.updateInvoice).not.toHaveBeenCalled();
    expect(result.content[0].text).toMatch(/nothing changed/i);
  });

  it('reports the previous date when overwriting', async () => {
    const client = mockClient(invoice({ sent_on: '2026-12-01' }));

    const result = await markInvoiceSentTool(client, {
      invoice_id: '830456',
      sent_on: '2026-12-05',
    });

    expect(result.content[0].text).toContain('Previously: 2026-12-01');
  });

  it('fails loudly when Productive does not store the date', async () => {
    const client = mockClient(invoice(), { sent_on: null });

    const error = await caught(
      markInvoiceSentTool(client, { invoice_id: '830456', sent_on: '2026-12-05' }),
    );

    expect(error.code).toBe(ErrorCode.InternalError);
    expect(error.message).toContain('2026-12-05');
  });

  it.each(['05.12.2026', '2026-13-45', 'today'])('rejects the date %s', async (sent_on) => {
    const client = mockClient();

    const error = await caught(markInvoiceSentTool(client, { invoice_id: '830456', sent_on }));

    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(client.getInvoice).not.toHaveBeenCalled();
  });
});
