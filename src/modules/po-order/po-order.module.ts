import { Module } from '@nestjs/common';
import { PoOrderController } from './po-order.controller';
import { PoOrderService } from './po-order.service';

@Module({
  controllers: [PoOrderController],
  providers: [PoOrderService],
  // Dipakai PoRequestController untuk meneruskan POST /api/maildata module PoOrder / PoOrderFeedback.
  exports: [PoOrderService],
})
export class PoOrderModule {}
