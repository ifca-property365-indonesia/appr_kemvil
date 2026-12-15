import { Module } from '@nestjs/common';
import { PoOrderModule } from '../po-order/po-order.module';
import { PoRequestController } from './po-request.controller';
import { PoRequestService } from './po-request.service';

@Module({
  imports: [PoOrderModule],
  controllers: [PoRequestController],
  providers: [PoRequestService],
})
export class PoRequestModule {}
