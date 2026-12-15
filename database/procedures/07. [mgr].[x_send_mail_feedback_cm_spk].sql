/*
 * mgr.x_send_mail_feedback_cm_spk
 *
 * Feedback ke pembuat SPK saat proses approval selesai (A = Approved, M = Modify, C = Reject).
 * Dipanggil mgr.x_send_mail_approval_cm_spk. POST JSON (module CmSpkFeedback) ke {api_mail}/api/maildata.
 *
 * Pembuat SPK = cm_authorized_person.prepared_by, bila kosong pl_contract.audit_user, dan bila kontraknya tidak ada
 * cm_authorized_person.audit_user. Tidak dikirim ke purchasing.
 * Jalankan manual di database tujuan (tidak ikut `npm run migrate`).
 */
SET ANSI_NULLS ON
GO
SET QUOTED_IDENTIFIER ON
GO

CREATE OR ALTER PROCEDURE [mgr].[x_send_mail_feedback_cm_spk]
	@rt_entity_cd		varchar(4),
	@rt_project_no		varchar(20),
	@rt_doc_no			varchar(30),		-- cm_authorized_person.doc_no = pl_contract.contract_no, contoh: C2612008
	@rt_trx_type		varchar(4),			-- cm_authorized_person.trx_type kosong untuk SPK; boleh kosong (dianggap 'SPK')
	@rt_status			varchar(1),			-- A = Approved / M = Modify / C = Reject
	@rt_level_no		varchar(12),		-- level approver terakhir yang memproses
	@rt_reason			varchar(max),
	@rt_user_id			varchar(10) = NULL,	-- approver terakhir; NULL = semua approver di level tsb
	@debug				bit = 0				-- 1 = print body, TIDAK kirim HTTP
AS
SET NOCOUNT ON

DECLARE @f_api_mail			varchar(max)
DECLARE @f_prepared_by		varchar(30)
DECLARE @f_descs			varchar(max)
DECLARE @f_email_addr		varchar(255)
DECLARE @f_user_name		varchar(255)
DECLARE @f_sender			varchar(max)
DECLARE @f_sender_addr		varchar(max)
DECLARE @f_approved_date	datetime
DECLARE @f_approve_exist	varchar(max)
DECLARE @f_entity_name		varchar(255)
DECLARE @f_contractor_name	varchar(255)
DECLARE @f_contract_ref		varchar(255)
DECLARE @f_currency_cd		varchar(4)
DECLARE @f_amount			varchar(30)
DECLARE @msg				nvarchar(2047)
DECLARE @p					int

-- HTTP / OLE
DECLARE @URL				nvarchar(max)
DECLARE @Body				nvarchar(max)
DECLARE @Object				int
DECLARE @hr					int
DECLARE @err				int
DECLARE @http_status		int
DECLARE @ResponseText		varchar(8000)
DECLARE @ole_src			varchar(255)
DECLARE @ole_desc			varchar(2000)

SET @rt_user_id = NULLIF(LTRIM(RTRIM(@rt_user_id)), '')
-- trx_type SPK di cm_authorized_person kosong -> 'SPK' supaya terisi di email & mgr.approval_qrcode
SET @rt_trx_type = ISNULL(NULLIF(LTRIM(RTRIM(@rt_trx_type)), ''), 'SPK')
SET @rt_reason  = ISNULL(NULLIF(NULLIF(LTRIM(RTRIM(@rt_reason)), ''), '0'), 'no note')

IF @rt_status NOT IN ('A', 'M', 'C')
BEGIN
	IF @debug = 1 RAISERROR('EXIT: status %s bukan A/M/C', 0, 1, @rt_status) WITH NOWAIT
	RETURN
END

-- URL aplikasi approval - samakan dengan SP x_send_mail_approval_cm_spk
--SELECT @f_api_mail = api_mail FROM mgr.ar_spec (NOLOCK)
--SET @f_api_mail = 'http://10.10.0.25:7354'
SET @f_api_mail = 'https://apprkemvil.property365.co.id/'
SET @f_api_mail = ISNULL(@f_api_mail, '')
WHILE RIGHT(@f_api_mail, 1) = '/' SET @f_api_mail = LEFT(@f_api_mail, LEN(@f_api_mail) - 1)
SET @URL = @f_api_mail + '/api/maildata'

-- ---------------- Data SPK & penerima: pembuat SPK ----------------
-- Data SPK. Sumber utama cm_authorized_person; pl_contract boleh tidak ada (LEFT JOIN), maka
-- contractor / nilai / no. kontrak kosong di email dan pembuat SPK diambil dari cm_authorized_person.audit_user.
SELECT TOP 1
	   @f_prepared_by = COALESCE(NULLIF(LTRIM(RTRIM(a.prepared_by)), ''), NULLIF(LTRIM(RTRIM(c.audit_user)), ''), a.audit_user),
	   @f_descs = COALESCE(NULLIF(LTRIM(RTRIM(a.descs)), ''),
						   NULLIF(LTRIM(RTRIM(CAST(c.jenis_pekerjaan AS varchar(max)))), ''),
						   NULLIF(LTRIM(RTRIM(CAST(c.job_descs AS varchar(max)))), ''),
						   NULLIF(LTRIM(RTRIM(c.remarks)), ''),
						   LTRIM(RTRIM(a.remarks))),
	   @f_contract_ref = c.contract_descs,
	   @f_currency_cd = c.currency_cd,
	   @f_contractor_name = cr.name,
	   -- nilai termasuk pajak; total_amount kosong -> contract_amt
	   @f_amount = CONVERT(varchar(30), CAST(COALESCE(NULLIF(c.total_amount, 0), c.contract_amt) AS money), 1)
FROM mgr.cm_authorized_person a (NOLOCK)
LEFT JOIN mgr.pl_contract c (NOLOCK)
	   ON c.entity_cd = a.entity_cd AND c.project_no = a.project_no AND c.contract_no = a.doc_no
LEFT JOIN mgr.ap_creditor cr (NOLOCK) ON cr.creditor_acct = c.creditor_acct
WHERE a.entity_cd = @rt_entity_cd AND a.project_no = @rt_project_no AND a.doc_no = @rt_doc_no AND a.type = 'S'
ORDER BY CASE WHEN NULLIF(LTRIM(RTRIM(a.prepared_by)), '') IS NULL THEN 1 ELSE 0 END, a.level_no

SET @f_descs = REPLACE(REPLACE(REPLACE(REPLACE(@f_descs, CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '), '"', '')

SELECT @f_email_addr = email_add, @f_user_name = description
FROM mgr.security_users (NOLOCK) WHERE name = @f_prepared_by

IF LTRIM(RTRIM(ISNULL(@f_email_addr, ''))) = ''
BEGIN
	IF @debug = 1
	BEGIN
		SET @msg = CONCAT('EXIT: email pembuat SPK tidak ditemukan (prepared_by=', ISNULL(@f_prepared_by, 'NULL'), ')')
		RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
	END
	RETURN
END

-- ---------------- Thank you: approver terakhir yang memproses ----------------
SELECT @f_sender      = STRING_AGG(CAST(ISNULL(u.description, a.user_id) AS varchar(max)), '; '),
	   @f_sender_addr = STRING_AGG(CAST(ISNULL(u.email_add, '') AS varchar(max)), '; '),
	   @f_approved_date = MAX(a.approved_date)
FROM mgr.cm_authorized_person a (NOLOCK)
LEFT JOIN mgr.security_users u (NOLOCK) ON u.name = a.user_id
WHERE a.entity_cd = @rt_entity_cd AND a.project_no = @rt_project_no AND a.doc_no = @rt_doc_no AND a.type = 'S'
  AND a.level_no = @rt_level_no AND a.status = CASE @rt_status WHEN 'C' THEN 'R' ELSE @rt_status END
  AND (@rt_user_id IS NULL OR a.user_id = @rt_user_id)

-- ---------------- Daftar approver yang sudah approve ----------------
SELECT @f_approve_exist = STRING_AGG(CAST(ISNULL(u.description, a.user_id) AS varchar(max)), '; ')
						  WITHIN GROUP (ORDER BY a.level_no)
FROM mgr.cm_authorized_person a (NOLOCK)
LEFT JOIN mgr.security_users u (NOLOCK) ON u.name = a.user_id
WHERE a.entity_cd = @rt_entity_cd AND a.project_no = @rt_project_no AND a.doc_no = @rt_doc_no AND a.type = 'S'
  AND a.status = 'A'

SELECT @f_entity_name = entity_name
FROM mgr.cf_entity (NOLOCK) WHERE entity_cd = @rt_entity_cd

SET @Body = (
	SELECT
		'CmSpkFeedback'							AS module,
		ISNULL(@rt_entity_cd, '')					AS entity_cd,
		ISNULL(@rt_project_no, '')					AS project_no,
		ISNULL(@rt_doc_no, '')						AS doc_no,
		ISNULL(@rt_trx_type, '')					AS trx_type,
		@rt_status									AS status,
		ISNULL(@rt_level_no, '')					AS level_no,
		ISNULL(@f_prepared_by, '')					AS user_id,
		ISNULL(@f_email_addr, '')					AS email_addr,
		ISNULL(@f_user_name, '')					AS user_name,
		ISNULL(@f_entity_name, '')					AS entity_name,
		ISNULL(@f_descs, '')						AS descs,
		ISNULL(@f_contractor_name, '')				AS contractor_name,
		ISNULL(@f_contract_ref, '')					AS contract_ref,
		ISNULL(LTRIM(RTRIM(@f_currency_cd)), '')	AS currency_cd,
		ISNULL(@f_amount, '')						AS amount,
		@rt_reason									AS reason,
		ISNULL(@f_sender, '')						AS sender,
		ISNULL(@f_sender_addr, '')					AS sender_addr,
		ISNULL(@f_approve_exist, 'EMPTY')			AS approve_exist,
		-- penanda unik per keputusan, supaya feedback revisi berikutnya di hari yang sama tetap terkirim
		ISNULL(FORMAT(@f_approved_date, 'yyyyMMddHHmmss'), '')	AS feedback_key
	FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
)

IF @debug = 1
BEGIN
	SET @msg = CONCAT('---- FEEDBACK SPK BODY (', LEN(@Body), ' char) URL=', @URL, ' ----')
	RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
	SET @p = 1
	WHILE @p <= LEN(@Body)
	BEGIN
		PRINT SUBSTRING(@Body, @p, 4000)
		SET @p += 4000
	END
	RETURN
END

-- ---------------- POST ke API mail ----------------
EXEC @hr = sp_OACreate 'MSXML2.ServerXMLHTTP.6.0', @Object OUT
SET @err = @@ERROR
IF @err <> 0
BEGIN
	RAISERROR('Error Validating URL (OLE Automation)', 16, -1)
	RETURN
END

IF @hr = 0
BEGIN
	EXEC sp_OAMethod @Object, 'setTimeouts', NULL, 10000, 10000, 30000, 60000
	EXEC @hr = sp_OAMethod @Object, 'open', NULL, 'POST', @URL, 'false'
	IF @hr = 0
		EXEC @hr = sp_OAMethod @Object, 'setRequestHeader', NULL, 'Content-Type', 'application/json'
	IF @hr = 0
		EXEC @hr = sp_OAMethod @Object, 'send', NULL, @Body
	IF @hr = 0
	BEGIN
		EXEC sp_OAGetProperty @Object, 'status', @http_status OUT
		EXEC sp_OAGetProperty @Object, 'responseText', @ResponseText OUT
	END
	ELSE
		EXEC sp_OAGetErrorInfo @Object, @ole_src OUT, @ole_desc OUT

	EXEC sp_OADestroy @Object
END
ELSE
	EXEC sp_OAGetErrorInfo NULL, @ole_src OUT, @ole_desc OUT

SELECT ISNULL(@ResponseText, 'NULL')	AS ResponseText,
	   @hr							AS HrResult,
	   @http_status					AS HttpStatus,
	   @rt_status					AS Status,
	   @f_prepared_by				AS PreparedBy,
	   @ole_desc					AS OleError,
	   CAST(CASE WHEN @hr = 0 AND (@ResponseText LIKE 'Email berhasil dikirim ke: %'
							   OR @ResponseText LIKE 'Email has already been sent to: %')
				 THEN 1 ELSE 0 END AS bit)	AS SentOk

RETURN
GO
