# Google MRP 联合建模 · 数据字典（UATAS → BigQuery）

## 通用约定
| 项 | 说明 |
|---|---|
| 用户主键 | `uid`（UATAS 用户 ID），四张表都可以按 uid 关联；不含任何明文个人信息（手机号、姓名、证件号等都不传） |
| 时区 | 所有时间字段都是 **WIB（GMT+7）**，类型为 DATETIME，不带时区偏移 |
| 币种 | 所有金额都是 **IDR**，类型为 NUMERIC |
| 数据范围 | 只包含 **APP** 渠道的数据，并且只包含 **2026-01-01（WIB）及以后首次在 APP 注册的用户**；其余三张表也只包含这批用户的数据 |
| 同步方式 | 先一次性同步历史全量（从 2026-01-01 起），之后每周一增量同步上一整周（周一 00:00 到下周一 00:00，WIB），只追加写入 |

---

## 1. users（用户信息表）
每个用户一行，在用户首次 APP 注册所在的那一周写入。

| 字段 | 类型 | 说明 | 取值规则 |
|---|---|---|---|
| uid | INT64 | 用户 ID | 主键 |
| install_time | DATETIME | 安装时间 | 按注册设备（gaid）匹配 AppsFlyer 安装记录，取**注册之前最近一次**安装的时间；匹配不到时为 NULL |
| register_time | DATETIME | 注册时间 | 首次 APP 注册的时间 |
| country | STRING | 国家 | 固定为 `ID` |
| os | STRING | 操作系统 | 注册时的平台，如 `android` / `ios` |
| media_source | STRING | 媒体来源 | AppsFlyer 媒体源，如 `Facebook Ads`、`googleadwords_int`、`organic`；没有归因时为 NULL |
| campaign | STRING | 广告系列 | AppsFlyer campaign 名称；没有归因或没有 campaign 时为 NULL |

## 2. user_events（用户行为表）
每个事件一行，按事件发生时间归入对应的那一周。

| 字段 | 类型 | 说明 | 取值规则 |
|---|---|---|---|
| event_no | STRING | 事件流水号 | 唯一，格式为 `事件名_来源ID`，如 `login_48376` |
| uid | INT64 | 用户 ID | |
| event_time | DATETIME | 事件时间 | |
| event_name | STRING | 事件名称 | 枚举见下表 |

**event_name 枚举**
| 值 | 含义 | 记录频次 |
|---|---|---|
| register | 注册 | 每个用户只记首次 |
| login | 登录 | 每次登录都记 |
| ocr | OCR 认证完成 | 每个用户只记首次 |
| bind_card | 绑卡完成 | 每个用户只记首次 |
| apply | 申请借款 | 每次申请都记（时间为下单时间） |

## 3. orders（订单表）
每笔申请一行，按 **T+7 快照**写入：订单申请满 7 天时，在那一周的增量里同步，取的是申请时间 + 7 天那一刻的状态，之后不再更新。

| 字段 | 类型 | 说明 | 取值规则 |
|---|---|---|---|
| uid | INT64 | 用户 ID | |
| order_no | STRING | 订单号 | 主键，可以和 repayments.order_no 关联 |
| is_rollover | BOOL | 是否展期单 | 展期生成的新单为 true |
| is_disbursed | BOOL | 是否已放款 | 申请后 7 天内放款成功为 true |
| num_loan | INT64 | 产品放款次数 | 这是用户在该产品上的第几笔借款 |
| loan_time | DATETIME | 放款时间 | 未放款时为 NULL |
| loan_amount | NUMERIC | 放款金额 | 用户**实际到手**的金额；展期单没有新放款，为 0；未放款为 0 |
| total_repay_amount | NUMERIC | 应还款总金额 | 等于还款计划各期应还金额之和；未放款为 0 |
| repayment_plan | STRING | 还款计划 | JSON 数组，每期一个元素：`[{"period":1,"due_time":"2026-02-17 23:59:59","amount":200004}, ...]`。`period` 是期数，`due_time` 是到期时间（WIB），`amount` 是该期合同应还金额（本金 + 增值税 + 各项服务费，不含逾期费）；未放款时为 `[]` |

## 4. repayments（还款表）
每笔实际到账的还款一行，按到账时间归入对应的那一周；一笔订单可以有多行。

| 字段 | 类型 | 说明 | 取值规则 |
|---|---|---|---|
| uid | INT64 | 用户 ID | 付款用户 |
| order_no | STRING | 订单号 | 关联 orders.order_no |
| repay_no | STRING | 还款流水号 | 唯一 |
| repay_amount | NUMERIC | 还款金额 | 这一笔实际还款的金额 |
| repay_time | DATETIME | 还款时间 | 支付成功并到账的时间 |

---

## 待确认
1. **每周增量是否也只包含 2026 年及以后注册的用户**：目前是包含的，这样四张表的用户能对得上。
2. **事件名称**：需求文档写的是「认证完成」，这里拆成了 `ocr` 和 `bind_card` 两个事件，并且统一用英文小写，需要和 Fivestones 确认。
3. **`is_rollover` 字段**：需求文档里没有这个字段，是额外提供的，用来标识展期单（展期单的放款金额为 0）。
