/*
 * mgr.x_send_mail_approval_po_order
 *
 * Approval Purchase Order lewat email, sama dengan mgr.x_send_mail_approval_po_request tetapi:
 *   - urutan approver dari mgr.po_approver (authorised_id per level_no), bukan po_authorized_person
 *   - status dokumen di mgr.po_orderhd.status / level_no, detail di mgr.po_orderdt.status
 *   - feedback hanya ke pembuat PO (mgr.x_send_mail_feedback_po_order)
 *   - setiap approve (A) membuat QR code bukti approve (mgr.x_send_qrcode_po_order)
 *
 * Pemakaian:
 *   kirim email ke approver yang sedang ditunggu  : @rt_level_no = '0'
 *   keputusan approver (dari aplikasi / link email): @rt_level_no = level approver, @rt_status = A / M / C
 *
 * Status po_approver: N = belum giliran, O = menunggu, A = approve, M = modify, C = reject.
 * Status po_orderhd : U = menunggu approval, A = approved, M = modify, C = reject.
 *
 * Jalankan manual di database tujuan (tidak ikut `npm run migrate`).
 * Buat dulu mgr.x_send_mail_feedback_po_order (file 04) dan mgr.x_send_qrcode_po_order (file 05).
 */
SET ANSI_NULLS ON
GO
SET QUOTED_IDENTIFIER ON
GO

CREATE OR ALTER PROCEDURE [mgr].[x_send_mail_approval_po_order]
	@rt_entity_cd		varchar(4),
	@rt_project_no		varchar(20),		-- tidak ada di po_orderhd/po_approver; diteruskan ke email & feedback
	@rt_doc_no			varchar(30),		-- po_orderhd.order_no
	@rt_trx_type		varchar(4),			-- po_orderhd.order_trx_type, contoh: PO
	@rt_status			varchar(1),
	@rt_level_no		varchar(12),
	@rt_reason			varchar(max),
	@rt_user_id			varchar(10) = NULL,	-- approver yang memproses (authorised_id); NULL = semua approver di level tsb
	@debug				bit = 0				-- 1 = print semua langkah + body, TIDAK kirim HTTP
AS
SET NOCOUNT ON

DECLARE @rt_level			int = ISNULL(TRY_CAST(@rt_level_no AS int), 0)
DECLARE @f_api_mail			varchar(max)
DECLARE @f_entity_name		varchar(255)
DECLARE @f_approve_exist	varchar(max) = 'EMPTY'
DECLARE @f_prepared_by		varchar(30)
DECLARE @f_descs			varchar(max)
DECLARE @f_supplier_name	varchar(255)
DECLARE @f_currency_cd		varchar(4)
DECLARE @f_amount			varchar(30)
DECLARE @err_msg			nvarchar(2048)
DECLARE @msg				nvarchar(2047)
DECLARE @rows				int
DECLARE @i					int = 1
DECLARE @n					int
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
-- reason kosong / NULL / '0' -> 'no note'
SET @rt_reason  = ISNULL(NULLIF(NULLIF(LTRIM(RTRIM(@rt_reason)), ''), '0'), 'no note')

IF @debug = 1
BEGIN
	SET @msg = CONCAT('PARAM: entity=', @rt_entity_cd, ' project=', @rt_project_no, ' doc=', @rt_doc_no,
					  ' trx_type=', @rt_trx_type, ' status=', @rt_status,
					  ' level=', @rt_level, ' user_id=', ISNULL(@rt_user_id, '(semua)'))
	RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
END

-- ======================================================================
-- 1. UPDATE APPROVAL (hanya bagian ini yang dalam transaksi)
--    level N approve -> kalau ada level berikutnya: buka (N -> O) lalu kirim email
--                    -> kalau tidak ada: PO final approved (po_orderhd.status = A)
-- ======================================================================
IF @rt_level > 0
BEGIN
	BEGIN TRY
		BEGIN TRANSACTION

		-- A = Approved, M = Modify (revisi), C = Reject
		IF @rt_status NOT IN ('A', 'M', 'C')
			RAISERROR('Status %s tidak dikenal (A/M/C)', 16, 1, @rt_status)

		-- a. proses approver ini di level saat ini (harus masih 'O', atau 'M' = level terkecil setelah reset Modify)
		UPDATE mgr.po_approver
		SET status = @rt_status, approved_date = GETDATE(), note_approval = LEFT(@rt_reason, 255)
		WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no
		  AND level_no = @rt_level
		  AND (@rt_user_id IS NULL OR authorised_id = @rt_user_id)
		  AND status IN ('O', 'M')

		SET @rows = @@ROWCOUNT
		IF @debug = 1
		BEGIN
			SET @msg = CONCAT('UPDATE po_approver level ', @rt_level, ' user ', ISNULL(@rt_user_id, '(semua)'),
							  ' O -> ', @rt_status, ' : ', @rows, ' baris')
			RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
		END

		-- sudah diproses / bukan gilirannya -> jangan buka level berikut & jangan kirim email lagi
		IF @rows = 0
			RAISERROR('Level %s user %s PO %s tidak berstatus O/M (sudah diproses?)', 16, 1,
					  @rt_level_no, @rt_user_id, @rt_doc_no)

		-- b. MODIFY / REJECT: selesai, tidak ada email ke level berikutnya; feedback ke pembuat PO
		IF @rt_status IN ('M', 'C')
		BEGIN
			-- Reject: approver yang belum memproses (O/M/N) ikut C; baris yang sudah A tetap sebagai riwayat
			IF @rt_status = 'C'
				UPDATE mgr.po_approver
				SET status = 'C'
				WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no
				  AND status IN ('O', 'M', 'N')

			UPDATE mgr.po_orderhd
			SET status = @rt_status
			WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no AND order_trx_type = @rt_trx_type

			-- commitment dilepas (sama dengan SP lama x_approval_mail_po)
			UPDATE mgr.po_orderdt
			SET status = @rt_status, committed_amt = 0, uncommit_amt = 0
			WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no

			COMMIT TRANSACTION
			IF @debug = 1 RAISERROR('EXIT: status M/C, kirim feedback ke pembuat PO', 0, 1) WITH NOWAIT

			-- di luar transaksi; gagal kirim feedback tidak membatalkan approval
			BEGIN TRY
				EXEC mgr.x_send_mail_feedback_po_order
					@rt_entity_cd, @rt_project_no, @rt_doc_no, @rt_trx_type,
					@rt_status, @rt_level_no, @rt_reason, @rt_user_id, @debug
			END TRY
			BEGIN CATCH
				SET @msg = 'Feedback gagal: ' + ERROR_MESSAGE()
				RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
			END CATCH

			-- Modify: reset semua level approver supaya bisa diajukan ulang dari awal;
			-- level terkecil 'M', sisanya 'N'. Email approval TIDAK dikirim di sini,
			-- pihak ketiga yang menjalankan ulang SP dari awal (level_no '0').
			-- Dijalankan setelah feedback supaya feedback masih membaca status lama (M / A).
			IF @rt_status = 'M'
			BEGIN
				UPDATE a
				SET status = CASE WHEN a.level_no = f.first_level THEN 'M' ELSE 'N' END
				FROM mgr.po_approver a
				CROSS APPLY (SELECT MIN(l.level_no) AS first_level FROM mgr.po_approver l
							 WHERE l.entity_cd = a.entity_cd AND l.order_no = a.order_no) f
				WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no

				SET @rows = @@ROWCOUNT
				IF @debug = 1
				BEGIN
					SET @msg = CONCAT('Reset level approver (terkecil M, sisanya N) : ', @rows, ' baris')
					RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
				END
			END
			RETURN
		END

		-- c. masih ada approver lain di level yang sama yang belum approve -> tunggu
		IF EXISTS (SELECT 1 FROM mgr.po_approver
				   WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no
					 AND level_no = @rt_level AND status IN ('O', 'M'))
		BEGIN
			COMMIT TRANSACTION
			-- QR code bukti approve level ini -> FTP qrcode/{entity}_{order_no}_{level}.png; gagal tidak membatalkan approval
			BEGIN TRY
				EXEC mgr.x_send_qrcode_po_order
					@rt_entity_cd, @rt_project_no, @rt_doc_no, @rt_trx_type,
					@rt_level_no, @rt_user_id, @debug
			END TRY
			BEGIN CATCH
				SET @msg = 'QR code gagal: ' + ERROR_MESSAGE()
				RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
			END CATCH
			IF @debug = 1 RAISERROR('EXIT: approver lain di level yang sama belum approve', 0, 1) WITH NOWAIT
			RETURN
		END

		-- d. buka level berikutnya: N -> O
		UPDATE a
		SET status = 'O'
		FROM mgr.po_approver a
		WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no
		  AND a.status = 'N'
		  AND a.level_no = (SELECT MIN(l.level_no) FROM mgr.po_approver l
							WHERE l.entity_cd = a.entity_cd AND l.order_no = a.order_no
							  AND l.level_no > @rt_level AND l.status = 'N')

		SET @rows = @@ROWCOUNT
		IF @debug = 1
		BEGIN
			SET @msg = CONCAT('Buka level berikutnya N -> O : ', @rows, ' baris')
			RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
		END

		-- e. tidak ada level berikutnya -> PO final approved
		IF @rows = 0
		BEGIN
			-- status <> 'S' dipertahankan dari SP lama x_approval_mail_po
			UPDATE mgr.po_orderhd
			SET status = 'A', level_no = @rt_level, temp_date2 = GETDATE()
			WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no AND order_trx_type = @rt_trx_type
			  AND status <> 'S'

			UPDATE mgr.po_orderdt
			SET status = 'A'
			WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no

			COMMIT TRANSACTION

			-- QR code bukti approve level ini -> FTP qrcode/{entity}_{order_no}_{level}.png; gagal tidak membatalkan approval
			BEGIN TRY
				EXEC mgr.x_send_qrcode_po_order
					@rt_entity_cd, @rt_project_no, @rt_doc_no, @rt_trx_type,
					@rt_level_no, @rt_user_id, @debug
			END TRY
			BEGIN CATCH
				SET @msg = 'QR code gagal: ' + ERROR_MESSAGE()
				RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
			END CATCH

			IF @debug = 1 RAISERROR('EXIT: level terakhir, PO final approved, kirim feedback ke pembuat PO', 0, 1) WITH NOWAIT

			-- di luar transaksi; gagal kirim feedback tidak membatalkan approval
			BEGIN TRY
				EXEC mgr.x_send_mail_feedback_po_order
					@rt_entity_cd, @rt_project_no, @rt_doc_no, @rt_trx_type,
					'A', @rt_level_no, @rt_reason, @rt_user_id, @debug
			END TRY
			BEGIN CATCH
				SET @msg = 'Feedback gagal: ' + ERROR_MESSAGE()
				RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
			END CATCH
			RETURN
		END

		-- f. po_orderhd.level_no = level yang sedang ditunggu, yaitu level yang baru dibuka
		UPDATE mgr.po_orderhd
		SET level_no = (SELECT MIN(a.level_no) FROM mgr.po_approver a
						WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no AND a.status = 'O')
		WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no AND order_trx_type = @rt_trx_type

		COMMIT TRANSACTION

		-- QR code bukti approve level ini -> FTP qrcode/{entity}_{order_no}_{level}.png; gagal tidak membatalkan approval
		BEGIN TRY
			EXEC mgr.x_send_qrcode_po_order
				@rt_entity_cd, @rt_project_no, @rt_doc_no, @rt_trx_type,
				@rt_level_no, @rt_user_id, @debug
		END TRY
		BEGIN CATCH
			SET @msg = 'QR code gagal: ' + ERROR_MESSAGE()
			RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
		END CATCH
		-- lanjut ke bagian 2: kirim email ke level yang baru dibuka
	END TRY
	BEGIN CATCH
		IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION
		SET @err_msg = 'Could Not UPDATE PO Order Approval: ' + ERROR_MESSAGE()
		RAISERROR(@err_msg, 16, -1)
		RETURN
	END CATCH
END

-- ======================================================================
-- 2. PENERIMA EMAIL = approver di level terendah yang status 'O' / 'M'
--    ('M' = level terkecil setelah reset Modify, saat diajukan ulang dari awal)
-- ======================================================================
DECLARE @recipients TABLE (
	row_id		int IDENTITY(1,1) PRIMARY KEY,
	user_id		varchar(10),
	level_no	varchar(12),
	email_addr	varchar(255),
	user_name	varchar(255),
	sender		varchar(max),
	sender_addr	varchar(max)
)

-- Data PO (sekali saja): pembuat, keterangan, supplier, nilai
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

INSERT INTO @recipients (user_id, level_no, email_addr, user_name, sender, sender_addr)
SELECT a.authorised_id,
	   CAST(CAST(a.level_no AS int) AS varchar(12)),
	   u.email_add, u.description,
	   -- sender & kontak klarifikasi:
	   --   level pertama -> pembuat PO
	   --   level 2 dst   -> approver di level sebelumnya
	   COALESCE(prev.names, pb.description),
	   COALESCE(prev.emails, pb.email_add)
FROM mgr.po_approver a
LEFT JOIN mgr.security_users u (NOLOCK) ON u.name = a.authorised_id
LEFT JOIN mgr.security_users pb (NOLOCK) ON pb.name = @f_prepared_by
OUTER APPLY (
	SELECT STRING_AGG(CAST(pu.description AS varchar(max)), '; ') AS names,
		   STRING_AGG(CAST(pu.email_add AS varchar(max)), '; ') AS emails
	FROM mgr.po_approver p
	JOIN mgr.security_users pu (NOLOCK) ON pu.name = p.authorised_id
	WHERE p.entity_cd = a.entity_cd AND p.order_no = a.order_no
	  AND p.level_no = (SELECT MAX(x.level_no) FROM mgr.po_approver x
						WHERE x.entity_cd = a.entity_cd AND x.order_no = a.order_no
						  AND x.level_no < a.level_no)
) prev
WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no
  AND a.status IN ('O', 'M')
  AND a.level_no = (SELECT MIN(l.level_no)
					FROM mgr.po_approver l
					WHERE l.entity_cd = a.entity_cd AND l.order_no = a.order_no
					  AND l.status IN ('O', 'M'))

SET @n = @@ROWCOUNT

IF @debug = 1
BEGIN
	SET @msg = CONCAT('Jumlah penerima: ', @n, ' | pembuat PO: ', ISNULL(@f_prepared_by, 'NULL'))
	RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
END

IF @n = 0
BEGIN
	IF @debug = 1 RAISERROR('EXIT: tidak ada approver status O/M', 0, 1) WITH NOWAIT
	RETURN
END

-- Diajukan ulang setelah Modify: level terkecil masih 'M'. Header yang masih 'M' dibuka lagi
-- menjadi 'U' (menunggu approval) dan level_no kembali ke level pertama, supaya link approval di email berlaku
-- (aplikasi menolak link selama po_orderhd.status 'M').
IF EXISTS (SELECT 1 FROM mgr.po_approver
		   WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no AND status = 'M')
BEGIN
	IF @debug = 0
	BEGIN
		UPDATE mgr.po_orderhd
		SET status = 'U',
			level_no = (SELECT MIN(a.level_no) FROM mgr.po_approver a
						WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no AND a.status = 'M')
		WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no AND order_trx_type = @rt_trx_type
		  AND status = 'M'
		SET @rows = @@ROWCOUNT
	END
	ELSE
		SET @rows = (SELECT COUNT(*) FROM mgr.po_orderhd
					 WHERE entity_cd = @rt_entity_cd AND order_no = @rt_doc_no AND order_trx_type = @rt_trx_type
					   AND status = 'M')

	IF @debug = 1
	BEGIN
		SET @msg = CONCAT('Level terkecil M: po_orderhd.status M -> U : ', @rows, ' baris (debug: tidak di-update)')
		RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
	END
END

-- ======================================================================
-- 3. DATA HEADER (sekali saja)
-- ======================================================================
-- URL aplikasi approval - samakan dengan SP x_send_mail_approval_po_request
--SELECT @f_api_mail = api_mail FROM mgr.ar_spec (NOLOCK)
--SET @f_api_mail = 'http://10.10.0.25:7354'
SET @f_api_mail = 'https://apprkemvil.property365.co.id/'
SET @f_api_mail = ISNULL(@f_api_mail, '')
-- buang '/' di akhir URL supaya tidak menjadi //api/... (404)
WHILE RIGHT(@f_api_mail, 1) = '/' SET @f_api_mail = LEFT(@f_api_mail, LEN(@f_api_mail) - 1)
SET @URL = @f_api_mail + '/api/maildata'

SELECT @f_entity_name = entity_name
FROM mgr.cf_entity (NOLOCK) WHERE entity_cd = @rt_entity_cd

-- ---------------- Approver sebelumnya ----------------
SELECT @f_approve_exist = ISNULL(STRING_AGG(CAST(ISNULL(u.description, a.authorised_id) AS varchar(max)), '; ')
							WITHIN GROUP (ORDER BY a.level_no), 'EMPTY')
FROM mgr.po_approver a
LEFT JOIN mgr.security_users u (NOLOCK) ON u.name = a.authorised_id
WHERE a.entity_cd = @rt_entity_cd AND a.order_no = @rt_doc_no
  AND a.status = 'A'

IF @debug = 1
BEGIN
	SET @msg = CONCAT('URL=', @URL, ' | entity_name=', @f_entity_name, ' | approve_exist=', @f_approve_exist,
					  ' | amount=', @f_currency_cd, ' ', @f_amount, ' | supplier=', @f_supplier_name)
	RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
END

-- ======================================================================
-- 4. KIRIM EMAIL (1 objek OLE dipakai ulang untuk semua penerima)
-- ======================================================================
DECLARE @log TABLE (
	ResponseText	varchar(8000),
	HrResult		int,
	HttpStatus		int,
	LevelNo			varchar(12),
	UserId			varchar(10),
	OleError		varchar(2000),
	SentOk			bit
)

IF @debug = 0
BEGIN
	EXEC @hr = sp_OACreate 'MSXML2.ServerXMLHTTP.6.0', @Object OUT
	SET @err = @@ERROR
	IF @err <> 0
	BEGIN
		-- approval sudah ter-commit; ini hanya gagal kirim email
		RAISERROR('Error Validating URL (OLE Automation)', 16, -1)
		RETURN
	END

	IF @hr = 0
		EXEC sp_OAMethod @Object, 'setTimeouts', NULL, 10000, 10000, 30000, 60000
	ELSE
		EXEC sp_OAGetErrorInfo NULL, @ole_src OUT, @ole_desc OUT
END

WHILE @i <= @n
BEGIN
	IF @Object IS NOT NULL
		SELECT @hr = 0, @http_status = NULL, @ResponseText = NULL, @ole_src = NULL, @ole_desc = NULL

	SET @Body = (
		SELECT
			'PoOrder'								AS module,
			ISNULL(@rt_entity_cd, '')				AS entity_cd,
			ISNULL(@rt_project_no, '')				AS project_no,
			ISNULL(@rt_doc_no, '')					AS doc_no,
			ISNULL(@rt_trx_type, '')				AS trx_type,
			ISNULL(r.level_no, '')					AS level_no,
			ISNULL(r.user_id, '')					AS user_id,
			ISNULL(r.sender, '')					AS sender,
			ISNULL(r.sender_addr, '')				AS sender_addr,
			ISNULL(@f_entity_name, '')				AS entity_name,
			ISNULL(r.email_addr, '')				AS email_addr,
			ISNULL(@f_descs, '')					AS descs,
			ISNULL(@f_supplier_name, '')			AS supplier_name,
			ISNULL(LTRIM(RTRIM(@f_currency_cd)), '')	AS currency_cd,
			ISNULL(@f_amount, '')					AS amount,
			ISNULL(r.user_name, '')					AS user_name,
			@f_approve_exist						AS approve_exist,
			ISNULL(r.sender, '')					AS clarify_user,
			ISNULL(r.sender_addr, '')				AS clarify_email,
			ISNULL(@rt_reason, '')					AS reason
		FROM @recipients r
		WHERE r.row_id = @i
		FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
	)

	IF @debug = 1
	BEGIN
		SET @msg = CONCAT('---- BODY ', @i, '/', @n, ' (', LEN(@Body), ' char) ----')
		RAISERROR('%s', 0, 1, @msg) WITH NOWAIT
		-- PRINT maks 4000 char nvarchar -> dipotong per 4000 supaya keluar semua
		SET @p = 1
		WHILE @p <= LEN(@Body)
		BEGIN
			PRINT SUBSTRING(@Body, @p, 4000)
			SET @p += 4000
		END
	END
	ELSE
	BEGIN
		IF @hr = 0
		BEGIN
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
		END

		INSERT INTO @log
		SELECT ISNULL(@ResponseText, 'NULL'), @hr, @http_status, r.level_no, r.user_id, @ole_desc,
			   CASE WHEN @hr = 0 AND (@ResponseText LIKE 'Email berhasil dikirim ke: %'
								   OR @ResponseText LIKE 'Email has already been sent to: %')
					THEN 1 ELSE 0 END
		FROM @recipients r WHERE r.row_id = @i
	END

	SET @i += 1
END

IF @Object IS NOT NULL EXEC sp_OADestroy @Object

IF @debug = 0
	SELECT ResponseText, HrResult, HttpStatus, LevelNo, UserId, OleError, SentOk
	FROM @log

RETURN
GO
