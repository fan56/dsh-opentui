// D2 user decision (2026-11-24): the companion IDs installed by default for
// the opentui-monday profile. IDs match `COMPANIONS[].short`; package specs and
// version guards stay in the catalog. Six companions (agent-dispatch, dcp,
// feishu, workflow, web-search-tavily, llm-proxy) were excluded on 2026-11-24
// and re-admitted in 2026-12 per user request — workflow was explicitly dropped
// in the original decision.
export const DEFAULT_COMPANION_IDS = [
  'registry',
  'ask-router',
  'approval-policy',
  'llm-net-retry',
  'model-sync',
  'llm-stats',
  'mcp-adapter',
  'vault',
  'web-search',
  'topics-memory',
  'cron',
  'orchestrator',
  'agent-dispatch',
  'dcp',
  'feishu',
  'workflow',
  'web-search-tavily',
  'llm-proxy',
]
