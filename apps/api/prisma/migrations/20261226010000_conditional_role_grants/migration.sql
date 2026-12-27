-- 前向迁移：llx_app 存在时补齐业务表与业务序列授权，不存在时跳过。
-- 只授权 public 下的业务表（普通表与分区表），排除 _prisma_migrations；
-- 序列同理，排除归属于 _prisma_migrations 列的序列。
-- 不创建角色、不设置密码、不扩大到 TRUNCATE/REFERENCES/TRIGGER 等权限。
-- 全新安装应先执行 scripts/db-init.sql 预建 llx_app 再跑迁移；
-- 本迁移同时撤销默认权限可能带给 llx_app 的 _prisma_migrations 权限。
DO $$
DECLARE
  v_table record;
  v_sequence record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    FOR v_table IN
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND c.relname <> '_prisma_migrations'
    LOOP
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO llx_app',
        v_table.relname
      );
    END LOOP;

    FOR v_sequence IN
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'S'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          JOIN pg_class owner_table ON owner_table.oid = d.refobjid
          JOIN pg_namespace owner_ns ON owner_ns.oid = owner_table.relnamespace
          WHERE d.objid = c.oid
            AND d.deptype IN ('a', 'i')
            AND owner_ns.nspname = 'public'
            AND owner_table.relname = '_prisma_migrations'
        )
    LOOP
      EXECUTE format(
        'GRANT USAGE, SELECT ON SEQUENCE public.%I TO llx_app',
        v_sequence.relname
      );
    END LOOP;

    -- 撤销此前默认权限或全表授权可能留下的迁移记录表权限。
    IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
      REVOKE ALL PRIVILEGES ON TABLE public."_prisma_migrations" FROM llx_app;
    END IF;

    FOR v_sequence IN
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'S'
        AND EXISTS (
          SELECT 1
          FROM pg_depend d
          JOIN pg_class owner_table ON owner_table.oid = d.refobjid
          JOIN pg_namespace owner_ns ON owner_ns.oid = owner_table.relnamespace
          WHERE d.objid = c.oid
            AND d.deptype IN ('a', 'i')
            AND owner_ns.nspname = 'public'
            AND owner_table.relname = '_prisma_migrations'
        )
    LOOP
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON SEQUENCE public.%I FROM llx_app',
        v_sequence.relname
      );
    END LOOP;
  END IF;
END
$$;
