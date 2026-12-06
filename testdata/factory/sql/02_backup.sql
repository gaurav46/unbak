-- unbak Backup Factory v0 (P0 / W0.2)
-- Flushes dirty pages, takes NONE and XPRESS full backups with CHECKSUM,
-- verifies both backups, and logs allocation diagnostics.

SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET NOCOUNT ON;
GO

USE [unbak_p0_factory];
GO

CHECKPOINT;
GO

BACKUP DATABASE [unbak_p0_factory]
    TO DISK = N'/var/opt/mssql/backup/p0_none.bak'
    WITH FORMAT, INIT, NO_COMPRESSION, CHECKSUM,
         NAME = N'unbak-p0-none';
GO

BACKUP DATABASE [unbak_p0_factory]
    TO DISK = N'/var/opt/mssql/backup/p0_xpress.bak'
    WITH FORMAT, INIT, COMPRESSION, CHECKSUM,
         NAME = N'unbak-p0-xpress';
GO

RESTORE VERIFYONLY
    FROM DISK = N'/var/opt/mssql/backup/p0_none.bak'
    WITH CHECKSUM;
GO

RESTORE VERIFYONLY
    FROM DISK = N'/var/opt/mssql/backup/p0_xpress.bak'
    WITH CHECKSUM;
GO

-- Diagnostic summary for decoder verification (stdout only)
SELECT
    SCHEMA_NAME(t.schema_id) AS schema_name,
    t.name                   AS table_name,
    t.object_id,
    p.partition_id,
    p.hobt_id,
    p.rows                   AS row_count,
    au.allocation_unit_id,
    au.type_desc             AS alloc_type,
    au.total_pages,
    au.used_pages,
    au.data_pages
FROM sys.tables AS t
INNER JOIN sys.partitions AS p
    ON p.object_id = t.object_id AND p.index_id IN (0, 1)
INNER JOIN sys.allocation_units AS au
    ON au.container_id = p.hobt_id
WHERE t.name IN (N'p0_types_matrix', N'p0_synthetic_patients')
ORDER BY t.name, au.type;
GO

SELECT
    t.name                                AS table_name,
    c.column_id,
    c.name                                AS column_name,
    ty.name                               AS sql_type,
    c.system_type_id,
    c.max_length,
    c.precision,
    c.scale,
    c.is_nullable
FROM sys.tables AS t
INNER JOIN sys.columns AS c
    ON c.object_id = t.object_id
INNER JOIN sys.types AS ty
    ON ty.user_type_id = c.user_type_id
WHERE t.name IN (N'p0_types_matrix', N'p0_synthetic_patients')
ORDER BY t.name, c.column_id;
GO

SELECT
    OBJECT_NAME(pa.object_id) AS table_name,
    pa.index_id,
    pa.allocation_unit_type_desc,
    pa.allocated_page_file_id,
    pa.allocated_page_page_id,
    pa.page_type,
    pa.page_type_desc,
    pa.is_allocated
FROM sys.dm_db_database_page_allocations(
    DB_ID(N'unbak_p0_factory'), NULL, NULL, NULL, N'DETAILED'
) AS pa
WHERE OBJECT_NAME(pa.object_id) IN (N'p0_types_matrix', N'p0_synthetic_patients')
  AND pa.is_allocated = 1
ORDER BY OBJECT_NAME(pa.object_id), pa.allocated_page_file_id, pa.allocated_page_page_id;
GO
