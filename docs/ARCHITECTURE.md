# CashCash pLTV and audience architecture

The MVP delivers two BigQuery output tables (`user_pltv` and `audience`) for APP registrants from `2026-01-01`. CashCash maps `uid` to hashed PII internally and uploads conversion values and Customer Match audiences to Google Ads via Data Manager API. [Kickoff](https://docs.google.com/document/d/1-FMHgRbCQuMnpFny61GGw4dJkS0OpAzVl1gIlvk5Elc/edit) · [Project tracker](https://docs.google.com/spreadsheets/d/1D9Hxf2Otrrav_xvAEdwkVR3mnQFJ3MI25cm5BFj4PpA/edit#gid=565812101) · [UATAS data dictionary](./DATA_DICTIONARY.md)

## Target definition (180-day net cashflow)

Both modeling tracks share the same 180-day net value formula anchored at $T_0$ (WIB, UTC+7), with a **30-day** settlement buffer so cohorts mature at $T_0 + 210\text{ days}$:

- **Included loans:** Deduplicated `orders` with `is_disbursed = TRUE` where either:
  1. `NOT is_rollover` and `loan_time` is in $[T_0,\, T_0 + 180\text{ days})$, or
  2. `is_rollover` (`loan_amount = 0`) and `loan_time` is in $[T_0,\, T_0 + 210\text{ days})$ for users with at least one loan in (1).
- **Included repayments:** Deduplicated `repayments` joined to included loans by `order_no` (attributed to borrower `orders.uid`) with `repay_time < T_0 + 210 days`.

$$
\text{Observed value (IDR)}
= \sum_{\text{included repayments}} \text{repay\_amount}
- \sum_{\text{included loans}} \text{loan\_amount}
$$

## Two modeling tracks

The pipeline separates **conversion-moment value prediction (`user_pltv`)** from **D30 lifecycle audience scoring (`audience`)**:

### 1. Conversion pLTV (`user_pltv` → Google Ads VBB)

- **Population and anchor ($T_0$):** New APP users (`install_time IS NOT NULL`) whose first disbursed non-rollover loan (`first_loan_time`) occurs within **24 hours of `install_time`** (`DATETIME_DIFF(first_loan_time, install_time, MINUTE) BETWEEN 0 AND 1440`). $T_0 = \text{first\_loan\_time}$.
- **Features (`pltv_features`, strictly `<= first_loan_time`):** Zero post-disbursement wait so the same feature contract supports future real-time scoring once live data sync is enabled:
  - First-loan attributes: `first_loan_amount`, `first_contract_repay`, contract markup rate, installment period count, total tenor days, Period-1 share, disbursement hour and day of week.
  - Attribution: `os`, `media_source`, train-only `campaign` vocabulary (`>= 100` training conversions; others map to `other_campaign` / `unattributed`), Bayesian-smoothed SQL target encoding (`campaign_val_te`), and install/register/loan elapsed hours.
  - Pre-loan funnel events (`event_time <= first_loan_time`): pre-loan login, apply and total event counts, plus OCR/bind-card/apply/loan step latencies.
- **Model (`pltv_model`):** Single-stage mean-centered BQML `BOOSTED_TREE_REGRESSOR` (`tree_method = "HIST"`, default `LABEL_ENCODING`, L2 regularization, `early_stop` on `valid`) trained on chronological **70/15/15** (`train` / `valid` / `test`) split of mature 24h converters (`first_loan_time <= cutoff_dt - INTERVAL 210 DAY`). Fits clipped centered residuals (`LEAST(GREATEST(observed_value, -15M), 60M) - train_mean_clipped`); `train_mean_clipped` from `pltv_priors` is added back at inference:

$$
\mathrm{pLTV}_{\text{conv}}
= \mathbb{E}\!\left[\text{Observed value} \mid X_{\le \text{first\_loan\_time}}\right]
$$

- **Calibration (`pltv_calibration`):** Raw `pltv_model` scores over-predict recent cohorts, so a 10-bin monotone (weighted isotonic / PAV) map is fitted on the most recent mature cohort (`test` split): bins by ascending raw prediction, `calibrated_value` = PAV-smoothed average observed value per bin. The table is exported with the model artifacts and applied by the online API (raw `pltv` → calibrated value, e.g. by interpolating between bin `avg_pred` points) before upload to Google Ads. Because it is fitted on `test`, calibrated metrics on `test` are in-sample; `user_pltv` keeps the raw score for monitoring.

### 2. Audience value scoring (`audience` → Google Ads Customer Match)

- **Population and anchor ($T_0 = D_0$):** All APP registrants reaching **D30** (`register_time <= cutoff_dt - INTERVAL 30 DAY`), anchored at $D_0 = \text{register\_time}$.
- **Borrower indicator (`is_borrower`):** `TRUE` if the user has at least one included non-rollover disbursed loan in $[D_0,\, D_0 + 180\text{ days})$; non-borrowers have `Observed value = 0`.
- **Features (`audience_features`, zero-leakage at D30):**
  - Attribution: `os`, `media_source`, train-only `audience_campaign_vocabulary` (`>= 500` training registrations) with Bayesian-smoothed SQL target encodings (`campaign_borrower_rate_te`, `campaign_cond_value_te`).
  - First-30-day `user_events` (`event_time < D_0 + 30 days`): D1, D2–D7 and D8–D30 engagement counts, repeat applications and funnel step timings.
  - First-21-day disbursed `orders` (`loan_time` in $[D_0,\, D_0 + 21\text{ days})$, leaving a 9-day buffer before D30 for T+7 order freeze): disbursement/rollover counts, loan and contract amounts, and Period-1 due amount `< D_0 + 30 days`.
  - First-30-day `repayments` (`repay_time < D_0 + 30 days`, joined to visible `< D_0 + 21 days` orders): repayment count/amount, D30 net cashflow, repay-to-loan/due ratios, overdue amount, First Payment Default flag (`has_fpd_d30`), and full-payment indicator.
- **Models (`audience_borrower_model`, `audience_value_model`):** Two-stage Hurdle BQML models (`tree_method = "HIST"`, default `LABEL_ENCODING`, L2 regularization, `early_stop` on `valid`) trained on chronological **70/15/15** (`train` / `valid` / `test`) split of mature registrants (`register_time <= cutoff_dt - INTERVAL 210 DAY`):
  - `audience_borrower_model` (`BOOSTED_TREE_CLASSIFIER`, unweighted): predicts calibrated $P(\text{is\_borrower} = \text{TRUE} \mid X_{\text{D30}})$.
  - `audience_value_model` (`BOOSTED_TREE_REGRESSOR`): fits mean-centered residuals (`clipped_observed_value - train_borrower_mean_clipped`) on `is_borrower = TRUE` rows (including both profitable and default outcomes); `train_borrower_mean_clipped` from `audience_priors` is added back at inference:

$$
\mathrm{pLTV}_{\text{D30}}
= P(\text{is\_borrower} = \text{TRUE} \mid X_{\text{D30}})
\times
\mathbb{E}\!\left[\text{Observed value} \mid \text{is\_borrower} = \text{TRUE},\, X_{\text{D30}}\right]
$$

## Dataform workflows

- **Environment (`workflow_settings.yaml`):** `defaultProject: uts-claude-sgp`, `defaultLocation: US`, `defaultDataset: dataform`, `defaultAssertionDataset: dataform_assertions`, with `vars.source_dataset: mrp_test`.
- **Time handling:** Keep intermediate timestamps in WIB `DATETIME`. Each weekly run uses exclusive upper bound `cutoff_dt = DATETIME(DATE_TRUNC(CURRENT_DATE('Asia/Jakarta'), WEEK(MONDAY)))` (Monday `00:00:00` WIB). Use UTC `TIMESTAMP` (`CURRENT_TIMESTAMP()`) only for `updated_at`.
- **Execution tags:**
  - `train` (manual): deduplicates raw tables, builds mature 70/15/15 labels, train-only priors/vocabularies and features for both tracks, trains `pltv_model` and the D30 Hurdle models (`audience_borrower_model`, `audience_value_model`), and populates evaluation tables (`pltv_eval`, `pltv_eval_summary`, `audience_eval`, `audience_eval_summary`) covering decile calibration, calibration ratio, Signed Normalized Gini, Lorenz Gini, Top-10%/20% capture, Stage-1 ROC-AUC and MAE on `valid` (tuning) and `test` (untouched OOT evaluation).
  - `weekly` (scheduled Monday after data sync): checks source freshness, deduplicates raw tables, refreshes `pltv_features` and `audience_features` using frozen trained vocabularies/priors, scores newly landed 24h-disbursed converters into `user_pltv`, and refreshes `audience`.
  - Run `train` before running `weekly` on a new model version so frozen priors, vocabularies and models stay aligned.

### Data flow

```mermaid
flowchart TD
    raw["BigQuery raw tables"] --> fresh["Source freshness assertion (weekly)"]
    fresh --> facts["Deduplicated users, events, orders and repayments"]

    facts -->|"24h first-loan converters, age >= 210d"| plabels["pltv_labels (70/15/15)"]
    plabels -->|"Train split only"| pmeta["pltv_priors & pltv_campaign_vocabulary"]
    facts -->|"Features <= first_loan_time"| pfeat["pltv_features"]
    pmeta --> pfeat
    pfeat --> ptrain["pltv_model & pltv_eval* (tag: train)"]
    plabels --> ptrain
    ptrain -.->|"Approved model"| pscore["user_pltv (tag: weekly)"]
    pfeat --> pscore

    facts -->|"All registrants, age >= 210d"| alabels["audience_labels (70/15/15)"]
    alabels -->|"Train split only"| ameta["audience_priors & audience_campaign_vocabulary"]
    facts -->|"D30 events/repays + D21 orders"| afeat["audience_features"]
    ameta --> afeat
    afeat --> atrain["D30 Hurdle models & audience_eval* (tag: train)"]
    alabels --> atrain
    atrain -.->|"Approved models"| aud["audience (tag: weekly)"]
    afeat --> aud
    facts -->|"Overdue flag & lifetime net cashflow"| repst["user_repayment_status (tag: weekly)"]
    repst --> aud
    facts -->|"Funnel-stage rule segments"| aud
```

### Dataform folders

| Folder under `definitions/` | MVP responsibility |
| --- | --- |
| `sources/` | Declare `users`, `user_events`, `orders` and `repayments` in `vars.source_dataset`, plus the weekly source freshness assertion. |
| `intermediate/` | Deduplicate the four append-only raw tables by primary key (`QUALIFY ROW_NUMBER() OVER (PARTITION BY pk ORDER BY time_col DESC) = 1`), plus `user_repayment_status` (per-borrower overdue flag and lifetime net cashflow as of `cutoff_dt`). |
| `ml/pltv/` | Conversion pLTV track: `pltv_labels`, `pltv_priors`, `pltv_campaign_vocabulary`, `pltv_features`, `pltv_model`, `pltv_calibration`, `pltv_eval` and `pltv_eval_summary`. |
| `ml/audience/` | D30 Hurdle audience track: `audience_labels`, `audience_priors`, `audience_campaign_vocabulary`, `audience_features`, `audience_borrower_model`, `audience_value_model`, `audience_eval` and `audience_eval_summary`. |
| `outputs/` | Populate `user_pltv` and `audience` (`weekly` tag), plus the `audience_segment_sizes` assertion. |

Configure row-level checks via `assertions: { uniqueKey: [...], nonNull: [...] }` in SQLX `config` blocks.

## MVP output tables

All fields listed for a table are non-null.

| Field | `user_pltv` | `audience` | Meaning |
| --- | --- | --- | --- |
| `uid` | `INT64` | `INT64` | UATAS user ID from `users.uid`. |
| `pltv` | `NUMERIC` | | Predicted 180-day net value in IDR at `first_loan_time` (`CAST(ROUND(pred, 2) AS NUMERIC)`). Zero and negative values are valid in the raw table (floor at `0` if required by ad upload). |
| `segment` | | `STRING` | Audience code (`high_pltv`, `low_pltv_exclude`, `applied_not_disbursed`, `bind_card_no_apply`, `registered_no_apply`). |
| `basis` | | `STRING` | How the segment was assigned: `model` (D30 Hurdle score), `realized` (actual repayment status) or `rule` (funnel stage). |
| `updated_at` | `TIMESTAMP` | `TIMESTAMP` | Row write timestamp (`CURRENT_TIMESTAMP()`). |

- **`user_pltv` (`type: "incremental"`, `uniqueKey: ["uid"]`):** One immutable row per eligible 24h-disbursed `uid`. Weekly runs insert newly synced converters (`uid` not yet in `user_pltv`); the same model and feature spec can be invoked online at `first_loan_time` once real-time data sync is enabled.
- **`audience` (`type: "table"`, `uniqueKey: ["uid"]`):** One segment per `uid` for the latest weekly snapshot, full-refreshed each Monday as of `cutoff_dt`. D30 model scores are used only for the **scoring window** (`register_time` in `[cutoff_dt - 90 DAY, cutoff_dt - 30 DAY]`), so scores stay fresh and out-of-sample. A user matching several segments keeps the first by priority:
  1. `low_pltv_exclude`: currently overdue users of any age (`basis = realized`), or scoring-window users with predicted D30 pLTV `< 0` (`basis = model`).
  2. `high_pltv`: scoring-window users disbursed within D21 (`has_disb_d21 = 1`) with predicted D30 pLTV `> 0` (`basis = model`), or users registered before the scoring window whose lifetime repayments exceed lifetime disbursements (`basis = realized`). The D21-disbursed condition replaces a fixed top-N% cut: the score distribution splits sharply between early borrowers and non-borrowers, and that split moves with each cohort's disbursement rate.
  3. `applied_not_disbursed`: at least one `apply` event older than 7 days (T+7 order outcome known) and no disbursed order. Use (exclude vs. re-engage) pending CashCash confirmation of whether these are mostly risk rejections.
  4. `bind_card_no_apply`: `register_time` in `[cutoff_dt - 90 DAY, cutoff_dt - 7 DAY)`, bound a card, zero `apply` events.
  5. `registered_no_apply`: `register_time` in `[cutoff_dt - 30 DAY, cutoff_dt - 7 DAY)`, no card bound, zero `apply` events.
- **`user_repayment_status` (`type: "table"`, `weekly`):** An order is overdue when installments due before `cutoff_dt - 7 DAY` are less than 90% repaid. The 7-day grace also covers the T+7 order lag, so rollovers created near a due date have landed. A rollover parent's frozen `repayment_plan` still lists the superseded schedule, so parents are skipped: each rollover is linked to the same-`uid` order with the closest `total_repay_amount` (within 10%, since rollover fees can shift it) whose first due date is within 7 days of the rollover `loan_time`.
- **`audience_segment_sizes` (assertion, `weekly`):** Fails if any segment is empty or model-based `high_pltv` falls outside 2%–15% of the scoring window.
- **Data Manager:** Configure one Customer Match list per `segment` (e.g. a filtered view per segment), and make sure each sync replaces list membership so users who leave a segment are removed.

## Sources

| Source | Primary key | Description |
| --- | --- | --- |
| `users` | `uid` | APP registrations from `2026-01-01`, OS and AppsFlyer attribution (`install_time` can be `NULL`). |
| `user_events` | `event_no` | Post-registration `register`, `login`, `ocr`, `bind_card` and `apply` events, synced weekly. |
| `orders` | `order_no` | T+7 frozen application snapshot (`is_disbursed`, `is_rollover`, `loan_time`, `loan_amount`, `total_repay_amount`, `repayment_plan`; no `apply_time`). |
| `repayments` | `repay_no` | Successful payments (`repay_amount`, `repay_time`), linked to borrower `orders.uid` via `order_no`. |

## Pre-release checks with CashCash

Confirm production GCP project/dataset, region (`US` vs. `asia-southeast2`), real-time inference integration fields (availability of `loan_amount` / credit limit and optional anonymized risk tier at approval/disbursement), and the open items in [DATA_DICTIONARY.md](./DATA_DICTIONARY.md) before switching `workflow_settings.yaml` to production.
