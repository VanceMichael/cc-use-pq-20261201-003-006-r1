# 场馆翻台与入场服务

这是一套同一场馆内协调展会、演出和赛事的服务端程序。排期考虑布展、开放和撤展三个时段，以及不同区域共用的人员、电力和卸货口。临近换场时，运营人员可以看到下一场为什么还不能入场、哪辆车还未离场、哪些检测尚未完成。

## 运行

使用 Node.js 22.13 或更新的 22.x 版本，服务使用 Node 自带的 SQLite。开发依赖由锁文件锁定。运行环境预装依赖后使用 npm run build 编译，npm test 执行测试，npm run acceptance 启动一个临时服务并走完交接和恢复场景，npm run acceptance:power 走完共用线路降载、释放瞬间转交和改接覆盖复验场景。

无参数 npm start 会在本机环回地址启动一个合成场馆，使用内存数据库。演示不会创建正式数据，也不会输出操作员令牌。

启动正式入口时，提供站点配置和数据库文件。用 VENUE_OPERATORS_FILE 指定仓库之外的操作员 JSON 文件。文件结构为 operators 数组，每项包含 id、role、token。token 应是独立生成的、至少 24 个字符的随机令牌。操作角色可取 organizer、logistics、facilities、electrical、inspector、gate。测试与示例会在运行时为合成账户生成临时令牌。

运行 npm start -- SITE_JSON DATABASE_FILE。默认监听 127.0.0.1:8080，HOST 和 PORT 可在部署环境配置。把服务暴露给远程客户端时，在部署层配置 TLS。修改站点拓扑需要新数据库或单独的数据迁移，已有数据库会校验站点配置指纹。

站点配置包含 zones、docks、crewPools、powerBuses。后三项的元素为 id 和 capacity。每个 zone 提供 id、name、kind、personLimit、dock、crewPool、powerBus，最后三项引用相应资源的 id。kind 取 hall、outdoor 或 court。

## 接口

所有写入走 POST /v1/commands。请求包含 commandId、type、data 和可选的 expectedVersion。写命令与运营查询携带 Authorization 请求头，格式为 Bearer 和该操作员的令牌。时间采用整数 UTC 分钟。工作时段使用左闭右开区间，操作时间由服务时钟给出。

- 排期使用 schedule、revise、cancel、close-zone。修改活动时须带活动修订号。成功改期会迁移尚未核销的票、撤下旧车辆预约，并形成新版通知。
- 物流使用 dock-reserve、dock-withdraw、dock-arrive、dock-depart 和 dock-expire。到达必须校验车辆和预约。预约时间过了仍未离场的车辆继续占用卸货位。
- 交场使用 handoff-start、handoff-sign、handoff-block、handoff-resolve、handoff-release。清运签收后可签保洁与断电，验收需看到两者的凭据。新发现的障碍会撤掉验收签收。清场时仍有登记车辆或未退出观众会拦住放行。
- 接场使用 fitout-start、fitout-measure 和 fitout-accept。用电、布置和通道测量按职责登记。同类结果以最新记录为准，历史结果保留。设施交场和入场前检测由不同人员负责。
- 入场使用 ticket-issue、ticket-void、gate-open、gate-close、gate-hold、gate-lift、gate-scan、gate-exit。放行需要有效排期、接场验收、上场交场和开放时段。临时暂停只拦入场，离场仍可登记。
- 共用电力线降载使用 power-relief-propose、power-relief-lower、power-relief-measure、power-relief-approve，以及邻场申请 power-request、额度转交 power-allocate、改接登记 power-rewire、恢复 power-relief-restore 和收回转交 power-allocation-recall（power-relief-start、power-recheck、power-grant、power-transfer、line-rewire、power-restore 等为同义别名）。一条降载案按 proposed（方案已提出）→ lowered（设备已降到低档，降档失败登记 ok:false 进入 failed，可重试）→ rechecked（复测通过；测量始终留痕，最新结果决定阶段）→ approved（批准降低原额度，节省的瓦数进入母线可分配池）四个现场结果推进。propose 会为该场入口挂一条受管暂停（holdId 为 power-<reliefId>），只拦新入场、不影响离场；restore 关闭该暂停并按当前全部安全条件重算放行。额度只有经 power-allocate 真正转交后才属于邻场：仅复测通过或仅批准都不能让邻场取得承诺；分配不得超过该降载案已批准而未转交的瓦数，且双方必须在同一 powerBus 上。power-request 可被分配命令以 requestId 原子兑现。power-rewire 会把受影响回路（或该案）此前仍有效的复测标记为失效、撤销依据该复测的批准，并自动收回（recalled）该案名下全部有效分配、把关联申请置为 recalled；之后可重新复测、重新批准并再次分配，或先收回残余分配再 power-relief-restore 恢复原活动；仍有有效分配时 restore 以 POWER_QUOTA_ALLOCATED 拒绝并返回 allocationIds。已入场票券在整个降载期间状态不变，恢复放行仍受 gate 安全条件和 audienceLimit 实际容量约束。
- 公开查询 GET /v1/public/schedule 与 GET /v1/public/notices 提供活动和变更动态（降载期间入口状态为 waiting、恢复后为 admitting，并带 admissionAllowed 与 entryReasons；入口通知复用 admissions-held / admissions-restored，异常细节只在运营查询中可见）。运营查询 GET /v1/operations、/v1/events/:id、/v1/zones/:id、/v1/docks/:id、/v1/gates/:id 显示当前操作所需资料；电力看板 GET /v1/power-buses（别名 /v1/power、/v1/power-bus）列出全部母线，GET /v1/power-buses/:id 显示 capacity、scheduledWatts、reductionWatts、allocatedWatts、occupiedWatts（仍被占用）、allocatableWatts（可分配）、freeWatts 以及降载案、申请、分配和改接记录；GET /v1/power-reliefs/:id 给出单案完整证据、关联分配、门控与放行判定，GET /v1/power-requests/:id 给出申请状态。/v1/inbox 展示角色待办，notice-acknowledge 确认可见回执。/v1/audit 按事务版本读审计明细，电力动作使用 power.* 主题。

同一个 commandId 和相同业务内容在重启后重发，返回第一次的结果。换人或改参数须使用新编号。修改前可用 expectedVersion 校验自己读到的整体版本。动作执行、审计和通知一起提交。业务校验失败时不会留下部分修改。审计分页以事务为单位，单页不会截断同一事务的事件。

