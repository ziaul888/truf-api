import { Injectable } from '@nestjs/common';
import { PlatformCommands } from './platform-command.js';
import type { PlatformActor } from './platform-session.js';
import type { RecordReceipt } from './platform-billing.schemas.js';
import { payableInvoice, storeReceipt } from './platform-receipt-writes.js';
import { PlatformBillingReadService } from './platform-billing-read.service.js';
import { AppError } from '../common/app-error.js';
@Injectable()
export class PlatformReceiptsService {
  constructor(
    private readonly commands: PlatformCommands,
    private readonly read: PlatformBillingReadService,
  ) {}
  async record(actor: PlatformActor, invoiceId: string, input: RecordReceipt) {
    const id = await this.commands.run(
      actor,
      {
        requestId: input.requestId,
        action: 'invoice_paid',
        payload: { invoiceId, ...input },
      },
      async (tx) => {
        const invoice = await payableInvoice(tx, invoiceId, input);
        const receipt = await storeReceipt(tx, actor.userId, invoice, input);
        return {
          targetId: invoice.id,
          tenantId: invoice.tenantId,
          details: {
            receiptId: receipt.id,
            amount: receipt.amount,
            currency: receipt.currency,
            method: receipt.method,
          },
        };
      },
    );
    return this.read.invoice(id);
  }
  async voidPlanChange(
    actor: PlatformActor,
    invoiceId: string,
    requestId: string,
  ) {
    const id = await this.commands.run(
      actor,
      {
        requestId,
        action: 'invoice_voided',
        payload: { invoiceId },
      },
      async (tx) => {
        const invoice = await tx.platformInvoice.findUnique({
          where: { id: invoiceId },
        });
        if (!invoice || invoice.status !== 'issued' || !invoice.changeVersionId)
          throw new AppError(
            'Only an unpaid plan change invoice can be voided',
            409,
            'INVOICE_NOT_VOIDABLE',
          );
        await tx.platformInvoice.update({
          where: { id: invoiceId },
          data: { status: 'void' },
        });
        return { targetId: invoice.id, tenantId: invoice.tenantId };
      },
    );
    return this.read.invoice(id);
  }
}
