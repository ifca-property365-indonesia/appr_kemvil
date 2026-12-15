import { Module } from '@nestjs/common';
import { CmSpkModule } from '../cm-spk/cm-spk.module';
import { PoOrderModule } from '../po-order/po-order.module';
import { PoRequestController } from './po-request.controller';
import { PoRequestService } from './po-request.service';

@Module({
  imports: [PoOrderModule, CmSpkModule],
  controllers: [PoRequestController],
  providers: [PoRequestService],
})
export class PoRequestModule {}
