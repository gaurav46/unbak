-- unbak Backup Factory v0 (P0 / W0.2)
-- Creates database [unbak_p0_factory] with deterministic, 100% synthetic data
-- covering all P0 SQL Server types and synthetic healthcare rows with planted
-- canary values for leak-scanner verification.
--
-- NON-NEGOTIABLE (ADR 0009): Zero real PHI/PII, zero internal names.
-- All SSNs use the SSA-invalid 900-xx-xxxx prefix; all emails use RFC 2606
-- .invalid domains.

SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET NOCOUNT ON;
GO

USE [master];
GO

IF DB_ID(N'unbak_p0_factory') IS NOT NULL
BEGIN
    ALTER DATABASE [unbak_p0_factory] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
    DROP DATABASE [unbak_p0_factory];
END;
GO

CREATE DATABASE [unbak_p0_factory]
ON PRIMARY (
    NAME = N'unbak_p0_factory',
    FILENAME = N'/var/opt/mssql/data/unbak_p0_factory.mdf',
    SIZE = 8MB,
    MAXSIZE = 256MB,
    FILEGROWTH = 8MB
)
LOG ON (
    NAME = N'unbak_p0_factory_log',
    FILENAME = N'/var/opt/mssql/data/unbak_p0_factory_log.ldf',
    SIZE = 8MB,
    MAXSIZE = 128MB,
    FILEGROWTH = 8MB
);
GO

ALTER DATABASE [unbak_p0_factory] SET RECOVERY SIMPLE;
ALTER DATABASE [unbak_p0_factory] SET PAGE_VERIFY CHECKSUM;
GO

USE [unbak_p0_factory];
GO

-- ============================================================================
-- Table 1: dbo.p0_types_matrix
-- Covers every P0 SQL Server fixed-length and variable-length data type with
-- normal values, NULL bitmap patterns, boundary values, Unicode BMP, and
-- binary edge bytes.
-- ============================================================================
CREATE TABLE dbo.p0_types_matrix (
    id                 INT              NOT NULL PRIMARY KEY,
    col_bit            BIT              NULL,
    col_tinyint        TINYINT          NULL,
    col_smallint       SMALLINT         NULL,
    col_int            INT              NULL,
    col_bigint         BIGINT           NULL,
    col_real           REAL             NULL,
    col_float          FLOAT            NULL,
    col_decimal        DECIMAL(18, 4)   NULL,
    col_numeric        NUMERIC(10, 2)   NULL,
    col_money          MONEY            NULL,
    col_smallmoney     SMALLMONEY       NULL,
    col_char           CHAR(10)         NULL,
    col_varchar        VARCHAR(100)     NULL,
    col_nchar          NCHAR(8)         NULL,
    col_nvarchar       NVARCHAR(100)    NULL,
    col_binary         BINARY(16)       NULL,
    col_varbinary      VARBINARY(64)    NULL,
    col_uuid           UNIQUEIDENTIFIER NULL,
    col_date           DATE             NULL,
    col_time           TIME(7)          NULL,
    col_datetime       DATETIME         NULL,
    col_smalldatetime  SMALLDATETIME    NULL,
    col_datetime2      DATETIME2(6)     NULL
);
GO

-- Rows 1..10: Normal deterministic values across all columns
INSERT INTO dbo.p0_types_matrix (
    id, col_bit, col_tinyint, col_smallint, col_int, col_bigint,
    col_real, col_float, col_decimal, col_numeric, col_money, col_smallmoney,
    col_char, col_varchar, col_nchar, col_nvarchar,
    col_binary, col_varbinary, col_uuid,
    col_date, col_time, col_datetime, col_smalldatetime, col_datetime2
)
VALUES
(
    1, 1, 1, 100, 10000, 10000000001,
    CAST(1.25 AS REAL), CAST(1.25 AS FLOAT), 12345.6789, 1234.56, 100.2500, 12.3400,
    'alpha', 'row-01-varchar', N'alpha', N'row-01-nvarchar',
    0x0102030405060708090A0B0C0D0E0F10, 0xDEADBEEF,
    '01020304-0506-0708-090A-0B0C0D0E0F10',
    '2026-01-15', '08:15:30.1234567', '2026-01-15T08:15:30.123', '2026-01-15T08:15:00', '2026-01-15T08:15:30.123456'
),
(
    2, 0, 2, -200, -20000, -20000000002,
    CAST(-2.5 AS REAL), CAST(-2.75 AS FLOAT), -98765.4321, -9876.54, -250.7500, -45.6700,
    'bravo', 'row-02-varchar', N'bravo', N'row-02-nvarchar',
    0x1112131415161718191A1B1C1D1E1F20, 0xCAFEBABE0102,
    '11121314-1516-1718-191A-1B1C1D1E1F20',
    '2026-02-20', '14:30:45.7654321', '2026-02-20T14:30:45.767', '2026-02-20T14:31:00', '2026-02-20T14:30:45.765432'
),
(
    3, 1, 15, 1024, 65536, 4294967296,
    CAST(3.5 AS REAL), CAST(3.141592653589793 AS FLOAT), 314159.2654, 31415.93, 9999.9999, 999.9999,
    'charlie', 'short', N'charlie', N'unicode-ok',
    0x2122232425262728292A2B2C2D2E2F30, 0x0102030405060708,
    '21222324-2526-2728-292A-2B2C2D2E2F30',
    '2025-07-04', '23:00:00.0000001', '2025-07-04T23:00:00.003', '2025-07-04T23:00:00', '2025-07-04T23:00:00.000001'
),
(
    4, 0, 42, -4096, 123456789, -9876543210123,
    CAST(0.125 AS REAL), CAST(2.718281828459045 AS FLOAT), 42.0001, 42.01, 0.0001, 0.0001,
    'delta00004', 'medium length synthetic varchar value for row 4', N'delta004', N'medium synthetic nvarchar row 4',
    0x3132333435363738393A3B3C3D3E3F40, 0xA0B0C0D0E0F0,
    '31323334-3536-3738-393A-3B3C3D3E3F40',
    '2024-02-29', '12:00:00.5000000', '2024-02-29T12:00:00.500', '2024-02-29T12:00:00', '2024-02-29T12:00:00.500000'
),
(
    5, 1, 100, 12345, -555555, 555555555555,
    CAST(-100.75 AS REAL), CAST(1000000.000001 AS FLOAT), 1000000.0005, 50000.50, 123456.7891, 12345.6789,
    'echo', 'row-05', N'echo', N'row-05-nv',
    0x4142434445464748494A4B4C4D4E4F50, 0x41424344,
    '41424344-4546-4748-494A-4B4C4D4E4F50',
    '2020-12-31', '06:45:12.0102030', '2020-12-31T06:45:12.010', '2020-12-31T06:45:00', '2020-12-31T06:45:12.010203'
),
(
    6, 0, 127, -128, 32768, -32769,
    CAST(65536.0 AS REAL), CAST(-65536.5 AS FLOAT), 0.1234, 0.12, 1.5000, -1.5000,
    'foxtrot', 'row-06-varchar', N'foxtrot', N'row-06-nvarchar',
    0x5152535455565758595A5B5C5D5E5F60, 0x55AA55AA55AA55AA,
    '51525354-5556-5758-595A-5B5C5D5E5F60',
    '2019-06-15', '17:22:33.3333333', '2019-06-15T17:22:33.333', '2019-06-15T17:22:00', '2019-06-15T17:22:33.333333'
),
(
    7, 1, 128, 256, -1048576, 1099511627776,
    CAST(0.0009765625 AS REAL), CAST(0.00000095367431640625 AS FLOAT), 7777777.7777, 777777.77, 77777.7777, 7777.7777,
    'golf', 'row-07-varchar', N'golf', N'row-07-nvarchar',
    0x6162636465666768696A6B6C6D6E6F70, 0x07,
    '61626364-6566-6768-696A-6B6C6D6E6F70',
    '2015-03-01', '01:02:03.0040050', '2015-03-01T01:02:03.003', '2015-03-01T01:02:00', '2015-03-01T01:02:03.004005'
),
(
    8, 0, 200, -10000, 999999999, -999999999999,
    CAST(-0.5 AS REAL), CAST(1.0E+20 AS FLOAT), -88888888.8888, -8888888.88, -88888.8888, -8888.8888,
    'hotel', 'row-08-varchar', N'hotel', N'row-08-nvarchar',
    0x7172737475767778797A7B7C7D7E7F80, 0x807F00FF,
    '71727374-7576-7778-797A-7B7C7D7E7F80',
    '2010-10-10', '10:10:10.1010101', '2010-10-10T10:10:10.100', '2010-10-10T10:10:00', '2010-10-10T10:10:10.101010'
),
(
    9, 1, 250, 30000, -2000000000, 8000000000000000000,
    CAST(1.0E+10 AS REAL), CAST(-1.0E-12 AS FLOAT), 99999999999.9999, 9999999.99, 500000.0000, 50000.0000,
    'india', 'row-09-varchar', N'india', N'row-09-nvarchar',
    0x8182838485868788898A8B8C8D8E8F90, 0x09080706050403020100,
    '81828384-8586-8788-898A-8B8C8D8E8F90',
    '2000-01-01', '00:00:01.0000000', '2000-01-01T00:00:01.000', '2000-01-01T00:00:00', '2000-01-01T00:00:01.000000'
),
(
    10, 0, 254, -30000, 2000000000, -8000000000000000000,
    CAST(-1.0E-10 AS REAL), CAST(42.5 AS FLOAT), -1.0000, -1.00, -0.0001, -0.0001,
    'juliet', 'row-10-varchar', N'juliet', N'row-10-nvarchar',
    0x9192939495969798999A9B9C9D9E9FA0, 0xFEEDFACE,
    '91929394-9596-9798-999A-9B9C9D9E9FA0',
    '2026-12-06', '21:08:27.6543210', '2026-12-06T21:08:27.653', '2026-12-06T21:08:00', '2026-12-06T21:08:27.654321'
),

-- Row 11: All nullable columns NULL (exhaustive NULL bitmap check)
(
    11, NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL,
    NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, NULL
),

-- Row 12: Alternating NULLs (odd nullable columns NULL, even non-NULL)
(
    12, NULL, 12, NULL, 1200, NULL,
    CAST(12.5 AS REAL), NULL, 12.3400, NULL, 12.0000, NULL,
    'even12', NULL, N'even12', NULL,
    0x12121212121212121212121212121212, NULL, '12121212-1212-1212-1212-121212121212',
    NULL, '12:12:12.1212121', NULL, '2026-06-12T12:12:00', NULL
),

-- Row 13: Alternating NULLs inverted (even nullable columns NULL, odd non-NULL)
(
    13, 1, NULL, -130, NULL, 13000000000,
    NULL, CAST(-13.25 AS FLOAT), NULL, -13.13, NULL, -13.1300,
    NULL, 'odd-13-varchar', NULL, N'odd-13-nvarchar',
    NULL, 0x13131313, NULL,
    '2026-06-13', NULL, '2026-06-13T13:13:13.130', NULL, '2026-06-13T13:13:13.131313'
),

-- Row 14: Fixed-length columns non-NULL, ALL variable-length columns NULL
(
    14, 0, 14, 140, 1400, 14000,
    CAST(14.0 AS REAL), CAST(14.0 AS FLOAT), 14.0000, 14.00, 14.0000, 14.0000,
    'fixed14', NULL, N'fixed14', NULL,
    0x14141414141414141414141414141414, NULL, '14141414-1414-1414-1414-141414141414',
    '2026-06-14', '14:14:14.0000000', '2026-06-14T14:14:14.000', '2026-06-14T14:14:00', '2026-06-14T14:14:14.000000'
),

-- Row 15: ALL fixed-length nullable columns NULL, ALL variable-length columns non-NULL
(
    15, NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL,
    NULL, 'only-var-varchar-15', NULL, N'only-var-nvarchar-15',
    NULL, 0x1515151515151515, NULL,
    NULL, NULL, NULL, NULL, NULL
),

-- Row 16: Minimum boundary values & empty strings / 0-byte varbinary
(
    16, 0, 0, -32768, -2147483648, -9223372036854775808,
    CAST(-3.402823E+38 AS REAL), CAST(-1.79E+308 AS FLOAT),
    -99999999999999.9999, -99999999.99, -922337203685477.5808, -214748.3648,
    '', '', N'', N'',
    0x00000000000000000000000000000000, 0x,
    '00000000-0000-0000-0000-000000000000',
    '0001-01-01', '00:00:00.0000000', '1753-01-01T00:00:00.000', '1900-01-01T00:00:00', '0001-01-01T00:00:00.000000'
),

-- Row 17: Maximum boundary values & full-length strings
(
    17, 1, 255, 32767, 2147483647, 9223372036854775807,
    CAST(3.402823E+38 AS REAL), CAST(1.79E+308 AS FLOAT),
    99999999999999.9999, 99999999.99, 922337203685477.5807, 214748.3647,
    'ZZZZZZZZZZ', REPLICATE('A', 100), N'ΩΩΩΩΩΩΩΩ', REPLICATE(N'Ж', 100),
    0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF,
    0x00FF01FE02FD03FC04FB05FA06F907F808F709F60AF50BF40CF30DF20EF10FF010EF11EE12ED13EC14EB15EA16E917E818E719E61AE51BE41CE31DE21EE11FE0,
    'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
    '9999-12-31', '23:59:59.9999999', '9999-12-31T23:59:59.997', '2079-06-06T23:59:00', '9999-12-31T23:59:59.999999'
),

-- Row 18: Zeros & classic epoch dates (1900-01-01, 1970-01-01)
(
    18, 0, 0, 0, 0, 0,
    CAST(0.0 AS REAL), CAST(0.0 AS FLOAT), 0.0000, 0.00, 0.0000, 0.0000,
    '0', '0', N'0', N'0',
    0x00000000000000000000000000000001, 0x00,
    '00000000-0000-0000-0000-000000000001',
    '1900-01-01', '00:00:00.0000000', '1900-01-01T00:00:00.000', '1900-01-01T00:00:00', '1970-01-01T00:00:00.000000'
),

-- Row 19: Unix epoch 1970-01-01 & small negative fractions
(
    19, 1, 1, -1, -1, -1,
    CAST(-0.0001220703125 AS REAL), CAST(-0.0000000001 AS FLOAT), -0.0001, -0.01, -0.0001, -0.0001,
    'epoch1970', 'unix-epoch-1970', N'epoch70', N'unix-epoch-1970',
    0x19700101000000001970010100000000, 0xFF,
    '19700101-0000-4000-8000-000000000000',
    '1970-01-01', '00:00:00.0000001', '1970-01-01T00:00:00.000', '1970-01-01T00:00:00', '1970-01-01T00:00:00.000001'
),

-- Row 20: Whitespace edge cases (single space, leading/trailing spaces)
(
    20, 0, 20, 20, 20, 20,
    CAST(20.0 AS REAL), CAST(20.0 AS FLOAT), 20.0000, 20.00, 20.0000, 20.0000,
    ' ', ' ', N' ', N' ',
    0x20202020202020202020202020202020, 0x20,
    '20202020-2020-2020-2020-202020202020',
    '2026-12-06', '00:00:00.1000000', '2026-12-06T00:00:00.100', '2026-12-06T00:00:00', '2026-12-06T00:00:00.100000'
),

-- Row 21: Multi-byte Unicode BMP (Latin accented, Greek, CJK, Cyrillic, Hangul)
(
    21, 1, 21, 210, 2100, 21000,
    CAST(21.5 AS REAL), CAST(21.5 AS FLOAT), 21.2100, 21.21, 21.2100, 21.2100,
    '  lead  ', '  leading and trailing spaces  ', N'Café Ω  ', N'Café Ω 日本語 한국어 Ελληνικά Кириллица',
    0x00FF01FE7F8055AA123456789ABCDEF0, 0x00FF01FE7F8055AA,
    'A1B2C3D4-E5F6-4789-ABCD-EF0123456789',
    '2026-12-06', '09:08:07.6543219', '2026-12-06T09:08:07.653', '2026-12-06T09:08:00', '2026-12-06T09:08:07.654321'
),

-- Row 22: Special ASCII & JSON-escape characters (quotes, backslashes, tabs, newlines)
(
    22, 0, 22, -220, -2200, -22000,
    CAST(-22.25 AS REAL), CAST(-22.125 AS FLOAT), -22.2222, -22.22, -22.2222, -22.2222,
    'a"b\c/d', 'quote"backslash\tab' + CHAR(9) + 'lf' + CHAR(10) + 'cr' + CHAR(13) + 'end',
    N'a"b\c/d', N'quote"backslash\tab' + NCHAR(9) + N'lf' + NCHAR(10) + N'€£¥',
    0x000102030405060708090A0B0C0D0E0F, 0x00090A0D225C7F80FF,
    '0F0E0D0C-0B0A-0908-0706-050403020100',
    '2023-08-19', '18:45:00.0000099', '2023-08-19T18:45:00.000', '2023-08-19T18:45:00', '2023-08-19T18:45:00.000099'
),

-- Row 23: Binary edge bytes & pre-1900 datetime (negative day offset in SQL Server DATETIME)
(
    23, 1, 23, 2300, 230000, 23000000,
    CAST(0.0625 AS REAL), CAST(0.03125 AS FLOAT), 10000000000000.0001, 10000000.01, 1000000000.0001, 100000.0001,
    'pre1900', 'negative-datetime-day-offset', N'pre1900', N'pre-1900-date-test',
    0x80000000000000000000000000000001, 0x00000000FFFFFFFF00000000,
    '80000000-0000-0000-0000-000000000001',
    '1850-05-15', '05:06:07.8901234', '1850-05-15T05:06:07.890', '1900-01-01T00:01:00', '1850-05-15T05:06:07.890123'
),

-- Row 24: Decimal sign/scale edge cases & datetime 1/300s tick boundaries
(
    24, 0, 24, -2400, -240000, -24000000,
    CAST(123456.75 AS REAL), CAST(123456789.125 AS FLOAT), 0.0001, 0.01, 0.0004, 0.0004,
    'ticks', 'datetime-300hz-ticks', N'ticks', N'time-precision-check',
    0xABCDEF0123456789FEDCBA9876543210, 0x000102030405060708090A0B0C0D0E0F10,
    'ABCDEF01-2345-6789-FEDC-BA9876543210',
    '1999-12-31', '23:59:59.1234567', '1999-12-31T23:59:59.993', '1999-12-31T23:59:00', '1999-12-31T23:59:59.987654'
),

-- Row 25: Single-character strings, 1-byte binary, midnight boundaries
(
    25, 1, 25, 255, 65535, 4294967295,
    CAST(-1.0 AS REAL), CAST(1.0 AS FLOAT), 1.0000, 1.00, 1.0000, 1.0000,
    'X', 'x', N'Я', N'中',
    0x0000000000000000FFFFFFFFFFFFFFFF, 0x7F,
    '00010203-0405-0607-0809-0A0B0C0D0E0F',
    '2026-12-06', '00:00:00.0000000', '2026-12-06T00:00:00.000', '2026-12-06T00:00:00', '2026-12-06T00:00:00.000000'
),

-- Rows 26..30: Additional mixed rows (bit packing, mixed NULLs, varied var widths)
(
    26, 0, 64, 16384, 1073741824, 4611686018427387904,
    CAST(2.0 AS REAL), CAST(2.0 AS FLOAT), 64.0625, 64.06, 64.0625, 64.0625,
    'pow2', 'powers-of-two-row-26', N'pow2', N'powers-of-two-26',
    0x01000200040008001000200040008000, 0x0102040810204080,
    '01000200-0400-0800-1000-200040008000',
    '2038-01-19', '03:14:07.0000000', '2038-01-19T03:14:07.000', '2038-01-19T03:14:00', '2038-01-19T03:14:07.000000'
),
(
    27, 1, 65, -16384, -1073741824, -4611686018427387904,
    CAST(-2.0 AS REAL), CAST(-2.0 AS FLOAT), -64.0625, -64.06, -64.0625, -64.0625,
    'negpow2', NULL, N'negpow2', N'mixed-null-varchar-only',
    0xFEFFFDFCFBFFF7FFEFFFDFFFBFFF7FFF, 0xFEFCF8F0E0C08000,
    'FEFFFDFC-FBFF-F7FF-EFFF-DFFFBFFF7FFF',
    '2038-01-19', '03:14:08.0000001', '2038-01-19T03:14:08.000', '2038-01-19T03:14:00', '2038-01-19T03:14:08.000001'
),
(
    28, 0, 128, 0, NULL, 9007199254740993,
    CAST(0.5 AS REAL), CAST(9007199254740992.0 AS FLOAT), 99999999999999.0000, NULL, 100000000000000.0000, 200000.0000,
    'int53plus', 'js-max-safe-int-plus-one', N'int53+', NULL,
    0x28282828282828282828282828282828, 0x28,
    '28282828-2828-2828-2828-282828282828',
    '2050-06-30', '16:20:40.5060708', '2050-06-30T16:20:40.507', '2050-06-30T16:20:00', '2050-06-30T16:20:40.506070'
),
(
    29, 1, 199, 19999, 1999999, -9007199254740993,
    NULL, CAST(0.0001 AS FLOAT), -500.5005, 500.50, -500.5005, 500.5005,
    NULL, 'varchar-with-null-char', N'nchar29', N'nvarchar-row-29',
    NULL, 0x292929, '29292929-2929-2929-2929-292929292929',
    '2079-06-06', '23:59:00.0000000', '2079-06-06T23:59:00.000', '2079-06-06T23:59:00', '2079-06-06T23:59:00.000000'
),
(
    30, 0, 30, 300, 3000, 30000000000,
    CAST(30.75 AS REAL), CAST(30.875 AS FLOAT), 30.3030, 30.30, 30.3030, 30.3030,
    'row30end', 'final-deterministic-matrix-row-30', N'end30', N'final-row-30-Ω-終',
    0x303132333435363738393A3B3C3D3E3F, 0x30313233343536373839,
    '30313233-3435-3637-3839-3A3B3C3D3E3F',
    '2026-12-06', '23:59:59.9999990', '2026-12-06T23:59:59.997', '2026-12-06T23:59:00', '2026-12-06T23:59:59.999999'
);
GO

-- ============================================================================
-- Table 2: dbo.p0_synthetic_patients
-- 50 deterministic synthetic healthcare rows.
-- Rows 1..5 are planted canaries (900-00-0001..0005, CANARY-MRN-00001..00005,
-- canary1..5@synthetic.invalid) for leak-scanner verification.
-- Rows 6..50 are deterministic synthetic patients with varied NULLs, Unicode
-- names, and shared member_id values for FK join-preservation tests.
-- ============================================================================
CREATE TABLE dbo.p0_synthetic_patients (
    patient_id  INT           NOT NULL PRIMARY KEY,
    member_id   INT           NOT NULL,
    first_name  NVARCHAR(50)  NOT NULL,
    last_name   NVARCHAR(50)  NOT NULL,
    dob         DATE          NOT NULL,
    ssn         CHAR(11)      NULL,
    mrn         VARCHAR(20)   NOT NULL,
    email       VARCHAR(100)  NULL,
    zip_code    VARCHAR(10)   NULL,
    notes       VARCHAR(200)  NULL,
    created_at  DATETIME2(6)  NOT NULL
);
GO

-- Rows 1..5: Planted canary PHI records (100% synthetic, invalid SSNs, RFC 2606 .invalid emails)
INSERT INTO dbo.p0_synthetic_patients (
    patient_id, member_id, first_name, last_name, dob, ssn, mrn, email, zip_code, notes, created_at
)
VALUES
(1, 90001, N'CanaryAlpha',   N'SyntheticOne',   '1971-01-11', '900-00-0001', 'CANARY-MRN-00001', 'canary1@synthetic.invalid', '00001', 'Planted canary 1 for leak-scanner verification', '2026-01-01T08:00:01.000001'),
(2, 90002, N'CanaryBravo',   N'SyntheticTwo',   '1972-02-12', '900-00-0002', 'CANARY-MRN-00002', 'canary2@synthetic.invalid', '00002', 'Planted canary 2 for leak-scanner verification', '2026-01-01T08:00:02.000002'),
(3, 90003, N'CanaryCharlie', N'SyntheticThree', '1973-03-13', '900-00-0003', 'CANARY-MRN-00003', 'canary3@synthetic.invalid', '00003', 'Planted canary 3 for leak-scanner verification', '2026-01-01T08:00:03.000003'),
(4, 90004, N'CanaryDelta',   N'SyntheticFour',  '1974-04-14', '900-00-0004', 'CANARY-MRN-00004', 'canary4@synthetic.invalid', '00004', 'Planted canary 4 for leak-scanner verification', '2026-01-01T08:00:04.000004'),
(5, 90005, N'CanaryEcho',    N'SyntheticFive',  '1975-05-15', '900-00-0005', 'CANARY-MRN-00005', 'canary5@synthetic.invalid', '00005', 'Planted canary 5 for leak-scanner verification', '2026-01-01T08:00:05.000005');
GO

-- Rows 6..50: Deterministic generated synthetic patients
WITH nums AS (
    SELECT 6 AS n
    UNION ALL
    SELECT n + 1 FROM nums WHERE n < 50
)
INSERT INTO dbo.p0_synthetic_patients (
    patient_id, member_id, first_name, last_name, dob, ssn, mrn, email, zip_code, notes, created_at
)
SELECT
    n AS patient_id,
    -- Pair every 5th patient onto a shared member_id to exercise FK join stability
    CASE WHEN n % 5 = 0 THEN 10000 + (n - 1) ELSE 10000 + n END AS member_id,
    CASE
        WHEN n = 10 THEN N'Renée'
        WHEN n = 20 THEN N'Sōta'
        WHEN n = 30 THEN N'Łukasz'
        WHEN n = 40 THEN N'Søren'
        ELSE N'SynthFirst' + RIGHT(N'00' + CAST(n AS NVARCHAR(2)), 2)
    END AS first_name,
    CASE
        WHEN n = 10 THEN N'Müller-Synth'
        WHEN n = 20 THEN N'Takahashi-Synth'
        WHEN n = 30 THEN N'Kowalski-Synth'
        WHEN n = 40 THEN N'Lindqvist-Synth'
        ELSE N'SynthLast' + RIGHT(N'00' + CAST(n AS NVARCHAR(2)), 2)
    END AS last_name,
    DATEADD(DAY, (n * 389) % 25000, CAST('1945-01-01' AS DATE)) AS dob,
    CASE
        WHEN n % 7 = 0 THEN NULL
        ELSE '900-' + RIGHT('00' + CAST((n % 40) + 10 AS VARCHAR(2)), 2) + '-' + RIGHT('0000' + CAST(n AS VARCHAR(4)), 4)
    END AS ssn,
    'SYN-MRN-' + RIGHT('00000' + CAST(n AS VARCHAR(5)), 5) AS mrn,
    CASE
        WHEN n % 9 = 0 THEN NULL
        ELSE 'patient' + RIGHT('00' + CAST(n AS VARCHAR(2)), 2) + '@synthetic.invalid'
    END AS email,
    CASE
        WHEN n % 11 = 0 THEN NULL
        WHEN n % 4 = 0 THEN '001' + RIGHT('00' + CAST(n AS VARCHAR(2)), 2) + '-0001'
        ELSE '001' + RIGHT('00' + CAST(n AS VARCHAR(2)), 2)
    END AS zip_code,
    CASE
        WHEN n % 8 = 0 THEN NULL
        WHEN n % 13 = 0 THEN ''
        ELSE 'Synthetic patient record #' + CAST(n AS VARCHAR(3)) + ' (non-production test data)'
    END AS notes,
    DATEADD(
        MICROSECOND,
        n * 1001,
        DATEADD(MINUTE, n * 17, CAST('2026-01-01T08:00:00.000000' AS DATETIME2(6)))
    ) AS created_at
FROM nums
OPTION (MAXRECURSION 100);
GO
