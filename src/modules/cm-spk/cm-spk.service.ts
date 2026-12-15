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

/** Stored procedure approval SPK (lihat database/procedures/live/09. [mgr].[x_send_mail_approval_cm_spk].sql). */
const PROCEDURE = 'mgr.x_send_mail_approval_cm_spk';
/** Urutan approver SPK: satu baris per level_no per user_id, type 'S' (P = progress, C = klaim). */
const APPROVAL_TABLE = 'mgr.cm_authorized_person';
const APPR_TYPE = 'S';
/** Attachment SPK memakai folder FTP yang sama dengan PR dan PO. */
const ATTACHMENT_DIR = 'po_pr_attach';
/** Folder penanda email approval: storage/app/mail_cache/send_cmspk/{Ymd}/. */
const APPROVAL_CACHE_DIR = 'send_cmspk';
const FEEDBACK_CACHE_DIR = 'feedback_cmspk';
const LABEL = 'SPK';
const AUDIT_CHANNEL = 'approval';
/** trx_type SPK di cm_authorized_person kosong; SP mengirim 'SPK'. */
const DEFAULT_TRX_TYPE = 'SPK';

/** Isi token pada link Approve/Revise/Reject. */
interface CmSpkToken {
  entity_cd: string;
  project_no: string;
  doc_no: string;
  trx_type: string;
  level_no: string;
  user_id: string;
  email_address: string;
  entity_name: string;
  /** Penanda token SPK, supaya token PR / PO tidak bisa dipakai di link SPK dan sebaliknya. */
  doc_type: 'SPK';
}

/**
 * Alur email approval SPK (sama dengan Purchase Order, sumber approver mgr.cm_authorized_person type S):
 *
 *   SP x_send_mail_approval_cm_spk --POST /api/maildata (module CmSpk)--> send()
 *     -> email ke approver berisi link /api/cmspk/{A|M|C}/{token}
 *   approver klik link -> confirm() -> form -> execute()
 *     -> EXEC SP (update cm_authorized_person, buka level berikutnya, SP memanggil /api/maildata lagi)
 *   selesai (final approve -> pl_contract.status_approval A / revise / reject)
 *     -> SP x_send_mail_feedback_cm_spk --POST /api/maildata (CmSpkFeedback)--> sendFeedback()
 *     -> email hanya ke pembuat SPK
 *
 * pl_contract boleh tidak ada: contractor, nilai dan no. kontrak di email kosong, approval tetap jalan.
 */
@Injectable()
export class CmSpkService {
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

  /** Body JSON dari SP (module CmSpk / CmSpkFeedback), diteruskan dari POST /api/maildata. */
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

    if (body.module === 'CmSpkFeedback') {
      return this.sendFeedback(body);
    }

    const payload: CmSpkToken = {
      entity_cd: text(body.entity_cd),
      project_no: text(body.project_no),
      doc_no: text(body.doc_no),
      trx_type: text(body.trx_type) || DEFAULT_TRX_TYPE,
      level_no: text(body.level_no),
      user_id: text(body.user_id),
      email_address: text(body.email_addr),
      entity_name: text(body.entity_name),
      doc_type: 'SPK',
    };

    const dataArray = {
      entity_name: payload.entity_name,
      user_name: text(body.user_name),
      doc_no: payload.doc_no,
      descs: text(body.descs),
      contractor_name: text(body.contractor_name),
      contract_ref: text(body.contract_ref),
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
        Object.keys(APPROVAL_STATUS).map((status) => [status, `${appUrl}/api/cmspk/${status}/${encryptedData}`]),
      );

      const result = await this.approvalMail.sendGuarded({
        emailAddr: body.email_addr,
        cacheDir: APPROVAL_CACHE_DIR,
        cacheKeyParts: [payload.entity_cd, payload.doc_no, payload.level_no, payload.user_id],
        view: 'email.cmspk.send',
        subject: dataArray.subject,
        data: { dataArray, links },
        entityCd: payload.entity_cd,
        entityName: payload.entity_name,
        logLabel: `Email ${LABEL}`,
        docNo: payload.doc_no,
        trxAction: 'EMAIL_APPROVAL',
        logContext: { level_no: payload.level_no, user_id: payload.user_id, dokumen: 'SPK' },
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

  /** Feedback ke pembuat SPK saja: A = approved semua level, M = diminta revisi, C = ditolak. */
  private async sendFeedback(body: Record<string, any>): Promise<string> {
    const status = normalizeStatus(body.status);
    const option = APPROVAL_STATUS[status];
    const docNo = text(body.doc_no);
    const trxContext = {
      entity_cd: text(body.entity_cd),
      doc_no: docNo,
      status,
      level_no: text(body.level_no),
      dokumen: 'SPK',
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
      contractor_name: text(body.contractor_name),
      contract_ref: text(body.contract_ref),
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
        view: 'email.cmspk.feedback',
        subject: dataArray.subject,
        data: { dataArray },
        entityCd: text(body.entity_cd),
        entityName: dataArray.entity_name,
        logLabel: `Email Feedback ${LABEL}`,
        docNo,
        trxAction: 'EMAIL_FEEDBACK',
        logContext: { status, level_no: trxContext.level_no, dokumen: 'SPK' },
      });
      return result.message;
    } catch (err: any) {
      this.logger.channel('sendmail').error(`Gagal mengirim feedback ${LABEL}: ${err?.message ?? err}`);
      this.logger.transaction('EMAIL_FEEDBACK', 'GAGAL', `${LABEL} No. ${docNo}: ${err?.message ?? err}`, trxContext);
      return `Gagal mengirim email: ${err?.message ?? err}`;
    }
  }

  /** GET /api/cmspk/{status}/{token} - halaman konfirmasi + kolom alasan. */
  async confirm(status: string, encrypt: string): Promise<string> {
    status = normalizeStatus(status);
    const option = APPROVAL_STATUS[status];
    if (!option) {
      this.logger.transaction('KONFIRMASI', 'DITOLAK', `action "${status}" tidak dikenal`, { status, dokumen: 'SPK' });
      return this.message(`Unknown action "${status}"`);
    }

    let data: CmSpkToken | undefined;
    try {
      data = await this.readToken(encrypt);
      this.logger.channel('daily').info(`Decrypted data (SPK): ${JSON.stringify(redactPayload(data))}`);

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

      return this.view.render('email.cmspk.confirm', {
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
        .error(`confirm cmspk gagal (status ${status}, token ${tokenHint(encrypt)}): ${err?.message ?? err}`);
      this.logger.transaction(
        'KONFIRMASI',
        'GAGAL',
        `${data ? `${LABEL} No. ${data.doc_no}` : 'token tidak valid'}: ${err?.message ?? err}`,
        data ? auditContext(data, status) : { status, token: tokenHint(encrypt), dokumen: 'SPK' },
      );
      return this.message(err?.message ?? String(err));
    }
  }

  /** POST /api/cmspk/getaccess - jalankan SP sesuai keputusan approver. */
  async execute(body: Record<string, any>): Promise<string> {
    const status = normalizeStatus(body.status);
    const option = APPROVAL_STATUS[status];
    if (!option) {
      this.logger.transaction('APPROVAL', 'DITOLAK', `action "${body.status}" tidak dikenal`, { status: body.status, dokumen: 'SPK' });
      return this.message(`Unknown action "${body.status}"`);
    }

    let data: CmSpkToken;
    try {
      data = await this.readToken(String(body.encrypt ?? ''));
    } catch (err: any) {
      const token = tokenHint(body.encrypt);
      this.logger.channel('daily').error(`execute cmspk gagal (status ${status}, token ${token}): ${err?.message ?? err}`);
      this.logger.transaction('APPROVAL', 'GAGAL', `token tidak valid: ${err?.message ?? err}`, { status, token, dokumen: 'SPK' });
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

  /** Token dari link SPK; token PR / PO ditolak supaya tidak menjalankan SP SPK. */
  private async readToken(encrypt: string): Promise<CmSpkToken> {
    const data = await this.token.decrypt<CmSpkToken>(encrypt);
    if (data?.doc_type !== 'SPK') throw new Error('The payload is invalid.');
    return data;
  }

  /**
   * Revise / Reject: SPK akan diajukan ulang dari level pertama, jadi hapus penanda email approval
   * semua level & user SPK ini (semua tanggal) supaya email yang sama bisa terkirim lagi.
   */
  private resetApprovalMarkers(entityCd: string, docNo: string, status: string): void {
    const context = { entity_cd: entityCd, doc_no: docNo, status, dokumen: 'SPK' };
    if (!entityCd || !docNo) {
      this.logger.transaction('RESET_PENANDA', 'LEWAT', `${LABEL} No. ${docNo}: entity_cd / doc_no kosong`, context);
      return;
    }

    try {
      // `_` setelah doc_no supaya C2612008 tidak ikut menghapus penanda C26120081.
      const removed = this.mailCache.forgetByPrefix(APPROVAL_CACHE_DIR, `email_sent_${entityCd}_${docNo}_`);
      this.logger.transaction('RESET_PENANDA', 'SUKSES', `${removed.length} penanda ${LABEL} No. ${docNo}`, { ...context, removed });
    } catch (err: any) {
      this.logger.transaction('RESET_PENANDA', 'GAGAL', `${LABEL} No. ${docNo}: ${err?.message ?? err}`, context);
    }
  }

  /**
   * Link hanya berlaku selama baris cm_authorized_person 'O' (giliran approver ini). Setelah Revise, SP menjadikan
   * level terkecil 'M' dan baru membukanya lagi ('O') saat diajukan ulang. pl_contract sengaja tidak dibaca
   * karena barisnya bisa tidak ada.
   */
  private async checkPending(data: CmSpkToken, status: string, action: 'KONFIRMASI' | 'APPROVAL'): Promise<string | null> {
    const row = await this.db.first<{ status: string }>(
      `SELECT TOP 1 status FROM ${APPROVAL_TABLE}
       WHERE entity_cd = ? AND project_no = ? AND doc_no = ? AND type = ? AND level_no = ? AND user_id = ?`,
      [data.entity_cd, data.project_no, data.doc_no, APPR_TYPE, data.level_no, data.user_id],
    );
    const current = text(row?.status).toUpperCase();
    if (current === 'O') return null;

    const reason = !row
      ? `There is no ${LABEL} with No. ${data.doc_no}`
      : current === 'M'
        ? `${LABEL} No. ${data.doc_no} is being revised. Please wait until it is submitted again`
        : APPROVAL_STATUS[normalizeStatus(current)]
          ? `You Have Already Made a Request to ${LABEL} No. ${data.doc_no}`
          : `${LABEL} No. ${data.doc_no} is not waiting for your approval`;

    this.logger
      .channel(AUDIT_CHANNEL)
      .warn(`DITOLAK (${row ? `status ${current}` : 'tidak ada'}) ${LABEL} No. ${data.doc_no}`, auditContext(data, status));
    this.logger.transaction(action, 'DITOLAK', `${LABEL} No. ${data.doc_no}: ${reason}`, {
      ...auditContext(data, status),
      status_saat_ini: row?.status ?? null,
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

function auditContext(data: CmSpkToken, status: string): Record<string, any> {
  return {
    dokumen: 'SPK',
    entity_cd: data.entity_cd,
    doc_no: data.doc_no,
    level_no: data.level_no,
    user_id: data.user_id,
    status_diminta: status,
    entity_name: data.entity_name,
  };
}
