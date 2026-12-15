import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AttachmentService } from '../../common/attachment/attachment.service';
import { MailCacheService } from '../../common/cache/mail-cache.service';
import { TokenService } from '../../common/crypto/token.service';
import { DatabaseService, ProcedureResult } from '../../common/database/database.service';
import { APPROVAL_STATUS, normalizeStatus, safeKey, text, tokenHint } from '../../common/helpers/approval.helper';
import { FormatHelper } from '../../common/helpers/format.helper';
import { maskEmail, redactPayload } from '../../common/helpers/redact.helper';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { ApprovalMailService } from '../../common/mail/approval-mail.service';
import { ViewService } from '../../common/view/view.service';

/** Stored procedure approval PO (lihat database/procedures/live/06. [mgr].[x_send_mail_approval_po_order].sql). */
const PROCEDURE = 'mgr.x_send_mail_approval_po_order';
/** Urutan approver PO: satu baris per level_no per authorised_id. */
const APPROVAL_TABLE = 'mgr.po_approver';
const HEADER_TABLE = 'mgr.po_orderhd';
/** Attachment PO memakai folder FTP yang sama dengan PR. */
const ATTACHMENT_DIR = 'po_pr_attach';
/** Folder penanda email approval: storage/app/mail_cache/send_poorder/{Ymd}/. */
const APPROVAL_CACHE_DIR = 'send_poorder';
const FEEDBACK_CACHE_DIR = 'feedback_poorder';
const LABEL = 'Purchase Order';
const AUDIT_CHANNEL = 'approval';
const DEFAULT_TRX_TYPE = 'PO';

/** Isi token pada link Approve/Revise/Reject. */
interface PoOrderToken {
  entity_cd: string;
  project_no: string;
  doc_no: string;
  trx_type: string;
  level_no: string;
  user_id: string;
  email_address: string;
  entity_name: string;
  /** Penanda token PO, supaya token PR tidak bisa dipakai di link PO dan sebaliknya. */
  doc_type: 'PO';
}

/**
 * Alur email approval Purchase Order (sama dengan PO Request, sumber approver mgr.po_approver):
 *
 *   SP x_send_mail_approval_po_order --POST /api/maildata (module PoOrder)--> send()
 *     -> email ke approver berisi link /api/poorder/{A|M|C}/{token}
 *   approver klik link -> confirm() -> form -> execute()
 *     -> EXEC SP (update po_approver, buka level berikutnya, SP memanggil /api/maildata lagi)
 *   selesai (final approve -> po_orderhd.status A / revise / reject)
 *     -> SP x_send_mail_feedback_po_order --POST /api/maildata (PoOrderFeedback)--> sendFeedback()
 *     -> email hanya ke pembuat PO
 */
@Injectable()
export class PoOrderService {
  constructor(
    private readonly config: ConfigService,
    private readonly db: DatabaseService,
    private readonly token: TokenService,
    private readonly approvalMail: ApprovalMailService,
    private readonly view: ViewService,
    private readonly logger: AppLoggerService,
    private readonly attachment: AttachmentService,
    private readonly mailCache: MailCacheService,
  ) {}

  /** Body JSON dari SP (module PoOrder / PoOrderFeedback), diteruskan dari POST /api/maildata. */
  async send(body: Record<string, any>): Promise<string> {
    this.logger.transaction('TERIMA_MAILDATA', 'MULAI', `${body.module} ${LABEL} No. ${text(body.doc_no)}`, {
      module: body.module,
      entity_cd: text(body.entity_cd),
      doc_no: text(body.doc_no),
      level_no: text(body.level_no),
      user_id: text(body.user_id),
      status: body.status,
      email_addr: maskEmail(body.email_addr),
    });

    if (body.module === 'PoOrderFeedback') {
      return this.sendFeedback(body);
    }

    const payload: PoOrderToken = {
      entity_cd: text(body.entity_cd),
      project_no: text(body.project_no),
      doc_no: text(body.doc_no),
      trx_type: text(body.trx_type) || DEFAULT_TRX_TYPE,
      level_no: text(body.level_no),
      user_id: text(body.user_id),
      email_address: text(body.email_addr),
      entity_name: text(body.entity_name),
      doc_type: 'PO',
    };

    const dataArray = {
      entity_name: payload.entity_name,
      user_name: text(body.user_name),
      doc_no: payload.doc_no,
      descs: text(body.descs),
      supplier_name: text(body.supplier_name),
      amount: formatAmount(body.currency_cd, body.amount),
      ...(await this.attachment.links(ATTACHMENT_DIR, payload.entity_cd, payload.doc_no)),
      approve_list: FormatHelper.explode('; ', body.approve_exist ?? 'EMPTY'),
      clarify_user: text(body.clarify_user),
      clarify_email: text(body.clarify_email),
      sender: text(body.sender),
      sender_addr: text(body.sender_addr),
      subject: `Need Approval for ${LABEL} No. ${payload.doc_no}`,
    };

    try {
      const encryptedData = await this.token.encrypt(payload);
      const appUrl = (this.config.get<string>('app.url') ?? '').replace(/\/+$/, '');
      const links = Object.fromEntries(
        Object.keys(APPROVAL_STATUS).map((status) => [status, `${appUrl}/api/poorder/${status}/${encryptedData}`]),
      );

      const result = await this.approvalMail.sendGuarded({
        emailAddr: body.email_addr,
        cacheDir: APPROVAL_CACHE_DIR,
        cacheKeyParts: [payload.entity_cd, payload.doc_no, payload.level_no, payload.user_id],
        view: 'email.poorder.send',
        subject: dataArray.subject,
        data: { dataArray, links },
        entityCd: payload.entity_cd,
        entityName: payload.entity_name,
        logLabel: `Email ${LABEL}`,
        docNo: payload.doc_no,
        trxAction: 'EMAIL_APPROVAL',
        logContext: { level_no: payload.level_no, user_id: payload.user_id, dokumen: 'PO' },
      });

      return result.message;
    } catch (err: any) {
      // Gagal sebelum email dikirim (mis. enkripsi token); kegagalan SMTP sudah dicatat sendGuarded().
      this.logger.channel('sendmail').error(`Gagal mengirim email ${LABEL}: ${err?.message ?? err}`);
      this.logger.transaction('EMAIL_APPROVAL', 'GAGAL', `${LABEL} No. ${payload.doc_no}: ${err?.message ?? err}`, {
        entity_cd: payload.entity_cd,
        doc_no: payload.doc_no,
        level_no: payload.level_no,
        user_id: payload.user_id,
      });
      return `Gagal mengirim email: ${err?.message ?? err}`;
    }
  }

  /** Feedback ke pembuat PO saja: A = approved semua level, M = diminta revisi, C = ditolak. */
  private async sendFeedback(body: Record<string, any>): Promise<string> {
    const status = normalizeStatus(body.status);
    const option = APPROVAL_STATUS[status];
    const docNo = text(body.doc_no);
    const trxContext = {
      entity_cd: text(body.entity_cd),
      doc_no: docNo,
      status,
      level_no: text(body.level_no),
      dokumen: 'PO',
    };
    if (!option) {
      this.logger.channel('sendmail').error(`Feedback ${LABEL} ${docNo}: status "${body.status}" tidak dikenal`);
      this.logger.transaction('EMAIL_FEEDBACK', 'GAGAL', `${LABEL} No. ${docNo}: status "${body.status}" tidak dikenal`, trxContext);
      return `Status feedback tidak dikenal: ${body.status}`;
    }

    // SP juga bisa memproses M/C di luar link email, jadi penanda ikut dihapus di sini.
    if (status === 'M' || status === 'C') {
      this.resetApprovalMarkers(trxContext.entity_cd, docNo, status);
    }

    const dataArray = {
      status,
      status_text: option.done,
      status_color: option.color,
      entity_name: text(body.entity_name),
      user_name: text(body.user_name),
      doc_no: docNo,
      descs: text(body.descs),
      supplier_name: text(body.supplier_name),
      amount: formatAmount(body.currency_cd, body.amount),
      reason: text(body.reason),
      sender: text(body.sender),
      sender_addr: text(body.sender_addr),
      ...(await this.attachment.links(ATTACHMENT_DIR, trxContext.entity_cd, docNo)),
      approve_list: FormatHelper.explode('; ', body.approve_exist ?? 'EMPTY'),
      subject: `(${option.done}) ${LABEL} No. ${docNo}`,
    };

    try {
      const result = await this.approvalMail.sendGuarded({
        emailAddr: body.email_addr,
        cacheDir: FEEDBACK_CACHE_DIR,
        cachePrefix: 'email_feedback_sent_',
        cacheKeyParts: [body.entity_cd, docNo, status, body.level_no, body.feedback_key].map(safeKey),
        view: 'email.poorder.feedback',
        subject: dataArray.subject,
        data: { dataArray },
        entityCd: text(body.entity_cd),
        entityName: dataArray.entity_name,
        logLabel: `Email Feedback ${LABEL}`,
        docNo,
        trxAction: 'EMAIL_FEEDBACK',
        logContext: { status, level_no: trxContext.level_no, dokumen: 'PO' },
      });
      return result.message;
    } catch (err: any) {
      this.logger.channel('sendmail').error(`Gagal mengirim feedback ${LABEL}: ${err?.message ?? err}`);
      this.logger.transaction('EMAIL_FEEDBACK', 'GAGAL', `${LABEL} No. ${docNo}: ${err?.message ?? err}`, trxContext);
      return `Gagal mengirim email: ${err?.message ?? err}`;
    }
  }

  /** GET /api/poorder/{status}/{token} - halaman konfirmasi + kolom alasan. */
  async confirm(status: string, encrypt: string): Promise<string> {
    status = normalizeStatus(status);
    const option = APPROVAL_STATUS[status];
    if (!option) {
      this.logger.transaction('KONFIRMASI', 'DITOLAK', `action "${status}" tidak dikenal`, { status, dokumen: 'PO' });
      return this.message(`Unknown action "${status}"`);
    }

    let data: PoOrderToken | undefined;
    try {
      data = await this.readToken(encrypt);
      this.logger.channel('daily').info(`Decrypted data (PO): ${JSON.stringify(redactPayload(data))}`);

      const blocked = await this.checkPending(data, status, 'KONFIRMASI');
      if (blocked) return blocked;

      this.logger
        .channel(AUDIT_CHANNEL)
        .info(`AKSES halaman konfirmasi ${option.button} ${LABEL} No. ${data.doc_no}`, auditContext(data, status));
      this.logger.transaction(
        'KONFIRMASI',
        'SUKSES',
        `halaman ${option.button} ${LABEL} No. ${data.doc_no}`,
        auditContext(data, status),
      );

      return this.view.render('email.poorder.confirm', {
        status,
        encrypt,
        doc_no: data.doc_no,
        name: option.name,
        bgcolor: option.color,
        valuebt: option.button,
        entity_name: data.entity_name,
      });
    } catch (err: any) {
      this.logger
        .channel('daily')
        .error(`confirm poorder gagal (status ${status}, token ${tokenHint(encrypt)}): ${err?.message ?? err}`);
      this.logger.transaction(
        'KONFIRMASI',
        'GAGAL',
        `${data ? `${LABEL} No. ${data.doc_no}` : 'token tidak valid'}: ${err?.message ?? err}`,
        data ? auditContext(data, status) : { status, token: tokenHint(encrypt), dokumen: 'PO' },
      );
      return this.message(err?.message ?? String(err));
    }
  }

  /** POST /api/poorder/getaccess - jalankan SP sesuai keputusan approver. */
  async execute(body: Record<string, any>): Promise<string> {
    const status = normalizeStatus(body.status);
    const option = APPROVAL_STATUS[status];
    if (!option) {
      this.logger.transaction('APPROVAL', 'DITOLAK', `action "${body.status}" tidak dikenal`, { status: body.status, dokumen: 'PO' });
      return this.message(`Unknown action "${body.status}"`);
    }

    let data: PoOrderToken;
    try {
      data = await this.readToken(String(body.encrypt ?? ''));
    } catch (err: any) {
      const token = tokenHint(body.encrypt);
      this.logger.channel('daily').error(`execute poorder gagal (status ${status}, token ${token}): ${err?.message ?? err}`);
      this.logger.transaction('APPROVAL', 'GAGAL', `token tidak valid: ${err?.message ?? err}`, { status, token, dokumen: 'PO' });
      return this.message(err?.message ?? String(err));
    }

    let blocked: string | null;
    try {
      blocked = await this.checkPending(data, status, 'APPROVAL');
    } catch (err: any) {
      this.logger.transaction('APPROVAL', 'GAGAL', `cek status ${LABEL} No. ${data.doc_no}: ${err?.message ?? err}`, auditContext(data, status));
      throw err;
    }
    if (blocked) return blocked;

    const audit = this.logger.channel(AUDIT_CHANNEL);
    const context = auditContext(data, status);
    const rawReason = String(body.reason ?? '').trim();
    const reason = rawReason === '' || rawReason === '0' ? 'no note' : rawReason;
    const started = Date.now();

    audit.info(`MULAI ${option.done} ${LABEL} No. ${data.doc_no}`, context);
    this.logger.transaction('APPROVAL', 'MULAI', `${option.done} ${LABEL} No. ${data.doc_no}`, { ...context, reason });

    let result: ProcedureResult;
    try {
      result = await this.db.execProcedureDetailed(PROCEDURE, [
        data.entity_cd,
        data.project_no,
        data.doc_no,
        data.trx_type,
        status,
        data.level_no,
        reason,
        data.user_id,
      ]);
    } catch (err: any) {
      const message = err?.message ?? String(err);
      audit.error(`GAGAL ${option.done} ${LABEL} No. ${data.doc_no}: ${message}`, { ...context, durationMs: Date.now() - started });
      this.logger.transaction('APPROVAL', 'GAGAL', `${option.done} ${LABEL} No. ${data.doc_no}: ${message}`, {
        ...context,
        reason,
        durationMs: Date.now() - started,
      });
      return this.message(`You Failed to ${option.button} the ${LABEL} No. ${data.doc_no}`, {
        notif: `Fail to ${option.button} !`,
        entity_name: data.entity_name,
      });
    }

    audit.info(`SUKSES ${option.done} ${LABEL} No. ${data.doc_no}`, { ...context, durationMs: Date.now() - started });
    this.logger.transaction('APPROVAL', 'SUKSES', `${option.done} ${LABEL} No. ${data.doc_no}`, {
      ...context,
      reason,
      returnCode: result.returnCode,
      rowsAffected: result.rowsAffected,
      durationMs: Date.now() - started,
    });

    if (status === 'M' || status === 'C') {
      this.resetApprovalMarkers(data.entity_cd, data.doc_no, status);
    }

    return this.message(`You Have Successfully ${option.done} the ${LABEL} No. ${data.doc_no}`, {
      notif: `${option.done} !`,
      image: option.image,
      entity_name: data.entity_name,
    });
  }

  /** Token dari link PO; token PR (tanpa doc_type PO) ditolak supaya tidak menjalankan SP PO. */
  private async readToken(encrypt: string): Promise<PoOrderToken> {
    const data = await this.token.decrypt<PoOrderToken>(encrypt);
    if (data?.doc_type !== 'PO') throw new Error('The payload is invalid.');
    return data;
  }

  /**
   * Revise / Reject: PO akan diajukan ulang dari level pertama, jadi hapus penanda email approval
   * semua level & user PO ini (semua tanggal) supaya email yang sama bisa terkirim lagi.
   */
  private resetApprovalMarkers(entityCd: string, docNo: string, status: string): void {
    const context = { entity_cd: entityCd, doc_no: docNo, status, dokumen: 'PO' };
    if (!entityCd || !docNo) {
      this.logger.transaction('RESET_PENANDA', 'LEWAT', `${LABEL} No. ${docNo}: entity_cd / doc_no kosong`, context);
      return;
    }

    try {
      // `_` setelah doc_no supaya PO26100033 tidak ikut menghapus penanda PO261000330.
      const removed = this.mailCache.forgetByPrefix(APPROVAL_CACHE_DIR, `email_sent_${entityCd}_${docNo}_`);
      this.logger.transaction('RESET_PENANDA', 'SUKSES', `${removed.length} penanda ${LABEL} No. ${docNo}`, { ...context, removed });
    } catch (err: any) {
      this.logger.transaction('RESET_PENANDA', 'GAGAL', `${LABEL} No. ${docNo}: ${err?.message ?? err}`, context);
    }
  }

  /**
   * Link hanya berlaku selama baris po_approver masih 'O' (giliran approver ini), atau 'M' untuk
   * level terkecil yang di-reset SP setelah Modify dan diajukan ulang dari awal.
   * Selama po_orderhd.status masih 'M' (sedang direvisi, belum diajukan ulang) link ditolak.
   */
  private async checkPending(data: PoOrderToken, status: string, action: 'KONFIRMASI' | 'APPROVAL'): Promise<string | null> {
    const row = await this.db.first<{ status: string; header_status: string | null }>(
      `SELECT TOP 1 a.status, h.status AS header_status FROM ${APPROVAL_TABLE} a
       LEFT JOIN ${HEADER_TABLE} h
              ON h.entity_cd = a.entity_cd AND h.order_no = a.order_no AND h.order_trx_type = ?
       WHERE a.entity_cd = ? AND a.order_no = ? AND a.level_no = ? AND a.authorised_id = ?`,
      [data.trx_type, data.entity_cd, data.doc_no, data.level_no, data.user_id],
    );

    const inRevision = text(row?.header_status).toUpperCase() === 'M';
    if ((row?.status === 'O' || row?.status === 'M') && !inRevision) return null;

    const reason = !row
      ? `There is no ${LABEL} with No. ${data.doc_no}`
      : inRevision
        ? `${LABEL} No. ${data.doc_no} is being revised. Please wait until it is submitted again`
        : APPROVAL_STATUS[normalizeStatus(row.status)]
          ? `You Have Already Made a Request to ${LABEL} No. ${data.doc_no}`
          : `${LABEL} No. ${data.doc_no} is not waiting for your approval`;

    this.logger
      .channel(AUDIT_CHANNEL)
      .warn(
        `DITOLAK (${row ? `status ${row.status}${inRevision ? ', header M' : ''}` : 'tidak ada'}) ${LABEL} No. ${data.doc_no}`,
        auditContext(data, status),
      );
    this.logger.transaction(action, 'DITOLAK', `${LABEL} No. ${data.doc_no}: ${reason}`, {
      ...auditContext(data, status),
      status_saat_ini: row?.status ?? null,
      status_header: row?.header_status ?? null,
    });

    return this.message(reason, { image: 'double_approve.png', entity_name: data.entity_name });
  }

  private message(pesan: string, extra: { notif?: string; image?: string; entity_name?: string } = {}): string {
    return this.view.render('email.after', {
      Pesan: pesan,
      St: 'OK',
      notif: extra.notif ?? 'Restricted !',
      image: extra.image ?? 'reject.png',
      entity_name: extra.entity_name || null,
    });
  }
}

/** "IDR" + "3,545,000.00" -> "IDR 3,545,000.00"; kosong bila SP tidak mengirim nilai. */
function formatAmount(currency: any, amount: any): string {
  const value = text(amount);
  if (!value) return '';
  return [text(currency), value].filter(Boolean).join(' ');
}

function auditContext(data: PoOrderToken, status: string): Record<string, any> {
  return {
    dokumen: 'PO',
    entity_cd: data.entity_cd,
    doc_no: data.doc_no,
    level_no: data.level_no,
    user_id: data.user_id,
    status_diminta: status,
    entity_name: data.entity_name,
  };
}
