import { Module } from '@nestjs/common';
import { CmSpkController } from './cm-spk.controller';
import { CmSpkService } from './cm-spk.service';

@Module({
  controllers: [CmSpkController],
  providers: [CmSpkService],
  // Dipakai PoRequestController untuk meneruskan POST /api/maildata module CmSpk / CmSpkFeedback.
  exports: [CmSpkService],
})
export class CmSpkModule {}
