import { useState, useEffect, useCallback } from "react";
import { BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ComposedChart, Legend } from "recharts";

// ─────────────────────────────────────────────
// CONSTANTS & CONFIG
// ─────────────────────────────────────────────
const STORAGE_KEY = "procurement_scorecard_v1";
const NAVY = "#1B3A5C";
const BRAND_RED = "#8B1A1A";
const MID_RED = "#C0392B";
const TARGET_ANNUAL = 25000; // $25M in $k
const FY_START_MONTH = 6; // July = index 6
const FY_START_YEAR = 2026;
const FY_END_YEAR = 2027;
const TODAY = new Date(2026, 6, 13);

const FY_MONTHS = [
  "Jul 26","Aug 26","Sep 26","Oct 26","Nov 26","Dec 26",
  "Jan 27","Feb 27","Mar 27","Apr 27","May 27","Jun 27"
];

const GATE_COLORS = {
  G0: "#6366f1", G1: "#06b6d4", G2: "#10b981",
  G3: "#f59e0b", G4: "#ef4444"
};

const STATUS_TO_GATE = {
  "GATE 0": "G0", "GATE 0 APPROVAL": "G0",
  "GATE 1": "G1", "GATE 1 APPROVAL": "G1",
  "GATE 2": "G2", "GATE 2 APPROVAL": "G2",
  "GATE 3": "G3", "GATE 3 APPROVAL": "G3",
  "GATE 4": "G4", "GATE 4 APPROVAL": "G4",
  "Complete": "G4"
};

const EXCLUDED_STATUSES = ["Rejected", "On Hold"];
const VALIDATED_STATUSES = ["GATE 3","GATE 3 APPROVAL","GATE 4","GATE 4 APPROVAL","Complete"];

const GATE_DUE_DATE_FIELDS = {
  "GATE 0": "Gate 0 Planned Due Date", "GATE 0 APPROVAL": "Gate 0 Planned Due Date",
  "GATE 1": "Gate 1 Planned Due Date", "GATE 1 APPROVAL": "Gate 1 Planned Due Date",
  "GATE 2": "Gate 2 Planned Due Date", "GATE 2 APPROVAL": "Gate 2 Planned Due Date",
  "GATE 3": "Gate 3 Planned Due Date", "GATE 3 APPROVAL": "Gate 3 Planned Due Date",
  "GATE 4": "Gate 4 Planned Due Date", "GATE 4 APPROVAL": "Gate 4 Planned Due Date"
};

// ─────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────

// Robustly parse any numeric representation Jira/Rovo might return:
// handles numbers, "$150,000", "150,000.00", "150k", null, undefined
function parseNum(v) {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "number") return isNaN(v) ? 0 : v;
  const cleaned = String(v)
    .replace(/[$,\s]/g, "")   // strip $, commas, spaces
    .replace(/k$/i, "e3")      // convert trailing k → ×1000
    .replace(/m$/i, "e6");     // convert trailing m → ×1000000
  const n = parseFloat(cleaned);
  return isNaN(n) ? 0 : n;
}

function fmtK(v) {
  if (v === null || v === undefined || isNaN(v)) return "—";
  if (Math.abs(v) >= 1000) return "$" + (Math.ceil(v / 100) / 10).toFixed(1) + "M";
  return "$" + Math.ceil(v) + "k";
}

function fyMonthIndex(date) {
  // Returns 0-11 where 0 = Jul FY_START_YEAR
  if (!date) return null;
  const d = new Date(date);
  const year = d.getFullYear();
  const month = d.getMonth(); // 0=Jan
  // FY starts July (month 6)
  if (year === FY_START_YEAR && month >= FY_START_MONTH) return month - FY_START_MONTH;
  if (year === FY_END_YEAR && month < FY_START_MONTH) return month + (12 - FY_START_MONTH);
  if (year < FY_START_YEAR || (year === FY_START_YEAR && month < FY_START_MONTH)) return 0; // before FY start
  return null; // after FY end
}

function computeMonthlyContributions(initiatives) {
  // Returns array [12] of cumulative savings for each gate segment
  const monthly = { G0: Array(12).fill(0), G1: Array(12).fill(0), G2: Array(12).fill(0), G3: Array(12).fill(0), G4: Array(12).fill(0) };

  initiatives.forEach(init => {
    const gate = STATUS_TO_GATE[init.status];
    if (!gate) return;
    const inYearEst = parseNum(init["In Year Estimate"]);
    if (!inYearEst) return;

    let startIdx = fyMonthIndex(init["Savings Start Date"]);
    if (startIdx === null) return; // after FY end — no contribution
    startIdx = Math.max(0, startIdx); // clamp to Jul

    const monthsLeft = 12 - startIdx;
    if (monthsLeft <= 0) return;
    const monthly_contrib = inYearEst / monthsLeft;

    for (let m = startIdx; m < 12; m++) {
      monthly[gate][m] += monthly_contrib;
    }
  });

  // Cumulate each gate
  const result = {};
  Object.keys(monthly).forEach(g => {
    let running = 0;
    result[g] = monthly[g].map(v => { running += v; return Math.round(running); });
  });
  return result;
}

function computeRAG(status, dueDateFields) {
  if (status === "Complete" || status === "Pipeline") return "grey";
  const field = GATE_DUE_DATE_FIELDS[status];
  if (!field) return "grey";
  const raw = dueDateFields?.[field];
  if (!raw) return "grey";
  const due = new Date(raw);
  const diff = Math.floor((due - TODAY) / (1000 * 60 * 60 * 24));
  if (diff < 0) return "red";
  if (diff <= 14) return "amber";
  return "green";
}

function ragBadge(rag) {
  const map = {
    green: { bg: "#ecfdf5", color: "#047857", dot: "#10b981", label: "On track" },
    amber: { bg: "#fffbeb", color: "#b45309", dot: "#f59e0b", label: "At risk" },
    red:   { bg: "#fef2f2", color: "#b91c1c", dot: "#ef4444", label: "Off track" },
    grey:  { bg: "#f3f4f6", color: "#6b7280", dot: "#9ca3af", label: "No data" }
  };
  return map[rag] || map.grey;
}

// ─────────────────────────────────────────────
// ROVO API CALL
// ─────────────────────────────────────────────
async function fetchFromRovo() {
  // Strategy: ask Rovo MCP to run the JQL search and return the raw tool result.
  // We then extract the issues array directly from the mcp_tool_result block
  // and map customfield IDs to named keys in JS — no inner-model JSON translation.
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 8000,
      mcp_servers: [{ type: "url", url: "https://mcp.atlassian.com/v1/mcp", name: "atlassian-rovo" }],
      messages: [{
        role: "user",
        content: `Run searchJiraIssuesUsingJql with cloudId "https://inghams.atlassian.net", jql "project = PIT AND status NOT IN (\"Rejected\", \"On Hold\")", maxResults 100, fields ["summary","status","assignee","customfield_14648","customfield_14664","customfield_14675","customfield_14661","customfield_14650","customfield_14652","customfield_14654","customfield_14656","customfield_14658"]. Return the raw tool result only.`
      }]
    })
  });

  const data = await response.json();
  if (data.error) throw new Error(data.error.message || "API error");

  // Pull raw JSON from mcp_tool_result blocks first, then text blocks
  const blocks = data.content || [];

  // Try mcp_tool_result blocks — these contain the raw Jira API response
  for (const block of blocks) {
    if (block.type === "mcp_tool_result") {
      const raw = block.content?.[0]?.text || "";
      try {
        const parsed = JSON.parse(raw);
        // Jira JQL response has an "issues" array
        if (parsed.issues && Array.isArray(parsed.issues)) {
          return mapIssues(parsed.issues);
        }
        // Sometimes wrapped differently
        if (Array.isArray(parsed)) {
          return mapIssues(parsed);
        }
      } catch (_) {
        // mcp_tool_result wasn't JSON — fall through to text extraction
      }
    }
  }

  // Fallback: extract from text blocks — find JSON with an "issues" array
  const allText = blocks
    .filter(b => b.type === "text")
    .map(b => b.text)
    .join("\n");

  const stripped = allText.replace(/```json|```/g, "").trim();

  // Try to find {"issues":[...]} pattern first
  const issuesMatch = stripped.match(/"issues"\s*:\s*(\[)/);
  if (issuesMatch) {
    const arrStart = stripped.indexOf(issuesMatch[1], issuesMatch.index);
    let depth = 0, pos = arrStart, inStr = false, esc = false;
    while (pos < stripped.length) {
      const ch = stripped[pos];
      if (esc) { esc = false; pos++; continue; }
      if (ch === "\\" && inStr) { esc = true; pos++; continue; }
      if (ch === "\"" && !esc) inStr = !inStr;
      if (!inStr) {
        if (ch === "[") depth++;
        if (ch === "]") { depth--; if (depth === 0) {
          try { return mapIssues(JSON.parse(stripped.slice(arrStart, pos + 1))); } catch(_) {}
          break;
        }}
      }
      pos++;
    }
  }

  // Last resort: find any array whose first element has a "key" like PIT-xxx
  const candidates = [];
  let searchFrom = 0;
  while (searchFrom < stripped.length) {
    const s = stripped.indexOf("[", searchFrom);
    if (s === -1) break;
    let d = 0, p = s, ins = false, es = false;
    while (p < stripped.length) {
      const ch = stripped[p];
      if (es) { es = false; p++; continue; }
      if (ch === "\\" && ins) { es = true; p++; continue; }
      if (ch === "\"" && !es) ins = !ins;
      if (!ins) {
        if (ch === "[") d++;
        if (ch === "]") { d--; if (d === 0) { candidates.push(stripped.slice(s, p + 1)); break; } }
      }
      p++;
    }
    searchFrom = s + 1;
  }

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].key && String(parsed[0].key).includes("-")) {
        return mapIssues(parsed);
      }
    } catch (_) {}
  }

  throw new Error("Could not extract issues from Rovo response. Content blocks: " +
    blocks.map(b => b.type + ":" + JSON.stringify(b).slice(0,80)).join(" | "));
}

// Convert any value to a string safe for React rendering, or null if empty
function safeStr(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v || null;
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return null;
    const first = v[0];
    return first?.value ?? first?.name ?? first?.displayName ?? String(first);
  }
  if (typeof v === "object") {
    return v.value ?? v.name ?? v.displayName ?? v.text ?? null;
  }
  return String(v);
}

// Safely extract a scalar value from any Jira field shape:
// plain string/number, {value:...}, [{value:...}], or null
function jiraVal(field) {
  if (field === null || field === undefined) return null;
  if (typeof field === "number") return field;
  if (typeof field === "string") return field;
  // Array of option objects e.g. [{self,value,id}]
  if (Array.isArray(field)) {
    if (field.length === 0) return null;
    const first = field[0];
    return first?.value ?? first?.name ?? first?.displayName ?? String(first);
  }
  // Single option object e.g. {self, value, id}
  if (typeof field === "object") {
    return field.value ?? field.name ?? field.displayName ?? null;
  }
  return null;
}

// Map raw Jira issue objects (with customfield IDs) to named dashboard fields
function mapIssues(issues) {
  return issues.map(issue => {
    const f = issue.fields || issue; // handle both nested and flat
    return {
      key: safeStr(issue.key || f.key) || "",
      summary: safeStr(f.summary) || "",
      status: safeStr(f.status?.name ?? f.status) || "",
      assignee: safeStr(f.assignee?.displayName ?? f.assignee),
      category: safeStr(jiraVal(f.customfield_14648)),
      inYearEstimate: f.customfield_14664,         // kept raw — parseNum handles in mapper
      validatedInYearSavings: f.customfield_14675, // kept raw — parseNum handles in mapper
      savingsStartDate: safeStr(f.customfield_14661),
      gate0Due: safeStr(f.customfield_14650),
      gate1Due: safeStr(f.customfield_14652),
      gate2Due: safeStr(f.customfield_14654),
      gate3Due: safeStr(f.customfield_14656),
      gate4Due: safeStr(f.customfield_14658),
    };
  });
}


// ─────────────────────────────────────────────
// SHARED STORAGE HELPERS
// ─────────────────────────────────────────────
async function loadFromStorage() {
  try {
    const result = await window.storage.get(STORAGE_KEY, true);
    return result ? JSON.parse(result.value) : null;
  } catch { return null; }
}

async function saveToStorage(payload) {
  try {
    await window.storage.set(STORAGE_KEY, JSON.stringify(payload), true);
  } catch (e) { console.error("Storage save failed", e); }
}

// ─────────────────────────────────────────────
// STYLES
// ─────────────────────────────────────────────
const S = {
  root: { fontFamily: "'Inter', system-ui, sans-serif", background: "#fff", color: "#1a1a1a", minHeight: "100vh" },
  navBar: { background: NAVY, padding: "0 24px", display: "flex", alignItems: "center", justifyContent: "space-between", height: 48 },
  navLeft: { display: "flex", alignItems: "center", gap: 16 },
  navTitle: { color: "#fff", fontWeight: 600, fontSize: 15, letterSpacing: 0.3 },
  navBack: { color: "rgba(255,255,255,0.75)", fontSize: 13, cursor: "pointer", display: "flex", alignItems: "center", gap: 6, background: "none", border: "none", padding: 0 },
  navRight: { display: "flex", alignItems: "center", gap: 8 },
  refreshBtn: { background: BRAND_RED, color: "#fff", border: "none", borderRadius: 6, padding: "6px 14px", fontSize: 12, fontWeight: 500, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 },
  refreshMeta: { fontSize: 11, color: "rgba(255,255,255,0.6)", fontFamily: "monospace" },
  wrap: { maxWidth: 1100, margin: "0 auto", padding: "0 24px 48px" },
  pageHeader: { padding: "24px 0 16px", borderBottom: `2px solid ${NAVY}`, marginBottom: 24 },
  pageTitle: { fontSize: 20, fontWeight: 600, color: "#1a1a1a" },
  pageTitle_accent: { color: BRAND_RED },
  pageSub: { fontSize: 12, color: "#888", marginTop: 4, fontStyle: "italic" },
  pillarsRow: { display: "flex", gap: 4, marginBottom: 0, overflowX: "auto" },
  pillarTab: (active, color) => ({ flex: 1, minWidth: 0, padding: "10px 8px", textAlign: "center", fontSize: 11.5, fontWeight: 500, borderRadius: "6px 6px 0 0", cursor: "pointer", border: "none", lineHeight: 1.3, background: active ? color : "#f3f4f6", color: active ? "#fff" : "#555", transition: "background .15s", borderBottom: active ? "none" : "1px solid #e0e0e0" }),
  pillarSection: { background: "#fff", border: "1px solid #e0e0e0", borderTop: "none", borderRadius: "0 0 8px 8px", padding: 20, marginBottom: 24 },
  pillarAccentBar: (color) => ({ height: 3, background: color, borderRadius: "0 0 2px 2px", marginBottom: 16 }),
  tilesGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 12 },
  tile: (clickable) => ({ background: "#fff", border: "1px solid #e0e0e0", borderRadius: 10, padding: "14px 16px", cursor: clickable ? "pointer" : "default", transition: "border-color .15s, transform .15s", position: "relative" }),
  tileTop: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 8 },
  tileName: { fontSize: 12.5, fontWeight: 500, color: "#1a1a1a", lineHeight: 1.35, flex: 1 },
  ragDot: (color) => ({ width: 9, height: 9, borderRadius: "50%", background: color, flexShrink: 0, marginLeft: 8, marginTop: 3 }),
  tileVal: { fontSize: 22, fontWeight: 500, color: "#1a1a1a", marginBottom: 2, fontFamily: "monospace", letterSpacing: -0.5 },
  tileCtx: { fontSize: 11, color: "#888", lineHeight: 1.4, marginBottom: 10 },
  tileTrend: { height: 26, background: "#f7f7f7", borderRadius: 4, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, color: "#aaa" },
  tileFoot: { display: "flex", justifyContent: "space-between", marginTop: 8, fontSize: 10, color: "#aaa" },
  subLink: { display: "inline-flex", alignItems: "center", gap: 6, marginTop: 14, fontSize: 12, color: NAVY, cursor: "pointer", background: "none", border: `1px solid ${NAVY}`, borderRadius: 6, padding: "5px 12px", fontWeight: 500 },
  kpiGrid: { display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 14, marginBottom: 28 },
  kpiCard: (topColor) => ({ background: "#fff", border: "1px solid #e0e0e0", borderRadius: 8, padding: "16px 20px", borderTop: `3px solid ${topColor}` }),
  kpiLabel: { fontSize: 11, textTransform: "uppercase", letterSpacing: 0.8, color: "#888", marginBottom: 8, fontWeight: 500 },
  kpiVal: (color) => ({ fontSize: 26, fontWeight: 500, color: color || "#1a1a1a", fontFamily: "monospace", marginBottom: 4 }),
  kpiSub: { fontSize: 11, color: "#666" },
  sectionHdr: { display: "flex", alignItems: "center", gap: 10, marginBottom: 14 },
  sectionBar: { width: 4, height: 20, borderRadius: 2, background: BRAND_RED },
  sectionTitle: { fontSize: 15, fontWeight: 500, color: "#1a1a1a" },
  chartWrap: { background: "#fff", border: "1px solid #e0e0e0", borderRadius: 8, padding: 20, marginBottom: 10 },
  legendGrid: { display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "8px 12px", padding: "10px 4px", fontSize: 12, color: "#555", marginBottom: 28 },
  legendItem: { display: "flex", alignItems: "center", gap: 6 },
  legendDot: (color) => ({ width: 10, height: 10, borderRadius: 2, background: color, flexShrink: 0 }),
  legendLine: (color, dashed) => ({ width: 20, borderTop: `2.5px ${dashed ? "dashed" : "solid"} ${color}`, flexShrink: 0 }),
  tblWrap: { background: "#fff", border: "1px solid #e0e0e0", borderRadius: 8, overflow: "hidden", marginBottom: 16 },
  tblHead: { background: NAVY },
  th: { fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "#fff", textAlign: "left", padding: "11px 14px", fontWeight: 500 },
  thR: { fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "#fff", textAlign: "right", padding: "11px 14px", fontWeight: 500 },
  td: { padding: "10px 14px", fontSize: 13, color: "#555", borderBottom: "1px solid #f0f0f0", verticalAlign: "middle" },
  tdBold: { padding: "10px 14px", fontSize: 13, color: "#1a1a1a", fontWeight: 500, borderBottom: "1px solid #f0f0f0", verticalAlign: "middle" },
  tdR: { padding: "10px 14px", fontSize: 13, color: "#1a1a1a", textAlign: "right", fontFamily: "monospace", borderBottom: "1px solid #f0f0f0", verticalAlign: "middle" },
  catRow: { background: "#f3f4f6" },
  catTd: { padding: "8px 14px", fontSize: 11.5, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, color: NAVY, borderBottom: "1px solid #e0e0e0" },
  badge: (bg, color) => ({ display: "inline-block", padding: "2px 9px", borderRadius: 5, fontSize: 11, fontWeight: 500, background: bg, color }),
  ragBadge: (rag) => {
    const r = ragBadge(rag);
    return { display: "inline-flex", alignItems: "center", gap: 5, padding: "2px 9px", borderRadius: 5, fontSize: 11, fontWeight: 500, background: r.bg, color: r.color };
  },
  footnote: { fontSize: 12, color: "#999", fontStyle: "italic", padding: "4px 0" },
  loadingWrap: { display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: 300, gap: 16 },
  spinner: { width: 32, height: 32, border: `3px solid #e0e0e0`, borderTopColor: NAVY, borderRadius: "50%", animation: "spin 0.8s linear infinite" },
  emptyState: { textAlign: "center", padding: "48px 24px", color: "#888" },
  emptyIcon: { fontSize: 40, marginBottom: 12 },
  emptyTitle: { fontSize: 16, fontWeight: 500, color: "#444", marginBottom: 8 },
  emptySub: { fontSize: 13, color: "#888", marginBottom: 20 },
  adminPanel: { background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: 16, marginBottom: 20, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" },
  adminText: { fontSize: 13, color: "#92400e" },
  warningBadge: { background: "#fef3c7", color: "#92400e", padding: "2px 8px", borderRadius: 4, fontSize: 11, fontWeight: 500 },
  errorPanel: { background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: 14, marginBottom: 20, fontSize: 13, color: "#991b1b" },
};

const GATE_BADGE = {
  G0: { bg: "#eef2ff", color: "#4338ca" },
  G1: { bg: "#ecfeff", color: "#0e7490" },
  G2: { bg: "#ecfdf5", color: "#047857" },
  G3: { bg: "#fffbeb", color: "#b45309" },
  G4: { bg: "#fef2f2", color: "#b91c1c" },
};

const PILLAR_COLORS = [NAVY, "#3B5A8A", MID_RED, "#6B3A3A", "#4A2020"];

const PILLARS = [
  {
    name: "Value delivery & spend influence", color: PILLAR_COLORS[0], subDash: true,
    metrics: [
      { n: "In year savings vs $25M target", ctx: "$ vs annual target | monthly", freq: "Monthly", src: "Jira", jira: true },
      { n: "Annualised savings", ctx: "Run-rate, recurring only, 12-month cap | monthly", freq: "Monthly", src: "Jira", jira: true },
      { n: "Cost avoidance", ctx: "Quantifiable, not budget-hitting | monthly", freq: "Monthly", src: "Jira", jira: true },
      { n: "Spend under management", ctx: "% of addressable spend managed | annual", freq: "Annual", src: "CSV" },
      { n: "Contract coverage", ctx: "% of spend under active contract | quarterly", freq: "Quarterly", src: "CSV" },
      { n: "Savings sign-off rate", ctx: "% with Finance + BH sign-off | monthly", freq: "Monthly", src: "Jira", jira: true },
    ]
  },
  {
    name: "Supplier performance & risk", color: PILLAR_COLORS[1],
    metrics: [
      { n: "Spend risk assessed", ctx: "% of spend against SEDEX | quarterly", freq: "Quarterly", src: "Manual" },
      { n: "Supplier relationship health", ctx: "Scorecard or NPS — strategic suppliers | biannually", freq: "Biannual", src: "Manual" },
    ]
  },
  {
    name: "Strategic value, innovation & revenue", color: PILLAR_COLORS[2],
    metrics: [
      { n: "Innovation initiatives logged", ctx: "Count in activity tracker | quarterly", freq: "Quarterly", src: "CSV" },
      { n: "Innovation pipeline value", ctx: "Estimated $ value in development | quarterly", freq: "Quarterly", src: "CSV" },
      { n: "Supplier innovation sessions", ctx: "Structured sessions with strategic suppliers | quarterly", freq: "Quarterly", src: "CSV" },
    ]
  },
  {
    name: "Governance & compliance", color: PILLAR_COLORS[3],
    metrics: [
      { n: "Modern slavery statement", ctx: "Annual submission by December | annually", freq: "Annual", src: "Manual" },
    ]
  },
  {
    name: "People, capability & stakeholder", color: PILLAR_COLORS[4],
    metrics: [
      { n: "Stakeholder satisfaction score", ctx: "Survey of budget holders | biannually", freq: "Biannual", src: "Manual" },
      { n: "Team capability index", ctx: "Self-assessed maturity rating | biannually", freq: "Biannual", src: "Manual" },
      { n: "Working capital contribution", ctx: "Payment terms optimisation | biannually", freq: "Biannual", src: "Manual" },
    ]
  }
];

// ─────────────────────────────────────────────
// COMPONENTS — SCORECARD
// ─────────────────────────────────────────────
function TileSparkline() {
  return (
    <div style={S.tileTrend}>
      <svg width="100%" height="22" viewBox="0 0 120 22" preserveAspectRatio="none">
        <polyline points="2,18 24,12 46,15 68,8 90,10 118,4"
          fill="none" stroke="#ccc" strokeWidth="1.5" strokeLinecap="round"
          strokeLinejoin="round" strokeDasharray="3,3" />
        <text x="60" y="18" textAnchor="middle" fontSize="8" fill="#bbb">trend pending</text>
      </svg>
    </div>
  );
}

function MetricTile({ metric, jiraData, onClick }) {
  const val = jiraData?.values?.[metric.n] ?? "—";
  const rag = jiraData?.rag?.[metric.n] ?? "grey";
  const ragC = ragBadge(rag);
  const clickable = !!onClick;

  return (
    <div
      style={S.tile(clickable)}
      onClick={onClick}
      onMouseEnter={e => { if (clickable) { e.currentTarget.style.borderColor = NAVY; e.currentTarget.style.transform = "translateY(-1px)"; } }}
      onMouseLeave={e => { e.currentTarget.style.borderColor = "#e0e0e0"; e.currentTarget.style.transform = "translateY(0)"; }}
    >
      <div style={S.tileTop}>
        <div style={S.tileName}>{metric.n}</div>
        <div style={S.ragDot(ragC.dot)} title={ragC.label} />
      </div>
      <div style={S.tileVal}>{val}</div>
      <div style={S.tileCtx}>{metric.ctx}</div>
      <TileSparkline />
      <div style={S.tileFoot}>
        <span>{metric.freq}</span>
        <span>{metric.src}</span>
      </div>
    </div>
  );
}

function ScorecardPage({ storageData, onNavigateToSavings, onRefresh, refreshing, refreshError, lastRefreshed, refreshedBy }) {
  const [activePillar, setActivePillar] = useState(0);
  const pillar = PILLARS[activePillar];

  return (
    <div>
      <div style={S.navBar}>
        <div style={S.navLeft}>
          <span style={S.navTitle}>Procurement scorecard</span>
          {lastRefreshed && <span style={S.refreshMeta}>{lastRefreshed} · {refreshedBy}</span>}
        </div>
        <div style={S.navRight}>
          <button
            style={{ ...S.refreshBtn, opacity: refreshing ? 0.7 : 1 }}
            onClick={onRefresh}
            disabled={refreshing}
          >
            {refreshing ? "⟳ Refreshing…" : "⟳ Refresh data"}
          </button>
        </div>
      </div>

      <div style={S.wrap}>
        <div style={S.pageHeader}>
          <div style={S.pageTitle}>
            <span style={S.pageTitle_accent}>Procurement</span> scorecard — baseline
          </div>
          <div style={S.pageSub}>Each metric carries its measurement context · FY27</div>
        </div>

        {refreshError && <div style={S.errorPanel}>⚠ Refresh error: {refreshError}</div>}

        {!storageData && (
          <div style={S.adminPanel}>
            <span style={S.adminText}>
              <span style={S.warningBadge}>No data loaded</span>
              &nbsp; Dashboard is showing placeholders. Click "Refresh data" to pull live data from Jira via Rovo.
            </span>
          </div>
        )}

        <div style={S.pillarsRow}>
          {PILLARS.map((p, i) => (
            <button key={i} style={S.pillarTab(activePillar === i, p.color)} onClick={() => setActivePillar(i)}>
              {p.name}
            </button>
          ))}
        </div>

        <div style={S.pillarSection}>
          <div style={S.pillarAccentBar(pillar.color)} />
          <div style={S.tilesGrid}>
            {pillar.metrics.map((m, i) => (
              <MetricTile
                key={i}
                metric={m}
                jiraData={storageData}
                onClick={m.jira && pillar.subDash ? onNavigateToSavings : null}
              />
            ))}
          </div>
          {pillar.subDash && (
            <button style={S.subLink} onClick={onNavigateToSavings}>
              ↗ Open savings pipeline dashboard
            </button>
          )}
        </div>

        <div style={{ fontSize: 11, color: "#bbb", marginTop: 8 }}>
          Jira tiles are clickable and link to the savings pipeline dashboard.
          CSV and manual entry fields will populate once connected.
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────
// COMPONENTS — SAVINGS DASHBOARD
// ─────────────────────────────────────────────
function fmtAxis(v) {
  if (v >= 1000) return "$" + Math.ceil(v / 100) / 10 + "M";
  return "$" + v + "k";
}

function CustomTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  const items = payload.filter(p => p.value > 0);
  return (
    <div style={{ background: "#fff", border: "1px solid #e0e0e0", borderRadius: 8, padding: 12, fontSize: 12, minWidth: 180 }}>
      <div style={{ fontWeight: 600, marginBottom: 8, color: "#1a1a1a" }}>{label}</div>
      {items.map((p, i) => (
        <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 16, color: "#555", marginBottom: 3 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: p.color, display: "inline-block" }} />
            {p.name}
          </span>
          <span style={{ fontFamily: "monospace", color: "#1a1a1a" }}>{fmtK(p.value)}</span>
        </div>
      ))}
    </div>
  );
}

function SavingsDashboard({ storageData, onBack, onRefresh, refreshing, refreshError, lastRefreshed, refreshedBy }) {
  const initiatives = storageData?.initiatives || [];
  const chartData = storageData?.chartData;

  const validatedSum = initiatives
    .filter(i => !EXCLUDED_STATUSES.includes(i.status))
    .reduce((s, i) => s + i.validatedInYearSavings, 0);

  const pipelineSum = initiatives
    .filter(i => !EXCLUDED_STATUSES.includes(i.status))
    .reduce((s, i) => s + i.inYearEstimate, 0);

  const activeCount = initiatives.filter(i => !EXCLUDED_STATUSES.includes(i.status)).length;

  const atRiskCount = initiatives.filter(i => {
    if (EXCLUDED_STATUSES.includes(i.status)) return false;
    const rag = computeRAG(i.status, i);
    return rag === "amber" || rag === "red";
  }).length;

  // Annualised pipeline: extrapolate each initiative's monthly savings run rate to 12 months.
  // If savingsStartDate is missing, treat in-year estimate as a full year already.
  const annualisedPipelineSum = initiatives
    .filter(i => !EXCLUDED_STATUSES.includes(i.status))
    .reduce((s, i) => {
      if (!i.inYearEstimate) return s;
      const monthIdx = fyMonthIndex(i.savingsStartDate);
      const startIdx = monthIdx !== null ? Math.max(0, monthIdx) : 0;
      const monthsLeft = 12 - startIdx;
      if (monthsLeft <= 0) return s;
      return s + (i.inYearEstimate / monthsLeft) * 12;
    }, 0);

  const valVariance = validatedSum - TARGET_ANNUAL;
  const varColor = valVariance >= 0 ? "#10b981" : MID_RED;
  const varSign = valVariance >= 0 ? "+" : "";

  // Build chart series
  const months12 = FY_MONTHS;
  const targetLine = months12.map((_, i) => Math.round(TARGET_ANNUAL / 12 * (i + 1)));

  let builtChartData = chartData;
  if (!builtChartData && initiatives.length > 0) {
    const cumulative = computeMonthlyContributions(
      initiatives.map(i => ({
        status: i.status,
        "In Year Estimate": i.inYearEstimate,
        "Savings Start Date": i.savingsStartDate
      }))
    );
    builtChartData = months12.map((month, idx) => ({
      month,
      G0: cumulative.G0[idx],
      G1: cumulative.G1[idx],
      G2: cumulative.G2[idx],
      G3: cumulative.G3[idx],
      G4: cumulative.G4[idx],
      validated: (cumulative.G3[idx] || 0) + (cumulative.G4[idx] || 0),
      pipeline: (cumulative.G0[idx] || 0) + (cumulative.G1[idx] || 0) + (cumulative.G2[idx] || 0) + (cumulative.G3[idx] || 0) + (cumulative.G4[idx] || 0),
      target: targetLine[idx]
    }));
  } else if (!builtChartData) {
    builtChartData = months12.map((month, idx) => ({ month, target: targetLine[idx] }));
  }

  // Group initiatives by category, top 3 per category descending by inYearEstimate
  // safeStr guards against any object-valued category leaking into JSX render
  const cats = [...new Set(
    initiatives
      .filter(i => !EXCLUDED_STATUSES.includes(i.status))
      .map(i => safeStr(i.category) || "Uncategorised")
  )];
  const grouped = {};
  cats.forEach(cat => {
    grouped[cat] = initiatives
      .filter(i => !EXCLUDED_STATUSES.includes(i.status) && (safeStr(i.category) || "Uncategorised") === cat)
      .sort((a, b) => b.inYearEstimate - a.inYearEstimate)
      .slice(0, 3);
  });

  const gateLabel = (status) => {
    const g = STATUS_TO_GATE[status];
    const labels = { G0: "G0 Charter", G1: "G1 Strategy", G2: "G2 Negotiation", G3: "G3 Recommendation", G4: "G4 Validation" };
    return g ? labels[g] : status;
  };

  const nextGateLabel = (status) => {
    if (status === "Pipeline") return "G0 Charter";
    const order = ["G0", "G1", "G2", "G3", "G4"];
    const g = STATUS_TO_GATE[status];
    const idx = order.indexOf(g);
    if (idx === -1 || idx === 4) return "Complete";
    const labels = { G0: "G0 Charter", G1: "G1 Strategy", G2: "G2 Negotiation", G3: "G3 Recommendation", G4: "G4 Validation" };
    return labels[order[idx + 1]];
  };

  const gateBadgeStyle = (status) => {
    const g = STATUS_TO_GATE[status] || "G0";
    const b = GATE_BADGE[g] || GATE_BADGE.G0;
    return S.badge(b.bg, b.color);
  };

  const kpis = [
    { label: "In year savings vs $25M target", value: fmtK(validatedSum), sub: initiatives.length ? `${varSign}${fmtK(Math.abs(valVariance))} to target` : "Jira data needed", subColor: valVariance >= 0 ? "#10b981" : MID_RED, topColor: "#10b981" },
    { label: "Annualised pipeline", value: fmtK(annualisedPipelineSum), sub: "12-month run rate, all active initiatives", topColor: "#6366f1" },
    { label: "Total pipeline", value: fmtK(pipelineSum), sub: "Sum of all in-year estimates", topColor: NAVY },
    { label: "Active initiatives", value: initiatives.length ? activeCount : "—", sub: "Inflight across all categories", topColor: "#f59e0b" },
    { label: "At risk / off track", value: initiatives.length ? atRiskCount : "—", sub: "Milestone RAG amber or red", topColor: BRAND_RED },
  ];

  const legendItems = [
    { type: "dot", color: GATE_COLORS.G0, label: "G0 Project charter" },
    { type: "dot", color: GATE_COLORS.G1, label: "G1 Initiative strategy" },
    { type: "dot", color: GATE_COLORS.G2, label: "G2 Negotiation plan" },
    { type: "dot", color: GATE_COLORS.G3, label: "G3 Recommendation" },
    { type: "dot", color: GATE_COLORS.G4, label: "G4 Validation" },
    { type: "line", color: NAVY, label: "Validated savings" },
    { type: "line", color: "#888", dashed: true, label: "Pipeline" },
    { type: "line", color: MID_RED, dashed: true, label: "Target ($25M)" },
  ];

  return (
    <div>
      <div style={S.navBar}>
        <div style={S.navLeft}>
          <button style={S.navBack} onClick={onBack}>
            ← Back to scorecard
          </button>
          {lastRefreshed && <span style={S.refreshMeta}>{lastRefreshed} · {refreshedBy}</span>}
        </div>
        <div style={S.navRight}>
          <button style={{ ...S.refreshBtn, opacity: refreshing ? 0.7 : 1 }} onClick={onRefresh} disabled={refreshing}>
            {refreshing ? "⟳ Refreshing…" : "⟳ Refresh data"}
          </button>
        </div>
      </div>

      <div style={S.wrap}>
        <div style={S.pageHeader}>
          <div style={S.pageTitle}>
            <span style={S.pageTitle_accent}>Procurement</span> metrics dashboard
          </div>
          <div style={S.pageSub}>FY27 · Jul 2026 – Jun 2027 · Target $25M</div>
        </div>

        {refreshError && <div style={S.errorPanel}>⚠ Refresh error: {refreshError}</div>}

        {!storageData && (
          <div style={S.adminPanel}>
            <span style={S.adminText}>
              <span style={S.warningBadge}>No data loaded</span>
              &nbsp; Click "Refresh data" to pull live data from Jira project PIT via Rovo.
            </span>
          </div>
        )}

        {/* KPI Strip */}
        <div style={S.kpiGrid}>
          {kpis.map((k, i) => (
            <div key={i} style={S.kpiCard(k.topColor)}>
              <div style={S.kpiLabel}>{k.label}</div>
              <div style={S.kpiVal(null)}>{k.value}</div>
              <div style={{ ...S.kpiSub, color: k.subColor || "#666" }}>{k.sub}</div>
            </div>
          ))}
        </div>

        {/* Chart */}
        <div style={S.sectionHdr}><div style={S.sectionBar} /><div style={S.sectionTitle}>Cumulative cashflow savings by gate status</div></div>
        <div style={S.chartWrap}>
          <ResponsiveContainer width="100%" height={340}>
            <ComposedChart data={builtChartData} margin={{ top: 10, right: 20, bottom: 0, left: 10 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
              <XAxis dataKey="month" tick={{ fontSize: 11, fill: "#888" }} />
              <YAxis tickFormatter={fmtAxis} tick={{ fontSize: 11, fill: "#888", fontFamily: "monospace" }} />
              <Tooltip content={<CustomTooltip />} />
              <Bar dataKey="G0" stackId="s" fill={GATE_COLORS.G0} name="G0 Project charter" radius={[0,0,0,0]} />
              <Bar dataKey="G1" stackId="s" fill={GATE_COLORS.G1} name="G1 Initiative strategy" />
              <Bar dataKey="G2" stackId="s" fill={GATE_COLORS.G2} name="G2 Negotiation plan" />
              <Bar dataKey="G3" stackId="s" fill={GATE_COLORS.G3} name="G3 Recommendation" />
              <Bar dataKey="G4" stackId="s" fill={GATE_COLORS.G4} name="G4 Validation" radius={[2,2,0,0]} />
              <Line type="monotone" dataKey="validated" stroke={NAVY} strokeWidth={2.5} dot={{ r: 3, fill: NAVY, stroke: "#fff", strokeWidth: 2 }} name="Validated savings" />
              <Line type="monotone" dataKey="pipeline" stroke="#888" strokeWidth={1.5} strokeDasharray="4 4" dot={{ r: 2, fill: "#888" }} name="Pipeline" />
              <Line type="monotone" dataKey="target" stroke={MID_RED} strokeWidth={2} strokeDasharray="6 4" dot={false} name="Target ($25M)" />
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        {/* Legend 4x2 */}
        <div style={S.legendGrid}>
          {legendItems.map((l, i) => (
            <div key={i} style={S.legendItem}>
              {l.type === "dot"
                ? <span style={S.legendDot(l.color)} />
                : <span style={S.legendLine(l.color, l.dashed)} />
              }
              <span>{l.label}</span>
            </div>
          ))}
        </div>

        {/* Initiatives table */}
        <div style={S.sectionHdr}><div style={S.sectionBar} /><div style={S.sectionTitle}>Top initiatives by category — inflight</div></div>
        <div style={S.tblWrap}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead style={S.tblHead}>
              <tr>
                <th style={S.th}>Initiative</th>
                <th style={S.th}>Category</th>
                <th style={S.th}>Owner</th>
                <th style={S.th}>Current gate</th>
                <th style={S.th}>Next gate</th>
                <th style={S.th}>Milestone RAG</th>
                <th style={S.thR}>Est. savings</th>
              </tr>
            </thead>
            <tbody>
              {initiatives.length === 0 && (
                <tr>
                  <td colSpan={7} style={{ ...S.td, textAlign: "center", color: "#aaa", padding: 32 }}>
                    No data — click "Refresh data" to load from Jira project PIT
                  </td>
                </tr>
              )}
              {cats.map(cat => (
                <>
                  <tr key={"cat-" + String(cat)} style={S.catRow}>
                    <td colSpan={7} style={S.catTd}>{String(cat)}</td>
                  </tr>
                  {grouped[cat].map((init, j) => {
                    const rag = computeRAG(init.status, {
                      "Gate 0 Planned Due Date": init.gate0Due,
                      "Gate 1 Planned Due Date": init.gate1Due,
                      "Gate 2 Planned Due Date": init.gate2Due,
                      "Gate 3 Planned Due Date": init.gate3Due,
                      "Gate 4 Planned Due Date": init.gate4Due,
                    });
                    const rb = ragBadge(rag);
                    return (
                      <tr key={j} onMouseEnter={e => e.currentTarget.style.background = "#fafafa"} onMouseLeave={e => e.currentTarget.style.background = ""}>
                        <td style={S.tdBold}>{String(init.summary || "")}</td>
                        <td style={{ ...S.td, fontSize: 12, color: "#888" }}>{String(init.category || "—")}</td>
                        <td style={S.td}>{String(init.assignee || "—")}</td>
                        <td style={S.td}><span style={gateBadgeStyle(init.status)}>{gateLabel(init.status)}</span></td>
                        <td style={S.td}><span style={gateBadgeStyle(init.status)}>{nextGateLabel(init.status)}</span></td>
                        <td style={S.td}>
                          <span style={S.ragBadge(rag)}>
                            <span style={{ width: 6, height: 6, borderRadius: "50%", background: rb.dot, flexShrink: 0 }} />
                            {rb.label}
                          </span>
                        </td>
                        <td style={S.tdR}>{fmtK(init.inYearEstimate)}</td>
                      </tr>
                    );
                  })}
                </>
              ))}
            </tbody>
          </table>
        </div>
        <p style={S.footnote}>Data sourced from Jira project PIT via Atlassian Rovo. Refresh to load latest.</p>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────
// UNIVERSAL DATA SANITISER
// Runs on every storageData before it reaches JSX.
// Converts every field in every initiative to a safe primitive.
// ─────────────────────────────────────────────
function sanitiseStorageData(data) {
  if (!data) return null;
  const clean = { ...data };
  if (Array.isArray(clean.initiatives)) {
    clean.initiatives = clean.initiatives.map(i => ({
      key:                  safeStr(i.key) || "",
      summary:              safeStr(i.summary) || "",
      status:               safeStr(i.status) || "",
      assignee:             safeStr(i.assignee) || "—",
      category:             safeStr(i.category) || "Uncategorised",
      inYearEstimate:       parseNum(i.inYearEstimate),
      validatedInYearSavings: parseNum(i.validatedInYearSavings),
      savingsStartDate:     safeStr(i.savingsStartDate),
      gate0Due:             safeStr(i.gate0Due),
      gate1Due:             safeStr(i.gate1Due),
      gate2Due:             safeStr(i.gate2Due),
      gate3Due:             safeStr(i.gate3Due),
      gate4Due:             safeStr(i.gate4Due),
    }));
  }
  if (clean.values && typeof clean.values === "object") {
    const safeValues = {};
    Object.keys(clean.values).forEach(k => {
      safeValues[k] = safeStr(clean.values[k]) || "—";
    });
    clean.values = safeValues;
  }
  return clean;
}

// ─────────────────────────────────────────────
// ROOT APP
// ─────────────────────────────────────────────
export default function App() {
  const [view, setView] = useState("scorecard"); // "scorecard" | "savings"
  const [storageData, setStorageData] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(null);
  const [lastRefreshed, setLastRefreshed] = useState(null);
  const [refreshedBy, setRefreshedBy] = useState(null);

  // Load from shared storage on mount — detect and wipe corrupt pre-v2 data
  useEffect(() => {
    loadFromStorage().then(data => {
      if (!data) return;
      // Detect corrupt storage: any initiative with object-valued string fields
      const hasCorrupt = Array.isArray(data.initiatives) && data.initiatives.some(i =>
        (i.category !== null && typeof i.category === "object") ||
        (i.status !== null && typeof i.status === "object") ||
        (i.summary !== null && typeof i.summary === "object") ||
        (i.assignee !== null && typeof i.assignee === "object")
      );
      if (hasCorrupt || data.schemaVersion !== 2) {
        // Wipe corrupt storage — user will see empty dashboard and can refresh clean
        window.storage.delete(STORAGE_KEY, true).catch(() => {});
        return;
      }
      const clean = sanitiseStorageData(data);
      setStorageData(clean);
      setLastRefreshed(clean.meta?.refreshedAt || null);
      setRefreshedBy(clean.meta?.refreshedBy || null);
    });
  }, []);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const raw = await fetchFromRovo();
      const now = new Date().toLocaleString("en-AU", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

      // Map raw fields — jiraVal extracts scalars from any Jira object shape
      // parseNum handles currency strings, commas, k/M suffixes
      const initiatives = raw.map(item => ({
        key: safeStr(item.key),
        summary: safeStr(item.summary),
        status: safeStr(item.status),
        assignee: safeStr(item.assignee),
        category: safeStr(item.category),
        inYearEstimate: parseNum(item.inYearEstimate) / 1000,
        validatedInYearSavings: parseNum(item.validatedInYearSavings) / 1000,
        savingsStartDate: safeStr(item.savingsStartDate),
        gate0Due: safeStr(item.gate0Due),
        gate1Due: safeStr(item.gate1Due),
        gate2Due: safeStr(item.gate2Due),
        gate3Due: safeStr(item.gate3Due),
        gate4Due: safeStr(item.gate4Due),
      }));

      // Compute values for scorecard tiles — values already cleaned by parseNum in mapper above
      const validatedTotal = initiatives
        .filter(i => !EXCLUDED_STATUSES.includes(i.status))
        .reduce((s, i) => s + i.validatedInYearSavings, 0);

      const inYearTotal = initiatives
        .filter(i => !EXCLUDED_STATUSES.includes(i.status))
        .reduce((s, i) => s + i.inYearEstimate, 0);

      const annualisedTotal = initiatives
        .filter(i => VALIDATED_STATUSES.includes(i.status))
        .reduce((s, i) => s + i.inYearEstimate, 0);

      const payload = {
        initiatives,
        values: {
          "In year savings vs $25M target": fmtK(validatedTotal),
          "Annualised savings": fmtK(annualisedTotal),
          "Cost avoidance": "—",
          "Savings sign-off rate": "—",
        },
        rag: {},
        schemaVersion: 2,
        meta: { refreshedAt: now, refreshedBy: "You" }
      };

      await saveToStorage(payload);
      setStorageData(sanitiseStorageData(payload));
      setLastRefreshed(now);
      setRefreshedBy("You");
    } catch (err) {
      setRefreshError(err.message || "Unknown error — check Rovo connection and Jira project PIT access.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  return (
    <div style={S.root}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap');
        @keyframes spin { to { transform: rotate(360deg); } }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        button { font-family: inherit; }
      `}</style>

      {refreshing && (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, zIndex: 999, background: NAVY, color: "#fff", fontSize: 12, textAlign: "center", padding: "6px", letterSpacing: 0.3 }}>
          ⟳ Fetching live data from Jira project PIT via Rovo… this may take 15–30 seconds
        </div>
      )}

      {view === "scorecard" && (
        <ScorecardPage
          storageData={storageData}
          onNavigateToSavings={() => setView("savings")}
          onRefresh={handleRefresh}
          refreshing={refreshing}
          refreshError={refreshError}
          lastRefreshed={lastRefreshed}
          refreshedBy={refreshedBy}
        />
      )}

      {view === "savings" && (
        <SavingsDashboard
          storageData={storageData}
          onBack={() => setView("scorecard")}
          onRefresh={handleRefresh}
          refreshing={refreshing}
          refreshError={refreshError}
          lastRefreshed={lastRefreshed}
          refreshedBy={refreshedBy}
        />
      )}
    </div>
  );
}
