import { Body, Controller, Get, Header, Param, Post } from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiProduces, ApiTags } from '@nestjs/swagger';
import { PoOrderService } from './po-order.service';

/**
 * Link approval Purchase Order. Email dari SP masuk lewat POST /api/maildata (module PoOrder /
 * PoOrderFeedback) yang diteruskan PoRequestController ke PoOrderService.
 */
@ApiTags('Purchase Order')
@Controller('api/poorder')
export class PoOrderController {
  constructor(private readonly service: PoOrderService) {}

  /** POST /api/poorder/getaccess - eksekusi keputusan approval. Didaftarkan sebelum :status/:encrypt. */
  @Post('getaccess')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @ApiOperation({ summary: 'Eksekusi keputusan approval PO (submit form konfirmasi)' })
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

  /** GET /api/poorder/{A|M|C}/{token} - halaman konfirmasi dari link email. */
  @Get(':status/:encrypt')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @ApiOperation({ summary: 'Halaman konfirmasi PO dari link email' })
  @ApiParam({ name: 'status', enum: ['A', 'M', 'C'], description: 'A = Approve, M = Revise, C = Reject' })
  @ApiParam({ name: 'encrypt', description: 'Token dari link email' })
  @ApiProduces('text/html')
  confirm(@Param('status') status: string, @Param('encrypt') encrypt: string) {
    return this.service.confirm(status, encrypt);
  }
}
