-- 违禁词规则整改：风险等级 + 处理方式；拆分历史整串记录。
-- 部署前须备份数据库（部署脚本执行 pg_dump），本迁移只动 ForbiddenWord 表。
ALTER TABLE "ForbiddenWord" ADD COLUMN IF NOT EXISTS "riskLevel" TEXT NOT NULL DEFAULT 'MEDIUM';
ALTER TABLE "ForbiddenWord" ADD COLUMN IF NOT EXISTS "action" TEXT NOT NULL DEFAULT 'MANUAL_REVIEW';
CREATE INDEX IF NOT EXISTS "ForbiddenWord_category_enabled_idx" ON "ForbiddenWord"("category", "enabled");
CREATE INDEX IF NOT EXISTS "ForbiddenWord_riskLevel_enabled_idx" ON "ForbiddenWord"("riskLevel", "enabled");
CREATE INDEX IF NOT EXISTS "ForbiddenWord_action_enabled_idx" ON "ForbiddenWord"("action", "enabled");

-- 历史错误数据：一行存了「词1,词2,词3」整串。按中英文逗号、顿号、分号、换行
-- 拆成独立记录，保留分类/启停/备注/风险/处理方式/创建人；已存在的词不重复插入，
-- 随后删除整串原记录。空格不拆（避免拆开正常词组）。
INSERT INTO "ForbiddenWord" ("id", "word", "category", "enabled", "note", "riskLevel", "action",
  "createdByUserId", "updatedByUserId", "createdAt", "updatedAt")
SELECT
  'fw' || substr(md5(src."id" || ':' || part.word), 1, 24),
  part.word, src."category", src."enabled", src."note", src."riskLevel", src."action",
  src."createdByUserId", src."updatedByUserId", src."createdAt", NOW()
FROM "ForbiddenWord" src
CROSS JOIN LATERAL (
  SELECT DISTINCT lower(btrim(tok)) AS word
  FROM regexp_split_to_table(src."word", '[,，、;；\r\n]+') AS tok
  WHERE btrim(tok) <> '' AND char_length(btrim(tok)) <= 64
    AND btrim(tok) !~ '^[[:punct:][:space:]]+$'
) part
WHERE src."word" ~ '[,，、;；\r\n]'
ON CONFLICT ("word") DO NOTHING;

DELETE FROM "ForbiddenWord" WHERE "word" ~ '[,，、;；\r\n]';
