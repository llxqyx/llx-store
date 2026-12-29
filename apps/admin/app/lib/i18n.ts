/**
 * 后台统一语言资源：导航、登录、顶栏、个人设置、商品与订单核心文案、
 * 状态标签共用同一词典，五语键必须齐全（类型强制）。
 * 语言/时区以账号个人设置为准持久化到数据库；本机 localStorage 只作
 * 登录前与首屏缓存，登录后以 /v1/admin/me 返回的账号偏好覆盖。
 */

export const SUPPORTED_LOCALES = ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const LOCALE_OPTIONS: Array<{ value: SupportedLocale; label: string }> = [
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "en-US", label: "English (US)" },
  { value: "ja-JP", label: "日本語" },
  { value: "ko-KR", label: "한국어" },
];

export function normalizeLocale(value: unknown): SupportedLocale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value)
    ? (value as SupportedLocale)
    : "zh-CN";
}

export function normalizeTimeZone(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "Asia/Shanghai";
  try {
    // Intl 校验 IANA 时区名（含 UTC）；非法值回落默认，不让页面崩溃。
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return value;
  } catch {
    return "Asia/Shanghai";
  }
}

export interface AdminPreferences {
  locale: SupportedLocale;
  timezone: string;
}

const LOCALE_STORAGE_KEY = "llx-admin-locale";
const TIMEZONE_STORAGE_KEY = "llx-admin-timezone";

export function readStoredPreferences(): AdminPreferences {
  if (typeof window === "undefined") return { locale: "zh-CN", timezone: "Asia/Shanghai" };
  try {
    return {
      locale: normalizeLocale(localStorage.getItem(LOCALE_STORAGE_KEY)),
      timezone: normalizeTimeZone(localStorage.getItem(TIMEZONE_STORAGE_KEY)),
    };
  } catch {
    return { locale: "zh-CN", timezone: "Asia/Shanghai" };
  }
}

export function storePreferences(preferences: Partial<AdminPreferences>): AdminPreferences {
  const next = { ...readStoredPreferences(), ...preferences };
  next.locale = normalizeLocale(next.locale);
  next.timezone = normalizeTimeZone(next.timezone);
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next.locale);
      localStorage.setItem(TIMEZONE_STORAGE_KEY, next.timezone);
    } catch {
      // 本机缓存失败不影响账号偏好（数据库为准）。
    }
    document.documentElement.lang = next.locale;
  }
  return next;
}

type Row = readonly [key: string, zhCN: string, zhTW: string, enUS: string, jaJP: string, koKR: string];

const ROWS: Row[] = [
  // 通用 / 登录 / 顶栏
  ["common.loadingAdmin", "正在打开后台…", "正在開啟後台…", "Opening admin…", "管理画面を開いています…", "관리자 화면을 여는 중…"],
  ["common.refresh", "刷新", "重新整理", "Refresh", "更新", "새로고침"],
  ["common.logout", "退出", "登出", "Log out", "ログアウト", "로그아웃"],
  ["common.search", "搜索", "搜尋", "Search", "検索", "검색"],
  ["common.edit", "编辑", "編輯", "Edit", "編集", "편집"],
  ["common.delete", "删除", "刪除", "Delete", "削除", "삭제"],
  ["common.save", "保存", "儲存", "Save", "保存", "저장"],
  ["common.cancel", "取消", "取消", "Cancel", "キャンセル", "취소"],
  ["common.name", "名称", "名稱", "Name", "名前", "이름"],
  ["common.description", "说明", "說明", "Description", "説明", "설명"],
  ["common.status", "状态", "狀態", "Status", "ステータス", "상태"],
  ["common.type", "类型", "類型", "Type", "種類", "유형"],
  ["common.category", "分类", "分類", "Category", "カテゴリ", "분류"],
  ["common.noData", "暂无数据", "暫無資料", "No data", "データがありません", "데이터 없음"],
  ["common.admin", "管理员", "管理員", "Administrator", "管理者", "관리자"],
  ["common.platform", "平台", "平台", "Platform", "プラットフォーム", "플랫폼"],
  ["common.store", "店铺", "店鋪", "Store", "店舗", "스토어"],
  ["common.currentStore", "当前店铺", "目前店鋪", "Current store", "現在の店舗", "현재 스토어"],
  ["common.noStore", "总部（无店铺上下文）", "總部（無店鋪上下文）", "Headquarters (no store context)", "本部（店舗コンテキストなし）", "본사(스토어 컨텍스트 없음)"],
  ["common.switchStore", "切换店铺", "切換店鋪", "Switch store", "店舗を切り替え", "스토어 전환"],
  ["common.switchStoreConfirm", "切换到店铺 {slug}？后续操作将只作用于该店铺。", "切換到店鋪 {slug}？後續操作將只作用於該店鋪。", "Switch to store {slug}? Subsequent actions will apply only to that store.", "店舗 {slug} に切り替えますか？以降の操作はその店舗にのみ適用されます。", "{slug} 스토어로 전환할까요? 이후 작업은 해당 스토어에만 적용됩니다."],
  ["common.independentStore", "独立店铺", "獨立店鋪", "Independent store", "独立店舗", "독립 스토어"],
  ["common.resellerStore", "分销店铺", "分銷店鋪", "Reseller store", "リセラー店舗", "리셀러 스토어"],
  ["common.brandStore", "品牌店铺", "品牌店鋪", "Brand store", "ブランド店舗", "브랜드 스토어"],
  ["common.notifications", "通知", "通知", "Notifications", "通知", "알림"],
  ["common.notificationsPending", "通知，{count} 条待处理", "通知，{count} 條待處理", "Notifications, {count} pending", "通知、{count} 件の未処理", "알림, 처리 대기 {count}건"],
  ["common.pendingCount", "{count} 条待处理", "{count} 條待處理", "{count} pending", "{count} 件の未処理", "처리 대기 {count}건"],
  ["common.noPending", "暂无待处理", "暫無待處理", "Nothing pending", "未処理はありません", "처리 대기 없음"],
  ["common.openNav", "打开导航", "開啟導覽", "Open navigation", "ナビゲーションを開く", "탐색 열기"],
  ["common.closeNav", "关闭导航", "關閉導覽", "Close navigation", "ナビゲーションを閉じる", "탐색 닫기"],
  ["common.expandSidebar", "展开侧栏", "展開側欄", "Expand sidebar", "サイドバーを展開", "사이드바 펼치기"],
  ["common.collapseSidebar", "收起侧栏", "收起側欄", "Collapse sidebar", "サイドバーを折りたたむ", "사이드바 접기"],
  ["common.adminNav", "管理后台导航", "管理後台導覽", "Admin navigation", "管理ナビゲーション", "관리자 탐색"],
  ["common.adminSidebar", "管理后台侧栏", "管理後台側欄", "Admin sidebar", "管理サイドバー", "관리자 사이드바"],
  ["common.hqCenter", "总部管理中心", "總部管理中心", "Headquarters admin", "本部管理センター", "본사 관리 센터"],
  ["common.branchAdmin", "分站管理后台", "分站管理後台", "Branch admin", "支店管理画面", "지점 관리자"],
  ["common.searchModules", "搜索模块，如：订单 / 商品 / 域名 / 订阅", "搜尋模組，如：訂單 / 商品 / 網域 / 訂閱", "Search modules, e.g. orders / products / domains", "モジュールを検索（注文 / 商品 / ドメイン）", "모듈 검색(주문 / 상품 / 도메인)"],
  ["common.searchModulesLabel", "搜索管理模块", "搜尋管理模組", "Search admin modules", "管理モジュールを検索", "관리 모듈 검색"],
  ["common.noMatchingModule", "没有匹配模块", "沒有匹配模組", "No matching module", "一致するモジュールがありません", "일치하는 모듈 없음"],
  ["common.language", "语言", "語言", "Language", "言語", "언어"],
  ["login.eyebrow", "LLX Store · 管理中心", "LLX Store · 管理中心", "LLX Store · Admin Center", "LLX Store · 管理センター", "LLX Store · 관리 센터"],
  ["login.title", "管理后台登录", "管理後台登入", "Admin sign in", "管理画面ログイン", "관리자 로그인"],
  ["login.subtitle", "管理员使用 LLX ID 登录；分站与成员也可使用邮箱账号登录。当前店铺：{slug}", "管理員使用 LLX ID 登入；分站與成員也可使用信箱帳號登入。目前店鋪：{slug}", "Admins sign in with LLX ID; branch and member accounts can also use email. Current store: {slug}", "管理者は LLX ID でログインします。店舗メンバーはメールでもログインできます。現在の店舗：{slug}", "관리자는 LLX ID로 로그인하세요. 지점·멤버는 이메일 계정도 사용할 수 있습니다. 현재 스토어: {slug}"],
  ["login.llxId", "使用 LLX ID 登录", "使用 LLX ID 登入", "Sign in with LLX ID", "LLX ID でログイン", "LLX ID로 로그인"],
  ["login.orAccount", "或使用账号/邮箱密码登录", "或使用帳號/信箱密碼登入", "Or sign in with account/email and password", "またはアカウント/メールとパスワードでログイン", "또는 계정/이메일과 비밀번호로 로그인"],
  ["login.llxIdHint", "仅限已开通后台权限的 LLX ID 账号；无权限账号会被拒绝。", "僅限已開通後台權限的 LLX ID 帳號；無權限帳號會被拒絕。", "Only LLX ID accounts with admin access can sign in here.", "管理権限のある LLX ID アカウントのみログインできます。", "관리자 권한이 있는 LLX ID 계정만 로그인할 수 있습니다."],
  ["login.email", "账号/邮箱", "帳號/信箱", "Account / email", "アカウント/メール", "계정/이메일"],
  ["login.password", "密码", "密碼", "Password", "パスワード", "비밀번호"],
  ["login.mfaCode", "两步验证代码（启用 MFA 时填写）", "兩步驟驗證碼（啟用 MFA 時填寫）", "Two-factor code (if MFA is enabled)", "二要素認証コード（MFA 有効時）", "2단계 인증 코드(MFA 사용 시)"],
  ["login.emailCode", "邮箱验证码（收到登录验证邮件时填写）", "信箱驗證碼（收到登入驗證郵件時填寫）", "Email code (if you received a sign-in email)", "メール認証コード（ログイン確認メール受信時）", "이메일 인증 코드(로그인 확인 메일을 받은 경우)"],
  ["login.forgotPassword", "忘记密码？点这里重置", "忘記密碼？點這裡重置", "Forgot password? Reset it here", "パスワードを忘れた方はこちら", "비밀번호를 잊으셨나요? 여기서 재설정"],
  ["login.submit", "登录", "登入", "Sign in", "ログイン", "로그인"],
  ["login.failed", "登录失败", "登入失敗", "Sign-in failed", "ログインに失敗しました", "로그인 실패"],
  ["login.loadFailed", "无法加载管理后台", "無法載入管理後台", "Could not load the admin console", "管理画面を読み込めませんでした", "관리자 화면을 불러오지 못했습니다"],
];

ROWS.push(
  // 导航分组
  ["navGroup.workbench", "工作台", "工作台", "Workbench", "ワークベンチ", "작업대"],
  ["navGroup.branches", "分站", "分站", "Branches", "支店", "지점"],
  ["navGroup.merchants", "商家（平台内）", "商家（平台內）", "Merchants (in-platform)", "加盟店（プラットフォーム内）", "판매자(플랫폼 내)"],
  ["navGroup.products", "商品", "商品", "Products", "商品", "상품"],
  ["navGroup.orders", "订单", "訂單", "Orders", "注文", "주문"],
  ["navGroup.inventory", "库存", "庫存", "Inventory", "在庫", "재고"],
  ["navGroup.finance", "财务", "財務", "Finance", "財務", "재무"],
  ["navGroup.epay", "易支付", "易支付", "Epay", "易支付", "Epay"],
  ["navGroup.plans", "套餐订阅", "套餐訂閱", "Plans & subscriptions", "プランとサブスクリプション", "요금제 및 구독"],
  ["navGroup.domains", "域名", "網域", "Domains", "ドメイン", "도메인"],
  ["navGroup.users", "用户权限", "使用者權限", "Users & permissions", "ユーザーと権限", "사용자 및 권한"],
  ["navGroup.marketing", "营销", "行銷", "Marketing", "マーケティング", "마케팅"],
  ["navGroup.data", "数据", "資料", "Data", "データ", "데이터"],
  ["navGroup.content", "内容", "內容", "Content", "コンテンツ", "콘텐츠"],
  ["navGroup.security", "安全", "安全", "Security", "セキュリティ", "보안"],
  ["navGroup.system", "系统", "系統", "System", "システム", "시스템"],
  // 导航条目
  ["nav.overview", "首页概览", "首頁概覽", "Overview", "概要", "개요"],
  ["nav.enterprise", "企业经营中心", "企業經營中心", "Enterprise center", "企業経営センター", "기업 경영 센터"],
  ["nav.platform", "平台管理总览", "平台管理總覽", "Platform overview", "プラットフォーム概要", "플랫폼 개요"],
  ["nav.tenants", "分站管理", "分站管理", "Branch management", "支店管理", "지점 관리"],
  ["nav.central-queue", "总部履约队列", "總部履約佇列", "HQ fulfillment queue", "本部フルフィルメントキュー", "본사 이행 대기열"],
  ["nav.descendants", "下级分站统计", "下級分站統計", "Subordinate branch stats", "下位支店の統計", "하위 지점 통계"],
  ["nav.brand", "本站品牌设置", "本站品牌設定", "This site brand settings", "当サイトのブランド設定", "이 사이트 브랜드 설정"],
  ["nav.merchant-review", "商家管理", "商家管理", "Merchant management", "加盟店管理", "판매자 관리"],
  ["nav.suppliers", "供应商", "供應商", "Suppliers", "仕入先", "공급업체"],
  ["nav.procurement", "采购与供应商", "採購與供應商", "Procurement & suppliers", "調達と仕入先", "구매 및 공급업체"],
  ["nav.referrals", "推广员", "推廣員", "Promoters", "プロモーター", "프로모터"],
  ["nav.products", "商品管理", "商品管理", "Product management", "商品管理", "상품 관리"],
  ["nav.categories", "商品分类", "商品分類", "Product categories", "商品カテゴリ", "상품 분류"],
  ["nav.product-import", "批量导入商品", "批次匯入商品", "Bulk product import", "商品一括インポート", "상품 대량 가져오기"],
  ["nav.catalog", "商品库选品", "商品庫選品", "Catalog selection", "カタログ選定", "카탈로그 선택"],
  ["nav.brands", "品牌管理", "品牌管理", "Brand management", "ブランド管理", "브랜드 관리"],
  ["nav.orders", "订单管理", "訂單管理", "Order management", "注文管理", "주문 관리"],
  ["nav.fulfillment", "履约发货", "履約出貨", "Fulfillment & shipping", "フルフィルメントと発送", "이행 및 배송"],
  ["nav.qr-payments", "支付管理", "支付管理", "Payment management", "支払い管理", "결제 관리"],
  ["nav.support", "客服工单与售后", "客服工單與售後", "Support tickets & after-sales", "サポートとアフターサービス", "고객 지원 및 사후 서비스"],
  ["nav.after-sales", "完整售后管理", "完整售後管理", "After-sales management", "アフターサービス管理", "사후 서비스 관리"],
  ["nav.inventory", "卡密库存", "卡密庫存", "Card-key inventory", "カードキー在庫", "카드키 재고"],
  ["nav.warehouse-stock", "仓库库存与调拨", "倉庫庫存與調撥", "Warehouse stock & transfers", "倉庫在庫と移動", "창고 재고 및 이동"],
  ["nav.warehouses", "仓库管理", "倉庫管理", "Warehouse management", "倉庫管理", "창고 관리"],
  ["nav.finance", "财务管理", "財務管理", "Finance management", "財務管理", "재무 관리"],
  ["nav.qr-listener-devices", "扫码监听设备", "掃碼監聽設備", "QR listener devices", "QRリスナーデバイス", "QR 리스너 기기"],
  ["nav.payment-gateways", "支付网关", "支付閘道", "Payment gateways", "決済ゲートウェイ", "결제 게이트웨이"],
  ["nav.finance-ledger", "财务流水", "財務流水", "Finance ledger", "財務元帳", "재무 원장"],
  ["nav.fund-accounts", "资金账户与分账", "資金帳戶與分帳", "Fund accounts & splits", "資金口座と分配", "자금 계정 및 분배"],
  ["nav.finance-approvals", "财务审批与导出", "財務審批與匯出", "Finance approvals & export", "財務承認とエクスポート", "재무 승인 및 내보내기"],
  ["nav.commerce-rules", "运费、税费与发票", "運費、稅費與發票", "Shipping, tax & invoices", "送料・税金・請求書", "배송비·세금·청구서"],
  ["nav.epay-overview", "易支付概览", "易支付概覽", "Epay overview", "易支付概要", "Epay 개요"],
  ["nav.epay-merchants", "商户管理", "商戶管理", "Epay merchants", "加盟店管理", "가맹점 관리"],
  ["nav.epay-channels", "通道管理", "通道管理", "Payment channels", "決済チャネル管理", "결제 채널 관리"],
  ["nav.epay-orders", "支付订单", "支付訂單", "Payment orders", "決済注文", "결제 주문"],
  ["nav.epay-settlements", "结算管理", "結算管理", "Settlements", "精算管理", "정산 관리"],
  ["nav.epay-callbacks", "回调日志", "回調日誌", "Callback logs", "コールバックログ", "콜백 로그"],
  ["nav.epay-docs", "接口文档", "接口文件", "API documentation", "API ドキュメント", "API 문서"],
  ["nav.commercial", "商业中心（总部）", "商業中心（總部）", "Commercial center (HQ)", "商業センター（本部）", "상업 센터(본사)"],
  ["nav.applications", "分站开通申请", "分站開通申請", "Branch opening applications", "支店開設申請", "지점 개설 신청"],
  ["nav.subscriptions", "分站套餐订阅", "分站套餐訂閱", "Branch plan subscriptions", "支店プラン購読", "지점 요금제 구독"],
  ["nav.membership", "会员计划", "會員計劃", "Membership plans", "会員プラン", "멤버십 요금제"],
  ["nav.domains", "分站域名管理", "分站網域管理", "Branch domain management", "支店ドメイン管理", "지점 도메인 관리"],
  ["nav.store-domains", "本站域名设置", "本站網域設定", "This site domain settings", "当サイトのドメイン設定", "이 사이트 도메인 설정"],
  ["nav.customers", "店铺成员与权限", "店鋪成員與權限", "Store members & permissions", "店舗メンバーと権限", "스토어 구성원 및 권한"],
  ["nav.organization", "组织、部门与岗位", "組織、部門與崗位", "Organization & roles", "組織・部門・役職", "조직·부서·직무"],
  ["nav.engagement", "评价与积分", "評價與積分", "Reviews & points", "レビューとポイント", "리뷰 및 포인트"],
  ["nav.profile", "个人设置", "個人設定", "Profile settings", "個人設定", "개인 설정"],
  ["nav.marketing", "营销活动与秒杀", "行銷活動與秒殺", "Campaigns & flash sales", "キャンペーンとタイムセール", "캠페인 및 타임 세일"],
  ["nav.interactive", "拼团、砍价与抽奖", "拼團、砍價與抽獎", "Group buys, bargains & draws", "共同購入・値引き・抽選", "공동구매·흥정·추첨"],
  ["nav.coupons", "优惠券", "優惠券", "Coupons", "クーポン", "쿠폰"],
  ["nav.analytics", "数据分析报表", "資料分析報表", "Analytics reports", "分析レポート", "분석 보고서"],
  ["nav.hq-analytics", "总部经营分析", "總部經營分析", "HQ business analytics", "本部経営分析", "본사 경영 분석"],
  ["nav.crm", "客户关系管理", "客戶關係管理", "Customer relationships", "顧客関係管理", "고객 관계 관리"],
  ["nav.content-ads", "内容与广告", "內容與廣告", "Content & ads", "コンテンツと広告", "콘텐츠 및 광고"],
  ["nav.marquee", "跑马灯提示", "跑馬燈提示", "Marquee notice", "マーキー通知", "마퀴 공지"],
  ["nav.registered-users", "已注册用户", "已註冊使用者", "Registered users", "登録ユーザー", "등록 사용자"],
  ["nav.messages", "站内消息", "站內訊息", "Internal messages", "内部メッセージ", "내부 메시지"],
  ["nav.storage", "图片与数字文件", "圖片與數位檔案", "Images & digital files", "画像とデジタルファイル", "이미지 및 디지털 파일"],
  ["nav.security", "任务告警与通知", "任務告警與通知", "Job alerts & notifications", "ジョブアラートと通知", "작업 알림 및 통지"],
  ["nav.open-platform", "开放平台与密钥", "開放平台與金鑰", "Open platform & keys", "オープンプラットフォームとキー", "오픈 플랫폼 및 키"],
  ["nav.settings", "系统设置", "系統設定", "System settings", "システム設定", "시스템 설정"],
  ["nav.plugin-market", "插件市场", "外掛市場", "Plugin marketplace", "プラグインマーケット", "플러그인 마켓"],
  ["nav.developer", "开发者与开放平台", "開發者與開放平台", "Developers & open platform", "開発者とオープンプラットフォーム", "개발자 및 오픈 플랫폼"],
  ["nav.localization", "多语言、多币种", "多語言、多幣種", "Languages & currencies", "言語と通貨", "언어 및 통화"],
  ["nav.system", "系统任务", "系統任務", "System jobs", "システムジョブ", "시스템 작업"],
  // 导航备注
  ["navNote.tenants", "独立租户 · 独立后台", "獨立租戶 · 獨立後台", "Independent tenant · own admin", "独立テナント・専用管理画面", "독립 테넌트 · 전용 관리자"],
  ["navNote.descendants", "商业中心 · 只读统计", "商業中心 · 唯讀統計", "Commercial · Read-only stats", "商業 · 読み取り専用統計", "상업 · 읽기 전용 통계"],
  ["navNote.suppliers", "履约页 · 供应商", "履約頁 · 供應商", "Fulfillment · Suppliers", "フルフィルメント · 仕入先", "이행 · 공급업체"],
  ["navNote.catalog", "系统设置 · 商品库", "系統設定 · 商品庫", "Settings · Catalog", "設定 · カタログ", "설정 · 카탈로그"],
  ["navNote.inventory", "履约页 · 卡密库存", "履約頁 · 卡密庫存", "Fulfillment · Card keys", "フルフィルメント · カードキー", "이행 · 카드키"],
  ["navNote.payment-gateways", "订单页 · 支付配置", "訂單頁 · 支付設定", "Orders · Payment settings", "注文 · 支払い設定", "주문 · 결제 설정"],
  ["navNote.commercial", "分站套餐 / 订阅 / 申请", "分站套餐 / 訂閱 / 申請", "Branch plans / subscriptions / applications", "支店プラン / 購読 / 申請", "지점 요금제 / 구독 / 신청"],
  ["navNote.applications", "付款确认后开通分站", "付款確認後開通分站", "Branch opens after payment confirmation", "支払い確認後に支店開設", "결제 확인 후 지점 개설"],
  ["navNote.merchant-review", "入驻审核 · 佣金 · 结算提现", "入駐審核 · 佣金 · 結算提現", "Onboarding · commission · settlement", "審査・手数料・精算", "입점 심사 · 수수료 · 정산"],
  ["navNote.membership", "插件页 · 会员计划", "外掛頁 · 會員計劃", "Plugins · Membership", "プラグイン · 会員", "플러그인 · 멤버십"],
  ["navNote.store-domains", "系统设置 · 域名", "系統設定 · 網域", "Settings · Domains", "設定 · ドメイン", "설정 · 도메인"],
  ["navNote.profile", "名字 / 头像 / 通知 / 密码", "名字 / 頭像 / 通知 / 密碼", "Name / avatar / notifications / password", "名前 / アバター / 通知 / パスワード", "이름 / 아바타 / 알림 / 비밀번호"],
  ["navNote.coupons", "商品页 · 优惠券", "商品頁 · 優惠券", "Products · Coupons", "商品 · クーポン", "상품 · 쿠폰"],
  ["navNote.analytics", "首页 · 数据分析", "首頁 · 資料分析", "Home · Analytics", "ホーム · 分析", "홈 · 분석"],
  ["navNote.storage", "系统设置 · 存储", "系統設定 · 儲存", "Settings · Storage", "設定 · ストレージ", "설정 · 스토리지"],
  ["navNote.security", "系统任务 · 告警", "系統任務 · 告警", "System jobs · Alerts", "システムジョブ · アラート", "시스템 작업 · 알림"],
  ["navNote.epay-merchants", "pid / key · 费率 · 冻结", "pid / key · 費率 · 凍結", "pid / key · rates · freeze", "pid / key・手数料・凍結", "pid / key · 수수료 · 동결"],
  ["navNote.epay-channels", "支付宝 / 微信 / QQ / 银行卡", "支付寶 / 微信 / QQ / 銀行卡", "Alipay / WeChat / QQ / bank card", "Alipay / WeChat / QQ / 銀行カード", "Alipay / WeChat / QQ / 은행카드"],
  ["navNote.epay-settlements", "审核 · 打款", "審核 · 打款", "Review · payout", "審査・送金", "심사 · 지급"],
  ["navNote.epay-docs", "submit / mapi · 签名", "submit / mapi · 簽名", "submit / mapi · signing", "submit / mapi・署名", "submit / mapi · 서명"],
);

ROWS.push(
  // 页首
  ["section.products.title", "商品管理", "商品管理", "Product management", "商品管理", "상품 관리"],
  ["section.products.description", "商品、分类、批量导入与优惠券统一管理。", "商品、分類、批次匯入與優惠券統一管理。", "Manage products, categories, bulk imports and coupons.", "商品・カテゴリ・一括インポート・クーポンを管理します。", "상품, 분류, 대량 가져오기, 쿠폰을 관리합니다."],
  ["section.orders.title", "订单管理", "訂單管理", "Order management", "注文管理", "주문 관리"],
  ["section.orders.description", "订单处理、码支付确认与支付网关配置。", "訂單處理、碼支付確認與支付閘道設定。", "Order handling, QR payment confirmation and gateway settings.", "注文処理・QR 支払い確認・ゲートウェイ設定。", "주문 처리, QR 결제 확인, 게이트웨이 설정."],
  ["section.fulfillment.title", "履约与库存", "履約與庫存", "Fulfillment & inventory", "フルフィルメントと在庫", "이행 및 재고"],
  ["section.fulfillment.description", "履约队列、发货、卡密库存与供应商。", "履約佇列、出貨、卡密庫存與供應商。", "Fulfillment queue, shipping, card keys and suppliers.", "フルフィルメントキュー・発送・カードキー・仕入先。", "이행 대기열, 배송, 카드키, 공급업체."],
  ["section.customers.title", "用户与权限", "使用者與權限", "Users & permissions", "ユーザーと権限", "사용자 및 권한"],
  ["section.customers.description", "店铺成员、邀请、评价与积分。", "店鋪成員、邀請、評價與積分。", "Store members, invites, reviews and points.", "店舗メンバー・招待・レビュー・ポイント。", "스토어 구성원, 초대, 리뷰, 포인트."],
  ["section.marketing.title", "营销管理", "行銷管理", "Marketing", "マーケティング管理", "마케팅 관리"],
  ["section.marketing.description", "营销活动、限时秒杀、拼团、砍价与抽奖。", "行銷活動、限時秒殺、拼團、砍價與抽獎。", "Campaigns, flash sales, group buys, bargains and draws.", "キャンペーン・タイムセール・共同購入・値引き・抽選。", "캠페인, 타임 세일, 공동구매, 흥정, 추첨."],
  ["section.support.title", "客服与售后", "客服與售後", "Support & after-sales", "サポートとアフターサービス", "고객 지원 및 사후 서비스"],
  ["section.support.description", "客服工单与售后申请处理。", "客服工單與售後申請處理。", "Handle support tickets and after-sales requests.", "サポートチケットとアフターサービス申請を処理します。", "고객 지원 티켓과 사후 서비스 신청을 처리합니다."],
  ["section.finance.title", "财务管理", "財務管理", "Finance", "財務管理", "재무 관리"],
  ["section.finance.description", "分销结算、运费税费与发票规则。", "分銷結算、運費稅費與發票規則。", "Reseller settlement, shipping, tax and invoice rules.", "リセラー精算・送料・税金・請求書ルール。", "리셀러 정산, 배송비, 세금, 청구서 규칙."],
  ["section.plugins.title", "插件与会员", "外掛與會員", "Plugins & membership", "プラグインと会員", "플러그인 및 멤버십"],
  ["section.plugins.description", "会员计划、插件配置与多语言多币种。", "會員計劃、外掛設定與多語言多幣種。", "Membership plans, plugin settings, languages and currencies.", "会員プラン・プラグイン設定・言語と通貨。", "멤버십 요금제, 플러그인 설정, 언어 및 통화."],
  ["section.settings.title", "系统设置", "系統設定", "System settings", "システム設定", "시스템 설정"],
  ["section.settings.description", "店铺品牌、商品库选品与文件存储。", "店鋪品牌、商品庫選品與檔案儲存。", "Store brand, catalog selection and file storage.", "店舗ブランド・カタログ選定・ファイルストレージ。", "스토어 브랜드, 카탈로그 선택, 파일 스토리지."],
  ["section.system.title", "系统任务与安全", "系統任務與安全", "System jobs & security", "システムジョブとセキュリティ", "시스템 작업 및 보안"],
  ["section.system.description", "Outbox、死信、通知记录与任务告警。", "Outbox、死信、通知記錄與任務告警。", "Outbox, dead letters, notification records and job alerts.", "Outbox・デッドレター・通知記録・ジョブアラート。", "Outbox, 데드 레터, 알림 기록, 작업 알림."],
  ["section.platform.title", "平台管理（总部）", "平台管理（總部）", "Platform management (HQ)", "プラットフォーム管理（本部）", "플랫폼 관리(본사)"],
  ["section.platform.description", "分站（独立域名/套餐/后台）、平台内商家、财务、库存、内容与开放平台总部管理。", "分站、商家、財務、庫存、內容與開放平台總部管理。", "HQ management for branches, merchants, finance, inventory, content and open platform.", "支店・加盟店・財務・在庫・コンテンツ・オープンプラットフォームの本部管理。", "지점, 판매자, 재무, 재고, 콘텐츠, 오픈 플랫폼 본사 관리."],
  ["section.profile.title", "个人设置", "個人設定", "Profile settings", "個人設定", "개인 설정"],
  ["section.profile.description", "显示名字、头像、简介、联系方式、语言时区、通知偏好与密码。", "顯示名字、頭像、簡介、聯絡方式、語言時區、通知偏好與密碼。", "Display name, avatar, bio, contact, language, timezone, notifications and password.", "表示名・アバター・自己紹介・連絡先・言語・タイムゾーン・通知・パスワード。", "표시 이름, 아바타, 소개, 연락처, 언어, 시간대, 알림, 비밀번호."],
  // 个人设置
  ["profile.loading", "正在加载个人设置…", "正在載入個人設定…", "Loading profile settings…", "個人設定を読み込んでいます…", "개인 설정을 불러오는 중…"],
  ["profile.title", "个人设置", "個人設定", "Profile settings", "個人設定", "개인 설정"],
  ["profile.unavailable", "个人设置暂不可用。", "個人設定暫不可用。", "Profile settings are unavailable.", "個人設定は利用できません。", "개인 설정을 사용할 수 없습니다."],
  ["profile.loadFailed", "个人设置加载失败", "個人設定載入失敗", "Could not load profile settings", "個人設定を読み込めませんでした", "개인 설정을 불러오지 못했습니다"],
  ["profile.saved", "个人设置已保存，顶栏名字与头像已同步。", "個人設定已儲存，頂欄名字與頭像已同步。", "Profile saved. The top bar name and avatar are updated.", "個人設定を保存しました。上部バーの名前とアバターも更新されています。", "개인 설정을 저장했습니다. 상단 이름과 아바타가 동기화되었습니다."],
  ["profile.noChange", "没有变化，无需保存。", "沒有變化，無需儲存。", "No changes to save.", "変更はありません。", "변경 사항이 없습니다."],
  ["profile.saveFailed", "保存失败", "儲存失敗", "Save failed", "保存に失敗しました", "저장 실패"],
  ["profile.avatarUploading", "头像上传中…", "頭像上傳中…", "Uploading avatar…", "アバターをアップロード中…", "아바타 업로드 중…"],
  ["profile.avatarChange", "更换头像", "更換頭像", "Change avatar", "アバターを変更", "아바타 변경"],
  ["profile.avatarUpload", "上传头像", "上傳頭像", "Upload avatar", "アバターをアップロード", "아바타 업로드"],
  ["profile.avatarRemove", "移除头像", "移除頭像", "Remove avatar", "アバターを削除", "아바타 제거"],
  ["profile.avatarRemoveConfirm", "确定移除头像吗？顶栏将显示名字首字。", "確定移除頭像嗎？頂欄將顯示名字首字。", "Remove your avatar? The top bar will show your initial.", "アバターを削除しますか？上部バーには名前の頭文字が表示されます。", "아바타를 제거할까요? 상단에는 이름 첫 글자가 표시됩니다."],
  ["profile.avatarUpdated", "头像已更新。", "頭像已更新。", "Avatar updated.", "アバターを更新しました。", "아바타가 업데이트되었습니다."],
  ["profile.avatarRemoved", "头像已移除。", "頭像已移除。", "Avatar removed.", "アバターを削除しました。", "아바타가 제거되었습니다."],
  ["profile.avatarRemoveFailed", "移除头像失败", "移除頭像失敗", "Could not remove avatar", "アバターを削除できませんでした", "아바타 제거 실패"],
  ["profile.avatarUploadFailed", "头像上传失败（{status}），请换一张图片重试", "頭像上傳失敗（{status}），請換一張圖片重試", "Avatar upload failed ({status}). Try another image.", "アバターのアップロードに失敗しました（{status}）。別の画像をお試しください。", "아바타 업로드 실패({status}). 다른 이미지를 시도하세요."],
  ["profile.avatarHint", "支持 JPEG、PNG、WebP、GIF、AVIF，不超过 5 MB；上传后自动校验并去除图片附加信息。", "支援 JPEG、PNG、WebP、GIF、AVIF，不超過 5 MB；上傳後自動校驗並去除圖片附加資訊。", "JPEG, PNG, WebP, GIF or AVIF, up to 5 MB. Uploads are validated and image metadata is removed.", "JPEG・PNG・WebP・GIF・AVIF、5 MB まで。アップロード時に検証し、画像メタデータを除去します。", "JPEG, PNG, WebP, GIF, AVIF, 최대 5MB. 업로드 시 검증하고 이미지 메타데이터를 제거합니다."],
  ["profile.avatarAlt", "{name}的头像", "{name}的頭像", "{name}'s avatar", "{name} のアバター", "{name}의 아바타"],
  ["profile.chooseAvatar", "选择头像图片", "選擇頭像圖片", "Choose avatar image", "アバター画像を選択", "아바타 이미지 선택"],
  ["profile.hqRole", "总部平台 · {role}", "總部平台 · {role}", "Headquarters · {role}", "本部プラットフォーム · {role}", "본사 플랫폼 · {role}"],
  ["profile.storeRole", "{store} · {role}", "{store} · {role}", "{store} · {role}", "{store} · {role}", "{store} · {role}"],
  ["profile.adminAccount", "后台账号", "後台帳號", "Admin account", "管理アカウント", "관리자 계정"],
  ["profile.displayName", "显示名字", "顯示名字", "Display name", "表示名", "표시 이름"],
  ["profile.displayNamePlaceholder", "顶栏与后台中显示的名字", "頂欄與後台中顯示的名字", "Name shown in the top bar and admin", "上部バーと管理画面に表示される名前", "상단과 관리자 화면에 표시되는 이름"],
  ["profile.displayNameHint", "可自由修改，只影响显示，不影响登录。", "可自由修改，只影響顯示，不影響登入。", "You can change this freely; it affects display only, not sign-in.", "自由に変更できます。表示のみに影響し、ログインには影響しません。", "자유롭게 변경할 수 있으며 표시만 바뀌고 로그인에는 영향이 없습니다."],
  ["profile.emailReadonly", "登录用户名（邮箱，不可修改）", "登入使用者名稱（信箱，不可修改）", "Sign-in username (email, cannot be changed)", "ログインユーザー名（メール、変更不可）", "로그인 사용자 이름(이메일, 변경 불가)"],
  ["profile.emailVerified", "邮箱已验证", "信箱已驗證", "Email verified", "メール認証済み", "이메일 인증 완료"],
  ["profile.emailUnverified", "邮箱未验证", "信箱未驗證", "Email not verified", "メール未認証", "이메일 미인증"],
  ["profile.emailChangeHint", "如需更换登录邮箱，请联系总部管理员处理。", "如需更換登入信箱，請聯絡總部管理員處理。", "Contact a headquarters administrator to change your sign-in email.", "ログインメールを変更する場合は本部管理者にご連絡ください。", "로그인 이메일을 변경하려면 본사 관리자에게 문의하세요."],
  ["profile.bio", "个人简介", "個人簡介", "Bio", "自己紹介", "소개"],
  ["profile.bioPlaceholder", "一句话介绍自己（可选）", "一句話介紹自己（可選）", "One line about yourself (optional)", "一言自己紹介（任意）", "한 줄 소개(선택)"],
  ["profile.phone", "手机号", "手機號", "Phone", "電話番号", "전화번호"],
  ["profile.phonePlaceholder", "可选，如 +8613800000000", "可選，如 +8613800000000", "Optional, e.g. +8613800000000", "任意（例：+8613800000000）", "선택, 예: +8613800000000"],
  ["profile.language", "语言", "語言", "Language", "言語", "언어"],
  ["profile.timezone", "时区", "時區", "Timezone", "タイムゾーン", "시간대"],
  ["profile.notifications", "通知偏好", "通知偏好", "Notification preferences", "通知設定", "알림 설정"],
  ["profile.notify.email", "邮件通知", "郵件通知", "Email notifications", "メール通知", "이메일 알림"],
  ["profile.notify.email.note", "重要事项通过邮箱提醒", "重要事項透過信箱提醒", "Important updates by email", "重要なお知らせをメールで受け取る", "중요한 소식을 이메일로 받기"],
  ["profile.notify.order", "订单通知", "訂單通知", "Order notifications", "注文通知", "주문 알림"],
  ["profile.notify.order.note", "新订单、支付与售后动态", "新訂單、支付與售後動態", "New orders, payments and after-sales updates", "新規注文・支払い・アフターサービスの更新", "새 주문, 결제, 사후 서비스 소식"],
  ["profile.notify.system", "系统通知", "系統通知", "System notifications", "システム通知", "시스템 알림"],
  ["profile.notify.system.note", "任务告警与系统公告", "任務告警與系統公告", "Job alerts and system announcements", "ジョブアラートとシステムのお知らせ", "작업 알림 및 시스템 공지"],
  ["profile.notify.marketing", "营销通知", "行銷通知", "Marketing notifications", "マーケティング通知", "마케팅 알림"],
  ["profile.notify.marketing.note", "活动与推广信息", "活動與推廣資訊", "Campaigns and promotions", "キャンペーンとプロモーション", "캠페인 및 프로모션"],
  ["profile.notify.security", "安全通知", "安全通知", "Security notifications", "セキュリティ通知", "보안 알림"],
  ["profile.notify.security.note", "登录异常、密码变更等安全提醒，恒开不可关闭", "登入異常、密碼變更等安全提醒，恆開不可關閉", "Sign-in anomalies and password changes. Always on.", "ログイン異常やパスワード変更などの通知。常にオンです。", "로그인 이상, 비밀번호 변경 등 보안 알림. 항상 켜짐."],
  ["profile.notify.security.label", "安全通知（不可关闭）", "安全通知（不可關閉）", "Security notifications (always on)", "セキュリティ通知（常にオン）", "보안 알림(항상 켜짐)"],
  ["profile.save", "保存个人设置", "儲存個人設定", "Save profile settings", "個人設定を保存", "개인 설정 저장"],
  ["profile.saving", "保存中…", "儲存中…", "Saving…", "保存中…", "저장 중…"],
  ["profile.accountSecurity", "账号安全", "帳號安全", "Account security", "アカウントセキュリティ", "계정 보안"],
  ["profile.mfa", "两步验证（MFA）", "兩步驟驗證（MFA）", "Two-factor authentication (MFA)", "二要素認証（MFA）", "2단계 인증(MFA)"],
  ["profile.enabled", "已启用", "已啟用", "Enabled", "有効", "사용 중"],
  ["profile.disabled", "未启用", "未啟用", "Not enabled", "未設定", "사용 안 함"],
  ["profile.createdAt", "账号创建", "帳號建立", "Account created", "アカウント作成", "계정 생성"],
  ["profile.lastLoginAt", "最近登录", "最近登入", "Last sign-in", "最終ログイン", "최근 로그인"],
  ["profile.noRecord", "暂无记录", "暫無記錄", "No record", "記録がありません", "기록 없음"],
  ["profile.changePassword", "修改密码", "修改密碼", "Change password", "パスワードを変更", "비밀번호 변경"],
  ["profile.currentPassword", "当前密码", "目前密碼", "Current password", "現在のパスワード", "현재 비밀번호"],
  ["profile.newPassword", "新密码", "新密碼", "New password", "新しいパスワード", "새 비밀번호"],
  ["profile.newPasswordHint", "至少 12 个字符，同时包含字母和数字。", "至少 12 個字元，同時包含字母和數字。", "At least 12 characters with letters and numbers.", "英数字を含む 12 文字以上。", "영문자와 숫자를 포함해 12자 이상."],
  ["profile.confirmPassword", "确认新密码", "確認新密碼", "Confirm new password", "新しいパスワードを確認", "새 비밀번호 확인"],
  ["profile.passwordMismatch", "两次输入的新密码不一致", "兩次輸入的新密碼不一致", "The new passwords do not match", "新しいパスワードが一致しません", "새 비밀번호가 일치하지 않습니다"],
  ["profile.passwordChangeFailed", "修改密码失败", "修改密碼失敗", "Could not change password", "パスワードを変更できませんでした", "비밀번호 변경 실패"],
  ["profile.passwordHint", "修改后其他登录会话会被撤销，当前会话保留。", "修改後其他登入工作階段會被撤銷，目前工作階段保留。", "Other sessions will be revoked; this session stays signed in.", "他のセッションは取り消され、現在のセッションは維持されます。", "다른 세션은 취소되고 현재 세션은 유지됩니다."],
  ["profile.topbarLabel", "个人设置，当前名字：{name}", "個人設定，目前名字：{name}", "Profile settings, current name: {name}", "個人設定、現在の名前：{name}", "개인 설정, 현재 이름: {name}"],
);

ROWS.push(
  // 商品核心
  ["products.list", "商品", "商品", "Products", "商品", "상품"],
  ["products.position", "第 {position} 位（{side}）· 排序 {sort} · {sku} · ¥{price} · 可用库存 {stock}", "第 {position} 位（{side}）· 排序 {sort} · {sku} · ¥{price} · 可用庫存 {stock}", "Position {position} ({side}) · Sort {sort} · {sku} · ¥{price} · Available stock {stock}", "{position} 番目（{side}）· 並び順 {sort} · {sku} · ¥{price} · 利用可能在庫 {stock}", "{position}번째({side}) · 정렬 {sort} · {sku} · ¥{price} · 가용 재고 {stock}"],
  ["products.left", "左", "左", "left", "左", "왼쪽"],
  ["products.right", "右", "右", "right", "右", "오른쪽"],
  ["products.unlimited", "无限", "無限", "Unlimited", "無制限", "무제한"],
  ["products.editing", "正在编辑：{name}", "正在編輯：{name}", "Editing: {name}", "編集中：{name}", "편집 중: {name}"],
  ["products.moveUp", "上移", "上移", "Move up", "上へ移動", "위로 이동"],
  ["products.moveDown", "下移", "下移", "Move down", "下へ移動", "아래로 이동"],
  ["products.create", "新建商品", "新建商品", "New product", "商品を新規作成", "새 상품"],
  ["products.name", "商品名称", "商品名稱", "Product name", "商品名", "상품명"],
  ["products.namePlaceholder", "例如：Telegram 账号", "例如：Telegram 帳號", "e.g. Telegram account", "例：Telegram アカウント", "예: Telegram 계정"],
  ["products.sku", "商品编号 SKU（可留空，系统自动生成）", "商品編號 SKU（可留空，系統自動生成）", "SKU (leave blank to auto-generate)", "SKU（空欄で自動生成）", "SKU(비워 두면 자동 생성)"],
  ["products.slug", "商品链接标识 Slug（可留空，系统自动生成）", "商品連結標識 Slug（可留空，系統自動生成）", "Product slug (leave blank to auto-generate)", "商品スラッグ（空欄で自動生成）", "상품 슬러그(비워 두면 자동 생성)"],
  ["products.autoGenerate", "留空自动生成", "留空自動生成", "Leave blank to auto-generate", "空欄で自動生成", "비워 두면 자동 생성"],
  ["products.deliveryMode", "交付方式", "交付方式", "Fulfillment mode", "フルフィルメント方式", "이행 방식"],
  ["products.price", "售价（元）", "售價（元）", "Price (CNY)", "価格（CNY）", "가격(CNY)"],
  ["products.stock", "库存（不填默认无限库存）", "庫存（不填預設無限庫存）", "Stock (blank means unlimited)", "在庫（空欄は無制限）", "재고(비우면 무제한)"],
  ["products.stockPlaceholder", "不填 = 无限库存", "不填 = 無限庫存", "Blank = unlimited stock", "空欄 = 無制限在庫", "비우면 무제한 재고"],
  ["products.sortOrder", "商品排序（数字越小越靠前，1=左一，2=右二，3=左三，4=右四）", "商品排序（數字越小越靠前，1=左一，2=右二，3=左三，4=右四）", "Sort order (smaller first; 1=left, 2=right, 3=left, 4=right)", "並び順（小さいほど前、1=左、2=右、3=左、4=右）", "정렬 순서(작을수록 앞, 1=왼쪽, 2=오른쪽, 3=왼쪽, 4=오른쪽)"],
  ["products.description", "商品说明", "商品說明", "Product description", "商品説明", "상품 설명"],
  ["products.images", "商品图片（直接上传）", "商品圖片（直接上傳）", "Product images (direct upload)", "商品画像（直接アップロード）", "상품 이미지(직접 업로드)"],
  ["products.createSubmit", "创建商品", "建立商品", "Create product", "商品を作成", "상품 만들기"],
  ["products.uploading", "正在上传...", "正在上傳...", "Uploading...", "アップロード中...", "업로드 중..."],
  ["products.import", "批量导入商品", "批次匯入商品", "Bulk product import", "商品一括インポート", "상품 대량 가져오기"],
  ["products.importCsvFile", "上传 CSV 文件", "上傳 CSV 檔案", "Upload CSV file", "CSV ファイルをアップロード", "CSV 파일 업로드"],
  ["products.importCsvText", "或直接粘贴商品数据", "或直接貼上商品資料", "Or paste product data", "または商品データを貼り付け", "또는 상품 데이터 붙여넣기"],
  ["products.importSubmit", "开始批量导入", "開始批次匯入", "Start bulk import", "一括インポートを開始", "대량 가져오기 시작"],
  ["products.importing", "正在导入...", "正在匯入...", "Importing...", "インポート中...", "가져오는 중..."],
  ["products.categories", "商品分类", "商品分類", "Product categories", "商品カテゴリ", "상품 분류"],
  ["products.createCategory", "新建分类", "新建分類", "New category", "カテゴリを新規作成", "새 분류"],
  ["products.sort", "排序", "排序", "Sort order", "並び順", "정렬"],
  ["products.createCategorySubmit", "创建分类", "建立分類", "Create category", "カテゴリを作成", "분류 만들기"],
  ["products.editTitle", "编辑商品", "編輯商品", "Edit product", "商品を編集", "상품 편집"],
  ["products.select", "选择商品", "選擇商品", "Select product", "商品を選択", "상품 선택"],
  ["products.replaceImages", "更换商品图片（直接上传）", "更換商品圖片（直接上傳）", "Replace product images (direct upload)", "商品画像を置換（直接アップロード）", "상품 이미지 교체(직접 업로드)"],
  ["products.imageAlt", "图片说明", "圖片說明", "Image alt text", "画像の説明", "이미지 설명"],
  ["products.variantSku", "新增规格 SKU（可选）", "新增規格 SKU（可選）", "New variant SKU (optional)", "新規バリアント SKU（任意）", "새 옵션 SKU(선택)"],
  ["products.variantName", "规格名称", "規格名稱", "Variant name", "バリアント名", "옵션명"],
  ["products.variantPrice", "规格售价（元）", "規格售價（元）", "Variant price (CNY)", "バリアント価格（CNY）", "옵션 가격(CNY)"],
  ["products.variantStock", "规格库存", "規格庫存", "Variant stock", "バリアント在庫", "옵션 재고"],
  ["products.saveChanges", "保存修改", "儲存修改", "Save changes", "変更を保存", "변경 사항 저장"],
  ["products.deleteSubmit", "删除商品", "刪除商品", "Delete product", "商品を削除", "상품 삭제"],
  ["products.coupons", "优惠券", "優惠券", "Coupons", "クーポン", "쿠폰"],
  ["products.createCoupon", "新建优惠券", "新建優惠券", "New coupon", "クーポンを新規作成", "새 쿠폰"],
  ["products.couponCode", "代码", "代碼", "Code", "コード", "코드"],
  ["products.couponValue", "优惠值（百分比或元）", "優惠值（百分比或元）", "Discount value (percent or CNY)", "割引額（％または CNY）", "할인 값(% 또는 CNY)"],
  ["products.couponMinSubtotal", "最低消费（元）", "最低消費（元）", "Minimum subtotal (CNY)", "最低購入金額（CNY）", "최소 구매 금액(CNY)"],
  ["products.createCouponSubmit", "创建优惠券", "建立優惠券", "Create coupon", "クーポンを作成", "쿠폰 만들기"],
  // 订单核心
  ["orders.list", "订单管理", "訂單管理", "Order management", "注文管理", "주문 관리"],
  ["orders.expirePending", "处理超时待支付订单", "處理逾時待支付訂單", "Expire overdue pending orders", "期限切れの未払い注文を処理", "기한 지난 결제 대기 주문 처리"],
  ["orders.startProcessing", "开始处理", "開始處理", "Start processing", "処理を開始", "처리 시작"],
  ["orders.markFulfilled", "标记完成", "標記完成", "Mark fulfilled", "完了にする", "완료로 표시"],
  ["orders.sendSuccessEmail", "发送支付成功邮件", "發送支付成功郵件", "Send payment success email", "支払い成功メールを送信", "결제 성공 이메일 보내기"],
  ["orders.refulfill", "重新发货/补发", "重新出貨/補發", "Re-fulfill / resend", "再発送 / 再送", "재발송 / 재전송"],
  ["orders.fullRefund", "全额退款", "全額退款", "Full refund", "全額返金", "전액 환불"],
  ["orders.recentActivity", "最新动态", "最新動態", "Recent activity", "最近のアクティビティ", "최근 활동"],
  ["orders.noActivity", "暂无最新动态，有新订单后会显示在这里。", "暫無最新動態，有新訂單後會顯示在這裡。", "No recent activity yet. New orders will appear here.", "最近のアクティビティはありません。新しい注文がここに表示されます。", "최근 활동이 없습니다. 새 주문이 여기에 표시됩니다."],
  // 状态
  ["status.unknown", "未知状态", "未知狀態", "Unknown status", "不明なステータス", "알 수 없는 상태"],
  ["status.other", "其他状态", "其他狀態", "Other status", "その他のステータス", "기타 상태"],
  ["status.ACTIVE", "正常", "正常", "Active", "有効", "정상"],
  ["status.AWAITING_SUBMISSION", "等待提交凭证", "等待提交憑證", "Awaiting proof", "証明提出待ち", "증빙 제출 대기"],
  ["status.USER_SUBMITTED", "凭证已提交待核验", "憑證已提交待核驗", "Proof submitted", "証明提出済み", "증빙 제출됨"],
  ["status.VERIFYING", "核验中", "核驗中", "Verifying", "確認中", "확인 중"],
  ["status.REVIEW_REQUIRED", "待人工复核", "待人工複核", "Manual review required", "手動確認が必要", "수동 검토 필요"],
  ["status.CONFIRMED", "已确认到账", "已確認到帳", "Payment confirmed", "入金確認済み", "입금 확인됨"],
  ["status.DUPLICATE", "重复回调", "重複回呼", "Duplicate callback", "重複コールバック", "중복 콜백"],
  ["status.DUPLICATE_CALLBACK", "重复回调", "重複回呼", "Duplicate callback", "重複コールバック", "중복 콜백"],
  ["status.RECEIVED", "已接收", "已接收", "Received", "受信済み", "수신됨"],
  ["status.FINANCE_READONLY", "只读财务", "唯讀財務", "Finance (read-only)", "財務（読み取り専用）", "재무(읽기 전용)"],
  ["status.APPROVED", "已批准", "已批准", "Approved", "承認済み", "승인됨"],
  ["status.CANCELLED", "已取消", "已取消", "Cancelled", "キャンセル済み", "취소됨"],
  ["status.CLOSED", "已关闭", "已關閉", "Closed", "終了", "종료됨"],
  ["status.COMPLETED", "已完成", "已完成", "Completed", "完了", "완료"],
  ["status.DELIVERED", "已交付", "已交付", "Delivered", "納品済み", "전달됨"],
  ["status.EXPIRED", "已过期", "已過期", "Expired", "期限切れ", "만료됨"],
  ["status.FAILED", "失败", "失敗", "Failed", "失敗", "실패"],
  ["status.FULFILLED", "已完成", "已完成", "Fulfilled", "完了", "완료"],
  ["status.HIDDEN", "已隐藏", "已隱藏", "Hidden", "非表示", "숨김"],
  ["status.OPEN", "进行中", "進行中", "Open", "進行中", "진행 중"],
  ["status.PAID", "已支付", "已支付", "Paid", "支払い済み", "결제 완료"],
  ["status.PARTIALLY_REFUNDED", "部分退款", "部分退款", "Partially refunded", "一部返金済み", "부분 환불"],
  ["status.PENDING", "待处理", "待處理", "Pending", "保留中", "처리 대기"],
  ["status.PENDING_PAYMENT", "待支付", "待支付", "Pending payment", "支払い待ち", "결제 대기"],
  ["status.PROCESSING", "处理中", "處理中", "Processing", "処理中", "처리 중"],
  ["status.REFUNDED", "已退款", "已退款", "Refunded", "返金済み", "환불됨"],
  ["status.REJECTED", "已拒绝", "已拒絕", "Rejected", "却下", "거절됨"],
  ["status.RESOLVED", "已解决", "已解決", "Resolved", "解決済み", "해결됨"],
  ["status.REVOKED", "已撤销", "已撤銷", "Revoked", "取り消し済み", "취소됨"],
  ["status.SHIPPED", "已发货", "已出貨", "Shipped", "発送済み", "배송됨"],
  ["status.SUCCEEDED", "已成功", "已成功", "Succeeded", "成功", "성공"],
  ["status.ORDER_CREATED", "已生成订单", "已生成訂單", "Order created", "注文作成済み", "주문 생성됨"],
  ["status.QUEUED", "总部待履约", "總部待履約", "Queued at HQ", "本部処理待ち", "본사 이행 대기"],
  ["status.CENTRAL_STOCK_SHORTAGE", "总库存不足", "總庫存不足", "Central stock shortage", "本部在庫不足", "본사 재고 부족"],
  ["status.WAITING_CUSTOMER", "等待客户回复", "等待客戶回覆", "Waiting for customer", "顧客返信待ち", "고객 답변 대기"],
  ["status.WAITING_MANUAL", "等待人工处理", "等待人工處理", "Waiting for manual handling", "手動処理待ち", "수동 처리 대기"],
  ["status.WAITING_RETURN", "等待退货", "等待退貨", "Waiting for return", "返品待ち", "반품 대기"],
  ["status.WAITING_SUPPORT", "等待客服回复", "等待客服回覆", "Waiting for support", "サポート返信待ち", "고객 지원 답변 대기"],
  ["status.ARCHIVED", "已归档", "已歸檔", "Archived", "アーカイブ済み", "보관됨"],
  ["status.DRAFT", "草稿", "草稿", "Draft", "下書き", "초안"],
  ["status.ESCALATED", "已升级处理", "已升級處理", "Escalated", "エスカレーション済み", "상위 처리됨"],
  ["status.INVITED", "已邀请", "已邀請", "Invited", "招待済み", "초대됨"],
  ["status.ISSUED", "已开具", "已開具", "Issued", "発行済み", "발행됨"],
  ["status.PENDING_VERIFICATION", "待验证", "待驗證", "Pending verification", "認証待ち", "인증 대기"],
  ["status.PRIVATE", "私有", "私有", "Private", "非公開", "비공개"],
  ["status.PUBLIC", "公开", "公開", "Public", "公開", "공개"],
  ["status.READY", "可用", "可用", "Ready", "利用可能", "사용 가능"],
  ["status.SENT", "已发送", "已發送", "Sent", "送信済み", "발송됨"],
  ["status.SKIPPED", "已跳过", "已跳過", "Skipped", "スキップ済み", "건너뜀"],
  ["status.SUSPENDED", "已停用", "已停用", "Suspended", "停止中", "중지됨"],
  ["status.UPLOADING", "上传中", "上傳中", "Uploading", "アップロード中", "업로드 중"],
  ["status.VERIFIED", "已验证", "已驗證", "Verified", "認証済み", "인증됨"],
  ["status.VOIDED", "已作废", "已作廢", "Voided", "無効化済み", "무효화됨"],
  ["status.WAITING", "等待中", "等待中", "Waiting", "待機中", "대기 중"],
);


ROWS.push(
  ["common.enabled", "启用", "啟用", "Enabled", "有効", "사용"],
  ["common.disabled", "停用", "停用", "Disabled", "無効", "사용 안 함"],
  ["products.kind.physical", "实物", "實物", "Physical", "実物", "실물"],
  ["products.kind.cardKey", "激活码", "啟用碼", "Activation code", "アクティベーションコード", "활성화 코드"],
  ["products.kind.digitalFile", "数字文件", "數位檔案", "Digital file", "デジタルファイル", "디지털 파일"],
  ["products.kind.membership", "会员", "會員", "Membership", "会員", "멤버십"],
  ["products.kind.service", "服务", "服務", "Service", "サービス", "서비스"],
  ["products.delivery.auto", "自动", "自動", "Automatic", "自動", "자동"],
  ["products.delivery.manual", "人工", "人工", "Manual", "手動", "수동"],
  ["products.delivery.supplier", "供应商 API", "供應商 API", "Supplier API", "仕入先 API", "공급업체 API"],
  ["products.status.draft", "草稿", "草稿", "Draft", "下書き", "초안"],
  ["products.status.active", "上架", "上架", "Listed", "出品中", "판매 중"],
  ["products.status.archived", "归档", "歸檔", "Archived", "アーカイブ済み", "보관됨"],
  ["products.noCategory", "不分类", "不分類", "No category", "カテゴリなし", "분류 없음"],
  ["products.importHint", "CSV 格式：商品名称,价格,库存,类型,说明。库存留空默认无限库存。类型可填 PHYSICAL、CARD_KEY、DIGITAL_FILE、MEMBERSHIP、SERVICE。SKU 和链接标识自动生成。", "CSV 格式：商品名稱,價格,庫存,類型,說明。庫存留空預設無限庫存。類型可填 PHYSICAL、CARD_KEY、DIGITAL_FILE、MEMBERSHIP、SERVICE。SKU 和連結標識自動生成。", "CSV format: name,price,stock,type,description. Blank stock means unlimited. Types: PHYSICAL, CARD_KEY, DIGITAL_FILE, MEMBERSHIP, SERVICE. SKU and slug are auto-generated.", "CSV 形式：名前,価格,在庫,種類,説明。在庫が空欄の場合は無制限です。種類：PHYSICAL、CARD_KEY、DIGITAL_FILE、MEMBERSHIP、SERVICE。SKU とスラッグは自動生成されます。", "CSV 형식: 이름,가격,재고,유형,설명. 재고가 비어 있으면 무제한입니다. 유형: PHYSICAL, CARD_KEY, DIGITAL_FILE, MEMBERSHIP, SERVICE. SKU와 슬러그는 자동 생성됩니다."],
  ["products.couponUsed", "已使用 {count}", "已使用 {count}", "Used {count}", "使用済み {count}", "사용 {count}"],
  ["products.couponPercent", "百分比", "百分比", "Percentage", "パーセント", "백분율"],
  ["products.couponFixed", "固定金额", "固定金額", "Fixed amount", "固定額", "고정 금액"],
);

ROWS.push(
  // 深层核心：企业经营中心
  ["enterprise.title", "企业经营中心", "企業經營中心", "Enterprise center", "企業経営センター", "기업 경영 센터"],
  ["enterprise.loading", "正在加载经营数据…", "正在載入經營資料…", "Loading business data…", "経営データを読み込んでいます…", "경영 데이터를 불러오는 중…"],
  ["enterprise.subtitle", "财务、仓储、供应链、客户与自动化统一查看。金额以实际流水和成功退款为准。", "財務、倉儲、供應鏈、客戶與自動化統一查看。金額以實際流水和成功退款為準。", "Finance, warehousing, supply chain, customers and automation in one place. Amounts follow actual ledger entries and successful refunds.", "財務・倉庫・サプライチェーン・顧客・自動化を一元表示します。金額は実際の元帳と成功した返金に基づきます。", "재무, 창고, 공급망, 고객, 자동화를 한곳에서 봅니다. 금액은 실제 원장과 성공한 환불을 기준으로 합니다."],
  ["enterprise.scan", "扫描低库存与超时订单", "掃描低庫存與逾時訂單", "Scan low stock and overdue orders", "低在庫と期限切れ注文をスキャン", "저재고 및 기한 지난 주문 스캔"],
  ["enterprise.runDue", "执行到期自动化", "執行到期自動化", "Run due automations", "期限到来の自動化を実行", "기한 도래 자동화 실행"],
  ["enterprise.overview", "经营概览", "經營概覽", "Business overview", "経営概要", "경영 개요"],
  ["enterprise.overviewLine", "订单 {orders} · 销售额 {sales} · 退款 {refund}", "訂單 {orders} · 銷售額 {sales} · 退款 {refund}", "Orders {orders} · Sales {sales} · Refunds {refund}", "注文 {orders} · 売上 {sales} · 返金 {refund}", "주문 {orders} · 매출 {sales} · 환불 {refund}"],
  ["enterprise.overviewSub", "低库存 {lowStock} · 待处理售后 {afterSales}", "低庫存 {lowStock} · 待處理售後 {afterSales}", "Low stock {lowStock} · Pending after-sales {afterSales}", "低在庫 {lowStock} · 未処理アフターサービス {afterSales}", "저재고 {lowStock} · 처리 대기 사후 서비스 {afterSales}"],
  ["enterprise.reconciliation", "财务对账", "財務對帳", "Finance reconciliation", "財務照合", "재무 대사"],
  ["enterprise.incomeExpenseRefund", "收入 {income} · 支出 {expense} · 退款冲正 {refund}", "收入 {income} · 支出 {expense} · 退款沖正 {refund}", "Income {income} · Expenses {expense} · Refund reversals {refund}", "収入 {income} · 支出 {expense} · 返金取消 {refund}", "수입 {income} · 지출 {expense} · 환불 취소 {refund}"],
  ["enterprise.differenceBalanced", "差异 {difference} · 账目平衡", "差異 {difference} · 帳目平衡", "Difference {difference} · Balanced", "差異 {difference} · 帳簿一致", "차이 {difference} · 장부 일치"],
  ["enterprise.differenceCheck", "差异 {difference} · 需要核对", "差異 {difference} · 需要核對", "Difference {difference} · Needs review", "差異 {difference} · 確認が必要", "차이 {difference} · 확인 필요"],
  ["enterprise.monthly", "本月财务", "本月財務", "This month's finance", "今月の財務", "이번 달 재무"],
  ["enterprise.incomeExpense", "收入 {income} · 支出 {expense}", "收入 {income} · 支出 {expense}", "Income {income} · Expenses {expense}", "収入 {income} · 支出 {expense}", "수입 {income} · 지출 {expense}"],
  ["enterprise.refundNet", "退款 {refund} · 净额 {net}", "退款 {refund} · 淨額 {net}", "Refunds {refund} · Net {net}", "返金 {refund} · 純額 {net}", "환불 {refund} · 순액 {net}"],
  ["enterprise.bi", "商业 BI", "商業 BI", "Business BI", "ビジネス BI", "비즈니스 BI"],
  ["enterprise.turnover", "库存周转 {value}", "庫存周轉 {value}", "Inventory turnover {value}", "在庫回転 {value}", "재고 회전 {value}"],
  ["enterprise.biHint", "商品利润与采购趋势见下方列表", "商品利潤與採購趨勢見下方列表", "See product profit and purchasing trends below", "商品利益と購買トレンドは下のリストをご覧ください", "상품 이익과 구매 추세는 아래 목록을 참고하세요"],
  ["enterprise.replenishment", "补货建议", "補貨建議", "Replenishment suggestions", "補充提案", "보충 제안"],
  ["enterprise.replenishmentItem", "{name} · 当前 {current} · 建议补 {suggested} · {urgency}", "{name} · 目前 {current} · 建議補 {suggested} · {urgency}", "{name} · Current {current} · Suggested {suggested} · {urgency}", "{name} · 現在 {current} · 推奨補充 {suggested} · {urgency}", "{name} · 현재 {current} · 권장 보충 {suggested} · {urgency}"],
  ["enterprise.supplierRating", "供应商评级", "供應商評級", "Supplier ratings", "仕入先評価", "공급업체 평가"],
  ["enterprise.supplierItem", "{name} · {grade} · 评分 {score}", "{name} · {grade} · 評分 {score}", "{name} · {grade} · Score {score}", "{name} · {grade} · スコア {score}", "{name} · {grade} · 점수 {score}"],
  ["enterprise.lifecycle", "客户生命周期", "客戶生命週期", "Customer lifecycle", "顧客ライフサイクル", "고객 생애주기"],
  ["enterprise.lifecycleItem", "{email} · {stage} · 消费 {amount}", "{email} · {stage} · 消費 {amount}", "{email} · {stage} · Spent {amount}", "{email} · {stage} · 支出 {amount}", "{email} · {stage} · 지출 {amount}"],
  ["enterprise.productProfit", "商品利润", "商品利潤", "Product profit", "商品利益", "상품 이익"],
  ["enterprise.profitItem", "{name} · 销量 {quantity} · 利润 {profit}", "{name} · 銷量 {quantity} · 利潤 {profit}", "{name} · Sold {quantity} · Profit {profit}", "{name} · 販売数 {quantity} · 利益 {profit}", "{name} · 판매량 {quantity} · 이익 {profit}"],
  ["enterprise.costMissing", "成本缺失", "成本缺失", "Cost missing", "コスト不足", "원가 누락"],
  ["enterprise.purchaseTrend", "采购趋势", "採購趨勢", "Purchasing trend", "購買トレンド", "구매 추세"],
  ["enterprise.purchaseItem", "{month} · {amount} · {count} 单", "{month} · {amount} · {count} 單", "{month} · {amount} · {count} orders", "{month} · {amount} · {count} 件", "{month} · {amount} · {count}건"],
  ["enterprise.automation", "自动化规则", "自動化規則", "Automation rules", "自動化ルール", "자동화 규칙"],
  ["enterprise.automationItem", "{name} · {state} · {trigger}", "{name} · {state} · {trigger}", "{name} · {state} · {trigger}", "{name} · {state} · {trigger}", "{name} · {state} · {trigger}"],
  // 深层核心：商业中心
  ["commercial.title", "商业中心（总部管理）", "商業中心（總部管理）", "Commercial center (HQ)", "商業センター（本部管理）", "상업 센터(본사 관리)"],
  ["commercial.subtitle", "总部视角查看与管理套餐、订阅、开店申请与订阅订单；客户自助开店不在管理后台提交。当前后台店铺：{store}（{slug}）。所有金额与状态以服务端接口返回为准。", "總部視角查看與管理套餐、訂閱、開店申請與訂閱訂單；客戶自助開店不在管理後台提交。目前後台店鋪：{store}（{slug}）。所有金額與狀態以服務端介面返回為準。", "HQ view of plans, subscriptions, store applications and subscription orders. Customers open stores self-service, not here. Current admin store: {store} ({slug}). Amounts and statuses follow the server.", "本部視点でプラン・サブスクリプション・出店申請・サブスクリプション注文を管理します。顧客の出店はセルフサービスです。現在の管理店舗：{store}（{slug}）。金額とステータスはサーバーを正とします。", "본사 관점에서 요금제, 구독, 스토어 신청, 구독 주문을 관리합니다. 고객 개설은 셀프서비스입니다. 현재 관리자 스토어: {store}({slug}). 금액과 상태는 서버 기준입니다."],
  ["commercial.refresh", "刷新商业数据", "重新整理商業資料", "Refresh commercial data", "商業データを更新", "상업 데이터 새로고침"],
  ["commercial.loading", "正在加载总部商业数据…", "正在載入總部商業資料…", "Loading HQ commercial data…", "本部商業データを読み込んでいます…", "본사 상업 데이터를 불러오는 중…"],
  ["commercial.applications", "开店申请查看（总部）", "開店申請查看（總部）", "Store applications (HQ)", "出店申請（本部）", "스토어 신청(본사)"],
  ["commercial.applicationsHint", "客户提交的开店申请在此查看；待付款申请确认收款后由服务端开通店铺，后台不代客户提交申请。", "客戶提交的開店申請在此查看；待付款申請確認收款後由服務端開通店鋪，後台不代客戶提交申請。", "Review customer store applications here. After payment is confirmed the server provisions the store; admins do not submit applications for customers.", "顧客の出店申請をここで確認します。入金確認後にサーバーが店舗を開設します。管理者が顧客の代わりに申請することはありません。", "고객 스토어 신청을 여기서 확인합니다. 입금 확인 후 서버가 스토어를 개설하며, 관리자가 대신 신청하지 않습니다."],
  ["commercial.count", "共 {count} 条", "共 {count} 條", "{count} total", "合計 {count} 件", "총 {count}건"],
  ["commercial.filteredCount", "筛选后 {count} 条", "篩選後 {count} 條", "{count} after filtering", "絞り込み後 {count} 件", "필터 후 {count}건"],
  ["commercial.allStatus", "全部状态", "全部狀態", "All statuses", "すべてのステータス", "모든 상태"],
  ["commercial.searchStoreDomainPlan", "搜索店名 / 域名 / 套餐", "搜尋店名 / 網域 / 套餐", "Search store / domain / plan", "店舗名 / ドメイン / プランを検索", "스토어명 / 도메인 / 요금제 검색"],
  ["commercial.store", "店铺", "店鋪", "Store", "店舗", "스토어"],
  ["commercial.domain", "域名", "網域", "Domain", "ドメイン", "도메인"],
  ["commercial.planCycle", "套餐 / 周期", "套餐 / 週期", "Plan / cycle", "プラン / 周期", "요금제 / 주기"],
  ["commercial.appliedAt", "申请时间", "申請時間", "Applied at", "申請日時", "신청 시간"],
  ["commercial.latestOrder", "最近订单", "最近訂單", "Latest order", "最新の注文", "최근 주문"],
  ["commercial.actions", "操作", "操作", "Actions", "操作", "작업"],
  ["commercial.confirmPayment", "确认收款", "確認收款", "Confirm payment", "入金を確認", "입금 확인"],
  ["commercial.noApplications", "暂无符合条件的开店申请。", "暫無符合條件的開店申請。", "No matching store applications.", "条件に合う出店申請はありません。", "조건에 맞는 스토어 신청이 없습니다."],
  ["commercial.unnamedStore", "未命名店铺", "未命名店鋪", "Unnamed store", "名前未設定の店舗", "이름 없는 스토어"],
  ["commercial.storesSubscriptions", "店铺与订阅查看", "店鋪與訂閱查看", "Stores & subscriptions", "店舗とサブスクリプション", "스토어 및 구독"],
  ["commercial.storesHint", "点击店铺只读查看其订阅与下级统计；仅已开通且您为成员的店铺可切换进入经营后台，待开通/已停用店铺不可切换。", "點擊店鋪查看其訂閱與下級統計；「切換」會把整個後台切換到該店鋪。", "Select a store to view its subscription and subordinate stats. Switching moves the whole admin to that store.", "店舗を選ぶとサブスクリプションと下位統計を表示します。「切り替え」で管理画面全体がその店舗に移ります。", "스토어를 선택하면 구독과 하위 통계를 봅니다. 전환하면 관리자 전체가 해당 스토어로 이동합니다."],
  ["commercial.viewing", "查看中", "查看中", "Viewing", "表示中", "보는 중"],
  ["commercial.viewSubscription", "查看订阅", "查看訂閱", "View subscription", "サブスクリプションを表示", "구독 보기"],
  ["commercial.switchToStore", "切换到此店", "切換到此店", "Switch to this store", "この店舗に切り替え", "이 스토어로 전환"],
  ["commercial.alreadyInStore", "已在该店", "已在該店", "Current store", "現在の店舗", "현재 스토어"],
  ["commercial.pendingCannotSwitch", "待开通 · 不可切换", "待開通 · 不可切換", "Pending activation · cannot switch", "開通待ち · 切り替え不可", "개통 대기 · 전환 불가"],
  ["commercial.suspendedCannotSwitch", "已停用 · 不可切换", "已停用 · 不可切換", "Suspended · cannot switch", "停止中 · 切り替え不可", "중지됨 · 전환 불가"],
  ["commercial.readOnlyCannotSwitch", "只读查看 · 不可切换", "唯讀查看 · 不可切換", "Read-only · cannot switch", "閲覧のみ · 切り替え不可", "읽기 전용 · 전환 불가"],
  ["commercial.pendingStoreHint", "店铺待开通（待审核或待确认收款），开通前不能切换进入经营后台；可在此只读查看订阅与申请状态，总部可在「平台管理 · 店铺管理」审核开通或拒绝。", "店鋪待開通（待審核或待確認收款），開通前不能切換進入經營後台；可在此唯讀查看訂閱與申請狀態，總部可在「平台管理 · 店鋪管理」審核開通或拒絕。", "This store is pending activation (review or payment confirmation). You cannot switch into its operating admin yet; view subscription and application status read-only here. HQ can approve or reject it under Platform · Store management.", "店舗は開通待ち（審査または入金確認待ち）です。開通前は経営管理画面に切り替えられません。ここで購読と申請状況を閲覧のみ確認できます。本部は「プラットフォーム管理・店舗管理」で承認または却下できます。", "스토어가 개통 대기 중입니다(심사 또는 입금 확인 대기). 개통 전에는 운영 관리자로 전환할 수 없습니다. 여기서 구독과 신청 상태를 읽기 전용으로 확인하세요. 본사는 '플랫폼 관리 · 스토어 관리'에서 승인 또는 거절할 수 있습니다."],
  ["commercial.suspendedStoreHint", "店铺已停用，不能切换进入经营后台；可在此只读查看订阅状态，总部可在「平台管理 · 店铺管理」重新开通。", "店鋪已停用，不能切換進入經營後台；可在此唯讀查看訂閱狀態，總部可在「平台管理 · 店鋪管理」重新開通。", "This store is suspended and cannot be switched into. View its subscription read-only here; HQ can reactivate it under Platform · Store management.", "店舗は停止中のため経営管理画面に切り替えられません。ここで購読状況を閲覧のみ確認できます。本部は「プラットフォーム管理・店舗管理」で再開できます。", "스토어가 중지되어 운영 관리자로 전환할 수 없습니다. 여기서 구독 상태를 읽기 전용으로 확인하세요. 본사는 '플랫폼 관리 · 스토어 관리'에서 다시 개통할 수 있습니다."],
  ["commercial.switchCheckFailed", "切换校验失败，未切换店铺：{message}", "切換校驗失敗，未切換店鋪：{message}", "Switch check failed; store not switched: {message}", "切り替え確認に失敗しました。店舗は切り替えていません：{message}", "전환 확인에 실패했습니다. 스토어를 전환하지 않았습니다: {message}"],
  ["commercial.selectedSubscription", "当前查看店铺的订阅", "目前查看店鋪的訂閱", "Subscription of the selected store", "選択中店舗のサブスクリプション", "선택한 스토어의 구독"],
  ["commercial.loadingSubscription", "正在加载订阅…", "正在載入訂閱…", "Loading subscription…", "サブスクリプションを読み込んでいます…", "구독을 불러오는 중…"],
  ["commercial.currentPlan", "当前套餐", "目前套餐", "Current plan", "現在のプラン", "현재 요금제"],
  ["commercial.subscriptionStatus", "订阅状态", "訂閱狀態", "Subscription status", "サブスクリプションステータス", "구독 상태"],
  ["commercial.billingCycle", "计费周期", "計費週期", "Billing cycle", "請求周期", "결제 주기"],
  ["commercial.monthly", "月付", "月付", "Monthly", "月払い", "월 결제"],
  ["commercial.yearly", "年付", "年付", "Yearly", "年払い", "연 결제"],
  ["commercial.month", "月", "月", "month", "月", "월"],
  ["commercial.year", "年", "年", "year", "年", "년"],
  ["commercial.expiresAt", "到期 / 续费时间", "到期 / 續費時間", "Expiry / renewal time", "期限 / 更新日時", "만료 / 갱신 시간"],
  ["commercial.autoRenew", "自动续费", "自動續費", "Auto-renew", "自動更新", "자동 갱신"],
  ["commercial.plans", "套餐管理", "套餐管理", "Plan management", "プラン管理", "요금제 관리"],
  ["commercial.suggestedPrice", "建议价待确认", "建議價待確認", "Suggested price, unconfirmed", "推奨価格（未確定）", "권장 가격(미확정)"],
  ["commercial.editPlan", "编辑套餐", "編輯套餐", "Edit plan", "プランを編集", "요금제 편집"],
  ["commercial.savePlan", "保存套餐", "儲存套餐", "Save plan", "プランを保存", "요금제 저장"],
  ["commercial.hqOrder", "总部代办：{label}", "總部代辦：{label}", "HQ order: {label}", "本部代行：{label}", "본사 대행: {label}"],
  ["commercial.creatingOrder", "正在创建订单…", "正在建立訂單…", "Creating order…", "注文を作成しています…", "주문을 만드는 중…"],
  ["commercial.selectStoreFirst", "请先选择店铺。", "請先選擇店鋪。", "Select a store first.", "先に店舗を選択してください。", "먼저 스토어를 선택하세요."],
  ["commercial.subscriptions", "订阅管理（总部）", "訂閱管理（總部）", "Subscriptions (HQ)", "サブスクリプション管理（本部）", "구독 관리(본사)"],
  ["commercial.storeStatus", "店铺状态", "店鋪狀態", "Store status", "店舗ステータス", "스토어 상태"],
  ["commercial.subscriptionOrders", "订阅订单（总部）", "訂閱訂單（總部）", "Subscription orders (HQ)", "サブスクリプション注文（本部）", "구독 주문(본사)"],
  ["commercial.orderNo", "订单号", "訂單號", "Order no.", "注文番号", "주문 번호"],
  ["commercial.amount", "金额", "金額", "Amount", "金額", "금액"],
  ["commercial.createdAt", "创建时间", "建立時間", "Created at", "作成日時", "생성 시간"],
  ["commercial.registerRefund", "登记退款", "登記退款", "Record refund", "返金を記録", "환불 기록"],
  ["commercial.freezeStore", "冻结店铺", "凍結店鋪", "Freeze store", "店舗を凍結", "스토어 동결"],
  ["commercial.restoreStore", "恢复店铺", "恢復店鋪", "Restore store", "店舗を復元", "스토어 복원"],
  ["commercial.subtreeStats", "下级店铺统计（只读）", "下級店鋪統計（唯讀）", "Subordinate store stats (read-only)", "下位店舗統計（読み取り専用）", "하위 스토어 통계(읽기 전용)"],
  ["commercial.overviewRelations", "总部总览与上下级关系", "總部總覽與上下級關係", "HQ overview & hierarchy", "本部概要と上下関係", "본사 개요 및 상하 관계"],
  ["commercial.relations", "上下级关系（最近 {count} 条）", "上下級關係（最近 {count} 條）", "Hierarchy (latest {count})", "上下関係（直近 {count} 件）", "상하 관계(최근 {count}건)"],
  ["commercial.provider", "收款渠道（可选）", "收款渠道（可選）", "Payment channel (optional)", "入金チャネル（任意）", "입금 채널(선택)"],
  ["commercial.providerTradeId", "渠道流水号（可选）", "渠道流水號（可選）", "Channel transaction id (optional)", "チャネル取引番号（任意）", "채널 거래 번호(선택)"],
  ["commercial.confirmReceived", "确认已收款", "確認已收款", "Confirm received", "入金済みを確認", "입금 완료 확인"],
  ["commercial.confirming", "正在确认…", "正在確認…", "Confirming…", "確認しています…", "확인 중…"],
  ["commercial.registering", "正在登记…", "正在登記…", "Recording…", "記録しています…", "기록 중…"],
  ["commercial.saving", "正在保存…", "正在儲存…", "Saving…", "保存しています…", "저장 중…"],
  ["commercial.goPay", "前往支付", "前往支付", "Go to payment", "支払いへ進む", "결제하러 가기"],
  // 深层核心：域名中心
  ["domain.title", "域名管理", "網域管理", "Domain management", "ドメイン管理", "도메인 관리"],
  ["domain.loading", "正在加载总部与分站域名…", "正在載入總部與分站網域…", "Loading HQ and branch domains…", "本部と支店のドメインを読み込んでいます…", "본사 및 지점 도메인을 불러오는 중…"],
  ["domain.subtitle", "总部与分站域名在同一页查看；系统域名可直接分配，自有域名按申请、验证、DNS 与 SSL 状态推进。", "總部與分站網域在同一頁查看；系統網域可直接分配，自有網域按申請、驗證、DNS 與 SSL 狀態推進。", "HQ and branch domains in one place. System domains can be assigned directly; custom domains progress through application, verification, DNS and SSL.", "本部と支店のドメインを一元表示します。システムドメインは直接割り当てでき、カスタムドメインは申請・検証・DNS・SSL の順に進みます。", "본사 및 지점 도메인을 한곳에서 봅니다. 시스템 도메인은 바로 할당하고, 자체 도메인은 신청·검증·DNS·SSL 순서로 진행합니다."],
  ["domain.platformView", "平台管理员视角", "平台管理員視角", "Platform admin view", "プラットフォーム管理者ビュー", "플랫폼 관리자 보기"],
  ["domain.storeView", "当前店铺视角", "目前店鋪視角", "Current store view", "現在の店舗ビュー", "현재 스토어 보기"],
  ["domain.refreshing", "刷新中…", "重新整理中…", "Refreshing…", "更新しています…", "새로고침 중…"],
  ["domain.stats", "域名与异常统计", "網域與異常統計", "Domain & anomaly stats", "ドメインと異常の統計", "도메인 및 이상 통계"],
  ["domain.listCount", "当前列表 {count} 个", "目前列表 {count} 個", "{count} in current list", "現在のリスト {count} 件", "현재 목록 {count}개"],
  ["domain.noStats", "接口未返回统计数据；下方列表仍可正常管理。", "介面未返回統計資料；下方列表仍可正常管理。", "No stats returned; the list below still works.", "統計データが返されていません。下のリストは利用できます。", "통계 데이터가 없습니다. 아래 목록은 사용할 수 있습니다."],
  ["domain.dnsGuide", "DNS 解析说明", "DNS 解析說明", "DNS setup", "DNS 設定", "DNS 설정"],
  ["domain.copyRecord", "复制记录值", "複製記錄值", "Copy record value", "レコード値をコピー", "레코드 값 복사"],
  ["domain.assignSystem", "分配系统域名", "分配系統網域", "Assign system domain", "システムドメインを割り当て", "시스템 도메인 할당"],
  ["domain.assigning", "分配中…", "分配中…", "Assigning…", "割り当てています…", "할당 중…"],
  ["domain.prefixOptional", "域名前缀（可选）", "網域前綴（可選）", "Domain prefix (optional)", "ドメインプレフィックス（任意）", "도메인 접두사(선택)"],
  ["domain.apply", "申请域名", "申請網域", "Apply for a domain", "ドメインを申請", "도메인 신청"],
  ["domain.hostname", "完整域名", "完整網域", "Full domain", "完全なドメイン", "전체 도메인"],
  ["domain.type", "域名类型", "網域類型", "Domain type", "ドメイン種類", "도메인 유형"],
  ["domain.customDomain", "自有域名", "自有網域", "Custom domain", "カスタムドメイン", "자체 도메인"],
  ["domain.submitApplication", "提交申请", "提交申請", "Submit application", "申請を送信", "신청 제출"],
  ["domain.submitting", "提交中…", "提交中…", "Submitting…", "送信しています…", "제출 중…"],
  ["domain.listTitle", "总部与分站域名", "總部與分站網域", "HQ & branch domains", "本部と支店のドメイン", "본사 및 지점 도메인"],
  ["domain.selected", "已选 {count}", "已選 {count}", "{count} selected", "{count} 件選択中", "{count}개 선택됨"],
  ["domain.searchPlaceholder", "搜索域名或店铺", "搜尋網域或店鋪", "Search domain or store", "ドメインまたは店舗を検索", "도메인 또는 스토어 검색"],
  ["domain.keyword", "输入关键词", "輸入關鍵詞", "Enter keyword", "キーワードを入力", "키워드 입력"],
  ["domain.allTypes", "全部类型", "全部類型", "All types", "すべての種類", "모든 유형"],
  ["domain.filter", "筛选", "篩選", "Filter", "絞り込み", "필터"],
  ["domain.reset", "重置", "重置", "Reset", "リセット", "초기화"],
  ["domain.bulkAction", "批量操作", "批次操作", "Bulk action", "一括操作", "일괄 작업"],
  ["domain.checkDns", "检测 DNS", "檢測 DNS", "Check DNS", "DNS を確認", "DNS 확인"],
  ["domain.checkSsl", "检测 SSL", "檢測 SSL", "Check SSL", "SSL を確認", "SSL 확인"],
  ["domain.freeze", "冻结", "凍結", "Freeze", "凍結", "동결"],
  ["domain.unfreeze", "解冻", "解凍", "Unfreeze", "凍結解除", "동결 해제"],
  ["domain.unbind", "解绑", "解綁", "Unbind", "解除", "연결 해제"],
  ["domain.verify", "验证", "驗證", "Verify", "検証", "검증"],
  ["domain.setPrimary", "设为主域名", "設為主網域", "Set as primary", "プライマリに設定", "기본 도메인으로 설정"],
  ["domain.isPrimary", "已是主域名", "已是主網域", "Primary domain", "プライマリドメイン", "기본 도메인"],
  ["domain.detailsSeoTransfer", "详情 / SEO / 转移", "詳情 / SEO / 轉移", "Details / SEO / Transfer", "詳細 / SEO / 移転", "상세 / SEO / 이전"],
  ["domain.noDomains", "没有符合条件的域名", "沒有符合條件的網域", "No matching domains", "条件に合うドメインはありません", "조건에 맞는 도메인이 없습니다"],
  ["domain.transfer", "转移域名", "轉移網域", "Transfer domain", "ドメインを移転", "도메인 이전"],
  ["domain.review", "申请审核", "申請審核", "Application review", "申請審査", "신청 심사"],
  ["domain.approve", "批准申请", "批准申請", "Approve application", "申請を承認", "신청 승인"],
  ["domain.reject", "拒绝申请", "拒絕申請", "Reject application", "申請を却下", "신청 거절"],
  ["domain.seoSettings", "SEO 设置", "SEO 設定", "SEO settings", "SEO 設定", "SEO 설정"],
  ["domain.operationLog", "操作记录", "操作記錄", "Operation log", "操作ログ", "작업 기록"],
  ["domain.policy", "域名策略", "網域策略", "Domain policy", "ドメインポリシー", "도메인 정책"],
  ["domain.selectAll", "全选当前列表", "全選目前列表", "Select all in list", "リストをすべて選択", "목록 전체 선택"],
  ["domain.deselectAll", "取消全选", "取消全選", "Clear selection", "選択を解除", "선택 해제"],
  ["domain.executeCount", "执行（{count}）", "執行（{count}）", "Run ({count})", "実行（{count}）", "실행({count})"],
  ["domain.processing", "处理中…", "處理中…", "Processing…", "処理しています…", "처리 중…"],
  // 深层核心：财务
  ["finance.overview", "财务概览", "財務概覽", "Finance overview", "財務概要", "재무 개요"],
  ["finance.income", "收入", "收入", "Income", "収入", "수입"],
  ["finance.expense", "支出", "支出", "Expenses", "支出", "지출"],
  ["finance.refund", "退款", "退款", "Refunds", "返金", "환불"],
  ["finance.net", "净额", "淨額", "Net", "純額", "순액"],
  ["finance.ledger", "财务流水", "財務流水", "Finance ledger", "財務元帳", "재무 원장"],
  ["finance.approvals", "财务审批与导出", "財務審批與匯出", "Finance approvals & export", "財務承認とエクスポート", "재무 승인 및 내보내기"],
  ["finance.export", "导出财务", "匯出財務", "Export finance", "財務をエクスポート", "재무 내보내기"],
  ["finance.recordEntry", "记录流水", "記錄流水", "Record entry", "元帳を記録", "원장 기록"],
  ["finance.settlement", "结算", "結算", "Settlement", "精算", "정산"],
  ["finance.withdrawal", "提现", "提現", "Withdrawal", "出金", "출금"],
  ["finance.commission", "佣金", "佣金", "Commission", "手数料", "수수료"],
  ["finance.adjustment", "调整", "調整", "Adjustment", "調整", "조정"],
  ["finance.balance", "余额", "餘額", "Balance", "残高", "잔액"],
  ["finance.method", "方式", "方式", "Method", "方法", "방식"],
  ["finance.noData", "暂无财务数据（无数据分析权限或接口无返回）。", "暫無財務資料（無資料分析權限或介面無返回）。", "No finance data (no analytics permission or no response).", "財務データがありません（分析権限がないか応答がありません）。", "재무 데이터가 없습니다(분석 권한 없음 또는 응답 없음)."],
  ["finance.paidOrders", "已支付订单", "已支付訂單", "Paid orders", "支払い済み注文", "결제 완료 주문"],
  ["finance.conversionRate", "支付转化率", "支付轉化率", "Payment conversion rate", "支払いコンバージョン率", "결제 전환율"],
  // 深层核心：支付
  ["payment.management", "支付管理", "支付管理", "Payment management", "支払い管理", "결제 관리"],
  ["payment.gateways", "支付网关", "支付閘道", "Payment gateways", "決済ゲートウェイ", "결제 게이트웨이"],
  ["payment.qrCode", "码支付（扫码）", "碼支付（掃碼）", "QR code payment", "QR コード支払い", "QR 코드 결제"],
  ["payment.epay", "易支付", "易支付", "Epay", "Epay", "Epay"],
  ["payment.alipay", "支付宝", "支付寶", "Alipay", "Alipay", "Alipay"],
  ["payment.wechatPay", "微信支付", "微信支付", "WeChat Pay", "WeChat Pay", "WeChat Pay"],
  ["payment.testPayment", "测试支付", "測試支付", "Test payment", "テスト支払い", "테스트 결제"],
  ["payment.merchantId", "商户号", "商戶號", "Merchant id", "加盟店 ID", "가맹점 ID"],
  ["payment.accountName", "收款账户名称（码支付）", "收款帳戶名稱（碼支付）", "Receiving account name (QR)", "受取口座名（QR）", "수취 계정명(QR)"],
  ["payment.qrInstructions", "扫码付款说明（码支付）", "掃碼付款說明（碼支付）", "QR payment instructions", "QR 支払いの説明", "QR 결제 안내"],
  ["payment.saveGateway", "保存支付网关", "儲存支付閘道", "Save payment gateway", "決済ゲートウェイを保存", "결제 게이트웨이 저장"],
  ["payment.addGateway", "新增支付网关", "新增支付閘道", "Add payment gateway", "決済ゲートウェイを追加", "결제 게이트웨이 추가"],
  ["payment.enableMethod", "启用这个支付方式", "啟用這個支付方式", "Enable this payment method", "この支払い方法を有効化", "이 결제 수단 사용"],
  ["payment.readonlyHint", "当前为只读财务权限：可查看截图、流水与回调，不能确认、拒绝、转人工复核或重新开放。", "目前為唯讀財務權限：可查看截圖、流水與回呼，不能確認、拒絕、轉人工複核或重新開放。", "Read-only finance access: you can view proofs, transactions and callbacks, but cannot confirm, reject, escalate or reopen.", "財務読み取り専用権限です。証明・取引・コールバックの閲覧のみで、確認・却下・手動確認への移行・再開はできません。", "재무 읽기 전용 권한입니다. 증빙·거래·콜백 조회만 가능하며 확인·거절·수동 검토 전환·재개는 할 수 없습니다."],
  ["payment.noQrRecords", "该分类下暂无码支付记录。", "該分類下暫無碼支付記錄。", "No QR payment records in this category.", "このカテゴリに QR 支払い記録はありません。", "이 분류에 QR 결제 기록이 없습니다."],
  ["payment.confirmArrival", "确认到账", "確認到帳", "Confirm arrival", "入金を確認", "입금 확인"],
  ["payment.manualReview", "转人工复核", "轉人工複核", "Send to manual review", "手動確認へ", "수동 검토로 전환"],
  ["payment.reopen", "重新开放", "重新開放", "Reopen", "再開", "재개"],
  ["payment.callback", "回调", "回呼", "Callback", "コールバック", "콜백"],
  ["payment.providerTradeId", "渠道流水", "渠道流水", "Channel transaction", "チャネル取引", "채널 거래"],
  ["payment.selfReported", "自报流水", "自報流水", "Self-reported reference", "自己申告番号", "자체 신고 번호"],
  ["payment.proofUploaded", "已上传私有截图", "已上傳私有截圖", "Private proof uploaded", "非公開の証明をアップロード済み", "비공개 증빙 업로드됨"],
  ["payment.noProof", "无截图", "無截圖", "No proof image", "証明画像なし", "증빙 이미지 없음"],
  ["payment.duplicateCallbacks", "重复回调 {count} 次", "重複回呼 {count} 次", "{count} duplicate callbacks", "重複コールバック {count} 回", "중복 콜백 {count}회"],
  ["payment.successEmailSent", "支付成功邮件已发送到 {email}。", "支付成功郵件已發送到 {email}。", "Payment success email sent to {email}.", "支払い成功メールを {email} に送信しました。", "결제 성공 이메일을 {email}(으)로 보냈습니다."],
  ["payment.successEmailSuppressed", "收件人已关闭邮件/订单通知，本次补发未发送（已标记跳过）：{email}。", "收件人已關閉郵件/訂單通知，本次補發未發送（已標記跳過）：{email}。", "The recipient has email/order notifications off; this resend was not sent (marked skipped): {email}.", "受信者はメール/注文通知をオフにしています。再送は送信されず、スキップとして記録されました：{email}。", "수신자가 이메일/주문 알림을 껐습니다. 이번 재발송은 보내지 않았고 건너뜀으로 기록했습니다: {email}."],
  ["payment.successEmailFailed", "发送邮件失败，请检查 SMTP 配置", "發送郵件失敗，請檢查 SMTP 設定", "Could not send email; check SMTP settings", "メールを送信できませんでした。SMTP 設定を確認してください", "이메일을 보내지 못했습니다. SMTP 설정을 확인하세요"],
  ["payment.simulatedMode", "模拟模式（支付宝/微信/易支付，仅非生产）", "模擬模式（支付寶/微信/易支付，僅非生產）", "Simulation mode (Alipay/WeChat/Epay, non-production only)", "シミュレーションモード（Alipay/WeChat/Epay、本番以外のみ）", "시뮬레이션 모드(Alipay/WeChat/Epay, 비운영 전용)"],
  ["payment.realBlocked", "支付宝官方模式配置完整（appId、支付宝公钥、sellerId、应用私钥）才可启用，环境默认沙箱，正式环境须完成沙箱联调后再开启；微信支付、易支付真实联调 BLOCKED，非生产可勾选模拟模式验证流程（模拟签名密钥至少 32 个字符）。", "支付寶官方模式配置完整（appId、支付寶公鑰、sellerId、應用私鑰）才可啟用，環境預設沙箱，正式環境須完成沙箱聯調後再開啟；微信支付、易支付真實聯調 BLOCKED，非生產可勾選模擬模式驗證流程（模擬簽名金鑰至少 32 個字元）。", "Alipay official mode can be enabled only with complete configuration (appId, Alipay public key, sellerId, app private key); sandbox is the default environment and production requires sandbox testing first. Real WeChat Pay/Epay integration is BLOCKED; non-production may use simulation mode (signing key at least 32 characters).", "Alipay 公式モードは設定が揃った場合（appId、Alipay 公開鍵、sellerId、アプリ秘密鍵）のみ有効化でき、環境は既定でサンドボックス、本番はサンドボックス検証後に有効化してください。WeChat Pay・Epay の実連携は BLOCKED です。本番以外ではシミュレーションモード（署名キー 32 文字以上）を利用できます。", "Alipay 공식 모드는 설정이 완전할 때(appId, Alipay 공개키, sellerId, 앱 개인키)만 활성화할 수 있으며 환경 기본값은 샌드박스이고 운영 환경은 샌드박스 테스트 후 활성화하세요. WeChat Pay·Epay 실제 연동은 BLOCKED이며 비운영에서는 시뮬레이션 모드(서명 키 32자 이상)를 사용할 수 있습니다."],
  // 通知状态口径
  ["notification.suppressed", "已被个人通知偏好过滤，未发送", "已被個人通知偏好過濾，未發送", "Filtered by personal notification preferences; not sent", "個人の通知設定でフィルターされ、送信されていません", "개인 알림 설정으로 걸러져 발송되지 않음"],
  ["notification.skipped", "已跳过（未发送）", "已跳過（未發送）", "Skipped (not sent)", "スキップ済み（未送信）", "건너뜀(발송 안 함)"],
  ["notification.sent", "已发送", "已發送", "Sent", "送信済み", "발송됨"],
  ["notification.failed", "发送失败", "發送失敗", "Send failed", "送信失敗", "발송 실패"],
  ["notification.manualResend", "手动补发", "手動補發", "Manual resend", "手動再送", "수동 재발송"],
  // 深层状态补充（商业/域名/通知）
  ["status.SUPPRESSED", "已过滤未发送", "已過濾未發送", "Suppressed (not sent)", "フィルター済み（未送信）", "걸러짐(발송 안 함)"],
  ["status.PENDING_SCAN", "待安全扫描", "待安全掃描", "Pending security scan", "セキュリティスキャン待ち", "보안 스캔 대기"],
  ["status.FROZEN", "已冻结", "已凍結", "Frozen", "凍結済み", "동결됨"],
  ["status.PAST_DUE", "已逾期", "已逾期", "Past due", "期限超過", "연체됨"],
  ["status.TRIALING", "试用中", "試用中", "Trialing", "トライアル中", "체험 중"],
  ["status.GRACE", "宽限期", "寬限期", "Grace period", "猶予期間", "유예 기간"],
  ["status.UNPAID", "未支付", "未支付", "Unpaid", "未払い", "미결제"],
  ["status.PENDING_REVIEW", "待审核", "待審核", "Pending review", "審査待ち", "심사 대기"],
  ["status.INACTIVE", "未启用", "未啟用", "Inactive", "無効", "비활성"],
  ["status.NEW", "新开店", "新開店", "New store", "新規出店", "신규 개설"],
  ["status.RENEW", "续费", "續費", "Renewal", "更新", "갱신"],
  ["status.UPGRADE", "升级", "升級", "Upgrade", "アップグレード", "업그레이드"],
  ["status.DOWNGRADE", "降级", "降級", "Downgrade", "ダウングレード", "다운그레이드"],
  ["status.DISABLED", "已停用", "已停用", "Disabled", "無効", "사용 중지"],
  ["status.ERROR", "异常", "異常", "Error", "異常", "오류"],
  ["status.UNKNOWN", "未知", "未知", "Unknown", "不明", "알 수 없음"],
  ["status.VALID", "正常", "正常", "Valid", "正常", "정상"],
  ["status.EXPIRING_SOON", "即将过期", "即將過期", "Expiring soon", "期限間近", "곧 만료"],
  ["status.NOT_CONFIGURED", "未配置", "未設定", "Not configured", "未設定", "미설정"],
  ["status.NOT_VERIFIED", "未验证", "未驗證", "Not verified", "未検証", "미검증"],
  ["status.TRANSFER_PENDING", "转移待处理", "轉移待處理", "Transfer pending", "移転処理待ち", "이전 대기"],
  ["status.UNBOUND", "已解绑", "已解綁", "Unbound", "解除済み", "연결 해제됨"],
  ["status.DNS_OK", "DNS 正常", "DNS 正常", "DNS OK", "DNS 正常", "DNS 정상"],
  ["status.DNS_VALID", "DNS 正常", "DNS 正常", "DNS valid", "DNS 正常", "DNS 정상"],
  ["status.DNS_PENDING", "DNS 待检测", "DNS 待檢測", "DNS check pending", "DNS 確認待ち", "DNS 확인 대기"],
  ["status.DNS_ERROR", "DNS 异常", "DNS 異常", "DNS error", "DNS 異常", "DNS 오류"],
  ["status.DNS_FAILED", "DNS 检测失败", "DNS 檢測失敗", "DNS check failed", "DNS 確認失敗", "DNS 확인 실패"],
  ["status.SSL_OK", "SSL 正常", "SSL 正常", "SSL OK", "SSL 正常", "SSL 정상"],
  ["status.SSL_VALID", "SSL 正常", "SSL 正常", "SSL valid", "SSL 正常", "SSL 정상"],
  ["status.SSL_ACTIVE", "SSL 正常", "SSL 正常", "SSL active", "SSL 有効", "SSL 정상"],
  ["status.SSL_ISSUED", "SSL 已签发", "SSL 已簽發", "SSL issued", "SSL 発行済み", "SSL 발급됨"],
  ["status.SSL_PENDING", "SSL 待检测", "SSL 待檢測", "SSL check pending", "SSL 確認待ち", "SSL 확인 대기"],
  ["status.SSL_ERROR", "SSL 异常", "SSL 異常", "SSL error", "SSL 異常", "SSL 오류"],
  ["status.SSL_FAILED", "SSL 检测失败", "SSL 檢測失敗", "SSL check failed", "SSL 確認失敗", "SSL 확인 실패"],
  ["status.SSL_EXPIRED", "SSL 已过期", "SSL 已過期", "SSL expired", "SSL 期限切れ", "SSL 만료됨"],
);

export type I18nKey = (typeof ROWS)[number][0];

const DICTIONARIES: Record<SupportedLocale, Record<string, string>> = {
  "zh-CN": {},
  "zh-TW": {},
  "en-US": {},
  "ja-JP": {},
  "ko-KR": {},
};
for (const [key, zhCN, zhTW, enUS, jaJP, koKR] of ROWS) {
  DICTIONARIES["zh-CN"][key] = zhCN;
  DICTIONARIES["zh-TW"][key] = zhTW;
  DICTIONARIES["en-US"][key] = enUS;
  DICTIONARIES["ja-JP"][key] = jaJP;
  DICTIONARIES["ko-KR"][key] = koKR;
}

/** 统一翻译入口；缺键回落简体中文，再缺回落键名本身，便于发现漏译。 */
export function t(
  locale: SupportedLocale,
  key: string,
  vars?: Record<string, string | number>,
): string {
  let text = DICTIONARIES[locale][key] ?? DICTIONARIES["zh-CN"][key] ?? key;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}

/** 词典完整性自检（测试/构建期可用）：返回每种语言缺失的键。 */
export function missingI18nKeys(): Record<SupportedLocale, string[]> {
  const keys = ROWS.map(([key]) => key);
  const result = {} as Record<SupportedLocale, string[]>;
  for (const locale of SUPPORTED_LOCALES) {
    result[locale] = keys.filter((key) => !DICTIONARIES[locale][key]);
  }
  return result;
}

/** 深层核心文案前缀：企业/商业/域名/财务/支付/通知/状态必须五语齐全。 */
export const CORE_I18N_PREFIXES = [
  "enterprise.", "commercial.", "domain.", "finance.",
  "payment.", "notification.", "status.",
] as const;

function placeholderSet(text: string): string {
  return [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");
}

/**
 * 词典完整性深检：重复键、空译文、占位符五语不一致、核心前缀无键，
 * 任一问题都返回可读条目（空数组才算齐全）。missingI18nKeys 只查
 * 缺键，查不出重复键覆盖与占位符漂移，故以本函数为准。
 */
export function i18nIntegrityIssues(): string[] {
  const issues: string[] = [];
  const seen = new Map<string, number>();
  for (const row of ROWS) {
    const [key, ...texts] = row;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (texts.length !== SUPPORTED_LOCALES.length) {
      issues.push(`${key}: 应有 ${SUPPORTED_LOCALES.length} 语，实际 ${texts.length}`);
      continue;
    }
    texts.forEach((text, index) => {
      if (!text.trim()) issues.push(`${key}: ${SUPPORTED_LOCALES[index]} 译文为空`);
    });
    const placeholders = texts.map(placeholderSet);
    if (new Set(placeholders).size > 1) {
      issues.push(`${key}: 占位符五语不一致（${placeholders.join(" / ")}）`);
    }
  }
  for (const [key, count] of seen) {
    if (count > 1) issues.push(`${key}: 重复定义 ${count} 次`);
  }
  for (const prefix of CORE_I18N_PREFIXES) {
    if (!ROWS.some(([key]) => key.startsWith(prefix))) {
      issues.push(`${prefix}*: 核心前缀无任何文案键`);
    }
  }
  return issues;
}

/** 按前缀统计文案键数（报告/检查脚本口径一致）。 */
export function i18nKeyCountsByPrefix(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key] of ROWS) {
    const prefix = `${key.split(".")[0]}.`;
    counts[prefix] = (counts[prefix] ?? 0) + 1;
  }
  return counts;
}
