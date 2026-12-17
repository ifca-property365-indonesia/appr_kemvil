import { Injectable } from '@nestjs/common';
import { MailCacheService } from '../../common/cache/mail-cache.service';
import { DatabaseService } from '../../common/database/database.service';
import { AppLoggerService } from '../../common/logger/app-logger.service';

export type DocType = 'PR' | 'PO' | 'SPK';

const MARKER_PREFIX = 'email_sent_';

/** Satu approver di level yang sedang ditunggu (kolom sama untuk semua jenis dokumen). */
interface PendingRow {
  entity_cd: string;
  entity_name: string | null;
  project_no: string | null;
  doc_no: string;
  trx_type: string | null;
  module: string | null;
  level_no: number;
  user_id: string;
  user_name: string | null;
  request_date: Date | null;
  descs: string | null;
  party: string | null;
}

export interface PendingDocument {
  doc_type: DocType;
  entity_cd: string;
  entity_name: string;
  project_no: string;
  doc_no: string;
  trx_type: string;
  module: string;
  request_date: string | null;
  descs: string;
  /** Supplier (PO) atau kontraktor (SPK); kosong untuk PR. */
  party: string;
  level_no: number;
  approvers: Array<{ user_id: string; user_name: string }>;
}

export interface ResendResult {
  ok: boolean;
  message: string;
  recipients: Array<{ user_id: string; level_no: string; sent: boolean; response: string }>;
}

interface Source {
  /** SP alur approval; level_no '0' = tanpa update status, hanya kirim email ke level 'O' / 'M' terendah. */
  procedure: string;
  /** Folder penanda email approval, sama dengan service module-nya. */
  cacheDir: string;
  /** Query pending; `?` terakhir dipakai filter resend lewat `resendFilter`. */
  sql: string;
  resendFilter: string;
  /** Parameter SP untuk kirim ulang (level_no '0'). */
  args(row: PendingRow): any[];
}

/**
 * Setiap query hanya mengambil level 'O' terendah per dokumen: level sebelumnya sudah approve,
 * level sesudahnya masih 'N'. 'M' ikut dihitung: level terkecil setelah reset Modify, saat
 * diajukan ulang dari awal. Dokumen yang sudah final, diminta revisi atau ditolak tidak ikut.
 */
const SOURCES: Record<DocType, Source> = {
  PR: {
    procedure: 'mgr.x_send_mail_approval_po_request',
    cacheDir: 'send_porequest',
    sql: `
SELECT a.entity_cd, e.entity_name, a.project_no, a.doc_no, a.trx_type, a.module,
       a.level_no, a.user_id, u.description AS user_name,
       h.request_date, COALESCE(h.descs, a.remarks) AS descs, CAST(NULL AS varchar(1)) AS party
FROM mgr.po_authorized_person a WITH (NOLOCK)
LEFT JOIN mgr.po_request_hd h WITH (NOLOCK)
       ON h.entity_cd = a.entity_cd AND h.request_no = a.doc_no AND h.request_trx_type = a.trx_type
LEFT JOIN mgr.security_users u WITH (NOLOCK) ON u.name = a.user_id
LEFT JOIN mgr.cf_entity e WITH (NOLOCK) ON e.entity_cd = a.entity_cd
WHERE a.type = 'C' AND a.module = 'PR' AND a.status IN ('O', 'M')
  AND a.level_no = (SELECT MIN(l.level_no)
                    FROM mgr.po_authorized_person l WITH (NOLOCK)
                    WHERE l.entity_cd = a.entity_cd AND l.doc_no = a.doc_no
                      AND l.type = a.type AND l.module = a.module AND l.trx_type = a.trx_type
                      AND l.status IN ('O', 'M'))
  AND ISNULL(h.approved_status, '') NOT IN ('A', 'M', 'C')`,
    resendFilter: 'AND a.entity_cd = ? AND a.doc_no = ?',
    args: (r) => [r.entity_cd, text(r.project_no), r.doc_no, text(r.trx_type), text(r.module), '', '0', '', null],
  },

  // po_approver tidak punya project; trx_type diambil dari header karena po_approver.trx_type bisa NULL.
  PO: {
    procedure: 'mgr.x_send_mail_approval_po_order',
    cacheDir: 'send_poorder',
    sql: `
SELECT a.entity_cd, e.entity_name, CAST('' AS varchar(1)) AS project_no, a.order_no AS doc_no,
       h.order_trx_type AS trx_type, CAST('PO' AS varchar(2)) AS module,
       a.level_no, a.authorised_id AS user_id, u.description AS user_name,
       COALESCE(h.order_date, a.order_date, a.doc_date) AS request_date,
       COALESCE(NULLIF(LTRIM(RTRIM(a.descs)), ''), NULLIF(LTRIM(RTRIM(h.remarks)), ''), h.remark) AS descs,
       c.name AS party
FROM mgr.po_approver a WITH (NOLOCK)
JOIN mgr.po_orderhd h WITH (NOLOCK) ON h.entity_cd = a.entity_cd AND h.order_no = a.order_no
LEFT JOIN mgr.ap_creditor c WITH (NOLOCK) ON c.creditor_acct = h.supplier_cd
LEFT JOIN mgr.security_users u WITH (NOLOCK) ON u.name = a.authorised_id
LEFT JOIN mgr.cf_entity e WITH (NOLOCK) ON e.entity_cd = a.entity_cd
WHERE a.status IN ('O', 'M')
  AND a.level_no = (SELECT MIN(l.level_no)
                    FROM mgr.po_approver l WITH (NOLOCK)
                    WHERE l.entity_cd = a.entity_cd AND l.order_no = a.order_no
                      AND l.status IN ('O', 'M'))
  AND ISNULL(h.status, '') NOT IN ('A', 'M', 'C')`,
    resendFilter: 'AND a.entity_cd = ? AND a.order_no = ?',
    args: (r) => [r.entity_cd, '', r.doc_no, text(r.trx_type), '', '0', '', null],
  },

  // SPK = cm_authorized_person type 'S'. pl_contract boleh tidak ada; bila ada, yang sudah
  // A (approved), M (modify) atau R (reject) tidak ikut.
  SPK: {
    procedure: 'mgr.x_send_mail_approval_cm_spk',
    cacheDir: 'send_cmspk',
    sql: `
SELECT a.entity_cd, e.entity_name, a.project_no, a.doc_no,
       CAST('SPK' AS varchar(3)) AS trx_type, CAST('CM' AS varchar(2)) AS module,
       a.level_no, a.user_id, u.description AS user_name,
       COALESCE(a.doc_date, c.signing_date, c.audit_date, a.audit_date) AS request_date,
       COALESCE(NULLIF(LTRIM(RTRIM(a.descs)), ''),
                NULLIF(LTRIM(RTRIM(CAST(c.jenis_pekerjaan AS varchar(max)))), ''),
                NULLIF(LTRIM(RTRIM(CAST(c.job_descs AS varchar(max)))), ''),
                NULLIF(LTRIM(RTRIM(c.remarks)), ''),
                LTRIM(RTRIM(a.remarks))) AS descs,
       cr.name AS party
FROM mgr.cm_authorized_person a WITH (NOLOCK)
LEFT JOIN mgr.pl_contract c WITH (NOLOCK)
       ON c.entity_cd = a.entity_cd AND c.project_no = a.project_no AND c.contract_no = a.doc_no
LEFT JOIN mgr.ap_creditor cr WITH (NOLOCK) ON cr.creditor_acct = c.creditor_acct
LEFT JOIN mgr.security_users u WITH (NOLOCK) ON u.name = a.user_id
LEFT JOIN mgr.cf_entity e WITH (NOLOCK) ON e.entity_cd = a.entity_cd
WHERE a.type = 'S' AND a.status IN ('O', 'M')
  AND a.level_no = (SELECT MIN(l.level_no)
                    FROM mgr.cm_authorized_person l WITH (NOLOCK)
                    WHERE l.entity_cd = a.entity_cd AND l.project_no = a.project_no
                      AND l.doc_no = a.doc_no AND l.type = a.type
                      AND l.status IN ('O', 'M'))
  AND ISNULL(c.status_approval, '') NOT IN ('A', 'M', 'R')`,
    resendFilter: 'AND a.entity_cd = ? AND a.doc_no = ? AND a.project_no = ?',
    args: (r) => [r.entity_cd, text(r.project_no), r.doc_no, 'SPK', '', '0', '', null],
  },
};

const DOC_TYPES = Object.keys(SOURCES) as DocType[];

/**
 * Daftar approval PR, PO Order dan SPK yang masih menunggu, dan kirim ulang emailnya
 * (padanan ApprListControllers::getData() / sendData() di Laravel).
 */
@Injectable()
export class ApprListService {
  constructor(
    private readonly db: DatabaseService,
    private readonly cache: MailCacheService,
    private readonly logger: AppLoggerService,
  ) {}

  async pending(): Promise<PendingDocument[]> {
    const lists = await Promise.all(
      DOC_TYPES.map(async (type) => {
        const rows = await this.db.query<PendingRow>(`${SOURCES[type].sql} ORDER BY doc_no DESC, a.entity_cd, user_id`);
        return group(type, rows);
      }),
    );
    return lists.flat();
  }

  /**
   * Kirim ulang email ke approver level yang sedang ditunggu. Data diambil ulang dari database
   * (bukan dari browser), penanda hari ini dihapus supaya tidak dianggap sudah terkirim,
   * lalu SP dijalankan dengan level_no '0' sehingga tidak ada status keputusan yang berubah.
   * `doc_type` kosong dianggap PR (pemanggil lama). `project_no` hanya dipakai untuk SPK.
   */
  async resend(docTypeInput: any, entityCdInput: any, docNoInput: any, projectNoInput?: any): Promise<ResendResult> {
    const docType = (text(docTypeInput).toUpperCase() || 'PR') as DocType;
    const entityCd = text(entityCdInput);
    const docNo = text(docNoInput);
    const projectNo = text(projectNoInput);
    const context = { doc_type: docType, entity_cd: entityCd, doc_no: docNo, project_no: projectNo };

    const source = SOURCES[docType];
    if (!source) {
      return { ok: false, message: `Unknown doc_type ${docType} (use ${DOC_TYPES.join(', ')})`, recipients: [] };
    }
    if (!entityCd || !docNo || (docType === 'SPK' && !projectNo)) {
      const required = docType === 'SPK' ? 'entity_cd, doc_no and project_no are' : 'entity_cd and doc_no are';
      return { ok: false, message: `${required} required`, recipients: [] };
    }

    this.logger.transaction('RESEND_APPROVAL', 'MULAI', `${docType} ${docNo}`, context);

    const params = docType === 'SPK' ? [entityCd, docNo, projectNo] : [entityCd, docNo];
    const rows = await this.db.query<PendingRow>(`${source.sql} ${source.resendFilter}`, params);
    if (rows.length === 0) {
      const message = `${docNo} is not waiting for approval (already processed or not found)`;
      this.logger.transaction('RESEND_APPROVAL', 'LEWAT', message, context);
      return { ok: false, message, recipients: [] };
    }

    // Penanda dibuat per tanggal; yang memblokir pengiriman hanya penanda hari ini.
    const today = `${source.cacheDir}/${MailCacheService.today()}`;
    for (const row of rows) {
      this.cache.forget(today, markerName(entityCd, docNo, String(Number(row.level_no)), text(row.user_id)));
    }

    const first = { ...rows[0], entity_cd: entityCd, doc_no: docNo };
    try {
      const result = await this.db.execProcedureDetailed(source.procedure, source.args(first));

      const log = result.recordsets.find((set) => set?.[0] && 'SentOk' in set[0]) ?? [];
      const recipients = log.map((r: any) => ({
        user_id: text(r.UserId),
        level_no: text(r.LevelNo),
        sent: r.SentOk === true || r.SentOk === 1,
        response: text(r.ResponseText) || text(r.OleError),
      }));
      const ok = recipients.length > 0 && recipients.every((r) => r.sent);
      const message = recipients.length === 0
        ? 'Procedure finished without any recipient'
        : `${recipients.filter((r) => r.sent).length} of ${recipients.length} email(s) sent`;

      this.logger.transaction('RESEND_APPROVAL', ok ? 'SUKSES' : 'GAGAL', `${docType} ${docNo}: ${message}`, {
        ...context,
        recipients,
      });
      return { ok, message, recipients };
    } catch (err: any) {
      const message = `Failed to run the procedure: ${err?.message ?? err}`;
      this.logger.transaction('RESEND_APPROVAL', 'GAGAL', `${docType} ${docNo}: ${message}`, context);
      return { ok: false, message, recipients: [] };
    }
  }
}

/** Satu dokumen per entity + project + doc_no, approver di level yang sama digabung. */
function group(docType: DocType, rows: PendingRow[]): PendingDocument[] {
  const docs = new Map<string, PendingDocument>();
  for (const row of rows) {
    const entityCd = text(row.entity_cd);
    const projectNo = text(row.project_no);
    const docNo = text(row.doc_no);
    const key = `${entityCd}|${projectNo}|${docNo}`;

    let doc = docs.get(key);
    if (!doc) {
      doc = {
        doc_type: docType,
        entity_cd: entityCd,
        entity_name: text(row.entity_name),
        project_no: projectNo,
        doc_no: docNo,
        trx_type: text(row.trx_type),
        module: text(row.module),
        request_date: row.request_date ? new Date(row.request_date).toISOString() : null,
        descs: text(row.descs),
        party: text(row.party),
        level_no: Number(row.level_no),
        approvers: [],
      };
      docs.set(key, doc);
    }

    const userId = text(row.user_id);
    doc.approvers.push({ user_id: userId, user_name: text(row.user_name) || userId });
  }
  return [...docs.values()];
}

/** Nama penanda (tanpa .txt) yang ditulis service module: email_sent_{entity}_{doc}_{level}_{user}. */
function markerName(entityCd: string, docNo: string, levelNo: string, userId: string): string {
  return `${MARKER_PREFIX}${entityCd}_${docNo}_${levelNo}_${userId}`;
}

function text(value: any): string {
  return value === null || value === undefined ? '' : String(value).trim();
}
