/**
 * Bagian yang sama untuk semua alur approval email (Purchase Requisition, Purchase Order, ...).
 */

export interface StatusOption {
  name: string;
  color: string;
  button: string;
  done: string;
  image: string;
}

/** Status yang dikirim ke SP: A = Approve, M = Revise (modify), C = Reject. */
export const APPROVAL_STATUS: Record<string, StatusOption> = {
  A: { name: 'Approval', color: '#1ee0ac', button: 'Approve', done: 'Approved', image: 'approved.png' },
  M: { name: 'Revision', color: '#f4bd0e', button: 'Revise', done: 'Revised', image: 'revise.png' },
  C: { name: 'Rejection', color: '#e85347', button: 'Reject', done: 'Rejected', image: 'reject.png' },
};

/**
 * Kode status dalam huruf besar. `R` adalah kode Reject lama: link di email yang sudah
 * terkirim sebelum perubahan ke `C` tetap berlaku.
 */
export function normalizeStatus(value: any): string {
  const status = text(value).toUpperCase();
  return status === 'R' ? 'C' : status;
}

/**
 * Token dari URL untuk log saat gagal dibaca: id pendek ditulis utuh (bisa dicari di
 * mgr.approval_url_token), token inline panjang dipotong. Selalu disertai panjangnya
 * supaya token yang terpotong / bertambah karakter terlihat.
 */
export function tokenHint(value: any): string {
  const raw = value === null || value === undefined ? '' : String(value);
  if (raw === '') return '"" (kosong)';
  const shown = raw.length > 40 ? `${raw.slice(0, 20)}...${raw.slice(-8)}` : raw;
  return `"${shown}" (${raw.length} karakter)`;
}

export function text(value: any): string {
  return value === null || value === undefined ? '' : String(value).trim();
}

/** Bagian nama file penanda anti double-send: hanya karakter aman untuk nama file. */
export function safeKey(value: any): string {
  return text(value).replace(/[^A-Za-z0-9_-]+/g, '');
}
