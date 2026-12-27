/**
 * API / Worker 共用启动门禁（唯一实现，禁止在各进程复制判定逻辑）：
 * 生产环境在监听端口 / 消费队列前实查两个运行时连接的真实数据库角色，
 * 不信任连接串里写的用户名。连接串配错（误用迁移/属主/超级用户账号）、
 * 迁移后未重跑 scripts/db-init.sql 收敛权限、或角色被人为放大时，
 * 进程直接退出（失败关闭），不得以过宽权限对外提供服务或消费任务。
 * 本包不绑定 ORM/驱动：调用方注入只读查询执行器（API 用 Prisma、
 * Worker 用 pg 单连接，查完即断开），判定口径完全一致。
 *
 * 判定口径与 scripts/db-init.sql 的收敛集合一致：
 * - APP_DATABASE_URL 必须实际登录为 llx_app，PLATFORM_DATABASE_URL
 *   必须实际登录为 llx_platform，且 session_user 与 current_user 一致
 *   （禁止 SET ROLE 冒充）；
 * - 角色须 LOGIN 且 NOSUPERUSER / NOBYPASSRLS / NOCREATEDB /
 *   NOCREATEROLE / NOREPLICATION，且不是任何其他角色的成员
 *   （成员权限不在 db-init 收敛范围内，继承即放大）；
 * - public 模式无 CREATE、当前数据库无 CREATE；
 * - public 下任何表无 TRUNCATE / REFERENCES / TRIGGER（有效权限，
 *   含经 PUBLIC 获得的）；
 * - _prisma_migrations 零权限（表不存在同样视为未完成迁移，拒绝启动）；
 * - llx_app 关键限权表不得被放大（DomainEvent / MfaTotpUse /
 *   SubscriptionReminder / StoreSubscription / StorePlan，含
 *   StoreSubscription 生命周期列的列级 UPDATE）；
 * - llx_platform 在 public 下仅配置类表可 DELETE（任务死信/告警与
 *   易支付分组/黑名单/收款码/邀请码/域名白名单/公告，与 db-init
 *   平台清单一致），其余表无 DELETE，且对 User 无表级 SELECT
 *   （仅 id/email 列级授权）；
 * - 扩展面（启动门禁与运行时周期监控共用同一判定）：PUBLIC 对业务表
 *   的写/危险权限与对含 tenantId 表的 SELECT、PUBLIC 的模式/数据库
 *   CREATE、运行时角色拥有的对象、其他角色成为运行时角色的成员、
 *   非系统模式 CREATE、序列 UPDATE、可执行的 SECURITY DEFINER 函数、
 *   危险默认权限、含 tenantId 表（TenantDomain 除外）未启用并强制 RLS。
 *
 * llx_monitor 受限监控角色（Worker 凭据收敛）：Worker 不再持有
 * llx_app/llx_platform 业务凭据，只持 llx_monitor 连接串，以目录
 * 查询查被查角色（checkedRole）的状态。llx_monitor 本身须零业务表/
 * 序列授权、无成员关系（自查目标），泄露后读不到业务数据。
 * RLS 策略指纹：快照含 pg_policy 清单 + RLS 开关的确定性 MD5
 * 指纹；监控可钉扎期望指纹（环境变量）或以首轮为基线检测漂移，
 * 并单独检出含 tenantId 表上 PUBLIC/llx_app 的 USING/WITH CHECK
 * (true) 写策略。指纹只证明「与基线一致」，不证明策略本身正确。
 *
 * 运行时监控（DatabaseRoleMonitor，见文件末尾）：启动门禁只证明启动
 * 时刻合规；运行期被 GRANT/ALTER ROLE 放大须靠周期复查发现。监控
 * 复用同一快照 SQL 与判定，告警/失败记录/检测延迟口径见该类注释。
 *
 * 不检查 TEMPORARY：PostgreSQL 默认把 TEMPORARY 授给 PUBLIC，db-init
 * 只撤销运行时角色的直接授权，有效权限恒为真，检查它只会误报；
 * 临时表不触及业务数据，风险口径见 docs/db-init原始脚本执行报告.md。
 * 本门禁只做安全判定，不代替功能可用性检查（缺授权会在业务路径报错）。
 */

export type RuntimeRole = "llx_app" | "llx_platform";
/** 受限只读监控角色：仅目录查询，零业务授权（见文件头）。 */
export type MonitorRole = "llx_monitor";
/** 可被门禁/监控检查的角色（含监控角色自查）。 */
export type CheckedRole = RuntimeRole | MonitorRole;
export const CHECKED_ROLES: readonly CheckedRole[] = [
  "llx_app",
  "llx_platform",
  "llx_monitor",
];

/** 只读查询执行器：执行快照 SQL 并返回行数组（每行含 snapshot 字段）。 */
export type RoleGateQuery = (
  sql: string,
) => Promise<Array<{ snapshot: DatabaseRoleSnapshot }>>;

/**
 * 连接串静态校验（连接前）：用户名必须与期望角色逐字一致，且禁止
 * options 启动参数夹带 role / session_authorization。仅靠实查
 * current_user 不够：超级用户连接串可经 SET SESSION AUTHORIZATION
 * 把 session_user 与 current_user 同时伪装成运行时角色；用户名
 * 静态校验把这类误配/夹带挡在连接之前。密码不在此校验、永不回显。
 */
export function validateRuntimeDatabaseUrl(
  rawUrl: string,
  expectedRole: CheckedRole,
  label: string,
): string[] {
  const violations: string[] = [];
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return [`${label} 不是合法 URL`];
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    violations.push(`${label} 协议必须为 postgresql://（实际 ${url.protocol}//）`);
  }
  const username = decodeURIComponent(url.username);
  if (username !== expectedRole) {
    violations.push(
      `${label} 用户名必须为 ${expectedRole}（实际 ${username || "空"}；禁止迁移/属主/超级用户账号冒充运行时角色）`,
    );
  }
  const options = url.searchParams.get("options") ?? "";
  if (/\b(role|session_authorization)\b/i.test(options)) {
    violations.push(
      `${label} 的 options 启动参数禁止夹带 role / session_authorization（防 SET ROLE / SET SESSION AUTHORIZATION 伪装）`,
    );
  }
  return violations;
}

export interface DatabaseRoleSnapshot {
  currentUser: string;
  sessionUser: string;
  databaseName: string;
  serverVersion: string;
  canLogin: boolean;
  isSuperuser: boolean;
  bypassRls: boolean;
  canCreateDb: boolean;
  canCreateRole: boolean;
  canReplicate: boolean;
  /** 显式成员关系（pg_auth_members），继承这些角色的全部权限。 */
  memberOfRoles: string[];
  createOnPublicSchema: boolean;
  createOnDatabase: boolean;
  /** 有效危险权限，形如 "Order:TRUNCATE"。 */
  dangerousTablePrivileges: string[];
  /** 有效 DELETE 权限的 public 表名（llx_platform 应为空）。 */
  deleteOnTables: string[];
  /** _prisma_migrations 上的有效权限；null 表示表不存在。 */
  prismaMigrationsPrivileges: string[] | null;
  /**
   * 关键限权表的有效权限布尔值；表不存在时该表为 null。
   * 键为 "表名:权限" 或 "表名.列名:UPDATE"。
   */
  specialPrivileges: Record<string, boolean | null>;
  /**
   * 以下扩展字段由当前快照 SQL 必定返回；声明为可选仅为兼容旧测试
   * 夹具。运行时监控会把缺失字段视为检查失败（不静默放行），
   * 启动门禁的纯判定对 undefined 跳过（旧快照兼容）。
   */
  /** 其他角色成为本角色成员（可继承本角色全部权限）的角色名。 */
  membersOfThisRole?: string[];
  /** PUBLIC 授权，形如 "Order:UPDATE" / "Order.tenantId:SELECT"。 */
  publicPrivileges?: string[];
  /** PUBLIC 的模式/数据库 CREATE，形如 "schema:public:CREATE"。 */
  publicCreatePrivileges?: string[];
  /** 本角色拥有的对象，形如 "table:Order" / "schema:public" / "database:llx_store"。 */
  ownedObjects?: string[];
  /** 有 CREATE 的非系统模式名（含 public）。 */
  createOnSchemas?: string[];
  /** 有 UPDATE（可 setval 改序列）的 public 序列名。 */
  sequenceUpdatePrivileges?: string[];
  /** 可执行的 public SECURITY DEFINER 函数签名。 */
  securityDefinerFunctions?: string[];
  /** 危险默认权限，形如 "PUBLIC:r:SELECT" / "llx_app:r:TRUNCATE"。 */
  dangerousDefaultPrivileges?: string[];
  /** 含 tenantId 但未启用并强制 RLS 的表（TenantDomain 为已登记例外）。 */
  rlsDisabledTenantTables?: string[];
  /** 被查角色（经 llx_monitor 连接时与 currentUser 不同）。 */
  checkedRole?: string;
  /** 被查角色是否存在于 pg_roles。 */
  checkedRoleExists?: boolean;
  /** llx_monitor 自查：public 下全部有效表/列权限（应为空）。 */
  anyTablePrivileges?: string[];
  /** llx_monitor 自查：public 下全部有效序列权限（应为空）。 */
  anySequencePrivileges?: string[];
  /** RLS 策略指纹（pg_policy 清单 + RLS 开关的 MD5，见文件头）。 */
  rlsPolicyFingerprint?: string;
  /** public 下 RLS 策略总数。 */
  rlsPolicyCount?: number;
  /** 含 tenantId 表上 PUBLIC/llx_app 的 true 写策略，形如 "Order:pol:*"。 */
  permissiveTrueWritePolicies?: string[];
}

export interface EvaluateGateOptions {
  /** 钉扎的 RLS 策略指纹；不一致（含快照缺失）即违规。 */
  expectedRlsPolicyFingerprint?: string;
}

/** llx_app 关键限权表：以下权限必须为假（与 db-init 例外清单一致）。 */
const APP_FORBIDDEN_SPECIAL: Record<string, string> = {
  "DomainEvent:UPDATE": "DomainEvent 为追加式审计，llx_app 不得 UPDATE",
  "DomainEvent:DELETE": "DomainEvent 为追加式审计，llx_app 不得 DELETE",
  "MfaTotpUse:UPDATE": "MfaTotpUse 核销记录不可改写，llx_app 不得 UPDATE（防改 counter 重放 TOTP）",
  "SubscriptionReminder:INSERT": "SubscriptionReminder 由平台生成，llx_app 只读，不得 INSERT",
  "SubscriptionReminder:UPDATE": "SubscriptionReminder 由平台生成，llx_app 只读，不得 UPDATE",
  "SubscriptionReminder:DELETE": "SubscriptionReminder 由平台生成，llx_app 只读，不得 DELETE",
  "StoreSubscription:INSERT": "StoreSubscription 由平台创建，llx_app 不得 INSERT",
  "StoreSubscription:UPDATE": "StoreSubscription 仅允许列级 UPDATE，llx_app 不得有表级 UPDATE",
  "StoreSubscription:DELETE": "StoreSubscription 生命周期由平台管理，llx_app 不得 DELETE",
  "StoreSubscription.planCode:UPDATE": "StoreSubscription.planCode 为生命周期列，llx_app 不得 UPDATE",
  "StoreSubscription.status:UPDATE": "StoreSubscription.status 为生命周期列，llx_app 不得 UPDATE",
  "StoreSubscription.currentPeriodEnd:UPDATE":
    "StoreSubscription.currentPeriodEnd 为生命周期列，llx_app 不得 UPDATE",
  "StorePlan:UPDATE": "StorePlan 更新走 llx_platform，llx_app 不得 UPDATE",
  "StorePlan:DELETE": "StorePlan 更新走 llx_platform，llx_app 不得 DELETE",
};

/**
 * llx_platform 允许 DELETE 的配置类表（与 scripts/db-init.sql 平台
 * 清单及易支付迁移 20261227080000 一致）：任务死信/告警可清理，
 * 易支付配置可删除；商户/通道/订单/结算等财务与审计记录不在此列。
 */
const PLATFORM_DELETE_ALLOWED: ReadonlySet<string> = new Set([
  "JobDeadLetter",
  "JobAlert",
  "EpayMerchantGroup",
  "EpayBlacklist",
  "EpayReceivingCode",
  "EpayInviteCode",
  "EpayDomainWhitelist",
  "EpayAnnouncement",
]);

/** 纯判定：返回全部违规项，空数组表示通过。便于单元测试与报告引用。 */
export function evaluateDatabaseRoleGate(
  snapshot: DatabaseRoleSnapshot,
  expectedRole: CheckedRole,
  options: EvaluateGateOptions = {},
): string[] {
  const violations: string[] = [];

  if (snapshot.checkedRoleExists === false) {
    violations.push(
      `被查角色 ${expectedRole} 不存在（db-init 未预建或角色被删除），拒绝启动`,
    );
  }
  if (snapshot.checkedRole !== undefined && snapshot.checkedRole !== expectedRole) {
    violations.push(
      `快照被查角色为 ${snapshot.checkedRole}，期望 ${expectedRole}（快照 SQL 参数错误）`,
    );
  }
  if (snapshot.currentUser === expectedRole) {
    if (snapshot.sessionUser !== snapshot.currentUser) {
      violations.push(
        `session_user=${snapshot.sessionUser} 与 current_user=${snapshot.currentUser} 不一致（疑似 SET ROLE）`,
      );
    }
  } else if (snapshot.currentUser === "llx_monitor" && expectedRole !== "llx_monitor") {
    // 经受限监控角色查被查角色：连接本身必须是真实 llx_monitor
    // 会话（禁止 SET ROLE 冒充监控角色），且快照须标明被查角色。
    if (snapshot.sessionUser !== "llx_monitor") {
      violations.push(
        `监控连接 session_user=${snapshot.sessionUser} 与 current_user=llx_monitor 不一致（疑似 SET ROLE 冒充监控角色）`,
      );
    }
    if (snapshot.checkedRole === undefined) {
      violations.push("经 llx_monitor 查询的快照缺少 checkedRole，无法确认被查角色");
    }
  } else {
    violations.push(
      `实际登录角色为 ${snapshot.currentUser}，期望 ${expectedRole}（连接串配错或误用迁移/属主账号）`,
    );
    if (snapshot.sessionUser !== snapshot.currentUser) {
      violations.push(
        `session_user=${snapshot.sessionUser} 与 current_user=${snapshot.currentUser} 不一致（疑似 SET ROLE）`,
      );
    }
  }
  if (!snapshot.canLogin) violations.push("角色无 LOGIN 属性");
  if (snapshot.isSuperuser) violations.push("角色为 SUPERUSER，可绕过全部权限与 RLS");
  if (snapshot.bypassRls) violations.push("角色为 BYPASSRLS，可绕过行级安全策略");
  if (snapshot.canCreateDb) violations.push("角色为 CREATEDB");
  if (snapshot.canCreateRole) violations.push("角色为 CREATEROLE，可自建/放大角色");
  if (snapshot.canReplicate) violations.push("角色为 REPLICATION，可读取复制流");
  if (snapshot.memberOfRoles.length > 0) {
    violations.push(
      `角色是其他角色的成员并继承其权限：${snapshot.memberOfRoles.join(", ")}（db-init 不收敛成员关系，须人工移除）`,
    );
  }
  if (snapshot.createOnPublicSchema) violations.push("角色对 public 模式有 CREATE，可自建对象");
  if (snapshot.createOnDatabase) violations.push("角色对当前数据库有 CREATE");
  if (snapshot.dangerousTablePrivileges.length > 0) {
    violations.push(
      `存在 TRUNCATE/REFERENCES/TRIGGER 有效权限：${snapshot.dangerousTablePrivileges.join(", ")}`,
    );
  }

  if (snapshot.prismaMigrationsPrivileges === null) {
    violations.push("_prisma_migrations 不存在：迁移未完成，拒绝启动");
  } else if (snapshot.prismaMigrationsPrivileges.length > 0) {
    violations.push(
      `对 _prisma_migrations 存在权限：${snapshot.prismaMigrationsPrivileges.join(", ")}（应为零授权，迁移后须重跑 db-init）`,
    );
  }

  if (expectedRole === "llx_app") {
    for (const [key, message] of Object.entries(APP_FORBIDDEN_SPECIAL)) {
      const value = snapshot.specialPrivileges[key];
      if (value === null || value === undefined) {
        violations.push(`关键表不存在（${key.split(":")[0]}）：迁移未完成，拒绝启动`);
      } else if (value) {
        violations.push(message);
      }
    }
  }

  if (expectedRole === "llx_platform" || expectedRole === "llx_monitor") {
    const forbiddenDelete = expectedRole === "llx_platform"
      ? snapshot.deleteOnTables.filter((table) => !PLATFORM_DELETE_ALLOWED.has(table))
      : snapshot.deleteOnTables;
    if (forbiddenDelete.length > 0) {
      violations.push(
        `${expectedRole} 对以下表有 DELETE（仅配置类表允许删除）：${forbiddenDelete.join(", ")}`,
      );
    }
  }
  if (expectedRole === "llx_monitor") {
    if (snapshot.anyTablePrivileges && snapshot.anyTablePrivileges.length > 0) {
      violations.push(
        `llx_monitor 存在业务表/列授权（监控角色应零授权）：${snapshot.anyTablePrivileges.join(", ")}`,
      );
    }
    if (snapshot.anySequencePrivileges && snapshot.anySequencePrivileges.length > 0) {
      violations.push(
        `llx_monitor 存在序列授权（监控角色应零授权）：${snapshot.anySequencePrivileges.join(", ")}`,
      );
    }
  }
  if (expectedRole === "llx_platform") {
    const userSelect = snapshot.specialPrivileges["User:SELECT"];
    if (userSelect === null || userSelect === undefined) {
      violations.push("关键表不存在（User）：迁移未完成，拒绝启动");
    } else if (userSelect) {
      violations.push("llx_platform 对 User 有表级 SELECT（仅应有 id/email 列级授权）");
    }
  }

  // ---- 扩展面（字段缺失时跳过，兼容旧快照；监控层另行要求齐全） ----
  if (snapshot.membersOfThisRole && snapshot.membersOfThisRole.length > 0) {
    violations.push(
      `其他角色是 ${expectedRole} 的成员并可继承其权限：${snapshot.membersOfThisRole.join(", ")}（须人工移除成员关系）`,
    );
  }
  if (snapshot.publicPrivileges && snapshot.publicPrivileges.length > 0) {
    violations.push(
      `PUBLIC 存在业务表授权（任何登录角色均可获得）：${snapshot.publicPrivileges.join(", ")}`,
    );
  }
  if (snapshot.publicCreatePrivileges && snapshot.publicCreatePrivileges.length > 0) {
    violations.push(
      `PUBLIC 存在 CREATE 授权：${snapshot.publicCreatePrivileges.join(", ")}`,
    );
  }
  if (snapshot.ownedObjects && snapshot.ownedObjects.length > 0) {
    violations.push(
      `运行时角色拥有对象（属主可 ALTER/DROP/TRUNCATE 并改 RLS 策略）：${snapshot.ownedObjects.join(", ")}`,
    );
  }
  if (snapshot.createOnSchemas && snapshot.createOnSchemas.length > 0) {
    violations.push(
      `角色对以下模式有 CREATE，可自建对象：${snapshot.createOnSchemas.join(", ")}`,
    );
  }
  if (snapshot.sequenceUpdatePrivileges && snapshot.sequenceUpdatePrivileges.length > 0) {
    violations.push(
      `角色对以下序列有 UPDATE（可 setval 篡改序列）：${snapshot.sequenceUpdatePrivileges.join(", ")}`,
    );
  }
  if (snapshot.securityDefinerFunctions && snapshot.securityDefinerFunctions.length > 0) {
    violations.push(
      `角色可执行 SECURITY DEFINER 函数（以函数属主权限运行）：${snapshot.securityDefinerFunctions.join(", ")}`,
    );
  }
  if (
    snapshot.dangerousDefaultPrivileges &&
    snapshot.dangerousDefaultPrivileges.length > 0
  ) {
    violations.push(
      `存在危险默认权限（新建对象将自动放大授权）：${snapshot.dangerousDefaultPrivileges.join(", ")}`,
    );
  }
  if (snapshot.rlsDisabledTenantTables && snapshot.rlsDisabledTenantTables.length > 0) {
    violations.push(
      `含 tenantId 的表未启用并强制 RLS（TenantDomain 除外）：${snapshot.rlsDisabledTenantTables.join(", ")}`,
    );
  }
  if (
    snapshot.permissiveTrueWritePolicies &&
    snapshot.permissiveTrueWritePolicies.length > 0
  ) {
    violations.push(
      `含 tenantId 的表存在 PUBLIC/llx_app 的 USING/WITH CHECK (true) 写策略（租户隔离被写穿）：${snapshot.permissiveTrueWritePolicies.join(", ")}`,
    );
  }
  if (options.expectedRlsPolicyFingerprint) {
    if (!snapshot.rlsPolicyFingerprint) {
      violations.push("快照缺少 RLS 策略指纹，无法与钉扎值比对");
    } else if (snapshot.rlsPolicyFingerprint !== options.expectedRlsPolicyFingerprint) {
      violations.push(
        `RLS 策略指纹与钉扎值不一致：实际 ${snapshot.rlsPolicyFingerprint}，钉扎 ${options.expectedRlsPolicyFingerprint}（策略被改动或迁移后未更新钉扎值）`,
      );
    }
  }

  return violations;
}

/** 快照查询 SQL（只读目录查询）。role 为 SQL 表达式：current_user 或白名单角色字面量。 */
function buildSnapshotSql(role: string): string {
  return `
    WITH me AS (
      SELECT oid, rolname, rolsuper, rolbypassrls, rolcreatedb,
             rolcreaterole, rolreplication, rolcanlogin
      FROM pg_roles WHERE rolname = ${role}
    ),
    public_tables AS (
      SELECT c.oid, c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    )
    SELECT jsonb_build_object(
      'currentUser', current_user,
      'sessionUser', session_user,
      'databaseName', current_database(),
      'serverVersion', current_setting('server_version'),
      'canLogin', (SELECT rolcanlogin FROM me),
      'isSuperuser', (SELECT rolsuper FROM me),
      'bypassRls', (SELECT rolbypassrls FROM me),
      'canCreateDb', (SELECT rolcreatedb FROM me),
      'canCreateRole', (SELECT rolcreaterole FROM me),
      'canReplicate', (SELECT rolreplication FROM me),
      'memberOfRoles', COALESCE((
        SELECT jsonb_agg(granted.rolname ORDER BY granted.rolname)
        FROM pg_auth_members m
        JOIN pg_roles granted ON granted.oid = m.roleid
        WHERE m.member = (SELECT oid FROM me)
      ), '[]'::jsonb),
      'createOnPublicSchema', has_schema_privilege(${role}, 'public', 'CREATE'),
      'createOnDatabase', has_database_privilege(${role}, current_database(), 'CREATE'),
      'dangerousTablePrivileges', COALESCE((
        SELECT jsonb_agg(t.relname || ':' || p.priv ORDER BY t.relname, p.priv)
        FROM public_tables t
        CROSS JOIN (VALUES ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
        WHERE has_table_privilege(${role}, t.oid, p.priv)
      ), '[]'::jsonb),
      'deleteOnTables', COALESCE((
        SELECT jsonb_agg(t.relname ORDER BY t.relname)
        FROM public_tables t
        WHERE has_table_privilege(${role}, t.oid, 'DELETE')
      ), '[]'::jsonb),
      'prismaMigrationsPrivileges', CASE
        WHEN to_regclass('public._prisma_migrations') IS NULL THEN NULL
        ELSE COALESCE((
          SELECT jsonb_agg(p.priv ORDER BY p.priv)
          -- 不查 MAINTAIN：该权限类型 PostgreSQL 17 才引入，16 上
          -- has_table_privilege 会直接报错；门禁须兼容 16（见版本报告）。
          FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                       ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
          WHERE has_table_privilege(${role}, 'public._prisma_migrations', p.priv)
        ), '[]'::jsonb)
      END,
      'specialPrivileges', jsonb_build_object(
        'DomainEvent:UPDATE', CASE WHEN to_regclass('public."DomainEvent"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."DomainEvent"', 'UPDATE') END,
        'DomainEvent:DELETE', CASE WHEN to_regclass('public."DomainEvent"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."DomainEvent"', 'DELETE') END,
        'MfaTotpUse:UPDATE', CASE WHEN to_regclass('public."MfaTotpUse"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."MfaTotpUse"', 'UPDATE') END,
        'SubscriptionReminder:INSERT', CASE WHEN to_regclass('public."SubscriptionReminder"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."SubscriptionReminder"', 'INSERT') END,
        'SubscriptionReminder:UPDATE', CASE WHEN to_regclass('public."SubscriptionReminder"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."SubscriptionReminder"', 'UPDATE') END,
        'SubscriptionReminder:DELETE', CASE WHEN to_regclass('public."SubscriptionReminder"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."SubscriptionReminder"', 'DELETE') END,
        'StoreSubscription:INSERT', CASE WHEN to_regclass('public."StoreSubscription"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."StoreSubscription"', 'INSERT') END,
        'StoreSubscription:UPDATE', CASE WHEN to_regclass('public."StoreSubscription"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."StoreSubscription"', 'UPDATE') END,
        'StoreSubscription:DELETE', CASE WHEN to_regclass('public."StoreSubscription"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."StoreSubscription"', 'DELETE') END,
        'StoreSubscription.planCode:UPDATE', CASE WHEN to_regclass('public."StoreSubscription"') IS NULL THEN NULL
          ELSE has_column_privilege(${role}, 'public."StoreSubscription"', 'planCode', 'UPDATE') END,
        'StoreSubscription.status:UPDATE', CASE WHEN to_regclass('public."StoreSubscription"') IS NULL THEN NULL
          ELSE has_column_privilege(${role}, 'public."StoreSubscription"', 'status', 'UPDATE') END,
        'StoreSubscription.currentPeriodEnd:UPDATE', CASE WHEN to_regclass('public."StoreSubscription"') IS NULL THEN NULL
          ELSE has_column_privilege(${role}, 'public."StoreSubscription"', 'currentPeriodEnd', 'UPDATE') END,
        'StorePlan:UPDATE', CASE WHEN to_regclass('public."StorePlan"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."StorePlan"', 'UPDATE') END,
        'StorePlan:DELETE', CASE WHEN to_regclass('public."StorePlan"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."StorePlan"', 'DELETE') END,
        'User:SELECT', CASE WHEN to_regclass('public."User"') IS NULL THEN NULL
          ELSE has_table_privilege(${role}, 'public."User"', 'SELECT') END
      ),
      -- ===== 扩展面（运行时监控与启动门禁共用）=====
      'membersOfThisRole', COALESCE((
        SELECT jsonb_agg(member.rolname ORDER BY member.rolname)
        FROM pg_auth_members m
        JOIN pg_roles member ON member.oid = m.member
        WHERE m.roleid = (SELECT oid FROM me)
      ), '[]'::jsonb),
      -- PUBLIC：写/危险权限对任何 public 表都报；SELECT 只报含
      -- tenantId 的表与 _prisma_migrations（扩展参考表如
      -- spatial_ref_sys 的 PUBLIC SELECT 不误报，见审计报告）。
      'publicPrivileges', COALESCE((
        SELECT jsonb_agg(x ORDER BY x) FROM (
          SELECT c.relname || ':' || acl.privilege_type AS x
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND acl.grantee = 0
            AND (acl.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
                 OR (acl.privilege_type = 'SELECT' AND (
                   c.relname = '_prisma_migrations'
                   OR EXISTS (SELECT 1 FROM pg_attribute a
                              WHERE a.attrelid = c.oid AND a.attname = 'tenantId'
                                AND a.attnum > 0 AND NOT a.attisdropped))))
          UNION ALL
          SELECT c.relname || '.' || a.attname || ':' || acl.privilege_type
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
          WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped
            AND acl.grantee = 0
            AND acl.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
            AND EXISTS (SELECT 1 FROM pg_attribute t
                        WHERE t.attrelid = c.oid AND t.attname = 'tenantId'
                          AND t.attnum > 0 AND NOT t.attisdropped)
        ) s
      ), '[]'::jsonb),
      'publicCreatePrivileges', COALESCE((
        SELECT jsonb_agg(x ORDER BY x) FROM (
          SELECT 'schema:' || n.nspname || ':CREATE' AS x
          FROM pg_namespace n
          CROSS JOIN LATERAL aclexplode(n.nspacl) AS acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'CREATE'
            AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
          UNION ALL
          SELECT 'database:' || d.datname || ':CREATE'
          FROM pg_database d
          CROSS JOIN LATERAL aclexplode(d.datacl) AS acl
          WHERE d.datname = current_database()
            AND acl.grantee = 0 AND acl.privilege_type = 'CREATE'
        ) s
      ), '[]'::jsonb),
      'ownedObjects', COALESCE((
        SELECT jsonb_agg(x ORDER BY x) FROM (
          SELECT 'table:' || c.relname AS x
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relowner = (SELECT oid FROM me)
          UNION ALL
          SELECT 'schema:' || n.nspname FROM pg_namespace n
          WHERE n.nspowner = (SELECT oid FROM me)
            AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
          UNION ALL
          SELECT 'database:' || d.datname FROM pg_database d
          WHERE d.datname = current_database() AND d.datdba = (SELECT oid FROM me)
        ) s
      ), '[]'::jsonb),
      'createOnSchemas', COALESCE((
        SELECT jsonb_agg(n.nspname ORDER BY n.nspname)
        FROM pg_namespace n
        WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
          AND has_schema_privilege(${role}, n.oid, 'CREATE')
      ), '[]'::jsonb),
      'sequenceUpdatePrivileges', COALESCE((
        SELECT jsonb_agg(c.relname ORDER BY c.relname)
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'S'
          AND CASE WHEN c.relkind = 'S'
                   THEN has_sequence_privilege(${role}, c.oid, 'UPDATE')
                   ELSE false END
      ), '[]'::jsonb),
      'securityDefinerFunctions', COALESCE((
        SELECT jsonb_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
                         ORDER BY p.proname)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
          AND has_function_privilege(${role}, p.oid, 'EXECUTE')
      ), '[]'::jsonb),
      'dangerousDefaultPrivileges', COALESCE((
        SELECT jsonb_agg(x ORDER BY x) FROM (
          SELECT (CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                       ELSE (SELECT rolname FROM pg_roles WHERE oid = acl.grantee) END)
                 || ':' || d.defaclobjtype::text || ':' || acl.privilege_type AS x
          FROM pg_default_acl d
          CROSS JOIN LATERAL aclexplode(d.defaclacl) AS acl
          WHERE d.defaclnamespace = 'public'::regnamespace
            AND d.defaclobjtype IN ('r', 'S', 'n')
            AND (acl.grantee = 0
                 OR acl.privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')
                 OR (acl.grantee = (SELECT oid FROM me)
                     AND ${role} = 'llx_platform'
                     AND acl.privilege_type = 'DELETE')
                 OR (acl.grantee = (SELECT oid FROM me)
                     AND ${role} = 'llx_monitor'))
        ) s
      ), '[]'::jsonb),
      'rlsDisabledTenantTables', COALESCE((
        SELECT jsonb_agg(c.relname ORDER BY c.relname)
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND c.relname <> 'TenantDomain'
          AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
          AND EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = c.oid AND a.attname = 'tenantId'
                        AND a.attnum > 0 AND NOT a.attisdropped)
      ), '[]'::jsonb)
,
      'checkedRole', ${role},
      'checkedRoleExists', EXISTS (SELECT 1 FROM me),
      -- llx_monitor 自查零授权：写/危险权限查全部 public 对象，SELECT
      -- 排除扩展成员表（如 spatial_ref_sys 的 PUBLIC SELECT 非业务数据）。
      'anyTablePrivileges', CASE WHEN ${role} <> 'llx_monitor' THEN '[]'::jsonb
        ELSE COALESCE((
          SELECT jsonb_agg(x ORDER BY x) FROM (
            SELECT c.relname || ':' || p.priv AS x
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                               ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND has_table_privilege(${role}, c.oid, p.priv)
              AND (p.priv <> 'SELECT' OR NOT EXISTS (
                SELECT 1 FROM pg_depend d
                WHERE d.objid = c.oid AND d.deptype = 'e'))
            UNION ALL
            SELECT c.relname || '.' || a.attname || ':' || acl.privilege_type
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
            WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped
              AND acl.grantee = (SELECT oid FROM me)
          ) s
        ), '[]'::jsonb) END,
      'anySequencePrivileges', CASE WHEN ${role} <> 'llx_monitor' THEN '[]'::jsonb
        ELSE COALESCE((
          SELECT jsonb_agg(c.relname || ':' || p.priv ORDER BY c.relname, p.priv)
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) AS p(priv)
          WHERE n.nspname = 'public' AND c.relkind = 'S'
            AND CASE WHEN c.relkind = 'S'
                     THEN has_sequence_privilege(${role}, c.oid, p.priv)
                     ELSE false END
        ), '[]'::jsonb) END,
      'rlsPolicyCount', (
        SELECT count(*)::int FROM pg_policy pol
        JOIN pg_class c ON c.oid = pol.polrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
      ),
      -- RLS 策略指纹：策略清单（表/名/宽容性/命令/角色/USING/WITH
      -- CHECK 表达式）+ 相关表 RLS 开关，排序后 MD5。表达式经
      -- pg_get_expr 规范化，同一策略跨连接结果一致；任何策略增删改、
      -- 角色变更、RLS 开关变更都会改变指纹。
      'rlsPolicyFingerprint', md5(COALESCE((
        SELECT string_agg(line, E'\\n' ORDER BY line) FROM (
          SELECT 'policy|' || c.relname || '|' || pol.polname || '|' ||
                 pol.polpermissive::text || '|' || pol.polcmd::text || '|' ||
                 COALESCE((
                   SELECT string_agg(
                     CASE WHEN r = 0 THEN 'PUBLIC'
                          ELSE COALESCE((SELECT rolname FROM pg_roles WHERE oid = r),
                                        'oid:' || r::text) END,
                     ',' ORDER BY r)
                   FROM unnest(pol.polroles) AS r
                 ), '') || '|' ||
                 COALESCE(pg_get_expr(pol.polqual, pol.polrelid), '') || '|' ||
                 COALESCE(pg_get_expr(pol.polwithcheck, pol.polrelid), '') AS line
          FROM pg_policy pol
          JOIN pg_class c ON c.oid = pol.polrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
          UNION ALL
          SELECT 'rls|' || c.relname || '|' || c.relrowsecurity::text || '|' ||
                 c.relforcerowsecurity::text
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
            AND (c.relrowsecurity OR EXISTS (
              SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attname = 'tenantId'
                AND a.attnum > 0 AND NOT a.attisdropped))
        ) s
      ), '')),
      'permissiveTrueWritePolicies', COALESCE((
        SELECT jsonb_agg(c.relname || ':' || pol.polname || ':' || pol.polcmd::text
                         ORDER BY c.relname, pol.polname)
        FROM pg_policy pol
        JOIN pg_class c ON c.oid = pol.polrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND pol.polpermissive
          AND pol.polcmd IN ('*', 'a', 'w', 'd')
          AND (pg_get_expr(pol.polqual, pol.polrelid) = 'true'
               OR pg_get_expr(pol.polwithcheck, pol.polrelid) = 'true')
          AND (0 = ANY (pol.polroles)
               OR EXISTS (SELECT 1 FROM pg_roles r
                          WHERE r.rolname = 'llx_app' AND r.oid = ANY (pol.polroles)))
          AND EXISTS (
            SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = c.oid AND a.attname = 'tenantId'
              AND a.attnum > 0 AND NOT a.attisdropped)
      ), '[]'::jsonb)
    ) AS snapshot
`;
}


/**
 * 按被查角色生成快照 SQL：连接角色可以是被查角色本身（API 自查），
 * 也可以是 llx_monitor（Worker 收敛形态）。角色名只接受白名单，
 * 以字面量进入 SQL，无注入面。
 */
export function buildDatabaseRoleSnapshotSql(targetRole: CheckedRole): string {
  if (!CHECKED_ROLES.includes(targetRole)) {
    throw new Error(`未知被查角色：${String(targetRole)}`);
  }
  return buildSnapshotSql(`'${targetRole}'`);
}

/** 兼容导出：以 current_user 为被查角色的快照 SQL（只读目录查询）。 */
export const DATABASE_ROLE_SNAPSHOT_SQL = buildSnapshotSql("current_user");


/**
 * 实查当前连接的角色快照。全部为只读目录查询，不写任何数据。
 * has_*_privilege 返回有效权限（含 PUBLIC 与成员继承），与真实可执行
 * 能力一致；成员关系另行单独报告以便定位来源。
 */
export async function fetchDatabaseRoleSnapshot(
  query: RoleGateQuery,
  targetRole?: CheckedRole,
): Promise<DatabaseRoleSnapshot> {
  const rows = await query(
    targetRole ? buildDatabaseRoleSnapshotSql(targetRole) : DATABASE_ROLE_SNAPSHOT_SQL,
  );
  if (rows.length !== 1) {
    throw new Error("数据库角色门禁查询无结果，拒绝启动");
  }
  return rows[0].snapshot;
}


/**
 * 启动门禁入口：违规即抛错，调用方须在监听端口（API）/ 创建队列
 * 与调度（Worker）之前调用，并以非零码退出。返回快照供启动日志
 * 记录角色/库/服务端版本。
 */
export async function assertDatabaseRoleGate(
  query: RoleGateQuery,
  expectedRole: CheckedRole,
  label: string,
  options: EvaluateGateOptions = {},
): Promise<DatabaseRoleSnapshot> {
  const snapshot = await fetchDatabaseRoleSnapshot(query, expectedRole);
  const violations = evaluateDatabaseRoleGate(snapshot, expectedRole, options);
  if (violations.length > 0) {
    throw new Error(
      `数据库角色启动门禁未通过（${label}，期望 ${expectedRole}，实际 ${snapshot.currentUser}）：\n- ${violations.join("\n- ")}`,
    );
  }
  return snapshot;
}

/**
 * 运行时权限周期监控：启动门禁之后，角色仍可能被运行期
 * GRANT / ALTER ROLE / 成员授予 / PUBLIC 授权 / RLS 关闭等方式放大，
 * 下一次重启前无人发现。本监控按固定间隔复查同一快照与同一判定，
 * 把「发现窗口」从「到下次重启为止（无界）」收敛为可计算的上界。
 *
 * 检测延迟口径（诚实边界）：
 * - 调度为「上一轮全部目标检查完成后，再等 intervalMs 启动下一轮」
 *   （不重叠、不堆积），单目标检查以 timeoutMs 为界（超时记失败）。
 * - 权限变更若恰在某轮检查完成之后发生，最坏要在
 *   intervalMs + timeoutMs 后才被下一轮发现（worstCaseDetectionMs）。
 *   默认 intervalMs=60s、timeoutMs=10s 时最坏约 70s，期望约
 *   intervalMs/2 + 单次查询耗时。监控只保证「发现」，不保证处置：
 *   告警无人响应时暴露窗口继续延长，须配合值班与处置流程；
 *   onViolation='exit' 可在确认违规后失败关闭（见 API/Worker 接入）。
 * - 监控与被监控对象同进程：进程被攻陷时监控本身不可信（可被停用、
 *   可伪造通过）。它防的是运维误操作、迁移后未收敛、外部 DBA 变更
 *   等「权限漂移」，不防应用层已被攻陷——后者须靠数据库侧审计
 *   （如 pgaudit / 云审计日志）与独立监控角色，见安全报告。
 *
 * 告警与失败记录：
 * - 违规（判定不通过）与检查失败（连接/查询/超时/快照字段缺失）
 *   都记入有界环形失败记录（maxFailureRecords），含时间、目标、
 *   连续失败次数与明细；状态可经 getStatus() 读取。
 * - 告警经 onAlert 回调发出：首次失败立即告警，同一签名在
 *   alertCooldownMs 内不重复告警（记录仍逐轮保留），签名变化
 *   立即再告警，恢复时发 recovery 告警。告警回调自身失败只计数
 *   并保留脱敏后的错误摘要，不中断监控、不吞掉原始失败记录。
 * - 错误摘要做连接串脱敏（postgresql://… 一律替换），违规明细
 *   本身不含密码/连接串。
 */

export interface RoleMonitorTarget {
  label: string;
  expectedRole: CheckedRole;
  query: RoleGateQuery;
  /**
   * 是否在本目标上做 RLS 策略指纹漂移判定（默认 true）。同一数据库
   * 多目标时只在一个目标开启，避免同一漂移重复告警。
   */
  checkRlsFingerprint?: boolean;
}

export interface RoleMonitorCheckResult {
  label: string;
  expectedRole: CheckedRole;
  checkedAt: string;
  durationMs: number;
  ok: boolean;
  violations: string[];
  /** 检查本身失败（连接/查询/超时/字段缺失）时的脱敏摘要。 */
  error?: string;
  currentUser?: string;
  databaseName?: string;
  serverVersion?: string;
  rlsPolicyFingerprint?: string;
  rlsPolicyCount?: number;
}

export interface RoleMonitorFailureRecord {
  at: string;
  label: string;
  expectedRole: CheckedRole;
  kind: "violation" | "check_failed";
  violations: string[];
  error?: string;
  consecutiveFailures: number;
  durationMs: number;
}

export interface RoleMonitorAlert {
  severity: "CRITICAL" | "ERROR" | "INFO";
  event:
    | "db_role_monitor.violation"
    | "db_role_monitor.check_failed"
    | "db_role_monitor.recovered";
  label: string;
  expectedRole: CheckedRole;
  at: string;
  violations: string[];
  error?: string;
  consecutiveFailures: number;
  intervalMs: number;
  worstCaseDetectionMs: number;
  rlsPolicyFingerprint?: string;
}

export interface DatabaseRoleMonitorOptions {
  targets: RoleMonitorTarget[];
  /** 两轮检查之间的等待（上一轮完成后起算），默认 60_000。 */
  intervalMs?: number;
  /** 单目标检查超时，默认 10_000；超时记 check_failed。 */
  timeoutMs?: number;
  /** 同一失败签名重复告警的冷却，默认 15 分钟。 */
  alertCooldownMs?: number;
  /** 失败记录环形上限，默认 100。 */
  maxFailureRecords?: number;
  /** 首次检查延迟（含多实例抖动由调用方传入），默认 0（立即）。 */
  initialDelayMs?: number;
  onAlert?: (alert: RoleMonitorAlert) => void | Promise<void>;
  onCheck?: (result: RoleMonitorCheckResult) => void;
  /** 确认违规（非检查失败）时的回调，如失败关闭退出。 */
  onViolation?: (result: RoleMonitorCheckResult) => void;
  /**
   * 钉扎的 RLS 策略指纹。未配置时以首轮成功取到的指纹为进程内
   * 基线，运行期漂移即违规（重启重置基线）；配置后与钉扎值比对，
   * 迁移改策略后须同步更新钉扎值，否则持续违规告警。
   */
  expectedRlsPolicyFingerprint?: string;
  now?: () => number;
}

export interface DatabaseRoleMonitorStatus {
  running: boolean;
  intervalMs: number;
  timeoutMs: number;
  worstCaseDetectionMs: number;
  totalRounds: number;
  totalChecks: number;
  totalFailures: number;
  alertDeliveryFailures: number;
  lastAlertError?: string;
  lastCheckAt?: string;
  lastSuccessAt?: string;
  targets: Record<
    string,
    {
      expectedRole: CheckedRole;
      consecutiveFailures: number;
      firstFailureAt?: string;
      lastFailureAt?: string;
      lastOkAt?: string;
      lastViolations: string[];
      lastError?: string;
      rlsPolicyFingerprint?: string;
      rlsPolicyFingerprintBaseline?: string;
    }
  >;
  failureRecords: RoleMonitorFailureRecord[];
}

/** 监控要求快照扩展字段齐全，缺失视为检查失败而非静默放行。 */
const MONITOR_REQUIRED_SNAPSHOT_FIELDS = [
  "membersOfThisRole",
  "publicPrivileges",
  "publicCreatePrivileges",
  "ownedObjects",
  "createOnSchemas",
  "sequenceUpdatePrivileges",
  "securityDefinerFunctions",
  "dangerousDefaultPrivileges",
  "rlsDisabledTenantTables",
  "anyTablePrivileges",
  "anySequencePrivileges",
  "permissiveTrueWritePolicies",
] as const;

export function sanitizeMonitorError(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[REDACTED]")
    .slice(0, 500);
}

interface TargetState {
  consecutiveFailures: number;
  firstFailureAt?: string;
  lastFailureAt?: string;
  lastOkAt?: string;
  lastViolations: string[];
  lastError?: string;
  rlsPolicyFingerprint?: string;
  rlsPolicyFingerprintBaseline?: string;
  lastAlertSignature?: string;
  lastAlertAtMs?: number;
}

export class DatabaseRoleMonitor {
  private readonly targets: RoleMonitorTarget[];
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly alertCooldownMs: number;
  private readonly maxFailureRecords: number;
  private readonly initialDelayMs: number;
  private readonly onAlert?: DatabaseRoleMonitorOptions["onAlert"];
  private readonly onCheck?: DatabaseRoleMonitorOptions["onCheck"];
  private readonly onViolation?: DatabaseRoleMonitorOptions["onViolation"];
  private readonly expectedRlsPolicyFingerprint?: string;
  private readonly now: () => number;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlight: Promise<RoleMonitorCheckResult[]> | null = null;
  private totalRounds = 0;
  private totalChecks = 0;
  private totalFailures = 0;
  private alertDeliveryFailures = 0;
  private lastAlertError: string | undefined;
  private lastCheckAt: string | undefined;
  private lastSuccessAt: string | undefined;
  private readonly states = new Map<string, TargetState>();
  private readonly failureRecords: RoleMonitorFailureRecord[] = [];

  constructor(options: DatabaseRoleMonitorOptions) {
    if (!options.targets || options.targets.length === 0) {
      throw new Error("DatabaseRoleMonitor 至少需要一个检查目标");
    }
    const labels = new Set(options.targets.map((t) => t.label));
    if (labels.size !== options.targets.length) {
      throw new Error("DatabaseRoleMonitor 目标 label 不得重复");
    }
    this.targets = options.targets;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.alertCooldownMs = options.alertCooldownMs ?? 15 * 60_000;
    this.maxFailureRecords = options.maxFailureRecords ?? 100;
    this.initialDelayMs = options.initialDelayMs ?? 0;
    if (!Number.isFinite(this.intervalMs) || this.intervalMs < 1_000 || this.intervalMs > 3_600_000) {
      throw new Error("DB 角色监控 intervalMs 必须在 1000..3600000 之间");
    }
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 120_000) {
      throw new Error("DB 角色监控 timeoutMs 必须在 100..120000 之间");
    }
    if (this.alertCooldownMs < 0 || this.maxFailureRecords < 1 || this.initialDelayMs < 0) {
      throw new Error("DB 角色监控 alertCooldownMs/maxFailureRecords/initialDelayMs 参数无效");
    }
    this.onAlert = options.onAlert;
    this.onCheck = options.onCheck;
    this.onViolation = options.onViolation;
    this.expectedRlsPolicyFingerprint =
      options.expectedRlsPolicyFingerprint?.trim() || undefined;
    this.now = options.now ?? Date.now;
    for (const target of this.targets) {
      this.states.set(target.label, { consecutiveFailures: 0, lastViolations: [] });
    }
  }

  get worstCaseDetectionMs(): number {
    return this.intervalMs + this.timeoutMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(this.initialDelayMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.runOnce()
        .catch(() => undefined)
        .finally(() => this.schedule(this.intervalMs));
    }, delayMs);
    // 监控不单独维持进程存活；宿主进程（API/Worker）自有生命周期。
    this.timer.unref?.();
  }

  /** 立即执行一轮（全部目标顺序检查）；与进行中的一轮合并，不重叠。 */
  runOnce(): Promise<RoleMonitorCheckResult[]> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runRound().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runRound(): Promise<RoleMonitorCheckResult[]> {
    this.totalRounds += 1;
    const results: RoleMonitorCheckResult[] = [];
    for (const target of this.targets) {
      results.push(await this.checkTarget(target));
    }
    return results;
  }

  private async checkTarget(target: RoleMonitorTarget): Promise<RoleMonitorCheckResult> {
    const startedMs = this.now();
    const state = this.states.get(target.label) as TargetState;
    let result: RoleMonitorCheckResult;
    try {
      const snapshot = await this.withTimeout(
        fetchDatabaseRoleSnapshot(target.query, target.expectedRole),
      );
      const missing: string[] = MONITOR_REQUIRED_SNAPSHOT_FIELDS.filter(
        (field) => !Array.isArray(snapshot[field]),
      );
      if (typeof snapshot.rlsPolicyFingerprint !== "string" || !snapshot.rlsPolicyFingerprint) {
        missing.push("rlsPolicyFingerprint");
      }
      if (missing.length > 0) {
        throw new Error(`角色快照缺少扩展字段：${missing.join(", ")}（快照 SQL 版本不一致）`);
      }
      const checkFingerprint = target.checkRlsFingerprint !== false;
      const violations = evaluateDatabaseRoleGate(snapshot, target.expectedRole, {
        expectedRlsPolicyFingerprint: checkFingerprint
          ? this.expectedRlsPolicyFingerprint
          : undefined,
      });
      state.rlsPolicyFingerprint = snapshot.rlsPolicyFingerprint;
      if (checkFingerprint && !this.expectedRlsPolicyFingerprint) {
        if (state.rlsPolicyFingerprintBaseline === undefined) {
          state.rlsPolicyFingerprintBaseline = snapshot.rlsPolicyFingerprint;
        } else if (state.rlsPolicyFingerprintBaseline !== snapshot.rlsPolicyFingerprint) {
          violations.push(
            `RLS 策略指纹运行期漂移：基线 ${state.rlsPolicyFingerprintBaseline}，当前 ${snapshot.rlsPolicyFingerprint}（策略被改动；确认是合法迁移后重启进程重置基线，或钉扎新指纹）`,
          );
        }
      }
      result = {
        label: target.label,
        expectedRole: target.expectedRole,
        checkedAt: new Date(this.now()).toISOString(),
        durationMs: Math.max(0, this.now() - startedMs),
        ok: violations.length === 0,
        violations,
        currentUser: snapshot.currentUser,
        databaseName: snapshot.databaseName,
        serverVersion: snapshot.serverVersion,
        rlsPolicyFingerprint: snapshot.rlsPolicyFingerprint,
        rlsPolicyCount: snapshot.rlsPolicyCount,
      };
    } catch (error) {
      result = {
        label: target.label,
        expectedRole: target.expectedRole,
        checkedAt: new Date(this.now()).toISOString(),
        durationMs: Math.max(0, this.now() - startedMs),
        ok: false,
        violations: [],
        error: sanitizeMonitorError(error instanceof Error ? error.message : String(error)),
      };
    }

    this.totalChecks += 1;
    this.lastCheckAt = result.checkedAt;
    try {
      this.onCheck?.(result);
    } catch {
      // 观察回调失败不影响监控判定与记录。
    }

    if (result.ok) {
      const wasFailing = state.consecutiveFailures > 0;
      state.consecutiveFailures = 0;
      state.firstFailureAt = undefined;
      state.lastViolations = [];
      state.lastError = undefined;
      state.lastOkAt = result.checkedAt;
      state.lastAlertSignature = undefined;
      state.lastAlertAtMs = undefined;
      this.lastSuccessAt = result.checkedAt;
      if (wasFailing) {
        await this.deliverAlert({
          severity: "INFO",
          event: "db_role_monitor.recovered",
          label: target.label,
          expectedRole: target.expectedRole,
          at: result.checkedAt,
          violations: [],
          consecutiveFailures: 0,
          intervalMs: this.intervalMs,
          worstCaseDetectionMs: this.worstCaseDetectionMs,
          rlsPolicyFingerprint: result.rlsPolicyFingerprint,
        });
      }
      return result;
    }

    // 失败：先落记录，再按签名/冷却决定是否告警，告警失败不丢记录。
    this.totalFailures += 1;
    state.consecutiveFailures += 1;
    state.firstFailureAt ??= result.checkedAt;
    state.lastFailureAt = result.checkedAt;
    state.lastViolations = result.violations;
    state.lastError = result.error;
    this.failureRecords.push({
      at: result.checkedAt,
      label: target.label,
      expectedRole: target.expectedRole,
      kind: result.error ? "check_failed" : "violation",
      violations: result.violations,
      error: result.error,
      consecutiveFailures: state.consecutiveFailures,
      durationMs: result.durationMs,
    });
    while (this.failureRecords.length > this.maxFailureRecords) {
      this.failureRecords.shift();
    }

    const signature = result.error
      ? `error:${result.error}`
      : `violations:${result.violations.join("\n")}`;
    const nowMs = this.now();
    const cooledDown =
      state.lastAlertSignature === signature &&
      state.lastAlertAtMs !== undefined &&
      nowMs - state.lastAlertAtMs < this.alertCooldownMs;
    if (!cooledDown) {
      state.lastAlertSignature = signature;
      state.lastAlertAtMs = nowMs;
      await this.deliverAlert({
        severity: result.error ? "ERROR" : "CRITICAL",
        event: result.error
          ? "db_role_monitor.check_failed"
          : "db_role_monitor.violation",
        label: target.label,
        expectedRole: target.expectedRole,
        at: result.checkedAt,
        violations: result.violations,
        error: result.error,
        consecutiveFailures: state.consecutiveFailures,
        intervalMs: this.intervalMs,
        worstCaseDetectionMs: this.worstCaseDetectionMs,
        rlsPolicyFingerprint: result.rlsPolicyFingerprint,
      });
    }
    if (!result.error && result.violations.length > 0) {
      try {
        this.onViolation?.(result);
      } catch {
        // 处置回调失败不中断其余目标的检查；失败已记录并告警。
      }
    }
    return result;
  }

  private async deliverAlert(alert: RoleMonitorAlert): Promise<void> {
    if (!this.onAlert) return;
    try {
      await this.onAlert(alert);
    } catch (error) {
      this.alertDeliveryFailures += 1;
      this.lastAlertError = sanitizeMonitorError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private withTimeout<T>(promise: Promise<T>): Promise<T> {
    // 超时只放弃等待：底层查询可能仍在驱动层执行，连接池/语句超时
    // 由调用方执行器负责（Worker pg 设 statement_timeout，API 靠
    // Prisma 连接配置）。迟到结果被丢弃，不回写状态。
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`角色快照查询超时（>${this.timeoutMs}ms）`));
      }, this.timeoutMs);
      timer.unref?.();
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  getStatus(): DatabaseRoleMonitorStatus {
    const targets: DatabaseRoleMonitorStatus["targets"] = {};
    for (const target of this.targets) {
      const state = this.states.get(target.label) as TargetState;
      targets[target.label] = {
        expectedRole: target.expectedRole,
        consecutiveFailures: state.consecutiveFailures,
        firstFailureAt: state.firstFailureAt,
        lastFailureAt: state.lastFailureAt,
        lastOkAt: state.lastOkAt,
        lastViolations: [...state.lastViolations],
        lastError: state.lastError,
        rlsPolicyFingerprint: state.rlsPolicyFingerprint,
        rlsPolicyFingerprintBaseline: state.rlsPolicyFingerprintBaseline,
      };
    }
    return {
      running: this.running,
      intervalMs: this.intervalMs,
      timeoutMs: this.timeoutMs,
      worstCaseDetectionMs: this.worstCaseDetectionMs,
      totalRounds: this.totalRounds,
      totalChecks: this.totalChecks,
      totalFailures: this.totalFailures,
      alertDeliveryFailures: this.alertDeliveryFailures,
      lastAlertError: this.lastAlertError,
      lastCheckAt: this.lastCheckAt,
      lastSuccessAt: this.lastSuccessAt,
      targets,
      failureRecords: [...this.failureRecords],
    };
  }
}
