/**
 * DDL の解析を確かめる SQL。ddl-parser.test.ts が解析し、mysql-real.verify.test.ts が本物の MySQL 8.4 で実行する。
 * - valid: MySQL で実行できる DDL。setup は前もって実行する SQL（参照する表など）
 * - invalid: どの sql_mode でも MySQL が構文の誤り（ERROR 1064）にする DDL。errorIncludes はこのツールのエラー文に入る語
 */
export interface DdlValidSample {
  name: string;
  sql: string;
  setup?: string;
}

export interface DdlInvalidSample {
  name: string;
  sql: string;
  setup?: string;
  errorIncludes: string;
}

import { DDL_SAMPLE_SQL } from '../ddl-parser';

const PARENT = 'CREATE TABLE parent (id INT PRIMARY KEY, code VARCHAR(10) UNIQUE);';
const USERS =
  'CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(50), email VARCHAR(100), age INT, pid INT, ' +
  'KEY idx_name (name), CONSTRAINT chk_age CHECK (age >= 0), CONSTRAINT fk_parent FOREIGN KEY (pid) REFERENCES parent (id));';

export const DDL_VALID_SAMPLES: readonly DdlValidSample[] = [
  { name: '画面で読み込めるサンプル', sql: DDL_SAMPLE_SQL },
  {
    name: 'CREATE TABLE の基本',
    sql: `CREATE TABLE users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  email VARCHAR(255) NOT NULL COMMENT 'メールアドレス',
  name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  status ENUM('active', 'deleted') NOT NULL DEFAULT 'active',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_email (email),
  KEY idx_name_created (name(10), created_at DESC)
) ENGINE=InnoDB AUTO_INCREMENT=100 DEFAULT CHARSET=utf8mb4 COMMENT='利用者'`,
  },
  {
    name: '外部キーと CHECK',
    setup: PARENT,
    sql: `CREATE TABLE orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  parent_id INT NOT NULL,
  parent_code VARCHAR(10),
  amount DECIMAL(10,2) NOT NULL CHECK (amount >= 0),
  CONSTRAINT fk_orders_parent FOREIGN KEY (parent_id) REFERENCES parent (id) ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY (parent_code) REFERENCES parent (code) ON DELETE SET NULL,
  CONSTRAINT chk_amount CHECK (amount < 1000000) NOT ENFORCED
)`,
  },
  {
    name: '列に書いた REFERENCES',
    setup: PARENT,
    sql: 'CREATE TABLE child (pid INT REFERENCES parent (id) ON DELETE CASCADE, code VARCHAR(10) REFERENCES parent)',
  },
  {
    name: '列の属性の順番',
    sql: 'CREATE TABLE t (a INT DEFAULT NULL NULL, b INT NOT NULL DEFAULT 1 COMMENT \'x\' UNIQUE KEY, c INT KEY, d INT COMMENT \'y\' NOT NULL AUTO_INCREMENT UNIQUE)',
  },
  {
    name: '型の別名',
    sql: `CREATE TABLE t (
  a INT1, b INT8, c MIDDLEINT, d FLOAT4, e FLOAT8, f LONG, g LONG VARCHAR, h LONG VARBINARY,
  i NATIONAL CHAR(3), j NCHAR VARCHAR(3), k NATIONAL CHARACTER VARYING(3), l CHAR VARYING(3), m VARCHARACTER(3),
  n REAL(10,2), o DOUBLE PRECISION(10,2) UNSIGNED, p FIXED(3,1), q DEC, r GEOMCOLLECTION, s BOOL, u INTEGER(3) ZEROFILL,
  v FLOAT(10), w FLOAT(10,2), x DECIMAL(10), y BIT, z YEAR(4), aa TEXT(100), ab BLOB(100), ac CHAR, ad BINARY,
  ae SERIAL, af INT ZEROFILL UNSIGNED SIGNED, ag CHAR(3) BYTE, ah CHAR(3) ASCII, ai VARCHAR(4) BINARY,
  aj VARCHAR(10) BINARY CHARACTER SET utf8mb4, ak VARCHAR(10) CHARACTER SET 'utf8mb4' COLLATE 'utf8mb4_bin',
  al ENUM('a', 'b') CHARACTER SET latin1, am SET('x', 'y'), an JSON, ao POINT NOT NULL SRID 0, ap LONG VARCHAR BINARY,
  aq FLOAT4(10,2), ar NVARCHAR(3)
)`,
  },
  { name: 'SERIAL DEFAULT VALUE', sql: 'CREATE TABLE t (a INT SERIAL DEFAULT VALUE, b INT)' },
  {
    name: '既定値の書き方',
    sql: `CREATE TABLE t (
  a INT DEFAULT -1, b INT DEFAULT +2, c BINARY(2) DEFAULT 0x4142, d BIT(3) DEFAULT b'101', e VARCHAR(5) DEFAULT _utf8mb4'x' COLLATE utf8mb4_bin,
  f DATETIME DEFAULT CURRENT_TIMESTAMP(), g INT DEFAULT (1 + 1), h JSON DEFAULT (JSON_ARRAY()), i TEXT DEFAULT ('x'),
  j DATETIME(6) DEFAULT NOW(6) ON UPDATE LOCALTIMESTAMP(6), k BOOL DEFAULT TRUE, l VARCHAR(3) DEFAULT N'abc'
)`,
  },
  {
    name: '生成列と見えない列',
    sql: 'CREATE TABLE t (a INT, b INT AS (a * 2) VIRTUAL NOT NULL, c INT GENERATED ALWAYS AS (a + 1) STORED UNIQUE COMMENT \'c\', d INT INVISIBLE)',
  },
  {
    name: '索引の書き方',
    sql: `CREATE TABLE t (
  a INT, b VARCHAR(20), \`order\` INT, g POINT NOT NULL SRID 0,
  CONSTRAINT pk PRIMARY KEY (a),
  CONSTRAINT u UNIQUE KEY ux (b),
  INDEX USING BTREE (b),
  KEY k2 TYPE BTREE (\`order\` DESC, b(5)),
  INDEX ((a + 1)),
  UNIQUE INDEX ux2 USING HASH (\`order\`) COMMENT 'x' INVISIBLE,
  FULLTEXT (b) WITH PARSER ngram,
  SPATIAL INDEX (g)
)`,
  },
  {
    name: '予約語の名前とデータベース名',
    sql: 'CREATE TABLE ddl_other.`select` (`order` INT, `key` VARCHAR(3), `date` DATE, status INT)',
    setup: 'DROP DATABASE IF EXISTS ddl_other; CREATE DATABASE ddl_other;',
  },
  {
    name: '表のオプションの区切り',
    sql: 'CREATE TABLE IF NOT EXISTS t (a INT) ENGINE InnoDB, COMMENT \'x\' CHARSET utf8mb4 ROW_FORMAT=DYNAMIC STATS_PERSISTENT=DEFAULT DEFAULT COLLATE utf8mb4_bin',
  },
  { name: '一時表', sql: 'CREATE TEMPORARY TABLE tmp (a INT) ENGINE=MEMORY' },
  { name: 'パーティション', sql: 'CREATE TABLE t (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN MAXVALUE)' },
  { name: 'CREATE TABLE … LIKE', setup: PARENT, sql: 'CREATE TABLE p2 LIKE parent' },
  { name: 'CREATE TABLE … (LIKE)', setup: PARENT, sql: 'CREATE TABLE p2 (LIKE parent)' },
  { name: 'CREATE TABLE … SELECT', setup: PARENT, sql: 'CREATE TABLE p2 (extra INT) IGNORE SELECT id, code FROM parent' },
  { name: 'CREATE TABLE … AS SELECT', setup: PARENT, sql: 'CREATE TABLE p2 AS SELECT id FROM parent WHERE id > 0' },
  { name: 'CREATE TABLE (SELECT)', sql: 'CREATE TABLE t (SELECT 1 AS a)' },
  {
    name: 'ALTER TABLE の列',
    setup: PARENT + USERS + 'ALTER TABLE users ADD c1 INT DEFAULT 3, ADD c2 INT, ADD c3 INT;',
    sql: `ALTER TABLE users
  ADD COLUMN phone VARCHAR(20) NOT NULL DEFAULT '' AFTER name,
  ADD nickname VARCHAR(30) FIRST,
  ADD (x INT, y INT),
  DROP COLUMN age,
  MODIFY name VARCHAR(100) NOT NULL,
  CHANGE COLUMN email mail VARCHAR(200) NULL,
  ALTER COLUMN pid SET DEFAULT 1,
  ALTER c1 DROP DEFAULT,
  ALTER COLUMN c2 SET INVISIBLE,
  RENAME COLUMN c3 TO c4`,
  },
  {
    name: 'ALTER TABLE の索引と制約',
    setup: PARENT + USERS + 'CREATE INDEX idx_age ON users (age); CREATE INDEX idx_email2 ON users (email);',
    sql: `ALTER TABLE users
  ADD INDEX idx_email (email),
  ADD UNIQUE (name),
  ADD CONSTRAINT FOREIGN KEY (age) REFERENCES parent (id),
  ADD CHECK (age < 200),
  DROP INDEX idx_name,
  DROP FOREIGN KEY fk_parent,
  DROP CHECK chk_age,
  ALTER INDEX idx_age INVISIBLE,
  RENAME INDEX idx_email2 TO idx_mail`,
  },
  {
    name: 'ALTER TABLE の表の指定',
    setup: PARENT + USERS,
    sql: "ALTER TABLE users ENGINE=InnoDB, COMMENT 'x', AUTO_INCREMENT 5, ALGORITHM=INPLACE, LOCK=NONE",
  },
  { name: 'ALTER TABLE の名前を変える', setup: PARENT, sql: 'ALTER TABLE parent RENAME TO parent2' },
  { name: 'ALTER TABLE の文字セット', setup: PARENT, sql: 'ALTER TABLE parent CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin' },
  { name: 'ALTER TABLE の主キー', setup: 'CREATE TABLE t (a INT NOT NULL);', sql: 'ALTER TABLE t ADD PRIMARY KEY (a), ORDER BY a' },
  { name: 'ALTER TABLE の主キーを消す', setup: PARENT, sql: 'ALTER TABLE parent DROP PRIMARY KEY, FORCE' },
  { name: 'ALTER TABLE のパーティション', setup: 'CREATE TABLE t (a INT);', sql: 'ALTER TABLE t ADD COLUMN b INT PARTITION BY HASH (a) PARTITIONS 2' },
  {
    name: 'ALTER TABLE の CHECK',
    setup: PARENT + USERS,
    sql: 'ALTER TABLE users ALTER CHECK chk_age NOT ENFORCED, DISABLE KEYS',
  },
  { name: '何もしない ALTER TABLE', setup: PARENT, sql: 'ALTER TABLE parent' },
  {
    name: 'CREATE INDEX と DROP INDEX',
    setup: PARENT + USERS,
    sql: 'CREATE UNIQUE INDEX uk_mail USING BTREE ON users (email(20), name DESC) COMMENT \'x\' ALGORITHM = INPLACE LOCK DEFAULT; DROP INDEX idx_name ON users ALGORITHM=COPY',
  },
  {
    name: 'DROP TABLE と TRUNCATE と RENAME',
    setup: PARENT + USERS + 'CREATE TABLE a (x INT); CREATE TABLE b (x INT);',
    sql: 'TRUNCATE users; TRUNCATE TABLE a; RENAME TABLE a TO a2, b TO b2; DROP TABLES IF EXISTS a2, b2, missing RESTRICT; DROP TEMPORARY TABLE IF EXISTS tmp',
  },
  {
    name: 'CREATE DATABASE と DROP DATABASE',
    sql: "CREATE DATABASE IF NOT EXISTS shop DEFAULT CHARACTER SET utf8mb4 COLLATE = utf8mb4_bin ENCRYPTION 'N'; DROP SCHEMA IF EXISTS shop",
  },
  {
    name: 'mysqldump の出力',
    sql: `/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!50503 SET NAMES utf8mb4 */;
DROP TABLE IF EXISTS \`items\`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
CREATE TABLE \`items\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`hidden\` int DEFAULT NULL /*!80023 INVISIBLE */,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
LOCK TABLES \`items\` WRITE;
INSERT INTO \`items\` (\`id\`, \`hidden\`) VALUES (1,NULL);
UNLOCK TABLES;`,
  },
  {
    name: '括弧で囲んだ問い合わせ',
    sql: 'CREATE TABLE t2 (SELECT 1 AS a)',
  },
  {
    name: 'DEFAULT に続けて書いた文字列（式の中ではつながる）',
    sql: "CREATE TABLE t (a VARCHAR(5) DEFAULT 'a' 'b', b INT CHECK (b <> 'x' 'y'))",
  },
  {
    name: '表のオプションの値の形',
    sql: "CREATE TABLE t (a INT) AUTOEXTEND_SIZE=4M, ROW_FORMAT=dynamic, STATS_AUTO_RECALC=DEFAULT, STATS_SAMPLE_PAGES=DEFAULT, MAX_ROWS=1.5, ENGINE='InnoDB', PACK_KEYS=1, COMPRESSION='zlib'",
  },
  {
    name: 'パーティションの区切り方',
    sql: 'CREATE TABLE t1 (a INT PRIMARY KEY) PARTITION BY LINEAR KEY ALGORITHM = 2 () PARTITIONS 2;\nCREATE TABLE t2 (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION p0 VALUES IN ((1, 2)))',
  },
  {
    name: 'ALTER TABLE のパーティションの操作を書ける位置',
    setup: 'CREATE TABLE t (id INT, a INT) PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN (20));',
    sql: 'ALTER TABLE t ALGORITHM=INPLACE, DROP PARTITION p0;\nALTER TABLE t ADD d INT PARTITION BY HASH (id) PARTITIONS 2;\nALTER TABLE t ENGINE=InnoDB REMOVE PARTITIONING;\nALTER TABLE t ALTER d SET DEFAULT (1)',
  },
  {
    name: 'DELIMITER で区切りの文字を変えたストアドプロシージャ',
    sql: `CREATE TABLE t (a INT);
DELIMITER $$
CREATE PROCEDURE p() BEGIN SELECT 1; ALTER TABLE t ADD x INT; END$$
CREATE TABLE u (b INT)$$
DELIMITER ;
ALTER TABLE t ADD b INT;`,
  },
];

export const DDL_INVALID_SAMPLES: readonly DdlInvalidSample[] = [
  { name: '予約語の列名', sql: 'CREATE TABLE t (order INT)', errorIncludes: '予約語' },
  { name: '予約語の表名', sql: 'CREATE TABLE select (a INT)', errorIncludes: '予約語' },
  { name: 'VARCHAR の長さが無い', sql: 'CREATE TABLE t (a VARCHAR)', errorIncludes: 'VARCHAR には長さが必要です' },
  { name: 'VARBINARY の長さが無い', sql: 'CREATE TABLE t (a VARBINARY NOT NULL)', errorIncludes: 'VARBINARY には長さが必要です' },
  { name: 'DOUBLE の桁数が 1 つ', sql: 'CREATE TABLE t (a DOUBLE(10))', errorIncludes: '2 つを書きます' },
  { name: 'FLOAT8 の桁数が 1 つ', sql: 'CREATE TABLE t (a FLOAT8(10))', errorIncludes: '2 つを書きます' },
  { name: 'JSON に長さ', sql: 'CREATE TABLE t (a JSON(10))', errorIncludes: '括弧で長さや桁数を書けません' },
  { name: 'BOOL に UNSIGNED', sql: 'CREATE TABLE t (a BOOL UNSIGNED)', errorIncludes: '「UNSIGNED」で構文を解釈できません' },
  { name: 'NOT NULL のあとの UNSIGNED', sql: 'CREATE TABLE t (a INT NOT NULL UNSIGNED)', errorIncludes: '「UNSIGNED」' },
  { name: '属性のあとの CHARACTER SET', sql: 'CREATE TABLE t (a VARCHAR(10) NOT NULL CHARACTER SET utf8mb4)', errorIncludes: '「CHARACTER」' },
  { name: 'COLLATE を 2 回', sql: 'CREATE TABLE t (a VARCHAR(10) COLLATE utf8mb4_bin NOT NULL COLLATE utf8mb4_bin)', errorIncludes: 'COLLATE は 1 つの列に 1 回だけ' },
  { name: '型が無い', sql: 'CREATE TABLE t (a NOT NULL)', errorIncludes: 'データ型を書く位置です' },
  { name: '空の列の一覧', sql: 'CREATE TABLE t ()', errorIncludes: '「)」で構文を解釈できません' },
  { name: '最後の列の後ろの「,」', sql: 'CREATE TABLE t (a INT,)', errorIncludes: '「)」で構文を解釈できません' },
  { name: '閉じていない括弧', sql: 'CREATE TABLE t (a INT', errorIncludes: '途中で終わっています' },
  { name: 'SERIAL DEFAULT VALUE を型に', sql: 'CREATE TABLE t (a SERIAL DEFAULT VALUE)', errorIncludes: '「VALUE」' },
  { name: '二重引用符の名前', sql: 'CREATE TABLE "t" (a INT)', errorIncludes: 'ANSI_QUOTES' },
  { name: 'ALTER IGNORE TABLE', sql: 'ALTER IGNORE TABLE t ADD x INT', errorIncludes: '「IGNORE」' },
  { name: 'ALTER TABLE の「,,」', sql: 'ALTER TABLE t ADD COLUMN x INT,, ADD y INT', errorIncludes: '「,」で構文を解釈できません' },
  { name: 'ON DELETE が無い動作', sql: 'CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id) ON DELETE NOTHING)', errorIncludes: '「NOTHING」' },
  { name: 'CREATE INDEX の ON が無い', sql: 'CREATE INDEX i t (a)', errorIncludes: '「t」' },
  { name: 'DROP INDEX の ON が無い', sql: 'DROP INDEX i', errorIncludes: '途中で終わっています' },
  { name: 'RENAME TABLE の TO が無い', sql: 'RENAME TABLE a b', errorIncludes: '「b」' },
  { name: '括弧で囲んだ予約語の列名', sql: 'CREATE TABLE t (select INT)', errorIncludes: 'CREATE TABLE … SELECT の問い合わせ' },
  { name: '問い合わせの WHERE に条件が無い', sql: 'CREATE TABLE t2 AS SELECT 1 AS a WHERE', errorIncludes: '「WHERE」の後ろに条件がありません' },
  { name: '列の COMMENT に続けて書いた文字列', sql: "CREATE TABLE t (a INT COMMENT 'a' 'b')", errorIncludes: "「'b'」" },
  { name: 'ENUM の値に続けて書いた文字列', sql: "CREATE TABLE t (a ENUM('a' 'b'))", errorIncludes: "「'b'」" },
  { name: '索引の COMMENT に続けて書いた文字列', sql: "CREATE TABLE t (a INT, KEY (a) COMMENT 'x' 'y')", errorIncludes: "「'y'」" },
  { name: '表の COMMENT に続けて書いた文字列', sql: "CREATE TABLE t (a INT) COMMENT 'a' 'b'", errorIncludes: "「'b'」" },
  { name: 'FULLTEXT の索引に USING', sql: 'CREATE TABLE t (a TEXT, FULLTEXT USING BTREE (a))', errorIncludes: '「USING」' },
  { name: 'SPATIAL の索引の後ろに USING', sql: 'CREATE TABLE t (g POINT NOT NULL SRID 0, SPATIAL KEY (g) USING BTREE)', errorIncludes: '「USING」' },
  { name: 'CREATE SPATIAL INDEX に USING', sql: 'CREATE SPATIAL INDEX i ON t (g) USING BTREE', errorIncludes: '「USING」' },
  { name: 'ふつうの索引に WITH PARSER', sql: 'CREATE TABLE t (a INT, KEY (a) WITH PARSER ngram)', errorIncludes: '「WITH」' },
  { name: 'DROP INDEX の LOCK を 2 回', sql: 'DROP INDEX i ON t LOCK=NONE LOCK=SHARED', errorIncludes: '「LOCK」' },
  { name: 'CREATE INDEX の ALGORITHM を 2 回', sql: 'CREATE INDEX i ON t (a) ALGORITHM=INPLACE ALGORITHM=COPY', errorIncludes: '「ALGORITHM」' },
  { name: 'CREATE INDEX の LOCK の後ろの COMMENT', sql: "CREATE INDEX i ON t (a) LOCK=NONE COMMENT 'x'", errorIncludes: '「COMMENT」' },
  { name: 'AUTO_INCREMENT に負の数', sql: 'CREATE TABLE t (a INT) AUTO_INCREMENT=-1', errorIncludes: '「-」' },
  { name: 'ROW_FORMAT に無い値', sql: 'CREATE TABLE t (a INT) ROW_FORMAT=FOO', errorIncludes: '「FOO」' },
  { name: 'MAX_ROWS に文字列', sql: "CREATE TABLE t (a INT) MAX_ROWS='1'", errorIncludes: "「'1'」" },
  { name: 'COMPRESSION に引用符の無い値', sql: 'CREATE TABLE t (a INT) COMPRESSION=zlib', errorIncludes: '「zlib」' },
  { name: 'STATS_AUTO_RECALC に 2', sql: 'CREATE TABLE t (a INT) STATS_AUTO_RECALC=2', errorIncludes: '「2」' },
  { name: 'ALTER TABLE の括弧の一覧に FIRST', sql: 'ALTER TABLE t ADD (d INT FIRST)', errorIncludes: '「FIRST」' },
  { name: 'SECONDARY_LOAD とほかの指定', sql: 'ALTER TABLE t ADD d INT, SECONDARY_LOAD', errorIncludes: '「SECONDARY_LOAD」' },
  { name: 'PARTITION BY に無い区切り方', sql: 'CREATE TABLE t (a INT) PARTITION BY FOO (a)', errorIncludes: '「FOO」' },
  { name: 'PARTITION BY HASH の括弧が無い', sql: 'CREATE TABLE t (a INT) PARTITION BY HASH a', errorIncludes: '「a」' },
  { name: 'PARTITION BY の後ろに「,」で ADD', sql: 'ALTER TABLE t PARTITION BY KEY (id) PARTITIONS 2, ADD d INT', errorIncludes: '「,」' },
  { name: '「,」の後ろの REMOVE PARTITIONING', sql: 'ALTER TABLE t ADD d INT, REMOVE PARTITIONING', errorIncludes: '「REMOVE」' },
  { name: 'ADD と DROP PARTITION', sql: 'ALTER TABLE t ADD d INT, DROP PARTITION p0', errorIncludes: '「DROP」' },
  { name: 'SET DEFAULT に括弧で囲まない関数', sql: 'ALTER TABLE t ALTER a SET DEFAULT CURRENT_TIMESTAMP', errorIncludes: '「CURRENT_TIMESTAMP」' },
];

/**
 * 構文は正しいが、表の定義から MySQL がエラーにすると分かる DDL（ddl-schema.ts の予測）。
 * ddl-schema.test.ts がこのツールの予測を確かめ、mysql-real.verify.test.ts が、本物の MySQL 8.4 で、
 * 既定の sql_mode でも sql_mode を空にしても、最後の文がそのエラーになることを確かめる
 */
export interface DdlErrorSample {
  sql: string;
  /** MySQL のエラー番号 */
  code: string;
}

export const DDL_ERROR_SAMPLES: readonly DdlErrorSample[] = [
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z ADD PARTITION (PARTITION p1 VALUES LESS THAN (5))', code: '1505' },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z REMOVE PARTITIONING', code: '1505' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z DROP PARTITION p9', code: '1507' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z DROP PARTITION p0, P0', code: '1508' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z DROP PARTITION p0, p1', code: '1508' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z REBUILD PARTITION p9', code: '1507' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z TRUNCATE PARTITION p9', code: '1735' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z COALESCE PARTITION 1', code: '1509' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z ADD PARTITION PARTITIONS 2', code: '1492' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z ADD PARTITION (PARTITION p2 VALUES LESS THAN (7))', code: '1493' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z ADD PARTITION (PARTITION P1 VALUES LESS THAN (20))', code: '1517' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z ADD PARTITION (PARTITION p2 VALUES IN (20))', code: '1480' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY LIST (a) (PARTITION p0 VALUES IN (1)); ALTER TABLE z ADD PARTITION (PARTITION p1 VALUES IN (2, 1))', code: '1495' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z DROP PARTITION p0', code: '1512' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z COALESCE PARTITION 0', code: '1515' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z COALESCE PARTITION 3', code: '1508' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z ADD PARTITION (PARTITION p1)', code: '1517' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z ADD PARTITION PARTITIONS 0', code: '1514' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z TRUNCATE PARTITION p3', code: '1735' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) (PARTITION x, PARTITION y); ALTER TABLE z TRUNCATE PARTITION p0', code: '1735' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 2; CREATE TABLE u (a INT); ALTER TABLE z EXCHANGE PARTITION p5 WITH TABLE u', code: '1735' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 2; ALTER TABLE z ADD FULLTEXT (a)', code: '1214' },
  // 列と索引の並び
  { sql: 'CREATE TABLE z (a INT, a INT)', code: '1060' },
  { sql: 'CREATE TABLE z (a INT, KEY i (a), KEY i (a))', code: '1061' },
  { sql: 'CREATE TABLE z (a INT, KEY i (a), UNIQUE i (a))', code: '1061' },
  { sql: 'CREATE TABLE z (a INT PRIMARY KEY, b INT, PRIMARY KEY (b))', code: '1068' },
  { sql: 'CREATE TABLE z (a INT, KEY (zz))', code: '1072' },
  { sql: 'CREATE TABLE z (a INT, KEY `PRIMARY` (a))', code: '1280' },
  { sql: 'CREATE TABLE z (a INT, CONSTRAINT `primary` UNIQUE (a))', code: '1280' },
  { sql: 'CREATE TABLE z (a INT); CREATE INDEX `PRIMARY` ON z (a)', code: '1280' },
  { sql: 'CREATE TABLE z (a INT, KEY i (a)); ALTER TABLE z RENAME INDEX i TO `PRIMARY`', code: '1280' },
  { sql: 'CREATE TABLE z (a INT, KEY (a, a))', code: '1060' },
  { sql: 'CREATE TABLE z (a INT, PRIMARY KEY (a, a))', code: '1060' },
  {
    sql: 'CREATE TABLE z (a INT, b INT, c INT, d INT, e INT, f INT, g INT, h INT, i INT, j INT, k INT, l INT, m INT, n INT, o INT, p INT, q INT, KEY (a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q))',
    code: '1070',
  },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z DROP COLUMN a', code: '1090' },
  { sql: 'CREATE TABLE z (a INT, b INT); ALTER TABLE z DROP a, DROP b', code: '1090' },
  { sql: 'CREATE TABLE z (a INT, b INT); ALTER TABLE z RENAME COLUMN a TO b', code: '1060' },
  { sql: 'CREATE TABLE z (a INT, b INT); ALTER TABLE z CHANGE a b INT', code: '1060' },
  { sql: 'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z MODIFY c INT AFTER a, DROP a', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z ADD d INT AFTER a, DROP a', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z MODIFY a INT AFTER a', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z CHANGE a x INT AFTER a', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z CHANGE a x INT AFTER b, ADD y INT AFTER a', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z ADD e INT AFTER d, ADD d INT AFTER a', code: '1054' },
  { sql: 'CREATE TABLE z (a INT); CREATE TABLE y (a INT); RENAME TABLE z TO y', code: '1050' },
  { sql: 'CREATE TABLE z (a INT); CREATE TABLE y (a INT); ALTER TABLE z RENAME TO y', code: '1050' },
  // 型の長さと桁数
  { sql: 'CREATE TABLE z (a CHAR(256))', code: '1074' },
  { sql: 'CREATE TABLE z (a BINARY(256))', code: '1074' },
  { sql: 'CREATE TABLE z (a DECIMAL(70))', code: '1426' },
  { sql: 'CREATE TABLE z (a NUMERIC(66))', code: '1426' },
  { sql: 'CREATE TABLE z (a DECIMAL(40, 31))', code: '1425' },
  { sql: 'CREATE TABLE z (a DECIMAL(10, 20))', code: '1427' },
  { sql: 'CREATE TABLE z (a DOUBLE(10, 20))', code: '1427' },
  { sql: 'CREATE TABLE z (a REAL(10, 20))', code: '1427' },
  { sql: 'CREATE TABLE z (a FLOAT(40, 31))', code: '1425' },
  { sql: 'CREATE TABLE z (a DOUBLE(256, 2))', code: '1439' },
  { sql: 'CREATE TABLE z (a FLOAT(54))', code: '1063' },
  { sql: 'CREATE TABLE z (a DATETIME(7))', code: '1426' },
  { sql: 'CREATE TABLE z (a TIME(7))', code: '1426' },
  { sql: 'CREATE TABLE z (a BIT(65))', code: '1439' },
  { sql: 'CREATE TABLE z (a BIT(0))', code: '3013' },
  // 既定値
  { sql: 'CREATE TABLE z (a INT NOT NULL DEFAULT NULL)', code: '1067' },
  { sql: 'CREATE TABLE z (a TINYINT DEFAULT 1000)', code: '1067' },
  { sql: "CREATE TABLE z (a TINYINT DEFAULT '128')", code: '1067' },
  { sql: 'CREATE TABLE z (a TINYINT UNSIGNED DEFAULT -1)', code: '1067' },
  { sql: "CREATE TABLE z (a VARCHAR(3) DEFAULT 'abcd')", code: '1067' },
  { sql: "CREATE TABLE z (a CHAR(2) DEFAULT 'abc')", code: '1067' },
  { sql: "CREATE TABLE z (a ENUM('x', 'y') DEFAULT 'z')", code: '1067' },
  { sql: "CREATE TABLE z (a ENUM('x', 'y') DEFAULT '')", code: '1067' },
  { sql: "CREATE TABLE z (a SET('x', 'y') DEFAULT 'x,z')", code: '1067' },
  { sql: "CREATE TABLE z (a DATE DEFAULT '2020-13-01')", code: '1067' },
  { sql: "CREATE TABLE z (a DATETIME DEFAULT '2020-01-32 00:00:00')", code: '1067' },
  // 全文索引と空間索引
  { sql: 'CREATE TABLE z (a INT, FULLTEXT (a))', code: '1283' },
  { sql: "CREATE TABLE z (a ENUM('x'), FULLTEXT (a))", code: '1283' },
  { sql: 'CREATE TABLE z (a INT, SPATIAL KEY (a))', code: '1687' },
  { sql: 'CREATE TABLE z (a GEOMETRY, SPATIAL KEY (a))', code: '1252' },
  // 生成列と CHECK 制約
  { sql: 'CREATE TABLE z (a INT, b INT AS (a + 1) DEFAULT 3)', code: '1221' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (c + 1), c INT AS (a + 1))', code: '3107' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (b + 1))', code: '3107' },
  // 文字セットと照合順序の名前
  { sql: 'CREATE TABLE z (a VARCHAR(5) CHARSET nosuch)', code: '1115' },
  { sql: 'CREATE TABLE z (a VARCHAR(5)) CHARSET=nosuch', code: '1115' },
  { sql: 'CREATE TABLE z (a VARCHAR(5) COLLATE nosuch_ci)', code: '1273' },
  { sql: 'CREATE TABLE z (a VARCHAR(5)) COLLATE=nosuch', code: '1273' },
  { sql: 'CREATE TABLE z (a VARCHAR(5) CHARSET latin1 COLLATE utf8mb4_bin)', code: '1253' },
  { sql: 'CREATE TABLE z (a VARCHAR(5)) CHARSET=latin1 COLLATE=utf8mb4_bin', code: '1253' },
  { sql: 'CREATE TABLE z (a VARCHAR(5)); ALTER TABLE z CHARACTER SET nosuch', code: '1115' },
  { sql: 'CREATE DATABASE ddl_check_nosuch CHARACTER SET nosuch', code: '1115' },
  // 一時表とパーティション
  { sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TEMPORARY TABLE y (a INT, FOREIGN KEY (a) REFERENCES z (id))', code: '1215' },
  { sql: 'CREATE TEMPORARY TABLE z (a TEXT, FULLTEXT (a))', code: '1796' },
  { sql: 'CREATE TEMPORARY TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 2', code: '1562' },
  { sql: 'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a)) PARTITION BY HASH (b) PARTITIONS 2', code: '1503' },
  { sql: 'CREATE TABLE z (a INT, b INT, UNIQUE (a)) PARTITION BY HASH (a + b) PARTITIONS 2', code: '1503' },
  { sql: 'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a)) PARTITION BY RANGE COLUMNS (a, b) (PARTITION p0 VALUES LESS THAN (1, 1))', code: '1503' },
  { sql: 'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a)); ALTER TABLE z PARTITION BY KEY (b) PARTITIONS 2', code: '1503' },
  { sql: 'CREATE TABLE y (id INT PRIMARY KEY); CREATE TABLE z (a INT, FOREIGN KEY (a) REFERENCES y (id)) PARTITION BY HASH (a) PARTITIONS 2', code: '1506' },
  { sql: 'CREATE TABLE z (a TEXT, FULLTEXT (a)) PARTITION BY KEY () PARTITIONS 2', code: '1214' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY KEY () PARTITIONS 2', code: '1488' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN (5))', code: '1493' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN MAXVALUE, PARTITION p1 VALUES LESS THAN (5))', code: '1481' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY LIST (a) (PARTITION p0 VALUES IN (1, 2), PARTITION p1 VALUES IN (3, 1))', code: '1495' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10), PARTITION P0 VALUES LESS THAN (20))', code: '1517' },
  { sql: 'CREATE TABLE z (a FLOAT) PARTITION BY RANGE COLUMNS (a) (PARTITION p0 VALUES LESS THAN (1))', code: '1659' },
  { sql: "CREATE TABLE z (a TIMESTAMP) PARTITION BY RANGE COLUMNS (a) (PARTITION p0 VALUES LESS THAN ('2020-01-01'))", code: '1659' },
  { sql: 'CREATE TABLE z (a VARCHAR(10)) PARTITION BY HASH (a) PARTITIONS 2', code: '1659' },
  { sql: 'CREATE TABLE z (a DATE) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (1))', code: '1659' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 2; ALTER TABLE z MODIFY a VARCHAR(5)', code: '1659' },
  { sql: 'CREATE TABLE z (a TEXT) PARTITION BY KEY (a) PARTITIONS 2', code: '1502' },
  { sql: 'CREATE TABLE z (a JSON) PARTITION BY KEY (a) PARTITIONS 2', code: '1502' },
  { sql: 'CREATE TABLE z (a INT, g POINT) PARTITION BY KEY (a) PARTITIONS 2', code: '1178' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE COLUMNS (b) (PARTITION p0 VALUES LESS THAN (1))', code: '1488' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY KEY (b) PARTITIONS 2', code: '1488' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (b) PARTITIONS 2', code: '1054' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY KEY (a, A) PARTITIONS 2', code: '1652' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 0', code: '1504' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 8193', code: '1499' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) PARTITIONS 2 SUBPARTITION BY HASH (a) SUBPARTITIONS 5000 (PARTITION p0 VALUES LESS THAN (1), PARTITION p1 VALUES LESS THAN (2))', code: '1499' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 2 (PARTITION p0, PARTITION p1, PARTITION p2)', code: '1064' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 2 SUBPARTITION BY KEY (a) SUBPARTITIONS 2', code: '1500' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY LIST (a)', code: '1492' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES IN (1))', code: '1480' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY HASH (a) (PARTITION p0 VALUES LESS THAN (1))', code: '1480' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0)', code: '1064' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (1, 2))', code: '1657' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE COLUMNS (a) (PARTITION p0 VALUES LESS THAN (1, 2))', code: '1653' },
  { sql: 'CREATE TABLE z (a INT, b INT) PARTITION BY RANGE COLUMNS (a, b) (PARTITION p0 VALUES LESS THAN (1, 5), PARTITION p1 VALUES LESS THAN (1, 3))', code: '1493' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY RANGE COLUMNS (a) (PARTITION p0 VALUES LESS THAN (MAXVALUE), PARTITION p1 VALUES LESS THAN (MAXVALUE))', code: '1493' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY LIST COLUMNS (a) (PARTITION p0 VALUES IN (NULL), PARTITION p1 VALUES IN (NULL))', code: '1495' },
  { sql: 'CREATE TABLE z (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION p0 VALUES IN ((1, 2), (1, 2)))', code: '1495' },
  { sql: 'CREATE TABLE z (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION p0 VALUES IN ((1, 2, 3)))', code: '1653' },
  { sql: 'CREATE TABLE z (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION p0 VALUES IN (1))', code: '1064' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY LIST COLUMNS (a) (PARTITION p0 VALUES IN ((1)))', code: '1064' },
  { sql: 'CREATE TABLE z (a INT) PARTITION BY LIST (a) (PARTITION p0 VALUES IN (MAXVALUE))', code: '1064' },
  { sql: 'CREATE TABLE z (a INT, b INT) PARTITION BY HASH (b) PARTITIONS 2; ALTER TABLE z DROP COLUMN b', code: '3855' },
  { sql: 'CREATE TABLE z (a INT, b INT) PARTITION BY KEY (a) PARTITIONS 2; ALTER TABLE z RENAME COLUMN a TO c', code: '3855' },
  { sql: 'CREATE TABLE p (id INT PRIMARY KEY) PARTITION BY HASH (id) PARTITIONS 2; CREATE TABLE z (pid INT, FOREIGN KEY (pid) REFERENCES p (id))', code: '1506' },
  { sql: 'CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE z (pid INT, FOREIGN KEY (pid) REFERENCES p (id)); ALTER TABLE p PARTITION BY HASH (id) PARTITIONS 2', code: '1506' },
  { sql: 'CREATE TABLE z (a INT, PRIMARY KEY ((a + 1)))', code: '3756' },
  { sql: "CREATE TABLE z (j JSON, KEY ((j->'$.x')))", code: '3753' },
  { sql: 'CREATE TABLE z (a INT, KEY ((a + RAND())))', code: '3758' },
  { sql: 'CREATE TABLE z (a INT, KEY ((a + @v)))', code: '3772' },
  { sql: 'CREATE TABLE z (a INT, KEY ((zz + 1)))', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, KEY ((a)))', code: '3762' },
  { sql: 'CREATE TABLE z (a INT AUTO_INCREMENT, KEY (a), KEY ((a + 1)))', code: '3754' },
  { sql: 'CREATE TABLE z (a INT, FULLTEXT ((CONCAT(a))))', code: '3759' },
  { sql: 'CREATE TABLE z (a INT); CREATE INDEX i ON z ((a + RAND()))', code: '3758' },
  { sql: 'CREATE TABLE z (a INT); CREATE FULLTEXT INDEX f ON z (a)', code: '1283' },
  { sql: 'CREATE TABLE z (a VARCHAR(800)) CHARSET=utf8mb4; CREATE UNIQUE INDEX u ON z (a)', code: '1071' },
  { sql: 'CREATE TABLE z (a INT, b INT); CREATE INDEX i ON z (a, a)', code: '1060' },
  { sql: 'CREATE TABLE z (a INT, b INT DEFAULT (@v))', code: '3772' },
  { sql: 'CREATE TABLE z (a INT, b INT DEFAULT ((SELECT 1)))', code: '3769' },
  { sql: 'CREATE TABLE z (a INT, b INT DEFAULT (zz + 1))', code: '1054' },
  { sql: 'CREATE TABLE z (b INT DEFAULT (a + 1), a INT DEFAULT (1))', code: '3767' },
  { sql: 'CREATE TABLE z (a INT, b INT DEFAULT (b + 1))', code: '3767' },
  { sql: 'CREATE TABLE z (a INT AUTO_INCREMENT PRIMARY KEY, b INT DEFAULT (a))', code: '3768' },
  { sql: 'CREATE TABLE z (a INT, b DATETIME AS (NOW()))', code: '3763' },
  { sql: 'CREATE TABLE z (a INT, b DATE AS (SYSDATE()))', code: '3763' },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z ADD b DATE AS (CURRENT_DATE)', code: '3763' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (a + @v))', code: '3772' },
  { sql: 'CREATE TABLE z (a INT, b INT AS ((SELECT 1)))', code: '3102' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (zz + 1))', code: '1054' },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z ADD b INT AS (`zz` + 1)', code: '1054' },
  { sql: 'CREATE TABLE z (a INT AUTO_INCREMENT PRIMARY KEY, b INT AS (a + 1))', code: '3109' },
  { sql: 'CREATE TABLE z (a INT AUTO_INCREMENT PRIMARY KEY, CHECK (a > 0))', code: '3818' },
  { sql: 'CREATE TABLE z (id SERIAL, CHECK (id > 0))', code: '3818' },
  { sql: 'CREATE TABLE z (a INT, CHECK (b > 0))', code: '3820' },
  { sql: 'CREATE TABLE z (a INT, CONSTRAINT c CHECK (`zz` > 0))', code: '3820' },
  { sql: 'CREATE TABLE z (a INT CHECK (b > 0), b INT)', code: '3813' },
  { sql: 'CREATE TABLE z (d DATE, CHECK (d > CURDATE()))', code: '3814' },
  { sql: 'CREATE TABLE z (d DATE, CHECK (d > CURRENT_DATE))', code: '3814' },
  { sql: 'CREATE TABLE z (d DATE, CHECK (d > DATE(NOW())))', code: '3814' },
  { sql: 'CREATE TABLE z (a INT, CHECK (a < RAND()))', code: '3814' },
  { sql: 'CREATE TABLE z (s VARCHAR(10), CHECK (s <> CURRENT_USER))', code: '3814' },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z ADD CHECK (a <> CONNECTION_ID())', code: '3814' },
  { sql: 'CREATE TABLE z (s VARCHAR(10), CHECK (s <> @v))', code: '3816' },
  { sql: 'CREATE TABLE z (a INT, CHECK (a < (SELECT 1)))', code: '3815' },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z ADD CHECK (zz > 0)', code: '1054' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (a + 1)); ALTER TABLE z DROP COLUMN a', code: '3108' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (a + 1)); ALTER TABLE z RENAME COLUMN a TO c', code: '3108' },
  { sql: 'CREATE TABLE z (a INT, b INT AS (a + 1)); ALTER TABLE z CHANGE a c INT', code: '3108' },
  { sql: 'CREATE TABLE z (a INT, b INT DEFAULT (a + 1)); ALTER TABLE z DROP COLUMN a', code: '3766' },
  { sql: 'CREATE TABLE z (a INT, b INT DEFAULT (a + 1)); ALTER TABLE z RENAME COLUMN a TO c', code: '3766' },
  { sql: 'CREATE TABLE z (a INT, b INT, KEY ((a + b))); ALTER TABLE z DROP COLUMN a', code: '3837' },
  { sql: 'CREATE TABLE z (a INT, b INT, KEY ((a + b))); ALTER TABLE z RENAME COLUMN a TO c', code: '3837' },
  { sql: 'CREATE TABLE z (a INT PRIMARY KEY); ALTER TABLE z MODIFY a INT NULL', code: '1171' },
  { sql: 'CREATE TABLE z (a INT, b INT); ALTER TABLE z ADD PRIMARY KEY (a), MODIFY a INT NULL', code: '1171' },
  // 索引の大きさの上限（一意索引・主キーと、列が 2 つ以上の索引は、どの sql_mode でもエラー）
  { sql: 'CREATE TABLE z (a VARCHAR(800), UNIQUE (a)) CHARSET=utf8mb4', code: '1071' },
  { sql: 'CREATE TABLE z (a VARCHAR(800) CHARSET utf8mb4 PRIMARY KEY)', code: '1071' },
  { sql: 'CREATE TABLE z (a VARCHAR(1000), b VARCHAR(1000), KEY (a, b)) CHARSET=utf8mb4', code: '1071' },
  { sql: 'CREATE TABLE z (a VARCHAR(4000) CHARSET latin1, UNIQUE (a))', code: '1071' },
  { sql: 'CREATE TABLE z (a VARCHAR(300), UNIQUE (a)) CHARSET=utf8mb4 ROW_FORMAT=COMPACT', code: '1071' },
  { sql: 'CREATE TABLE z (a VARCHAR(800)) CHARSET=utf8mb4; ALTER TABLE z ADD UNIQUE (a)', code: '1071' },
  // 制約の名前はデータベースの中でほかの表と重なってはいけない
  {
    sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES z (id)); CREATE TABLE x (a INT, CONSTRAINT F FOREIGN KEY (a) REFERENCES z (id))',
    code: '1826',
  },
  {
    sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, FOREIGN KEY (a) REFERENCES z (id)); CREATE TABLE x (a INT, CONSTRAINT y_ibfk_1 FOREIGN KEY (a) REFERENCES z (id))',
    code: '1826',
  },
  { sql: 'CREATE TABLE z (a INT, CONSTRAINT c CHECK (a > 0)); CREATE TABLE y (a INT, CONSTRAINT C CHECK (a > 0))', code: '3822' },
  { sql: 'CREATE TABLE z (a INT, CHECK (a > 0)); CREATE TABLE y (a INT, CONSTRAINT z_chk_1 CHECK (a > 0))', code: '3822' },
  { sql: 'CREATE TABLE z (a INT, CONSTRAINT c CHECK (a > 0)); CREATE TABLE y (b INT); ALTER TABLE y ADD CONSTRAINT c CHECK (b > 0)', code: '3822' },
  // 外部キーが参照する列
  {
    sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES z (id)); ALTER TABLE y DROP FOREIGN KEY f, ADD CONSTRAINT F FOREIGN KEY (a) REFERENCES z (id)',
    code: '1826',
  },
  { sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, b INT, FOREIGN KEY (a) REFERENCES z (id)); ALTER TABLE y ADD KEY a (b)', code: '1061' },
  { sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, FOREIGN KEY (a) REFERENCES z (nothere))', code: '3734' },
  {
    sql: 'CREATE TABLE z (c VARCHAR(5) COLLATE utf8mb4_bin PRIMARY KEY); CREATE TABLE y (c VARCHAR(5) COLLATE utf8mb4_general_ci, FOREIGN KEY (c) REFERENCES z (c))',
    code: '3780',
  },
  { sql: 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT); ALTER TABLE y ADD FOREIGN KEY (a) REFERENCES z (nothere)', code: '3734' },
  // 参照先の列から始まる索引が無い（restrict_fk_on_non_standard_key を OFF にしても ERROR 1822 になる）
  { sql: 'CREATE TABLE z (a INT, b INT); CREATE TABLE y (x INT, FOREIGN KEY (x) REFERENCES z (a))', code: '6125' },
  { sql: 'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a, b)); CREATE TABLE y (x INT, w INT, FOREIGN KEY (x, w) REFERENCES z (b, a))', code: '6125' },
  { sql: 'CREATE TABLE z (a VARCHAR(20), UNIQUE (a(5))); CREATE TABLE y (x VARCHAR(20), FOREIGN KEY (x) REFERENCES z (a))', code: '6125' },
];

/** DDL_ERROR_SAMPLES と同じ形で、MySQL がエラーにしない DDL（予測を出してはいけない） */
export const DDL_NO_ERROR_SAMPLES: readonly string[] = [
  'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z DROP PARTITION P0',
  'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z ADD PARTITION (PARTITION p2 VALUES LESS THAN (10))',
  'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5), PARTITION p1 VALUES LESS THAN (9)); ALTER TABLE z ANALYZE PARTITION p9',
  'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z COALESCE PARTITION 2',
  'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z ADD PARTITION (PARTITION p3)',
  'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z TRUNCATE PARTITION ALL',
  'CREATE TABLE z (a INT) PARTITION BY KEY (a); ALTER TABLE z TRUNCATE PARTITION p0',
  'CREATE TABLE z (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (5)); ALTER TABLE z ADD PARTITION (PARTITION p1 VALUES LESS THAN (10)); ALTER TABLE z DROP PARTITION p1',
  'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 3; ALTER TABLE z COALESCE PARTITION 1; ALTER TABLE z COALESCE PARTITION 1',
  'CREATE TABLE z (a TIMESTAMP) PARTITION BY HASH (UNIX_TIMESTAMP(a)) PARTITIONS 2',
  'CREATE TABLE z (a YEAR, b BIT(4), c BOOL) PARTITION BY HASH (a) PARTITIONS 2',
  "CREATE TABLE z (a TIME, b BINARY(3), c VARBINARY(4)) PARTITION BY RANGE COLUMNS (a, b, c) (PARTITION p0 VALUES LESS THAN ('10:00', 'a', 'b'))",
  "CREATE TABLE z (a SET('x'), b ENUM('y'), c FLOAT, d DECIMAL(3)) PARTITION BY KEY (a, b, c, d) PARTITIONS 3",
  'CREATE TABLE z (id INT, `Key` INT) PARTITION BY KEY (`key`) PARTITIONS 2',
  'CREATE TABLE z (a INT, b INT) PARTITION BY RANGE COLUMNS (a, b) (PARTITION p0 VALUES LESS THAN (1, MAXVALUE), PARTITION p1 VALUES LESS THAN (2, 3))',
  'CREATE TABLE z (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION p0 VALUES IN ((1, 2)), PARTITION p1 VALUES IN ((1, 3)))',
  'CREATE TABLE z (a INT) PARTITION BY RANGE (a) SUBPARTITION BY KEY (a) (PARTITION p0 VALUES LESS THAN (1) (SUBPARTITION s0, SUBPARTITION s1), PARTITION p1 VALUES LESS THAN (2) (SUBPARTITION s2, SUBPARTITION s3))',
  'CREATE TABLE z (a INT) PARTITION BY HASH (a) PARTITIONS 8192',
  "CREATE TABLE z (a DATETIME) PARTITION BY RANGE (TO_DAYS(a)) (PARTITION p0 VALUES LESS THAN (TO_DAYS('2020-01-01')), PARTITION p1 VALUES LESS THAN MAXVALUE)",
  'CREATE TABLE z (a INT, b INT AS (a) VIRTUAL, c INT AS (b) STORED)',
  "CREATE TABLE z (a SET('x', 'y') DEFAULT 'y,x')",
  "CREATE TABLE z (a SET('x', 'y') DEFAULT '')",
  "CREATE TABLE z (a ENUM('x', 'y') DEFAULT 'X')",
  "CREATE TABLE z (a VARCHAR(2) DEFAULT 'ab ')",
  "CREATE TABLE z (a TINYINT DEFAULT '127')",
  "CREATE TABLE z (a INT UNSIGNED DEFAULT '-0')",
  "CREATE TABLE z (a DATE DEFAULT '2020-12-31', b DATETIME DEFAULT '2020-01-01 00:00:00')",
  'CREATE TABLE z (a VARCHAR(16383) CHARSET utf8mb4)',
  "CREATE TABLE z (a ENUM('x', 'y'), b SET('x', 'y'))",
  'CREATE TABLE z (a BIGINT UNSIGNED DEFAULT 18446744073709551615, b BIGINT DEFAULT -9223372036854775808)',
  'CREATE TABLE z (a DECIMAL(65, 30), b FLOAT(53), c DOUBLE(255, 30), d BIT(64), e DATETIME(6), f CHAR(255), g CHAR(0))',
  'CREATE TABLE z (a POINT NOT NULL, SPATIAL KEY (a))',
  'CREATE TABLE z (a TEXT, b VARCHAR(10), FULLTEXT (a, b))',
  'CREATE TABLE z (a VARCHAR(10), FULLTEXT (a(5)))',
  'CREATE TABLE z (a INT, b INT AS (a + 1), CHECK (b > 0))',
  'CREATE TABLE z (a INT AUTO_INCREMENT PRIMARY KEY, b INT DEFAULT NULL)',
  'CREATE TABLE z (a INT); RENAME TABLE z TO y, y TO z',
  'CREATE TABLE z (a INT); CREATE TEMPORARY TABLE z (b INT); CREATE TABLE y (a INT)',
  'CREATE TEMPORARY TABLE z (a INT); CREATE TABLE z (b INT); ALTER TABLE z ADD c INT',
  'CREATE TABLE z (a INT); CREATE TEMPORARY TABLE z (b INT); DROP TABLE z; ALTER TABLE z ADD c INT',
  'CREATE TABLE z (a INT, CONSTRAINT c CHECK (a > 0)); DROP TABLE z; CREATE TABLE y (a INT, CONSTRAINT c CHECK (a > 0))',
  'CREATE TABLE z (a INT, CONSTRAINT c CHECK (a > 0)); CREATE TEMPORARY TABLE y (a INT, CONSTRAINT c CHECK (a > 0))',
  'CREATE TABLE z (a INT, CONSTRAINT c CHECK (a > 0)); CREATE TABLE y LIKE z',
  'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a, b)); CREATE TABLE y (x INT, w INT, FOREIGN KEY (x, w) REFERENCES z (a, b))',
  'CREATE TABLE z (a INT, b INT, UNIQUE (a, b)); CREATE TABLE y (x INT, w INT, FOREIGN KEY (x, w) REFERENCES z (a, b))',
  'CREATE TABLE z (a INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES z (a))',
  'CREATE TABLE z (a INT, b INT AS (a + 1), c INT); ALTER TABLE z DROP COLUMN a, DROP COLUMN b',
  'CREATE TABLE z (a INT, b INT AS (a + 1), c INT); ALTER TABLE z RENAME COLUMN a TO x, MODIFY b INT AS (x + 1)',
  'CREATE TABLE z (a INT NULL); ALTER TABLE z ADD PRIMARY KEY (a)',
  'CREATE TABLE z (a INT, KEY primary_x (a))',
  'CREATE TABLE z (a INT) ENGINE=heap',
  'CREATE TABLE z (a INT) ENGINE=innobase',
  'CREATE TABLE z (a INT) ENGINE=MERGE',
  'CREATE TABLE z (a VARCHAR(5) CHARSET utf8 COLLATE utf8mb3_bin, b VARCHAR(5) CHARSET utf8mb3 COLLATE utf8_bin, c VARBINARY(5), d VARCHAR(5) CHARSET binary COLLATE binary, e VARCHAR(5) CHARACTER SET UTF8MB4 COLLATE UTF8MB4_0900_AS_CS) COLLATE=utf8mb4_ja_0900_as_cs',
  'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a, b), UNIQUE (b, a)) PARTITION BY HASH (b) PARTITIONS 2',
  'CREATE TABLE z (a INT PRIMARY KEY, b INT) PARTITION BY KEY () PARTITIONS 2',
  'CREATE TABLE z (a INT NOT NULL, UNIQUE (a)) PARTITION BY KEY () PARTITIONS 2',
  'CREATE TABLE z (a INT, b INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (-5), PARTITION p1 VALUES LESS THAN (5), PARTITION p2 VALUES LESS THAN MAXVALUE)',
  'CREATE TABLE z (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION p0 VALUES IN ((1, 2), (1, 3)), PARTITION p1 VALUES IN ((2, 2)))',
  "CREATE TABLE z (d DATE) PARTITION BY RANGE (YEAR(d)) (PARTITION p0 VALUES LESS THAN (2000), PARTITION p1 VALUES LESS THAN (2010))",
  'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a, b)) PARTITION BY RANGE (a) SUBPARTITION BY HASH (b) SUBPARTITIONS 2 (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN (20))',
  'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a)); ALTER TABLE z PARTITION BY KEY (a) PARTITIONS 2',
  "CREATE TABLE z (a INT, b INT AS (a + 1), j JSON, KEY ((b * 2)), KEY ((a + 1)), KEY ((a + 1)), UNIQUE ((a + 2)), KEY ((CAST(j->'$.x' AS UNSIGNED ARRAY))), KEY ((CAST(j->>'$.y' AS CHAR(10)))))",
  'CREATE TABLE z (a INT, b INT AS (a + 1) STORED, KEY (b)); ALTER TABLE z DROP COLUMN b',
  'CREATE TABLE z (a INT, b INT DEFAULT (a + 1), c INT); ALTER TABLE z DROP COLUMN b, DROP COLUMN a',
  'CREATE TABLE z (a INT, b INT DEFAULT (a + 1), c INT DEFAULT (d * 2), d INT, e DATETIME DEFAULT (NOW()), f INT DEFAULT (RAND()))',
  'CREATE TABLE z (a INT AS (1), b INT DEFAULT (a + 1), c INT DEFAULT (1), g INT DEFAULT (c + 1))',
  "CREATE TABLE z (a INT, d DATE, s VARCHAR(10), b INT AS (a DIV 2 + CHAR_LENGTH(s)), c DATE AS (d + INTERVAL 1 DAY), e VARCHAR(20) AS (CONCAT(s, _utf8mb4'x') COLLATE utf8mb4_bin) STORED, f INT AS (CASE WHEN a > 0 THEN 1 ELSE 0 END))",
  'CREATE TABLE z (d DATE, now INT, CHECK (d < SYSDATE()), CHECK (now > 0))',
  `CREATE TABLE z (a INT, d DATE, s VARCHAR(10), j JSON,
    CHECK (a BETWEEN 1 AND 10), CHECK (d > DATE '2020-01-01'), CHECK (s LIKE 'x%' ESCAPE '!'), CHECK (s REGEXP '^[a-z]+$'),
    CHECK (JSON_VALID(j)), CHECK (CAST(a AS UNSIGNED) < 100), CHECK (s COLLATE utf8mb4_bin <> 'X'),
    CHECK (d < '2030-01-01' + INTERVAL 1 DAY), CHECK (a IN (1, 2, 3)), CHECK ((CASE WHEN a > 0 THEN 1 ELSE 0 END) = 1),
    CHECK (_utf8mb4'x' = s), CHECK (s <> CONVERT('x' USING utf8mb4)), CHECK (a DIV 2 >= 0 AND a MOD 2 IN (0, 1)),
    CHECK (NOT (a < 0)), CHECK (s SOUNDS LIKE 'x' OR a > 0), CHECK (d <> TIMESTAMP '2020-01-01 00:00:00'),
    CHECK (EXTRACT(YEAR FROM d) > 2000), CHECK (j->>'$.x' IS NULL OR j->'$.y' IS NOT NULL), CHECK (CAST(s AS CHAR(5)) <> ''),
    CHECK (z.a > -5), CHECK (a > 0 IS TRUE), CHECK (s MEMBER OF ('[1]') OR a > 0), CHECK (COALESCE(a, 0) >= 0),
    CHECK (s = BINARY 'x'), CHECK (\`a\` <> 3))`,
  'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z RENAME COLUMN a TO x, ADD y INT AFTER x',
  'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z ADD d INT AFTER c, MODIFY c INT AFTER d',
  'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z MODIFY b INT AFTER c, MODIFY c INT FIRST',
  'CREATE TABLE z (a INT, b INT, c INT); ALTER TABLE z RENAME COLUMN a TO b, RENAME COLUMN b TO a, ADD y INT AFTER a',
  'CREATE TABLE z (c VARCHAR(5) CHARSET utf8 PRIMARY KEY); CREATE TABLE y (c VARCHAR(5) CHARSET utf8mb3, FOREIGN KEY (c) REFERENCES z (c))',
  'CREATE TABLE z (c VARCHAR(5) COLLATE utf8mb4_bin PRIMARY KEY); CREATE TABLE y (c VARCHAR(5) COLLATE UTF8MB4_BIN, FOREIGN KEY (c) REFERENCES z (c))',
  'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, FOREIGN KEY (a) REFERENCES z (id)); CREATE INDEX a ON y (a)',
  'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, FOREIGN KEY (a) REFERENCES z (id)); ALTER TABLE y ADD KEY a (a)',
  'CREATE TABLE z (a VARCHAR(768), UNIQUE (a)) CHARSET=utf8mb4',
  'CREATE TABLE z (a VARCHAR(800), UNIQUE (a)) CHARSET=latin1',
  'CREATE TABLE z (a TEXT, UNIQUE (a(768))) CHARSET=utf8mb4',
  'CREATE TABLE z (a VARCHAR(250), b INT, UNIQUE (a, b)) CHARSET=latin1 ROW_FORMAT=COMPACT',
];

/**
 * MySQL 8.4 の既定の設定（restrict_fk_on_non_standard_key が ON）でエラーになる外部キー。
 * 設定で作れるようになるので、このツールはエラーとは決めずに注意を出す（ERROR 6125）
 */
export const DDL_NON_STANDARD_KEY_SAMPLES: readonly string[] = [
  'CREATE TABLE z (a INT, b INT, PRIMARY KEY (a, b)); CREATE TABLE y (x INT, FOREIGN KEY (x) REFERENCES z (a))',
  'CREATE TABLE z (a INT, KEY (a)); CREATE TABLE y (x INT, FOREIGN KEY (x) REFERENCES z (a))',
  'CREATE TABLE z (a INT, KEY (a)); CREATE TABLE y (x INT); ALTER TABLE y ADD FOREIGN KEY (x) REFERENCES z (a)',
];

/**
 * 既定の sql_mode（厳格モード・NO_ZERO_DATE・NO_ZERO_IN_DATE）ではエラーになり、sql_mode を空にすると作れる DDL。
 * このツールはエラーとは決めずに注意を出す。mysql-real.verify.test.ts が両方の sql_mode で確かめる
 */
export const DDL_STRICT_MODE_SAMPLES: readonly DdlErrorSample[] = [
  { sql: 'CREATE TABLE z (a VARCHAR(16384) CHARSET utf8mb4)', code: '1074' },
  { sql: 'CREATE TABLE z (a VARCHAR(16384)) CHARSET=utf8mb4', code: '1074' },
  { sql: 'CREATE TABLE z (a VARCHAR(65536) CHARSET latin1)', code: '1074' },
  { sql: 'CREATE TABLE z (a VARCHAR(70000))', code: '1074' },
  { sql: 'CREATE TABLE z (a VARBINARY(65536))', code: '1074' },
  { sql: 'CREATE TABLE z (a VARCHAR(10)); ALTER TABLE z MODIFY a VARCHAR(70000)', code: '1074' },
  { sql: "CREATE TABLE z (a ENUM('x', 'x'))", code: '1291' },
  { sql: "CREATE TABLE z (a SET('x', 'x'))", code: '1291' },
  { sql: "CREATE TABLE z (a DATE DEFAULT '0000-00-00')", code: '1067' },
  { sql: "CREATE TABLE z (a DATETIME DEFAULT '0000-00-00 00:00:00')", code: '1067' },
  { sql: "CREATE TABLE z (a DATE DEFAULT '2020-00-01')", code: '1067' },
  { sql: 'CREATE TABLE z (a TIMESTAMP DEFAULT 0)', code: '1067' },
  { sql: 'CREATE TABLE z (a INT) ENGINE=nosuch', code: '1286' },
  { sql: 'CREATE TABLE z (a INT); ALTER TABLE z ENGINE=InnoDBX', code: '1286' },
  { sql: 'CREATE TABLE z (a VARCHAR(800), KEY (a)) CHARSET=utf8mb4', code: '1071' },
  { sql: 'CREATE TABLE z (a TEXT, KEY (a(1000))) CHARSET=utf8mb4', code: '1071' },
  { sql: 'CREATE TABLE z (a VARCHAR(200), KEY (a)) CHARSET=utf8mb4 ROW_FORMAT=COMPACT', code: '1071' },
];
