# 备份恢复演练与 EXE 验收报告

日期：2026-12-26（Asia/Shanghai）
范围：生产备份 `/root/llx-store-backups/20261226-182441-pre44-full/`
的只读校验与隔离恢复演练；LLX Payment Monitor 1.1.0 EXE 验收说明。

> **边界声明**：本轮未修改、未部署、未重启任何生产服务，未连接
> 生产数据库，未触发任何支付。生产侧仅经 Tailscale 代理 SSH
> 只读执行清单、校验和与压缩包完整性检查，并下载数据库备份
> 文件一份到本机临时目录做隔离恢复；`.env`、`worker.env`
> 未下载、未读取内容（仅参与校验和核对与权限查看）。报告只含
> 计数与结构信息，不含个人信息与任何密钥。演练临时目录、
> 隔离数据库与合成口令在演练结束后已全部删除。

## 1. 生产备份只读校验

备份目录总大小 38,108,789 字节，目录权限 `drwx------`。
清单如下：

| 文件 | 字节 | 权限 | 校验 |
|---|---:|---|---|
| `llx_store.dump` | 566,213 | 600 | SHA-256 OK |
| `source-pre44.tar.gz` | 5,375,407 | 644 | SHA-256 OK，gzip OK，455 条目 |
| `build-pre44.tar.gz` | 26,346,700 | 644 | SHA-256 OK，gzip OK，712 条目 |
| `storage-pre44.tar.gz` | 5,297,731 | 644 | SHA-256 OK，gzip OK，12 条目 |
| `public-pre44.tar.gz` | 425,223 | 644 | SHA-256 OK，gzip OK，4 条目 |
| `.env` | 2,088 | 600 | SHA-256 OK（未读内容） |
| `worker.env` | 1,536 | 600 | SHA-256 OK（未读内容） |
| `nginx/xqw.llxqy.me.conf` | 2,737 | 644 | SHA-256 OK |
| `systemd/`（4 个 unit + 1 个 drop-in） | — | 644 | 未纳入 SHA256SUMS |
| `pg_restore-list.txt` | 87,602 | 644 | 未纳入 SHA256SUMS |
| `pre/post-counts.txt`、`pre/post-config-counts.txt`、`config-tables.txt` | — | 644 | 未纳入 SHA256SUMS |

- `sha256sum -c SHA256SUMS`：8/8 全部 OK（服务器侧执行）。
- 数据库归档头：CUSTOM 格式、gzip 压缩、TOC 1,352 条目、
  由 PostgreSQL 16.16 导出（与生产同版本），归档创建于
  2026-12-26 18:24:42 CST，库名 `llx_store`。
- 备份时点计数（`pre-counts.txt`）：已应用迁移 43、租户 2、
  用户 1、商品 5、订单 4；`post-counts.txt` 为迁移 44、其余
  计数不变——即该备份是第 44 个迁移应用**之前**的时点
  （目录名 `pre44` 与此一致），恢复它得到的是 43 迁移状态。
- 配置类表计数（pre 与 post 相同）：Payment 6、PaymentLog 29、
  PaymentProviderConfig 3、Plugin 6、PluginCatalogItem 6、
  PluginInstallation 3、PluginLog 1、SupplierPayment 0、
  TenantCommerceSettings 1、TenantSetting 0。

观察项（不构成本轮修改，仅记录）：

1. 四个 tar 包权限为 644，靠目录 700 兜底；建议后续备份
   统一 600，避免目录权限被放宽时源码与存储文件可被同机
   其他用户读取。
2. SHA256SUMS 未覆盖 systemd unit、计数文件与
   `pg_restore-list.txt`；建议纳入，使整包可完整验真。
3. 该备份为单机本地副本；异地/离线副本与自动调度不在本轮
   证据范围内，沿用《备份恢复就绪报告》的未就绪判定。

## 2. 隔离恢复演练

环境：本机临时目录内全新 PostgreSQL **16.16**（与生产同
版本）隔离集群，仅监听 127.0.0.1 与临时 socket 目录；
恢复目标为新建空库；全程使用合成口令，未使用任何生产
凭据，未连接生产库与支付。

### 2.1 第一次尝试：失败（重要发现）

直接 `pg_restore --no-owner --no-acl --exit-on-error` 到
全新集群：**exit=1**，在创建引用 `llx_platform` 角色的
RLS 策略时报错 `role "llx_platform" does not exist` 并
中断。此前表与数据已恢复（计数全部正确），但 RLS 仅恢复
6 张表启用、4 条策略，**属于不完整恢复**——若只看数据
计数会误判成功。

结论：恢复手册必须把「预建运行时角色」写在恢复之前
（先跑 `scripts/db-init.sql` 建 `llx_app` / `llx_platform`
/ `llx_monitor`，再 `pg_restore`，恢复后再跑一次
db-init 收敛授权）。`--no-acl` 不能跳过策略对角色的引用。

### 2.2 第二次尝试：按正确顺序，成功

顺序：空库 → db-init 预建角色（合成口令）→
`pg_restore --no-owner --no-acl --exit-on-error` →
db-init 授权收敛。

| 项目 | 结果 |
|---|---|
| pg_restore exit | 0，无 ERROR，耗时约 1.88 秒 |
| db-init（恢复前/后） | 均 exit=0 |
| public 表 | 126 张 |
| RLS 启用 / 强制 | 108 / 108 张表 |
| RLS 策略 | 122 条 |
| 索引 | 456 个 |
| 恢复后库大小 | 约 17.1 MB |
| 已应用迁移 | 43，最新 `20261226060000_qr_payment_state_machine` |
| 租户 / 用户 / 商品 / 订单 | 2 / 1 / 5 / 4，与 `pre-counts.txt` 逐项一致 |
| 配置类表计数 | Payment 6、PaymentLog 29、PaymentProviderConfig 3、Plugin 6、PluginInstallation 3，与备份计数文件一致 |
| `llx_app` 读业务表 | 通过（租户计数 2） |
| `llx_app` 读 `_prisma_migrations` | 被拒绝（permission denied，符合预期） |

下载到本机的 dump 副本 SHA-256 与生产 SHA256SUMS 一致，
传输完整性成立。

### 2.3 API 隔离启动可行性

在恢复库上以非生产模式、合成密钥、邮件/存储 mock、无
Redis、无 SMTP 启动本地 API 源码：

- `GET /health` → `{"ok":true,"service":"llx-store-api","version":"1.2.0"}`
- `GET /ready` → HTTP 200，`database: ok`，`redis: disabled`
- 进程正常退出，日志无 error/fatal。

即：恢复库可支撑 API 启动与数据库就绪检查。但须注意
限制：本轮用合成密钥，库内以生产密钥加密的配置密文
**未解密验证**；管理员登录、支付通道、Worker、商城前台
均未在本轮验证（涉及生产密钥与个人信息，不在安全演练
范围内）。本地独立副本代码迁移数已多于备份时点（并行
开发中），本轮未对恢复库执行新迁移。

### 2.4 演练结论与未覆盖项

- **通过**：备份完整性（校验和、gzip、归档可读）、隔离
  恢复（正确顺序下 exit=0）、表/RLS/策略/迁移/关键计数
  与备份时点一致、授权收敛、API 启动与就绪检查。
- **BLOCKED（无法安全完成，不虚构）**：
  1. 生产密钥解密验证、真实登录与支付链路——需要生产
     密钥与真实账号，隔离演练不得使用。
  2. 生产规模 RTO——本备份数据量小（dump 约 0.54 MB），
     1.88 秒仅证明流程；且演练集群关闭了 fsync 加速，
     不得作为生产恢复时长承诺。
  3. 存储文件与数据库引用的逐项对应——本轮只核了
     storage 包完整性与条目数，未解包逐项比对引用
     （避免接触用户文件内容）。
  4. 异地副本恢复——无异地副本证据，无法演练。
- 恢复手册须固化顺序：预建角色 → 恢复 → db-init 收敛 →
  计数/RLS 核对 → 健康检查（见 2.1 发现）。

## 3. EXE 1.1.0 验收：BLOCKED（无 Windows 实机）

对象：`~/workspace/your_files/LLX-Payment-Monitor-1.1.0.zip`
（49 个文件）。本机为 Linux，无 Windows 实机，**实机
验收标记 BLOCKED**，不得宣称 Windows 端已验证可用。

本轮静态核对（Linux 上可做部分）：

| 项目 | 结果 |
|---|---|
| `dist/SHA256SUMS.txt` 与包内文件 | 两个 EXE、install/uninstall 脚本哈希全部一致 |
| `LLX-Payment-Monitor.exe` | PE32+ x86-64，GUI 子系统，6,203,392 字节 |
| `LLX-Payment-Monitor-console.exe` | PE32+ x86-64，控制台子系统，6,203,392 字节 |
| 代码签名 | 两者证书表大小均为 0，**未签名** |
| 既有证据 | 《EXE完善报告》载明 Linux 交叉编译、22 个 Go 测试与 race/vet 通过、Linux 冒烟 `--version` 1.1.0；该报告本身亦声明 Windows 实机未验证 |

### Windows 实机验收清单（交付前必做，逐项留证）

环境：至少一台干净 Windows 10/11 x64（非开发机），普通
用户权限；记录系统版本、杀毒软件及版本。

1. **安装**：双击 `安装.bat`，校验和校验、复制到
   `%LOCALAPPDATA%\Programs\LLXPaymentMonitor`、开始
   菜单/桌面快捷方式、安装后自动启动；无管理员权限可装。
2. **SmartScreen/杀毒**：未签名 EXE 的提示与拦截情况，
   主流杀毒软件误报情况；核对 SHA-256 后放行路径是否
   可被普通用户理解。
3. **首次运行与注册**：托盘图标出现、界面打开、注册流程、
   DPAPI 加密落盘；重启程序与重启系统后解密成功。
4. **单实例**：重复双击只打开已有界面；不同 Windows
   用户同时运行互不干扰、数据隔离。
5. **托盘行为**：右键菜单、双击打开、提示文本随队列/
   撤销状态变化；资源管理器重启后图标自动恢复。
6. **开机自启**：勾选后注册表写入、重启登录自动托盘
   启动；取消勾选后清除；卸载后无残留。
7. **服务端联调**（须服务端接口就绪）：心跳、事件上报、
   断网退避与恢复送达、401/403 撤销后停止且队列保留、
   人工恢复后送达、死信查看/重入队/导出/删除。
8. **升级**：在 1.0.0 已装环境重复安装 1.1.0，旧实例
   被停、数据（配置/凭证/队列/日志）保留。
9. **卸载**：双击 `卸载.bat` 默认保留数据目录；
   `-RemoveData` 须输入 DELETE 且彻底删除；自启与
   快捷方式无残留。
10. **异常场景**：数据目录被占用、配置损坏、系统时间
    偏差、休眠唤醒后心跳恢复。

验收通过标准：以上 1–10 全部实测通过并留截图/日志，
方可解除 BLOCKED；正式分发前建议补代码签名以消除
SmartScreen 未知发布者提示。

## 4. 总判定

- 备份恢复：**隔离演练通过**（含一次失败尝试暴露的
  预建角色顺序问题，已复演成功）；生产密钥相关验证与
  异地恢复为 BLOCKED 项，见 2.4。
- EXE 1.1.0：**BLOCKED**，静态核对通过，Windows 实机
  清单见第 3 节。
- 本轮对生产零修改、零部署、零重启；演练临时数据已删除。
