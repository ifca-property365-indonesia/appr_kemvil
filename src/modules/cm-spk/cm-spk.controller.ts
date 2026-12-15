import { Body, Controller, Get, Header, Param, Post } from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiProduces, ApiTags } from '@nestjs/swagger';
import { CmSpkService } from './cm-spk.service';

/**
 * Link approval SPK. Email dari SP masuk lewat POST /api/maildata (module CmSpk /
 * CmSpkFeedback) yang diteruskan PoRequestController ke CmSpkService.
 */
@ApiTags('SPK')
@Controller('api/cmspk')
export class CmSpkController {
  constructor(private readonly service: CmSpkService) {}

  /** POST /api/cmspk/getaccess - eksekusi keputusan approval. Didaftarkan sebelum :status/:encrypt. */
  @Post('getaccess')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @ApiOperation({ summary: 'Eksekusi keputusan approval SPK (submit form konfirmasi)' })
  @ApiConsumes('application/x-www-form-urlencoded')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['status', 'encrypt'],
      properties: {
        status: { type: 'string', enum: ['A', 'M', 'C'] },
        encrypt: { type: 'string', description: 'Token dari link email' },
        reason: { type: 'string', description: "Kosong / 0 -> 'no note'" },
      },
    },
  })
  @ApiProduces('text/html')
  execute(@Body() body: Record<string, any>) {
    return this.service.execute(body);
  }

  /** GET /api/cmspk/{A|M|C}/{token} - halaman konfirmasi dari link email. */
  @Get(':status/:encrypt')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @ApiOperation({ summary: 'Halaman konfirmasi SPK dari link email' })
  @ApiParam({ name: 'status', enum: ['A', 'M', 'C'], description: 'A = Approve, M = Revise, C = Reject' })
  @ApiParam({ name: 'encrypt', description: 'Token dari link email' })
  @ApiProduces('text/html')
  confirm(@Param('status') status: string, @Param('encrypt') encrypt: string) {
    return this.service.confirm(status, encrypt);
  }
}
