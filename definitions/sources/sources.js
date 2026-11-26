const sourceDataset = dataform.projectConfig.vars.source_dataset;

declare({
  schema: sourceDataset,
  name: "users",
  description: "Raw APP registrants from 2026-01-01 with OS and AppsFlyer attribution (install_time can be NULL).",
});

declare({
  schema: sourceDataset,
  name: "user_events",
  description: "Raw post-registration user events (register, login, ocr, bind_card, apply), synced weekly.",
});

declare({
  schema: sourceDataset,
  name: "orders",
  description: "Raw T+7 frozen loan order snapshots with disbursement, rollover, loan amount, and repayment plan.",
});

declare({
  schema: sourceDataset,
  name: "repayments",
  description: "Raw successful loan repayments linked to orders via order_no.",
});
