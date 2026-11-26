# CashCash pLTV and audience architecture

The MVP delivers two weekly BigQuery tables (`user_pltv` and `audience`) for APP registrants from `2026-01-01`. CashCash maps `uid` to hashed PII internally and uploads conversions and audiences to Google Ads via Data Manager API. [Kickoff](https://docs.google.com/document/d/1-FMHgRbCQuMnpFny61GGw4dJkS0OpAzVl1gIlvk5Elc/edit) · [Project tracker](https://docs.google.com/spreadsheets/d/1D9Hxf2Otrrav_xvAEdwkVR3mnQFJ3MI25cm5BFj4PpA/edit#gid=565812101) · [UATAS data dictionary](./DATA_DICTIONARY.md)

## pLTV definition

- **Anchor and horizon:** Day zero (`D0`) is `users.register_time` (WIB, UTC+7). The prediction window is **180 days** (6 months) plus a **30-day** settlement buffer, so registration cohorts mature at `D0 + 210 days`.
- **Included loans:** Deduplicated `orders` with `is_disbursed = true` where either:
  1. `NOT is_rollover` and `loan_time` is in `[D0, D0 + 180 days)`, or
  2. `is_rollover` (`loan_amount = 0`) and `loan_time` is in `[D0, D0 + 210 days)` for users with at least one loan in (1).
- **Included repayments:** Deduplicated `repayments` joined to included loans by `order_no` (attributed to borrower `orders.uid`) with `repay_time < D0 + 210 days`.

**Observed value (IDR):**

$$
\text{Observed value}
= \sum_{\text{included repayments}} \text{repay\_amount}
- \sum_{\text{included loans}} \text{loan\_amount}
$$

**Predicted value (`pLTV`):** Uses attribution from `users` and post-registration behavior from `user_events` in the first **7 days** (`event_time < DATETIME_ADD(register_time, INTERVAL 7 DAY)`), excluding `orders` and `repayments`.

$$
\mathrm{pLTV}
= \mathbb{E}\!\left[
\text{Observed value} \mid \text{users and first-7-day user\_events}
\right]
$$

## Dataform workflows

- **Environment (`workflow_settings.yaml`):** `defaultProject: uts-claude-sgp`, `defaultLocation: US`, `defaultDataset: dataform`, `defaultAssertionDataset: dataform_assertions`, with `vars.source_dataset: mrp_test`.
- **Time handling:** Keep intermediate timestamps in WIB `DATETIME`. Each weekly run uses exclusive upper bound `cutoff_dt = DATETIME(DATE_TRUNC(CURRENT_DATE('Asia/Jakarta'), WEEK(MONDAY)))` (Monday `00:00:00` WIB). Use UTC `TIMESTAMP` (`CURRENT_TIMESTAMP()`) only for `updated_at`.
- **Execution tags:**
  - `weekly` (scheduled Monday after data sync): checks source freshness, deduplicates raw tables, builds D7 features, scores newly eligible users (`register_time <= cutoff_dt - INTERVAL 7 DAY`) into `user_pltv`, and refreshes `audience`.
  - `train` (manual): computes mature labels (`register_time <= cutoff_dt - INTERVAL 210 DAY`), trains BQML `BOOSTED_TREE_REGRESSOR` (`pltv_model`) on the earliest 80% of mature registrants, and evaluates on the latest 20% holdout cohort.

### Data flow

```mermaid
flowchart TD
    raw["BigQuery raw tables"] --> fresh["Source freshness assertion (weekly)"]
    fresh --> facts["Deduplicated users, events, orders and repayments"]
    facts -->|"First 7d users + user_events"| features["D7 features"]
    facts -->|"Cohort age >= 210d"| labels["Mature D180 labels"]
    features --> training["BQML pltv_model & evaluation (tag: train)"]
    labels --> training
    training -.->|"Approved model"| scoring["Weekly batch scoring (tag: weekly)"]
    features --> scoring
    scoring --> scores["user_pltv"]
    facts -->|"registered_no_apply"| audiences["audience"]
    scores -->|"high_pltv / low_pltv_exclude"| audiences
```

### Dataform folders

| Folder under `definitions/` | MVP responsibility |
| --- | --- |
| `sources/` | Declare `users`, `user_events`, `orders` and `repayments` in `vars.source_dataset`, plus the weekly source freshness assertion. |
| `intermediate/` | Deduplicate the four append-only raw tables by primary key (`QUALIFY ROW_NUMBER() OVER (PARTITION BY pk ORDER BY time_col DESC) = 1`). |
| `ml/` | Build D7 features per `uid`, and (`train` tag) mature D180 labels, `pltv_model` and holdout evaluation. |
| `outputs/` | Populate `user_pltv` and `audience` (`weekly` tag). |

Configure row-level checks via `assertions: { uniqueKey: [...], nonNull: [...] }` in SQLX `config` blocks.

## MVP output tables

All fields listed for a table are non-null.

| Field | `user_pltv` | `audience` | Meaning |
| --- | --- | --- | --- |
| `uid` | `INT64` | `INT64` | UATAS user ID from `users.uid`. |
| `pltv` | `NUMERIC` | | Predicted 180-day net value in IDR (`CAST(ROUND(pred, 2) AS NUMERIC)`). Zero and negative values are valid. |
| `segment` | | `STRING` | Audience code (`high_pltv`, `low_pltv_exclude`, `registered_no_apply`). |
| `updated_at` | `TIMESTAMP` | `TIMESTAMP` | Row write timestamp (`CURRENT_TIMESTAMP()`). |

- **`user_pltv` (`type: "incremental"`, `uniqueKey: ["uid"]`):** One immutable row per `uid`. Weekly runs insert only newly eligible users (`register_time <= cutoff_dt - INTERVAL 7 DAY` and `uid` not yet in `user_pltv`), so `updated_at` marks the batch when each user was scored.
- **`audience` (`type: "table"`):** One row per `(segment, uid)` for the latest weekly snapshot, full-refreshed each Monday as of `cutoff_dt`:
  - `high_pltv`: Users in `user_pltv` with `pltv > 0` and in the top 20% by `pltv`.
  - `low_pltv_exclude`: Users in `user_pltv` in the bottom 20% by `pltv`.
  - `registered_no_apply`: Users with `register_time` in `[cutoff_dt - INTERVAL 30 DAY, cutoff_dt - INTERVAL 7 DAY)` and zero `apply` events before `cutoff_dt`.

## Sources

| Source | Primary key | Description |
| --- | --- | --- |
| `users` | `uid` | APP registrations from `2026-01-01`, OS and AppsFlyer attribution (`install_time` can be `NULL`). |
| `user_events` | `event_no` | Post-registration `register`, `login`, `ocr`, `bind_card` and `apply` events, synced weekly. |
| `orders` | `order_no` | T+7 frozen application snapshot (`is_disbursed`, `is_rollover`, `loan_time`, `loan_amount`, `repayment_plan`; no `apply_time`). |
| `repayments` | `repay_no` | Successful payments (`repay_amount`, `repay_time`), linked to borrower `orders.uid` via `order_no`. |

## Pre-release checks with CashCash

Confirm production GCP project/dataset, region (`US` vs. `asia-southeast2`), and the open items in [DATA_DICTIONARY.md](./DATA_DICTIONARY.md) (2026+ incremental scope, `ocr`/`bind_card` split, `is_rollover`) before switching `workflow_settings.yaml` to production.
