-- 删除商家要清理独立店铺的全部关联行（顾客、分类、广告、购物车等）。
-- 后建的表可能没给业务角色 DELETE 授权，删商家会报权限错误；
-- 这里给 public 下全部业务表补齐 SELECT/INSERT/UPDATE/DELETE（排除迁移记录表）。
DO $$
DECLARE
  v_table record;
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
    IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
      REVOKE ALL PRIVILEGES ON TABLE public."_prisma_migrations" FROM llx_app;
    END IF;
  END IF;
END $$;
