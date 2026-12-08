import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AttachmentService } from '../../common/attachment/attachment.service';
import { MailCacheService } from '../../common/cache/mail-cache.service';
import { TokenService } from '../../common/crypto/token.service';
import { DatabaseService, ProcedureResult } from '../../common/database/database.service';
import { FormatHelper } from '../../common/helpers/format.helper';
import { maskEmail, redactPayload } from '../../common/helpers/redact.helper';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { ApprovalMailService } from '../../common/mail/approval-mail.service';
import { ViewService } from '../../common/view/view.service';

/** Stored procedure approval PR (lihat mgr.x_send_mail_approval_po_request). */
const PROCEDURE = 'mgr.x_send_mail_approval_po_request';
const APPROVAL_TABLE = 'mgr.po_authorized_person';
const HEADER_TABLE = 'mgr.po_request_hd';
/** Folder attachment PR di FTP; link: URL_PDF/{LIVE|TRAIN}/po_pr_attach/{file}. */
const ATTACHMENT_DIR = 'po_pr_attach';
/** Folder penanda email approval: storage/app/mail_cache/send_porequest/{Ymd}/. */
const APPROVAL_CACHE_DIR = 'send_porequest';
const LABEL = 'Purchase Requisition';
/** Sapaan "Dear ..." pada salinan feedback ke mgr.pl_project.email_purchasing. */
const PURCHASING_GREETING = 'Team Purchasing';
const AUDIT_CHANNEL = 'approval';

/** Nilai default bila body dari SP tidak membawa module/type approval. */
const DEFAULT_APPR_MODULE = 'PR';
const DEFAULT_APPR_TYPE = 'C';

/** Status yang dikirim ke SP: A = Approve, M = Revise (modify), C = Reject. */
const STATUS: Record<string, { name: string; color: string; button: string; done: string; image: string }> = {
  A: { name: 'Approval', color: '#1ee0ac', button: 'Approve', done: 'Approved', image: 'approved.png' },
  M: { name: 'Revision', color: '#f4bd0e', button: 'Revise', done: 'Revised', image: 'revise.png' },
  C: { name: 'Rejection', color: '#e85347', button: 'Reject', done: 'Rejected', image: 'reject.png' },
};

/** Isi token pada link Approve/Revise/Reject. */
interface ApprovalToken {
  entity_cd: string;
  project_no: string;
  doc_no: string;
  trx_type: string;
  level_no: string;
  user_id: string;
  email_address: string;
  entity_name: string;
  appr_module: string;
  appr_type: string;
}

/**
 * Satu-satunya alur email approval:
 *
 *   SP x_send_mail_approval_po_request --POST /api/maildata--> send()
 *     -> email ke approver berisi link /api/porequest/{A|M|R}/{token}
 *   approver klik link -> confirm() -> form -> execute()
 *     -> EXEC SP (update status, buka level berikutnya, SP memanggil /api/maildata lagi)
 *   selesai (final approve / revise / reject)
 *     -> SP x_send_mail_feedback_po_request --POST /api/maildata (PoRequestFeedback)--> sendFeedback()
 *     -> email ke pembuat PR, dan salinan ke mgr.pl_project.email_purchasing ("Dear Team Purchasing")
 */
@Injectable()
export class PoRequestService {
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

  /** POST /api/maildata - body JSON dari SP. Balasan teks dibaca SP sebagai penanda sukses. */
  async send(body: Record<string, any>): Promise<string> {
    this.logger.transaction('TERIMA_MAILDATA', 'MULAI', `${body.module ?? 'PoRequest'} ${LABEL} No. ${text(body.doc_no)}`, {
      module: body.module,
      entity_cd: text(body.entity_cd),
      doc_no: text(body.doc_no),
      level_no: text(body.level_no),
      user_id: text(body.user_id),
      status: body.status,
      email_addr: maskEmail(body.email_addr),
    });

    if (body.module === 'PoRequestFeedback') {
      return this.sendFeedback(body);
    }
    if (body.module && body.module !== 'PoRequest') {
      this.logger.channel('sendmail').warn(`module "${body.module}" diproses sebagai PoRequest`);
    }

    const payload: ApprovalToken = {
      entity_cd: text(body.entity_cd),
      project_no: text(body.project_no),
      doc_no: text(body.doc_no),
      trx_type: text(body.trx_type),
      level_no: text(body.level_no),
      user_id: text(body.user_id),
      email_address: text(body.email_addr),
      entity_name: text(body.entity_name),
      appr_module: text(body.appr_module) || DEFAULT_APPR_MODULE,
      appr_type: text(body.appr_type) || DEFAULT_APPR_TYPE,
    };

    const dataArray = {
      entity_name: payload.entity_name,
      user_name: text(body.user_name),
      doc_no: payload.doc_no,
      descs: text(body.descs),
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
        Object.keys(STATUS).map((status) => [status, `${appUrl}/api/porequest/${status}/${encryptedData}`]),
      );

      const result = await this.approvalMail.sendGuarded({
        emailAddr: body.email_addr,
        cacheDir: APPROVAL_CACHE_DIR,
        cacheKeyParts: [payload.entity_cd, payload.doc_no, payload.level_no, payload.user_id],
        view: 'email.porequest.send',
        subject: dataArray.subject,
        data: { dataArray, links },
        entityCd: payload.entity_cd,
        entityName: payload.entity_name,
        logLabel: `Email ${LABEL}`,
        docNo: payload.doc_no,
        trxAction: 'EMAIL_APPROVAL',
        logContext: { level_no: payload.level_no, user_id: payload.user_id },
      });

      return result.message;
    } catch (err: any) {
      // Gagal sebelum email dikirim (mis. enkripsi token); kegagalan SMTP sudah dicatat sendGuarded().
      this.logger.channel('sendmail').error(`Gagal mengirim email: ${err?.message ?? err}`);
      this.logger.transaction('EMAIL_APPROVAL', 'GAGAL', `${LABEL} No. ${payload.doc_no}: ${err?.message ?? err}`, {
        entity_cd: payload.entity_cd,
        doc_no: payload.doc_no,
        level_no: payload.level_no,
        user_id: payload.user_id,
      });
      return `Gagal mengirim email: ${err?.message ?? err}`;
    }
  }

  /**
   * Feedback ke pembuat PR saat proses selesai (dari SP x_send_mail_feedback_po_request):
   * A = sudah di-approve semua level, M = diminta revisi, R = ditolak.
   */
  private async sendFeedback(body: Record<string, any>): Promise<string> {
    const status = normalizeStatus(body.status);
    const option = STATUS[status];
    const docNo = text(body.doc_no);
    const trxContext = {
      entity_cd: text(body.entity_cd),
      doc_no: docNo,
      status,
      level_no: text(body.level_no),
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
      reason: text(body.reason),
      sender: text(body.sender),
      sender_addr: text(body.sender_addr),
      ...(await this.attachment.links(ATTACHMENT_DIR, trxContext.entity_cd, docNo)),
      approve_list: FormatHelper.explode('; ', body.approve_exist ?? 'EMPTY'),
      subject: `(${option.done}) ${LABEL} No. ${docNo}`,
    };

    const cacheKeyParts = [body.entity_cd, docNo, status, body.level_no, body.feedback_key].map(safeKey);
    let makerMessage: string;
    try {
      const result = await this.approvalMail.sendGuarded({
        emailAddr: body.email_addr,
        cacheDir: 'feedback_porequest',
        cachePrefix: 'email_feedback_sent_',
        cacheKeyParts,
        view: 'email.porequest.feedback',
        subject: dataArray.subject,
        data: { dataArray },
        entityCd: text(body.entity_cd),
        entityName: dataArray.entity_name,
        logLabel: `Email Feedback ${LABEL}`,
        docNo,
        trxAction: 'EMAIL_FEEDBACK',
        logContext: { status, level_no: trxContext.level_no },
      });
      makerMessage = result.message;
    } catch (err: any) {
      this.logger.channel('sendmail').error(`Gagal mengirim feedback: ${err?.message ?? err}`);
      this.logger.transaction('EMAIL_FEEDBACK', 'GAGAL', `${LABEL} No. ${docNo}: ${err?.message ?? err}`, trxContext);
      makerMessage = `Gagal mengirim email: ${err?.message ?? err}`;
    }

    // Salinan ke team purchasing proyek. Pesan maker tetap di depan karena SP membaca awalannya.
    const purchasing = await this.sendPurchasingFeedback(body, dataArray, cacheKeyParts, trxContext);
    return purchasing ? `${makerMessage} | Purchasing: ${purchasing}` : makerMessage;
  }

  /**
   * Feedback yang sama ke mgr.pl_project.email_purchasing (per entity_cd + project_no), dengan sapaan
   * "Team Purchasing". Dilewati bila kolom kosong / tidak berisi alamat email yang valid.
   * Mengembalikan null bila tidak ada yang dikirim.
   */
  private async sendPurchasingFeedback(
    body: Record<string, any>,
    dataArray: Record<string, any>,
    cacheKeyParts: string[],
    trxContext: Record<string, unknown>,
  ): Promise<string | null> {
    const entityCd = text(body.entity_cd);
    const projectNo = text(body.project_no);
    const docNo = text(body.doc_no);
    const context = { ...trxContext, project_no: projectNo, penerima: 'purchasing' };

    let raw: string | null;
    try {
      raw = await this.db.value<string>(
        `SELECT TOP 1 email_purchasing FROM mgr.pl_project WITH (NOLOCK) WHERE entity_cd = ? AND project_no = ?`,
        [entityCd, projectNo],
      );
    } catch (err: any) {
      this.logger.transaction(
        'EMAIL_FEEDBACK',
        'GAGAL',
        `${LABEL} No. ${docNo}: email_purchasing tidak dapat dibaca: ${err?.message ?? err}`,
        context,
      );
      return null;
    }

    const addresses = splitValidEmails(raw);
    if (addresses.length === 0) {
      this.logger.transaction(
        'EMAIL_FEEDBACK',
        'LEWAT',
        `${LABEL} No. ${docNo}: email_purchasing proyek ${projectNo} kosong / bukan email`,
        context,
      );
      return null;
    }

    try {
      const result = await this.approvalMail.sendGuarded({
        emailAddr: addresses.join(';'),
        cacheDir: 'feedback_porequest',
        cachePrefix: 'email_feedback_purchasing_sent_',
        cacheKeyParts,
        view: 'email.porequest.feedback',
        subject: dataArray.subject,
        data: { dataArray: { ...dataArray, user_name: PURCHASING_GREETING } },
        entityCd,
        entityName: dataArray.entity_name,
        logLabel: `Email Feedback Purchasing ${LABEL}`,
        docNo,
        trxAction: 'EMAIL_FEEDBACK',
        logContext: { status: trxContext.status, level_no: trxContext.level_no, penerima: 'purchasing' },
      });
      return result.message;
    } catch (err: any) {
      this.logger.transaction('EMAIL_FEEDBACK', 'GAGAL', `${LABEL} No. ${docNo} (purchasing): ${err?.message ?? err}`, context);
      return `Gagal mengirim email: ${err?.message ?? err}`;
    }
  }

  /** GET /api/porequest/{status}/{token} - halaman konfirmasi + kolom alasan. */
  async confirm(status: string, encrypt: string): Promise<string> {
    status = normalizeStatus(status);
    const option = STATUS[status];
    if (!option) {
      this.logger.transaction('KONFIRMASI', 'DITOLAK', `action "${status}" tidak dikenal`, { status });
      return this.message(`Unknown action "${status}"`);
    }

    let data: ApprovalToken | undefined;
    try {
      data = await this.token.decrypt<ApprovalToken>(encrypt);
      this.logger.channel('daily').info(`Decrypted data: ${JSON.stringify(redactPayload(data))}`);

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

      return this.view.render('email.porequest.confirm', {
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
        .error(`confirm porequest gagal (status ${status}, token ${tokenHint(encrypt)}): ${err?.message ?? err}`);
      // data kosong berarti token tidak dapat dibaca (rusak / kedaluwarsa).
      this.logger.transaction(
        'KONFIRMASI',
        'GAGAL',
        `${data ? `${LABEL} No. ${data.doc_no}` : 'token tidak valid'}: ${err?.message ?? err}`,
        data ? auditContext(data, status) : { status, token: tokenHint(encrypt) },
      );
      return this.message(err?.message ?? String(err));
    }
  }

  /** POST /api/porequest/getaccess - jalankan SP sesuai keputusan approver. */
  async execute(body: Record<string, any>): Promise<string> {
    const status = normalizeStatus(body.status);
    const option = STATUS[status];
    if (!option) {
      this.logger.transaction('APPROVAL', 'DITOLAK', `action "${body.status}" tidak dikenal`, { status: body.status });
      return this.message(`Unknown action "${body.status}"`);
    }

    let data: ApprovalToken;
    try {
      data = await this.token.decrypt<ApprovalToken>(String(body.encrypt ?? ''));
    } catch (err: any) {
      const token = tokenHint(body.encrypt);
      this.logger
        .channel('daily')
        .error(`execute porequest gagal (status ${status}, token ${token}): ${err?.message ?? err}`);
      this.logger.transaction('APPROVAL', 'GAGAL', `token tidak valid: ${err?.message ?? err}`, { status, token });
      return this.message(err?.message ?? String(err));
    }

    let blocked: string | null;
    try {
      blocked = await this.checkPending(data, status, 'APPROVAL');
    } catch (err: any) {
      this.logger.transaction(
        'APPROVAL',
        'GAGAL',
        `cek status ${LABEL} No. ${data.doc_no}: ${err?.message ?? err}`,
        auditContext(data, status),
      );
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
        data.appr_module,
        status,
        data.level_no,
        reason,
        data.user_id,
      ]);
    } catch (err: any) {
      const message = err?.message ?? String(err);
      audit.error(`GAGAL ${option.done} ${LABEL} No. ${data.doc_no}: ${message}`, {
        ...context,
        durationMs: Date.now() - started,
      });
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

    audit.info(`SUKSES ${option.done} ${LABEL} No. ${data.doc_no}`, {
      ...context,
      durationMs: Date.now() - started,
    });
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

  /**
   * Revise / Reject: dokumen akan diajukan ulang dari level 1, jadi hapus penanda email approval
   * semua level & user dokumen ini (semua tanggal) supaya email yang sama bisa terkirim lagi.
   * Gagal menghapus hanya dicatat; approval tetap dianggap berhasil.
   */
  private resetApprovalMarkers(entityCd: string, docNo: string, status: string): void {
    const context = { entity_cd: entityCd, doc_no: docNo, status };
    if (!entityCd || !docNo) {
      this.logger.transaction('RESET_PENANDA', 'LEWAT', `${LABEL} No. ${docNo}: entity_cd / doc_no kosong`, context);
      return;
    }

    try {
      // `_` setelah doc_no supaya PR26100033 tidak ikut menghapus penanda PR261000330.
      const removed = this.mailCache.forgetByPrefix(APPROVAL_CACHE_DIR, `email_sent_${entityCd}_${docNo}_`);
      this.logger.transaction('RESET_PENANDA', 'SUKSES', `${removed.length} penanda ${LABEL} No. ${docNo}`, {
        ...context,
        removed,
      });
    } catch (err: any) {
      this.logger.transaction('RESET_PENANDA', 'GAGAL', `${LABEL} No. ${docNo}: ${err?.message ?? err}`, context);
    }
  }

  /**
   * Link hanya berlaku selama baris approver masih 'O' (giliran approver ini), atau 'M' untuk
   * level terkecil yang di-reset SP setelah Modify dan diajukan ulang dari awal.
   * Selama header masih approved_status 'M' (sedang direvisi, belum diajukan ulang) link ditolak,
   * supaya link lama di email putaran sebelumnya tidak bisa dipakai.
   * Mengembalikan halaman penolakan, atau null bila boleh lanjut.
   */
  private async checkPending(
    data: ApprovalToken,
    status: string,
    action: 'KONFIRMASI' | 'APPROVAL',
  ): Promise<string | null> {
    const row = await this.db.first<{ status: string; approved_status: string | null }>(
      `SELECT TOP 1 a.status, h.approved_status FROM ${APPROVAL_TABLE} a
       LEFT JOIN ${HEADER_TABLE} h
              ON h.entity_cd = a.entity_cd AND h.request_no = a.doc_no AND h.request_trx_type = a.trx_type
       WHERE a.entity_cd = ? AND a.doc_no = ? AND a.level_no = ? AND a.user_id = ?
         AND a.trx_type = ? AND a.module = ? AND a.type = ?`,
      [data.entity_cd, data.doc_no, data.level_no, data.user_id, data.trx_type, data.appr_module, data.appr_type],
    );

    const inRevision = text(row?.approved_status).toUpperCase() === 'M';
    if ((row?.status === 'O' || row?.status === 'M') && !inRevision) return null;

    const reason = !row
      ? `There is no ${LABEL} with No. ${data.doc_no}`
      : inRevision
        ? `${LABEL} No. ${data.doc_no} is being revised. Please wait until it is submitted again`
        : STATUS[normalizeStatus(row.status)]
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
      approved_status_header: row?.approved_status ?? null,
    });

    return this.message(reason, { image: 'double_approve.png', entity_name: data.entity_name });
  }

  private message(
    pesan: string,
    extra: { notif?: string; image?: string; entity_name?: string } = {},
  ): string {
    return this.view.render('email.after', {
      Pesan: pesan,
      St: 'OK',
      notif: extra.notif ?? 'Restricted !',
      image: extra.image ?? 'reject.png',
      entity_name: extra.entity_name || null,
    });
  }
}

/**
 * Kode status dalam huruf besar. `R` adalah kode Reject lama: link di email yang sudah
 * terkirim sebelum perubahan ke `C` tetap berlaku.
 */
function normalizeStatus(value: any): string {
  const status = text(value).toUpperCase();
  return status === 'R' ? 'C' : status;
}

/**
 * Token dari URL untuk log saat gagal dibaca: id pendek ditulis utuh (bisa dicari di
 * mgr.approval_url_token), token inline panjang dipotong. Selalu disertai panjangnya
 * supaya token yang terpotong / bertambah karakter terlihat.
 */
function tokenHint(value: any): string {
  const raw = value === null || value === undefined ? '' : String(value);
  if (raw === '') return '"" (kosong)';
  const shown = raw.length > 40 ? `${raw.slice(0, 20)}...${raw.slice(-8)}` : raw;
  return `"${shown}" (${raw.length} karakter)`;
}

/** Pecah daftar email (dipisah ; atau ,) dan buang yang bukan alamat email. */
function splitValidEmails(value: any): string[] {
  return String(value ?? '')
    .split(/[;,]/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item));
}

function text(value: any): string {
  return value === null || value === undefined ? '' : String(value).trim();
}

/** Bagian nama file penanda anti double-send: hanya karakter aman untuk nama file. */
function safeKey(value: any): string {
  return text(value).replace(/[^A-Za-z0-9_-]+/g, '');
}

function auditContext(data: ApprovalToken, status: string): Record<string, any> {
  return {
    entity_cd: data.entity_cd,
    doc_no: data.doc_no,
    level_no: data.level_no,
    user_id: data.user_id,
    status_diminta: status,
    entity_name: data.entity_name,
  };
}
