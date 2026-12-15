import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import dayjs from 'dayjs';
import * as QRCode from 'qrcode';
import { DatabaseService } from '../../common/database/database.service';
import { FtpService } from '../../common/ftp/ftp.service';
import { AppLoggerService } from '../../common/logger/app-logger.service';

/** Folder di FTP (relatif terhadap root user FTP); dibuat bila belum ada. */
const QR_DIR = 'qrcode';
const APPR_TYPE = 'C';
const DEFAULT_MODULE = 'PR';
/** Module Purchase Order; dicatat di approval_qrcode.module = 'PO'. */
const PO_MODULE = 'PO';
/** SPK: module 'CM' + trx_type 'SPK', approver di mgr.cm_authorized_person type 'S'. */
const SPK_MODULE = 'CM';
const SPK_TRX_TYPE = 'SPK';
const SPK_APPR_TYPE = 'S';
/** Lokasi QR per dokumen per level (lihat database/002_create_approval_qrcode.sql). */
const QR_TABLE = 'mgr.approval_qrcode';
/** Awalan balasan sukses; dibaca SP x_send_qrcode_po_request. */
export const QR_SUCCESS_PREFIX = 'QR code berhasil disimpan: ';

interface ApprovedRow {
  project_no: string | null;
  user_id: string;
  user_name: string | null;
  /** approved_date apa adanya dari SQL Server (`yyyy-mm-dd hh:mi:ss`), tanpa konversi zona waktu. */
  approved_text: string | null;
  entity_name: string | null;
}

/**
 * QR code bukti approve per level, dipanggil SP approval setiap ada approve (status A).
 *   PR (appr_module PR) -> approver dari mgr.po_authorized_person
 *   PO (appr_module PO) -> approver dari mgr.po_approver
 *   SPK (appr_module CM, trx_type SPK) -> approver dari mgr.cm_authorized_person type S
 * Data diambil ulang dari database (bukan dari body), lalu PNG disimpan di FTP:
 *   qrcode/{entity_cd}_{doc_no}_{level_no}.png  (ditimpa bila level yang sama di-approve ulang)
 * Lokasinya dicatat di mgr.approval_qrcode (satu baris per dokumen per level).
 * Setiap panggilan juga melengkapi level lain dokumen yang sudah di-approve tetapi belum
 * punya baris di tabel (mis. QR level 1 gagal saat itu -> ikut dibuat saat level 2 di-approve).
 */
@Injectable()
export class QrCodeService implements OnModuleInit {
  constructor(
    private readonly db: DatabaseService,
    private readonly ftp: FtpService,
    private readonly logger: AppLoggerService,
    private readonly config: ConfigService,
  ) {}

  /** Buat tabel bila belum ada (sama seperti tabel token). Gagal hanya dicatat; script ada di database/. */
  async onModuleInit(): Promise<void> {
    try {
      await this.db.query(CREATE_TABLE_SQL);
    } catch (err: any) {
      this.logger
        .channel('daily')
        .warn(`Tabel ${QR_TABLE} tidak dapat dibuat otomatis (jalankan npm run migrate): ${err?.message ?? err}`);
    }
  }

  async create(body: Record<string, any>): Promise<string> {
    const entityCd = text(body?.entity_cd);
    const docNo = text(body?.doc_no);
    const levelNo = text(body?.level_no);
    const trxType = text(body?.trx_type);
    const module = text(body?.appr_module) || DEFAULT_MODULE;
    const userId = text(body?.user_id) || null;
    const context = { entity_cd: entityCd, doc_no: docNo, level_no: levelNo, user_id: userId };
    const started = Date.now();

    if (!entityCd || !docNo || !levelNo || !trxType) {
      const message = 'QR code tidak dibuat: entity_cd, doc_no, level_no dan trx_type wajib diisi';
      this.logger.transaction('QR_CODE', 'GAGAL', message, context);
      return message;
    }

    this.logger.transaction('QR_CODE', 'MULAI', `doc_no ${docNo} level ${levelNo}`, context);

    const doc: DocKey = { entityCd, docNo, trxType, module, projectNo: text(body?.project_no) };
    let message: string;
    try {
      const result = await this.createLevel(doc, levelNo, userId);
      if (!result) {
        message = `QR code tidak dibuat: level ${levelNo} dokumen ${docNo} belum di-approve`;
        this.logger.transaction('QR_CODE', 'LEWAT', message, context);
      } else {
        this.logger.transaction('QR_CODE', 'SUKSES', result.path, {
          ...context,
          approvers: result.approvers,
          bytes: result.bytes,
          table: result.saved ? QR_TABLE : 'gagal disimpan',
          durationMs: Date.now() - started,
        });
        message = `${QR_SUCCESS_PREFIX}${result.path}${result.saved ? '' : ` (gagal dicatat ke ${QR_TABLE})`}`;
      }
    } catch (err: any) {
      message = `QR code gagal dibuat: ${err?.message ?? err}`;
      this.logger.transaction('QR_CODE', 'GAGAL', `doc_no ${docNo} level ${levelNo}: ${err?.message ?? err}`, {
        ...context,
        durationMs: Date.now() - started,
      });
    }

    // Level lain yang sudah di-approve tapi QR-nya belum tercatat (mis. gagal saat approve sebelumnya)
    // ikut dibuat sekarang. Gagal di sini tidak mengubah balasan untuk level yang diminta.
    const filled = await this.fillMissing(doc, levelNo);
    if (filled.length > 0 && message.startsWith(QR_SUCCESS_PREFIX)) {
      message += ` (+ QR level ${filled.join(', ')} yang belum ada)`;
    }
    return message;
  }

  /**
   * Buat QR satu level: ambil approver (status A) dari database, upload PNG ke FTP, catat di tabel.
   * Mengembalikan null bila level tersebut belum di-approve.
   */
  private async createLevel(doc: DocKey, levelNo: string, userId: string | null): Promise<LevelResult | null> {
    const rows = isPurchaseOrder(doc)
      ? // PO: approver dari mgr.po_approver (authorised_id); tabel ini tidak punya project_no/module/type.
        await this.db.query<ApprovedRow>(
          `SELECT NULL AS project_no, a.authorised_id AS user_id, u.description AS user_name,
                  CONVERT(varchar(19), a.approved_date, 120) AS approved_text, e.entity_name
           FROM mgr.po_approver a WITH (NOLOCK)
           LEFT JOIN mgr.security_users u WITH (NOLOCK) ON u.name = a.authorised_id
           LEFT JOIN mgr.cf_entity e WITH (NOLOCK) ON e.entity_cd = a.entity_cd
           WHERE a.entity_cd = ? AND a.order_no = ? AND a.level_no = ? AND a.status = 'A'
             AND (? IS NULL OR a.authorised_id = ?)
           ORDER BY a.approved_date`,
          [doc.entityCd, doc.docNo, levelNo, userId, userId],
        )
      : isSpk(doc)
        ? // SPK: trx_type di cm_authorized_person kosong, jadi disaring dengan type 'S' + project_no.
          await this.db.query<ApprovedRow>(
            `SELECT a.project_no, a.user_id, u.description AS user_name,
                    CONVERT(varchar(19), a.approved_date, 120) AS approved_text, e.entity_name
             FROM mgr.cm_authorized_person a WITH (NOLOCK)
             LEFT JOIN mgr.security_users u WITH (NOLOCK) ON u.name = a.user_id
             LEFT JOIN mgr.cf_entity e WITH (NOLOCK) ON e.entity_cd = a.entity_cd
             WHERE a.entity_cd = ? AND a.project_no = ? AND a.doc_no = ? AND a.level_no = ? AND a.type = ? AND a.status = 'A'
               AND (? IS NULL OR a.user_id = ?)
             ORDER BY a.approved_date`,
            [doc.entityCd, doc.projectNo, doc.docNo, levelNo, SPK_APPR_TYPE, userId, userId],
          )
        : await this.db.query<ApprovedRow>(
          `SELECT a.project_no, a.user_id, u.description AS user_name,
                  CONVERT(varchar(19), a.approved_date, 120) AS approved_text, e.entity_name
           FROM mgr.po_authorized_person a WITH (NOLOCK)
           LEFT JOIN mgr.security_users u WITH (NOLOCK) ON u.name = a.user_id
           LEFT JOIN mgr.cf_entity e WITH (NOLOCK) ON e.entity_cd = a.entity_cd
           WHERE a.entity_cd = ? AND a.doc_no = ? AND a.level_no = ? AND a.trx_type = ?
             AND a.module = ? AND a.type = ? AND a.status = 'A'
             AND (? IS NULL OR a.user_id = ?)
           ORDER BY a.approved_date`,
          [doc.entityCd, doc.docNo, levelNo, doc.trxType, doc.module, APPR_TYPE, userId, userId],
        );
    if (rows.length === 0) return null;

    const content = qrContent(doc.entityCd, doc.docNo, levelNo, rows);
    const png = await QRCode.toBuffer(content, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 300 });
    const fileName = `${safeName(doc.entityCd)}_${safeName(doc.docNo)}_${safeName(levelNo)}.png`;
    const path = await this.ftp.upload(QR_DIR, fileName, png);
    const { url, folder } = this.config.get<{ url: string; folder: string }>('attachment');
    const fileUrl = `${url}/${folder}/${QR_DIR}/${encodeURIComponent(fileName)}`;

    // File sudah di FTP; gagal mencatat ke tabel tidak menggagalkan QR, hanya dicatat di log.
    let saved = true;
    try {
      await this.save({
        entity_cd: doc.entityCd,
        project_no: text(rows[0].project_no) || doc.projectNo,
        trx_type: doc.trxType,
        module: doc.module,
        doc_no: doc.docNo,
        level_no: Number(levelNo),
        file_path: path,
        file_url: fileUrl,
      });
    } catch (err: any) {
      saved = false;
      this.logger.transaction(
        'QR_CODE',
        'GAGAL',
        `simpan ${QR_TABLE} doc_no ${doc.docNo} level ${levelNo}: ${err?.message ?? err}`,
        { entity_cd: doc.entityCd, doc_no: doc.docNo, level_no: levelNo, file_path: path },
      );
    }

    return { path, saved, bytes: png.length, approvers: rows.map((r) => text(r.user_id)) };
  }

  /** Buat QR untuk level dokumen yang sudah A tetapi belum ada di tabel (selain level yang baru diminta). */
  private async fillMissing(doc: DocKey, currentLevel: string): Promise<string[]> {
    let levels: string[];
    try {
      const rows = isPurchaseOrder(doc)
        ? await this.db.query<{ level_no: number }>(
            `SELECT DISTINCT a.level_no
             FROM mgr.po_approver a WITH (NOLOCK)
             WHERE a.entity_cd = ? AND a.order_no = ? AND a.status = 'A' AND a.level_no <> ?
               AND NOT EXISTS (
                 SELECT 1 FROM ${QR_TABLE} q WITH (NOLOCK)
                 WHERE q.entity_cd = a.entity_cd AND q.doc_no = a.order_no AND q.trx_type = ?
                   AND q.module = ? AND q.level_no = a.level_no)
             ORDER BY a.level_no`,
            [doc.entityCd, doc.docNo, currentLevel, doc.trxType, doc.module],
          )
        : isSpk(doc)
          ? await this.db.query<{ level_no: number }>(
              `SELECT DISTINCT a.level_no
               FROM mgr.cm_authorized_person a WITH (NOLOCK)
               WHERE a.entity_cd = ? AND a.project_no = ? AND a.doc_no = ? AND a.type = ? AND a.status = 'A' AND a.level_no <> ?
                 AND NOT EXISTS (
                   SELECT 1 FROM ${QR_TABLE} q WITH (NOLOCK)
                   WHERE q.entity_cd = a.entity_cd AND q.project_no = a.project_no AND q.doc_no = a.doc_no
                     AND q.trx_type = ? AND q.module = ? AND q.level_no = a.level_no)
               ORDER BY a.level_no`,
              [doc.entityCd, doc.projectNo, doc.docNo, SPK_APPR_TYPE, currentLevel, doc.trxType, doc.module],
            )
          : await this.db.query<{ level_no: number }>(
            `SELECT DISTINCT a.level_no
             FROM mgr.po_authorized_person a WITH (NOLOCK)
             WHERE a.entity_cd = ? AND a.doc_no = ? AND a.trx_type = ? AND a.module = ?
               AND a.type = ? AND a.status = 'A' AND a.level_no <> ?
               AND NOT EXISTS (
                 SELECT 1 FROM ${QR_TABLE} q WITH (NOLOCK)
                 WHERE q.entity_cd = a.entity_cd AND q.doc_no = a.doc_no AND q.trx_type = a.trx_type
                   AND q.module = a.module AND q.level_no = a.level_no)
             ORDER BY a.level_no`,
            [doc.entityCd, doc.docNo, doc.trxType, doc.module, APPR_TYPE, currentLevel],
          );
      levels = rows.map((r) => text(r.level_no));
    } catch (err: any) {
      this.logger.transaction('QR_CODE', 'GAGAL', `cek level tanpa QR doc_no ${doc.docNo}: ${err?.message ?? err}`, {
        entity_cd: doc.entityCd,
        doc_no: doc.docNo,
      });
      return [];
    }

    const done: string[] = [];
    for (const level of levels) {
      const context = { entity_cd: doc.entityCd, doc_no: doc.docNo, level_no: level, susulan: true };
      try {
        const result = await this.createLevel(doc, level, null);
        if (!result) continue;
        done.push(level);
        this.logger.transaction('QR_CODE', 'SUKSES', `${result.path} (susulan)`, {
          ...context,
          approvers: result.approvers,
          table: result.saved ? QR_TABLE : 'gagal disimpan',
        });
      } catch (err: any) {
        this.logger.transaction('QR_CODE', 'GAGAL', `susulan doc_no ${doc.docNo} level ${level}: ${err?.message ?? err}`, context);
      }
    }
    return done;
  }

  /** Satu baris per dokumen per level: perbarui bila sudah ada, tambah bila belum. */
  private async save(row: QrRecord): Promise<void> {
    const key = [row.entity_cd, row.project_no, row.trx_type, row.module, row.doc_no, row.level_no];
    await this.db.query(
      `UPDATE ${QR_TABLE} WITH (UPDLOCK, SERIALIZABLE)
       SET file_path = ?, file_url = ?, updated_at = GETDATE()
       WHERE entity_cd = ? AND project_no = ? AND trx_type = ? AND module = ? AND doc_no = ? AND level_no = ?;
       IF @@ROWCOUNT = 0
         INSERT INTO ${QR_TABLE} (entity_cd, project_no, trx_type, module, doc_no, level_no, file_path, file_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
      [row.file_path, row.file_url, ...key, ...key, row.file_path, row.file_url],
    );
  }
}

/** appr_module 'PO' (dari SP x_send_qrcode_po_order) = Purchase Order: approver di mgr.po_approver. */
function isPurchaseOrder(doc: DocKey): boolean {
  return doc.module.toUpperCase() === PO_MODULE;
}

/** Progress / klaim memakai module 'CM' juga, jadi trx_type ikut diperiksa. */
function isSpk(doc: DocKey): boolean {
  return doc.module.toUpperCase() === SPK_MODULE && doc.trxType.toUpperCase() === SPK_TRX_TYPE;
}

interface DocKey {
  entityCd: string;
  docNo: string;
  trxType: string;
  module: string;
  /** project_no dari body; dipakai bila kosong di po_authorized_person. */
  projectNo: string;
}

interface LevelResult {
  path: string;
  saved: boolean;
  bytes: number;
  approvers: string[];
}

interface QrRecord {
  entity_cd: string;
  project_no: string;
  trx_type: string;
  module: string;
  doc_no: string;
  level_no: number;
  file_path: string;
  file_url: string;
}

/** Sama dengan database/002_create_approval_qrcode.sql. */
const CREATE_TABLE_SQL = `
IF NOT EXISTS (
    SELECT 1 FROM sys.tables t
    JOIN sys.schemas s ON s.schema_id = t.schema_id
    WHERE s.name = 'mgr' AND t.name = 'approval_qrcode'
)
BEGIN
    CREATE TABLE mgr.approval_qrcode (
        entity_cd     VARCHAR(4)    NOT NULL,
        project_no    VARCHAR(20)   NOT NULL,
        trx_type      VARCHAR(4)    NOT NULL,
        module        VARCHAR(4)    NOT NULL,
        doc_no        VARCHAR(30)   NOT NULL,
        level_no      INT           NOT NULL,
        file_path     VARCHAR(255)  NOT NULL,
        file_url      VARCHAR(500)  NULL,
        created_at    DATETIME      NOT NULL
            CONSTRAINT DF_approval_qrcode_created DEFAULT (GETDATE()),
        updated_at    DATETIME      NOT NULL
            CONSTRAINT DF_approval_qrcode_updated DEFAULT (GETDATE()),
        CONSTRAINT PK_approval_qrcode
            PRIMARY KEY (entity_cd, project_no, trx_type, module, doc_no, level_no)
    );
END`;

/** Isi QR: teks bukti approve. Satu level bisa berisi lebih dari satu approver. */
function qrContent(entityCd: string, docNo: string, levelNo: string, rows: ApprovedRow[]): string {
  const names = rows.map((r) => text(r.user_name) || text(r.user_id)).join(', ');
  // Kolom datetime tidak punya zona waktu; driver mssql membacanya sebagai UTC sehingga jam bergeser
  // +7 bila diformat sebagai WIB. Pakai teks dari SQL Server supaya sama persis dengan isi tabel.
  const latest = text(rows[rows.length - 1].approved_text);

  return [
    `Doc No: ${docNo}`,
    `Entity: ${text(rows[0].entity_name) || entityCd}`,
    `Level: ${levelNo}`,
    `Approved by: ${names}`,
    `Approved date: ${latest ? dayjs(latest).format('DD MMM YYYY HH:mm') : '-'}`,
  ].join('\n');
}

/** Bagian nama file: hanya karakter aman (huruf, angka, - dan _). */
function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '');
}

function text(value: any): string {
  return value === null || value === undefined ? '' : String(value).trim();
}
