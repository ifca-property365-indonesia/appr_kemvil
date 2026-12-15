/*
 * mgr.x_send_mail_feedback_po_order
 *
 * Feedback ke pembuat PO saat proses approval selesai (A = Approved, M = Modify, C = Reject).
 * Dipanggil mgr.x_send_mail_approval_po_order. POST JSON (module PoOrderFeedback) ke {api_mail}/api/maildata.
 *
 * Pembuat PO = po_approver.prepared_by, bila kosong po_orderhd.audit_user (sama dengan SP lama x_approval_mail_po).
 * Jalankan manual di database tujuan (tidak ikut `npm run migrate`).
 */
SET ANSI_NULLS ON
GO
SET QUOTED_IDENTIFIER ON
GO

CREATE OR ALTER PROCEDURE [mgr].[x_send_mail_feedback_po_order]
	@rt_entity_cd		varchar(4),
	@rt_project_no		varchar(20),
	@rt_doc_no			varchar(30),		-- po_orderhd.order_no
	@rt_trx_type		varchar(4),			-- po_orderhd.order_trx_type, contoh: PO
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
DECLARE @f_supplier_name	varchar(255)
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
SET @rt_reason  = ISNULL(NULLIF(NULLIF(LTRIM(RTRIM(@rt_reason)), ''), '0'), 'no note')

IF @rt_status NOT IN ('A', 'M', 'C')
BEGIN
	IF @debug = 1 RAISERROR('EXIT: status %s bukan A/M/C', 0, 1, @rt_status) WITH NOWAIT
	RETURN
END

-- URL aplikasi approval - samakan dengan SP x_send_mail_approval_po_order
--SELECT @f_api_mail = api_mail FROM mgr.ar_spec (NOLOCK)
--SET @f_api_mail = 'http://10.10.0.25:7354'
SET @f_api_mail = 'https://apprkemvil.property365.co.id/'
SET @f_api_mail = ISNULL(@f_api_mail, '')
WHILE RIGHT(@f_api_mail, 1) = '/' SET @f_api_mail = LEFT(@f_api_mail, LEN(@f_api_mail) - 1)
SET @URL = @f_api_mail + '/api/maildata'

-- ---------------- Data PO & penerima: pembuat PO ----------------
SELECT @f_prepared_by = COALESCE(
			(SELECT TOP 1 NULLIF(LTRIM(RTRIM(a.prepared_by)), '') FROM mgr.po_approver a (NOLOCK)
			 WHERE a.entity_cd = h.entity_cd AND a.order_no = h.order_no AND NULLIF(LTRIM(RTRIM(a.prepared_by)), '') IS NOT NULL
			 ORDER BY a.level_no),
			h.audit_user),
	   @f_descs = COALESCE(
			(SELECT TOP 1 NULLIF(LTRIM(RTRIM(a.descs)), '') FROM mgr.po_approver a (NOLOCK)
			 WHERE a.entity_cd = h.entity_cd AND a.order_no = h.order_no AND NULLIF(LTRIM(RTRIM(a.descs)), '') IS NOT NULL
			 ORDER BY a.level_no),
			h.remarks, h.remark),
	   @f_currency_cd = h.currency_cd,
	   @f_supplier_name = c.name
FROM mgr.po_orderhd h (NOLOCK)
LEFT JOIN mgr.ap_creditor c (NOLOCK) ON c.creditor_acct = h.supplier_cd
WHERE h.entity_cd = @rt_entity_cd AND h.order_no = @rt_doc_no AND h.order_trx_type = @rt_trx_type

SET @f_descs = REPLACE(REPLACE(REPLACE(REPLACE(@f_descs, CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '), '"', '')

-- nilai PO = po_orderhd.po_amt + pajak item (sama dengan view mgr.v_po_app)
SELECT @f_amount = CONVERT(varchar(30), CAST(ISNULL(h.po_amt, 0)
			+ ISNULL((SELECT SUM(ISNULL(i.tax_amt, 0)) FROM mgr.po_order_item i (NOLOCK)
					  WHERE i.entity_cd = h.entity_cd AND i.order_no = h.order_no), 0) AS money), 1)
FROM mgr.po_orderhd h (NOLOCK)
WHERE h.entity_cd = @rt_entity_cd AND h.order_no = @rt_doc_no AND h.order_trx_type = @rt_trx_type

SELECT @f_email_addr = email_add, @f_user_name = description
FROM mgr.security_users (NOLOCK) WHERE name = @f_prepared_by

IF LTRIM(RTRIM(ISNULL(@f_email_addr, ''))) = ''
BEGIN
	IF @debug = 1
	BEGIN
		SET @msg = CONCAT('EXIT: email pembuat PO tidak ditemukan (prepared_by=', ISNULL(@f_prepared_by, 'NULL'), ')')
		RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
	END
	RETURN
END

-- ---------------- Thank you: approver terakhir yang memproses ----------------
SELECT @f_sender      = STRING_AGG(CAST(ISNULL(u.description, a.authorised_id) AS varchar(max)), '; '),
	   @f_sender_addr = STRING_AGG(CAST(ISNULL(u.email_add, '') AS varchar(max)), '; '),
	   @f_approved_date = MAX(a.approved_date)
FROM mgr.po_approver a (NOLOCK)
LEFT JOIN mgr.security_users u (NOLOCK) ON u.name = a.authorised_id
WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no
  AND a.level_no = @rt_level_no AND a.status = @rt_status
  AND (@rt_user_id IS NULL OR a.authorised_id = @rt_user_id)

-- ---------------- Daftar approver yang sudah approve ----------------
SELECT @f_approve_exist = STRING_AGG(CAST(ISNULL(u.description, a.authorised_id) AS varchar(max)), '; ')
						  WITHIN GROUP (ORDER BY a.level_no)
FROM mgr.po_approver a (NOLOCK)
LEFT JOIN mgr.security_users u (NOLOCK) ON u.name = a.authorised_id
WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no
  AND a.status = 'A'

SELECT @f_entity_name = entity_name
FROM mgr.cf_entity (NOLOCK) WHERE entity_cd = @rt_entity_cd

SET @Body = (
	SELECT
		'PoOrderFeedback'							AS module,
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
		ISNULL(@f_supplier_name, '')				AS supplier_name,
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
	SET @msg = CONCAT('---- FEEDBACK PO BODY (', LEN(@Body), ' char) URL=', @URL, ' ----')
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
