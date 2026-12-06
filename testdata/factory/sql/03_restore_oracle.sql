-- unbak Backup Factory v0 (P0 / W0.2)
-- Restores p0_xpress.bak into a fresh database [unbak_p0_oracle] so canonical
-- oracle exports are always produced from the restored backup (docs/plan/06-testing.md §6.1).

SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET NOCOUNT ON;
GO

USE [master];
GO

IF DB_ID(N'unbak_p0_oracle') IS NOT NULL
BEGIN
    ALTER DATABASE [unbak_p0_oracle] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
    DROP DATABASE [unbak_p0_oracle];
END;
GO

RESTORE DATABASE [unbak_p0_oracle]
    FROM DISK = N'/var/opt/mssql/backup/p0_xpress.bak'
    WITH
        MOVE N'unbak_p0_factory'     TO N'/var/opt/mssql/data/unbak_p0_oracle.mdf',
        MOVE N'unbak_p0_factory_log' TO N'/var/opt/mssql/data/unbak_p0_oracle_log.ldf',
        REPLACE,
        CHECKSUM,
        RECOVERY;
GO

-- Verify restored row counts match source database
DECLARE @src_matrix INT, @dst_matrix INT;
DECLARE @src_patients INT, @dst_patients INT;

SELECT @src_matrix   = COUNT(*) FROM [unbak_p0_factory].dbo.p0_types_matrix;
SELECT @dst_matrix   = COUNT(*) FROM [unbak_p0_oracle].dbo.p0_types_matrix;
SELECT @src_patients = COUNT(*) FROM [unbak_p0_factory].dbo.p0_synthetic_patients;
SELECT @dst_patients = COUNT(*) FROM [unbak_p0_oracle].dbo.p0_synthetic_patients;

IF @src_matrix <> @dst_matrix OR @dst_matrix <> 30
BEGIN
    RAISERROR('Row count mismatch for p0_types_matrix: src=%d dst=%d', 16, 1, @src_matrix, @dst_matrix);
END;

IF @src_patients <> @dst_patients OR @dst_patients <> 50
BEGIN
    RAISERROR('Row count mismatch for p0_synthetic_patients: src=%d dst=%d', 16, 1, @src_patients, @dst_patients);
END;
GO
