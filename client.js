/**
 * Autonomous Swarm Studio — web client half.
 * - sidebar.right.pane.tab       : War Room / detail agen (kind/key 'ass-war-room')
 * - sidebar.right.pane.tab.title : tab chip title
 * - shell.overlay                : silent watcher that auto-opens the tab while a run is active
 */
window.__ModuleLoader__.load({
  id: '@local/ass-plugin',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback, useSyncExternalStore } = React;

    const TAB_ID = 'ass-war-room';
    const TAB_KIND = 'ass-war-room';
    const STYLE_ID = 'ass-war-room-style';
    const ACTIVE = new Set(['PLANNING', 'RUNNING']);

    // ---------- transport (works behind a reverse-proxy prefix) ----------
    function routeUrl(path) {
      const base = new URL(document.baseURI || location.href);
      base.hash = '';
      base.search = '';
      if (!base.pathname.endsWith('/')) base.pathname = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
      return new URL(String(path).replace(/^\/+/, ''), base).toString();
    }

    async function fetchState(sessionId) {
      const res = await fetch(routeUrl('ass/state?sessionId=' + encodeURIComponent(sessionId)), { cache: 'no-store' });
      let json = null;
      try { json = await res.json(); } catch { /* non-json */ }
      return json || { ok: false, error: 'HTTP ' + res.status };
    }

    function currentSessionId(snap) {
      if (!snap) return undefined;
      if (snap.current) return typeof snap.current === 'string' ? snap.current : (snap.current.id || snap.current.sessionId);
      const rows = snap.byId ? Object.values(snap.byId) : [];
      const active = rows.find((r) => ((r && r.retainedBy && r.retainedBy.mainView) || 0) > 0);
      return (active && active.id) || (rows[rows.length - 1] && rows[rows.length - 1].id);
    }

    // ---------- formatting ----------
    function pad2(n) { return n < 10 ? '0' + n : '' + n; }
    function fmtTime(ts) {
      if (!ts) return '';
      const d = new Date(ts);
      if (isNaN(d.getTime())) return '';
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    }
    function fmtNum(n) {
      if (typeof n !== 'number' || !isFinite(n)) return String(n || 0);
      if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
      if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
      return String(n);
    }
    function fmtDur(ms) {
      if (!ms || ms < 0) return '0d';
      const s = Math.round(ms / 1000);
      if (s < 60) return s + 'd';
      const m = Math.floor(s / 60);
      return m + 'm ' + pad2(s % 60) + 'd';
    }
    function kindClass(kind) { return String(kind || 'war').replace(/[^a-zA-Z0-9_-]/g, '') || 'war'; }
    function truncateText(v, n) {
      const s = String(v == null ? '' : v);
      return s.length > n ? s.slice(0, n) + '…' : s;
    }
    function statusLabel(s) {
      return { IDLE: 'Idle', PLANNING: 'Merancang', RUNNING: 'Berjalan', DONE: 'Selesai', NEEDS_REVIEW: 'Perlu Verifikasi', ERROR: 'Error', ABORTED: 'Dihentikan' }[s] || String(s || 'Idle');
    }
    function roleLabel(r) {
      return { lead: 'Lead', writer: 'Penulis', qa: 'Auditor', verifier: 'Verifikator', specialist: 'Spesialis' }[r] || String(r || 'Agen');
    }
    function autoPilot(state, status, paused) {
      if (!state || state.empty) return 'IDLE';
      if (status === 'PLANNING' || status === 'RUNNING') {
        if (!paused && state.round && /qa|audit/i.test(String(state.phase || ''))) return 'AUDITING';
        return 'RUNNING';
      }
      if (status === 'DONE') return 'COMPLETED';
      return 'IDLE';
    }
    function memberTone(m, state) {
      const st = (m && m.status) || 'pending';
      const phase = String((state && state.phase) || '');
      if (st === 'working') return (m.role === 'qa' || /qa|audit|review/i.test(phase)) ? 'auditing' : 'working';
      if (st === 'done') return 'finished';
      if (st === 'error') return 'error';
      return 'pending';
    }
    function projectFolder(state) {
      if (!state) return 'Workspace';
      if (state.projectName) return state.projectName;
      const ws = String(state.workspace || '');
      if (!ws || ws === '.') return 'Workspace';
      const parts = ws.split('/').filter(Boolean);
      return parts[parts.length - 1] || ws;
    }

    // ---------- styles ----------
    const CSS = `
.ass-root{display:flex;flex-direction:column;gap:10px;padding:12px;height:100%;box-sizing:border-box;overflow-y:auto;font-size:12.5px;line-height:1.45;color:inherit}
.ass-root *{box-sizing:border-box}
.ass-header{display:flex;flex-direction:column;gap:6px;padding-bottom:10px;border-bottom:1px solid rgba(127,127,127,.25)}
.ass-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ass-hdr-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ass-title{font-size:14px;font-weight:700;letter-spacing:.2px}
.ass-pill{padding:1px 9px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid rgba(127,127,127,.35)}
.ass-st-idle{color:#94a3b8;background:rgba(148,163,184,.12)}
.ass-st-planning{color:#f59e0b;background:rgba(245,158,11,.14);border-color:rgba(245,158,11,.4)}
.ass-st-running{color:#22d3ee;background:rgba(34,211,238,.14);border-color:rgba(34,211,238,.45)}
.ass-st-done{color:#22c55e;background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.45)}
.ass-st-error,.ass-st-aborted{color:#f87171;background:rgba(248,113,113,.14);border-color:rgba(248,113,113,.45)}
.ass-ap-IDLE{color:#94a3b8;background:rgba(148,163,184,.12)}
.ass-ap-RUNNING{color:#22d3ee;background:rgba(34,211,238,.14);border-color:rgba(34,211,238,.45)}
.ass-ap-AUDITING{color:#38bdf8;background:rgba(56,189,248,.14);border-color:rgba(56,189,248,.45)}
.ass-ap-COMPLETED{color:#22c55e;background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.45)}
.ass-objective{font-size:12.5px;opacity:.92;white-space:pre-wrap}
.ass-meta{display:flex;flex-wrap:wrap;gap:6px;font-size:11px;opacity:.75}
.ass-chip{padding:1px 7px;border-radius:5px;background:rgba(127,127,127,.12);font-size:11px}
.ass-section-title{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.7px;opacity:.7;margin-top:4px}
.ass-empty{opacity:.65;font-size:12px;padding:10px;border:1px dashed rgba(127,127,127,.35);border-radius:8px}
.ass-box{padding:10px;border:1px solid rgba(127,127,127,.25);border-radius:8px;background:rgba(127,127,127,.05)}
.ass-label{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;opacity:.65;margin-bottom:3px}
.ass-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.4;max-height:260px;overflow:auto}
.ass-final{white-space:pre-wrap;font-size:12.5px}
.ass-alert{padding:8px 10px;border-radius:8px;border:1px solid rgba(248,113,113,.5);background:rgba(248,113,113,.1);color:#f87171;font-size:11.5px;white-space:pre-wrap}
.ass-alert.ass-flash{border-color:rgba(34,211,238,.45);background:rgba(34,211,238,.1);color:#22d3ee}
.ass-notice{padding:6px 9px;border-radius:6px;border:1px solid rgba(245,158,11,.45);background:rgba(245,158,11,.1);color:#f59e0b;font-size:11px;white-space:pre-wrap}
.ass-roster{display:flex;flex-wrap:wrap;gap:6px}
.ass-roster-chip{display:flex;align-items:center;gap:5px;padding:4px 9px;border-radius:999px;border:1px solid rgba(127,127,127,.3);background:rgba(127,127,127,.07);color:inherit;cursor:pointer;font:inherit;font-size:11.5px}
.ass-roster-chip:hover{border-color:#22d3ee}
.ass-roster-chip.ass-tone-working{border-color:rgba(245,158,11,.55);background:rgba(245,158,11,.1)}
.ass-roster-chip.ass-tone-auditing{border-color:rgba(56,189,248,.55);background:rgba(56,189,248,.1)}
.ass-roster-chip.ass-tone-finished{border-color:rgba(34,197,94,.5);background:rgba(34,197,94,.08)}
.ass-dot{width:7px;height:7px;border-radius:50%;background:#94a3b8;flex:none}
.ass-dot-pending{background:#64748b}
.ass-dot-working{background:#f59e0b;box-shadow:0 0 0 2px rgba(245,158,11,.25);animation:ass-pulse 1.1s ease-in-out infinite}
.ass-dot-thinking{background:#f59e0b;box-shadow:0 0 0 2px rgba(245,158,11,.25);animation:ass-pulse 1.1s ease-in-out infinite}
.ass-dot-auditing{background:#38bdf8;box-shadow:0 0 0 2px rgba(56,189,248,.25);animation:ass-pulse 1.1s ease-in-out infinite}
.ass-dot-finished,.ass-dot-done{background:#22c55e}
.ass-dot-error{background:#f87171}
@keyframes ass-pulse{50%{opacity:.45}}
.ass-detail{padding:10px;border-radius:8px;border:1px solid rgba(127,127,127,.3);background:rgba(0,0,0,.12);display:flex;flex-direction:column;gap:8px}
.ass-id-card{gap:6px}
.ass-feed{display:flex;flex-direction:column;gap:6px;max-height:44vh;min-height:110px;overflow-y:auto;padding:2px;border-radius:8px}
.ass-msg{padding:7px 9px;border-radius:8px;border-left:3px solid rgba(127,127,127,.4);background:rgba(127,127,127,.07);flex:none}
.ass-msg-click{cursor:pointer}
.ass-msg-click:hover{background:rgba(127,127,127,.12)}
.ass-msg-meta{display:flex;gap:6px;align-items:baseline;font-size:10.5px;opacity:.75;margin-bottom:2px;flex-wrap:wrap}
.ass-msg-from{font-weight:700;opacity:1;cursor:pointer}
.ass-msg-text{white-space:pre-wrap;word-break:break-word}
.ass-quote{font-size:11px;opacity:.75;border-left:2px solid rgba(127,127,127,.5);padding:2px 6px;margin-bottom:4px;white-space:pre-wrap;word-break:break-word}
.ass-banner{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border-radius:8px;border:1px solid rgba(34,197,94,.5);background:rgba(34,197,94,.1);flex:none}
.ass-banner-tag{font-weight:800;font-size:10.5px;letter-spacing:.6px;color:#22c55e;flex:none}
.ass-k-plan{border-left-color:#f59e0b}
.ass-k-done,.ass-k-pass,.ass-k-qa-pass{border-left-color:#22c55e}
.ass-k-fix,.ass-k-blocker,.ass-k-qa-fail{border-left-color:#f87171}
.ass-k-peer-audit,.ass-k-qa{border-left-color:#38bdf8}
.ass-k-user{border-left-color:#f472b6}
.ass-k-write{border-left-color:#22d3ee}
.ass-k-final{border-left-color:#22c55e;background:rgba(34,197,94,.08)}
.ass-typing{font-size:11.5px;opacity:.8;padding:4px 2px;display:flex;align-items:center;gap:6px;flex:none}
.ass-typing-dots{letter-spacing:2px;animation:ass-pulse 1s ease-in-out infinite}
.ass-cps{display:flex;flex-direction:column;gap:4px}
.ass-cp{display:grid;grid-template-columns:1fr auto auto;gap:8px;align-items:center;padding:5px 8px;border:1px solid rgba(127,127,127,.22);border-radius:6px;font-size:11px}
.ass-cp-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ass-cp code{font-size:10.5px;opacity:.8}
.ass-btn{padding:3px 9px;border-radius:6px;border:1px solid rgba(127,127,127,.4);background:rgba(127,127,127,.12);color:inherit;cursor:pointer;font-size:11px}
.ass-btn:hover:not(:disabled){border-color:#22d3ee;color:#22d3ee}
.ass-btn:disabled{opacity:.4;cursor:not-allowed}
.ass-btn-danger{color:#f87171;border-color:rgba(248,113,113,.5);background:rgba(248,113,113,.1)}
.ass-btn-danger:hover:not(:disabled){border-color:#f87171;color:#fff;background:rgba(248,113,113,.25)}
.ass-control{position:sticky;bottom:0;display:flex;gap:6px;flex-wrap:wrap;padding:8px 0 2px;margin-top:4px;border-top:1px solid rgba(127,127,127,.25);background:inherit}
.ass-input{flex:1;min-width:120px;padding:6px 9px;border-radius:7px;border:1px solid rgba(127,127,127,.4);background:rgba(127,127,127,.08);color:inherit;font:inherit;font-size:12px}
.ass-input:focus{outline:none;border-color:#22d3ee}
.ass-git{font-size:11px;opacity:.85;word-break:break-all}
.ass-git a{color:#22d3ee}
.ass-tab-title{font-weight:700}
details.ass-box>summary{cursor:pointer;font-weight:600;font-size:12px}
.ass-hint{opacity:.65;font-size:11px}
.ass-hist{display:flex;flex-direction:column;gap:4px}
.ass-hist-row{display:flex;justify-content:space-between;gap:8px;font-size:11px;padding:4px 7px;border-radius:6px;background:rgba(127,127,127,.08)}
.ass-logs{display:flex;flex-direction:column;gap:5px}
.ass-log{border-radius:6px;background:rgba(0,0,0,.18);border:1px solid rgba(127,127,127,.2);padding:6px 8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;white-space:pre-wrap;word-break:break-word;max-height:200px;overflow:auto}
.ass-log-ok{border-color:rgba(34,197,94,.35)}
.ass-log-fail{border-color:rgba(248,113,113,.45)}
.ass-log-head{opacity:.75;margin-bottom:2px}
`;

    function ensureStyle() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
      const s = document.createElement('style');
      s.id = STYLE_ID;
      s.textContent = CSS;
      document.head.appendChild(s);
    }

    // ---------- sidebar tab pieces ----------
    function TabTitle() {
      return h('span', { className: 'ass-tab-title' }, 'ASS');
    }

    function ControlBar(props) {
      const submit = () => { if (props.busy) return; props.onLaunch(); };
      return h('div', { className: 'ass-control' },
        h('input', {
          className: 'ass-input',
          type: 'text',
          value: props.input || '',
          placeholder: props.active ? 'Kirim instruksi manual ke swarm…' : 'Tulis misi, lalu Launch…',
          onChange: (e) => props.setInput(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } },
        }),
        h('button', {
          type: 'button',
          className: 'ass-btn',
          disabled: props.busy || !String(props.input || '').trim(),
          title: props.active ? 'Kirim instruksi manual ke semua agen' : 'Mulai misi baru di project workspace ini',
          onClick: submit,
        }, 'Launch'),
        h('button', {
          type: 'button',
          className: 'ass-btn',
          disabled: !props.active,
          title: props.active ? (props.paused ? 'Lanjutkan agen' : 'Jeda agen') : 'Belum ada misi aktif',
          onClick: props.onPauseToggle,
        }, props.paused ? 'Resume' : 'Pause'),
      );
    }

    function IdleView(props) {
      const state = props.state;
      const history = props.history || [];
      return h('div', { className: 'ass-root' },
        h('div', { className: 'ass-header' },
          h('div', { className: 'ass-title-row' },
            h('span', { className: 'ass-title' }, 'Autonomous Swarm Studio'),
            h('span', { className: 'ass-pill ass-ap-IDLE' }, 'AUTO-PILOT: IDLE'),
            h('span', { className: 'ass-chip' }, '📁 ' + projectFolder(state)),
          ),
        ),
        props.err ? h('div', { className: 'ass-alert' }, props.err) : null,
        h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Belum ada misi aktif'),
          h('div', { className: 'ass-hint' },
            'Tulis misi di bawah lalu tekan Launch, atau panggil tool "run_autonomous_swarm_studio" (parameter mission_objective, opsional context_from_chat). Tim bekerja di project root dan War Room terbuka otomatis.'
          ),
          state && state.model ? h('div', { className: 'ass-meta', style: { marginTop: '6px' } },
            h('span', { className: 'ass-chip' }, 'Model: ' + ((state.model && state.model.provider) || '?') + '/' + ((state.model && state.model.model) || '?')),
          ) : null,
        ),
        history.length ? h('div', null,
          h('div', { className: 'ass-section-title' }, 'Riwayat misi'),
          h('div', { className: 'ass-hist' }, history.slice(0, 8).map((it, i) =>
            h('div', { key: (it.runId || i) + '-' + i, className: 'ass-hist-row' },
              h('span', null, (it.objective || '(tanpa judul)').slice(0, 110)),
              h('span', { style: { opacity: .7, whiteSpace: 'nowrap' } }, (it.verdict || it.status || '') + ((it.ts || it.finishedAt) ? ' • ' + fmtTime(it.ts || it.finishedAt) : '')),
            ),
          )),
        ) : null,
        h(ControlBar, { input: props.input, setInput: props.setInput, active: false, paused: false, busy: props.busy, onLaunch: props.onLaunch, onPauseToggle: props.onPauseToggle }),
      );
    }

    // ---------- view 2: detail agen ----------
    function MemberDetail(props) {
      const m = props.member;
      const state = props.state || {};
      const active = m.status === 'working' || m.status === 'thinking';
      const tone = memberTone(m, state);
      const logs = Array.isArray(m.logs) ? m.logs : [];
      const artifacts = Array.isArray(m.artifacts) ? m.artifacts : [];
      const inboxItems = Array.isArray(m.inboxItems) ? m.inboxItems : [];
      const audits = Array.isArray(m.audits) ? m.audits : [];
      const confidence = (m.confidence !== null && m.confidence !== undefined) ? m.confidence + '%' : '—';
      return h('div', { className: 'ass-root ass-member-view' },
        h('div', { className: 'ass-title-row' },
          h('button', { type: 'button', className: 'ass-btn ass-back', onClick: props.onBack }, '← Kembali ke War Room'),
          h('span', { className: 'ass-title' }, 'Subagent Private Workspace'),
          h('span', { className: 'ass-chip' }, '📁 ' + projectFolder(state)),
        ),
        h('div', { className: 'ass-detail ass-id-card' },
          h('div', { className: 'ass-title-row' },
            h('span', { className: 'ass-dot ass-dot-' + tone }),
            h('span', { style: { fontWeight: 700 } }, m.name || 'agen'),
            h('span', { className: 'ass-pill ass-st-' + (m.status === 'done' ? 'done' : m.status === 'working' ? 'running' : m.status === 'error' ? 'error' : 'idle') }, m.status || 'pending'),
          ),
          h('div', { className: 'ass-meta' },
            h('span', { className: 'ass-chip' }, 'Role: ' + roleLabel(m.role)),
            h('span', { className: 'ass-chip' }, 'Spesialisasi: ' + (m.title || '-')),
            h('span', { className: 'ass-chip' }, 'Confidence: ' + confidence),
          ),
          h('div', null,
            h('div', { className: 'ass-label' }, 'Tugas'),
            h('div', { style: { fontWeight: 600 } }, (m.task && m.task.title) || '(tanpa tugas)'),
            m.task && m.task.description ? h('div', { style: { opacity: .85, marginTop: '3px' } }, m.task.description) : null,
          ),
          h('div', { className: 'ass-hint' }, 'Workspace: ' + (state.workspace || '.') + ' (project root)'),
          m.dependsOn && m.dependsOn.length ? h('div', { className: 'ass-hint' }, 'Bergantung pada: ' + m.dependsOn.join(', ')) : null,
        ),
        h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Private thinking / root-cause analysis' + (active ? ' — live' : '')),
          h('pre', { className: 'ass-pre' }, m.thinking || (active ? 'Menunggu pikiran pertama…' : '(tidak ada)')),
        ),
        h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Aktivitas kerja (' + ((m.activity || []).length) + ')'),
          Array.isArray(m.activity) && m.activity.length ? h('div', { className: 'ass-logs' }, m.activity.slice().reverse().map((act, i) =>
            h('div', { key: 'act' + i, className: 'ass-log ass-log-ok' },
              h('div', { className: 'ass-log-head' }, fmtTime(act.ts) + ' • turn ' + (act.turn || '-') + (act.phase ? ' • ' + act.phase : '') + (act.tools && act.tools.length ? ' • ' + act.tools.join(', ') : ' • tanpa tool')),
              act.text ? h('div', null, act.text) : null,
              act.reasoning ? h('div', { style: { opacity: 0.7, marginTop: '2px' } }, 'thinking: ' + truncateText(act.reasoning, 500)) : null,
            )) ) : h('div', { className: 'ass-empty' }, active ? 'Sedang mengerjakan…' : 'Belum ada aktivitas tercatat.'),
        ),
        h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Terminal & file logs'),
          logs.length ? h('div', { className: 'ass-logs' }, logs.slice().reverse().map((log, i) => {
            if (log.kind === 'terminal') {
              return h('div', { key: 'log' + i, className: 'ass-log ' + (log.exitCode === 0 ? 'ass-log-ok' : 'ass-log-fail') },
                h('div', { className: 'ass-log-head' }, fmtTime(log.ts) + ' • $ ' + (log.command || '') + ' → exit ' + log.exitCode + (log.ms ? ' • ' + log.ms + 'ms' : '') + (log.timedOut ? ' • timeout 60s' : '')),
                log.stdout ? h('div', null, log.stdout) : null,
                log.stderr ? h('div', { style: { color: '#f87171' } }, log.stderr) : null,
              );
            }
            return h('div', { key: 'log' + i, className: 'ass-log ass-log-ok' },
              h('div', { className: 'ass-log-head' }, fmtTime(log.ts) + ' • file ' + (log.action || 'write') + ' ' + (log.path || '') + (log.bytes != null ? ' (' + log.bytes + ' bytes)' : '')),
            );
          })) : h('div', { className: 'ass-empty' }, 'Belum ada aktivitas terminal/file.'),
        ),
        h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Output'),
          h('pre', { className: 'ass-pre' }, m.output || (active ? 'Sedang mengerjakan…' : '(belum ada)')),
        ),
        artifacts.length ? h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Artifacts'),
          h('pre', { className: 'ass-pre' }, artifacts.join('\n')),
        ) : null,
        m.files && m.files.length ? h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'File disentuh'),
          h('pre', { className: 'ass-pre' }, m.files.join('\n')),
        ) : null,
        audits.length ? h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Audit tercatat (' + audits.length + ')'),
          h('pre', { className: 'ass-pre' }, audits.map((x) => '[' + (x.passed ? 'PASS' : 'FAIL') + '] ' + (x.target || '-') + ' ' + (x.command ? '(' + x.command + ' → exit ' + x.exitCode + ') ' : '') + (x.notes || '')).join('\n')),
        ) : null,
        inboxItems.length ? h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Inbox (' + inboxItems.length + ')'),
          h('pre', { className: 'ass-pre' }, inboxItems.map((x) => '[' + (x.from || '?') + '] ' + (x.text || '')).join('\n')),
        ) : null,
      );
    }

    function WarRoomBody(props) {
      const sessionId = props && props.sessionId;
      const [state, setState] = useState(null);
      const [history, setHistory] = useState([]);
      const [err, setErr] = useState(null);
      const [selected, setSelected] = useState(null);
      const [flash, setFlash] = useState(null);
      const [input, setInput] = useState('');
      const [busy, setBusy] = useState(false);
      const inFlight = useRef(false);
      const alive = useRef(true);
      const feedRef = useRef(null);
      const stick = useRef(true);

      const load = useCallback(async () => {
        if (!sessionId || inFlight.current) return;
        inFlight.current = true;
        try {
          const r = await fetchState(sessionId);
          if (!alive.current) return;
          if (r && r.ok) {
            setState(r.state || null);
            setHistory(Array.isArray(r.history) ? r.history : []);
            setErr(null);
          } else {
            setErr((r && r.error) || 'Gagal memuat state');
          }
        } catch (e) {
          if (alive.current) setErr(String((e && e.message) || e));
        } finally {
          inFlight.current = false;
        }
      }, [sessionId]);

      useEffect(() => {
        alive.current = true;
        try { setFlash(null); setSelected(null); setInput(''); } catch { /* ignore */ }
        load();
        const t = setInterval(load, 1200);
        return () => { alive.current = false; clearInterval(t); };
      }, [load]);

      const msgCount = state && state.messages ? state.messages.length : 0;
      useEffect(() => {
        const el = feedRef.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
      }, [msgCount, state && state.status]);

      const stateStatus = state && !state.empty ? (state.status || 'IDLE') : 'IDLE';
      const running = ACTIVE.has(stateStatus);
      const paused = Boolean(state && state.paused);

      const postControl = useCallback(async (payload) => {
        if (!sessionId || busy) return null;
        setBusy(true);
        try {
          const res = await fetch(routeUrl('ass/control'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, ...payload }),
          });
          let j = null;
          try { j = await res.json(); } catch { /* ignore */ }
          if (!j || !j.ok) setFlash((j && j.error) || ('HTTP ' + res.status));
          else setFlash(null);
          return j || { ok: false };
        } catch (e) {
          setFlash(String((e && e.message) || e));
          return { ok: false };
        } finally {
          setBusy(false);
          load();
        }
      }, [sessionId, busy, load]);

      const doLaunch = useCallback(async () => {
        const text = String(input || '').trim();
        if (!text) return;
        const r = running
          ? await postControl({ action: 'message', text })
          : await postControl({ action: 'launch', objective: text });
        if (r && r.ok) setInput('');
      }, [input, running, postControl]);

      const doPauseToggle = useCallback(async () => {
        if (!running) return;
        await postControl({ action: paused ? 'resume' : 'pause' });
      }, [running, paused, postControl]);

      const doRollback = useCallback(async (sha) => {
        if (!sessionId || !sha) return;
        const activeNow = ACTIVE.has(state && state.status);
        const ok = window.confirm('Rollback workspace ke checkpoint ' + sha.slice(0, 7) + '?' + (activeNow ? '\nMisi aktif akan dihentikan darurat (semua agen dibatalkan) sebelum rollback.' : '\nPerubahan file setelah checkpoint ini akan dikembalikan.'));
        if (!ok) return;
        setBusy(true);
        try {
          const res = await fetch(routeUrl('ass/rollback'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, sha }),
          });
          let j = null;
          try { j = await res.json(); } catch { /* ignore */ }
          setFlash(j && j.ok ? 'Rollback berhasil ke ' + sha.slice(0, 7) + (j.removed && j.removed.length ? ' (menghapus ' + j.removed.length + ' file)' : '') : 'Rollback gagal: ' + ((j && j.error) || ('HTTP ' + res.status)));
        } catch (e) {
          setFlash('Rollback gagal: ' + String((e && e.message) || e));
        } finally {
          setBusy(false);
          load();
        }
      }, [sessionId, state, load]);

      if (!sessionId) {
        return h('div', { className: 'ass-root' }, h('div', { className: 'ass-empty' }, 'Sesi belum terbaca. Buka percakapan lalu buka kembali tab ASS.'));
      }

      if (!state || state.empty) {
        return h(IdleView, { state, history, err, input, setInput, busy, onLaunch: doLaunch, onPauseToggle: doPauseToggle });
      }

      const status = state.status || 'IDLE';
      const assay = state.assay || {};
      const members = Array.isArray(state.members) ? state.members : [];
      const messages = Array.isArray(state.messages) ? state.messages : [];
      const checkpoints = Array.isArray(state.checkpoints) ? state.checkpoints : [];
      const notices = Array.isArray(state.notices) ? state.notices.slice(-3) : [];
      const selectedMember = selected ? members.find((m) => m.id === selected) : null;
      const plan = state.plan;
      const startedAt = state.createdAt || state.startedAt;
      const endAt = state.finishedAt || (running ? Date.now() : 0);
      const elapsed = startedAt && endAt ? endAt - startedAt : 0;
      const modelStr = state.model ? ((state.model.provider || '?') + '/' + (state.model.model || '?')) : '';
      const working = members.filter((m) => m.status === 'working');

      if (selectedMember) {
        return h(MemberDetail, { member: selectedMember, state, onBack: () => setSelected(null) });
      }

      const auto = autoPilot(state, status, paused);
      const lastCp = state.lastCheckpoint || (checkpoints.length ? checkpoints[checkpoints.length - 1] : null);
      const msgBySeq = new Map(messages.map((m) => [String(m.seq), m]));

      return h('div', { className: 'ass-root' },
        h('div', { className: 'ass-header' },
          h('div', { className: 'ass-title-row' },
            h('span', { className: 'ass-title' }, 'Autonomous Swarm Studio'),
            h('span', { className: 'ass-chip', title: 'Project folder' }, '📁 ' + projectFolder(state)),
            h('span', { className: 'ass-chip' }, 'Agen ' + members.length + (assay.busy ? ' • ' + assay.busy + ' aktif' : '')),
            h('span', { className: 'ass-pill ass-ap-' + auto }, 'AUTO-PILOT: ' + auto),
            paused ? h('span', { className: 'ass-pill ass-st-planning' }, 'DIJEDA') : null,
          ),
          h('div', { className: 'ass-hdr-row' },
            lastCp ? h('span', { className: 'ass-chip', title: 'Checkpoint terakhir' }, 'Checkpoint: ' + lastCp.sha.slice(0, 7) + (lastCp.label ? ' — ' + lastCp.label : '')) : h('span', { className: 'ass-chip' }, 'Checkpoint: belum ada'),
            lastCp ? h('button', { type: 'button', className: 'ass-btn ass-btn-danger', disabled: busy, title: 'Rollback ke checkpoint terakhir (darurat bila misi aktif)', onClick: () => doRollback(lastCp.sha) }, 'Git Rollback') : null,
            h('span', { className: 'ass-chip' }, 'Fase: ' + (state.phase || '-')),
            state.round ? h('span', { className: 'ass-chip' }, 'Ronde ' + state.round + (state.maxRounds ? '/' + state.maxRounds : '')) : null,
            modelStr ? h('span', { className: 'ass-chip' }, modelStr) : null,
            elapsed ? h('span', { className: 'ass-chip' }, fmtDur(elapsed)) : null,
            state.verdict ? h('span', { className: 'ass-chip' }, 'QA: ' + state.verdict) : null,
            h('span', { className: 'ass-chip' }, 'Token ' + fmtNum(assay.tokens || 0)),
            h('span', { className: 'ass-chip' }, 'Turn ' + (assay.turns || 0)),
            h('span', { className: 'ass-chip', title: 'run id' }, (state.runId || '').slice(-8)),
          ),
          h('div', { className: 'ass-objective' }, state.objective || ''),
        ),
        flash ? h('div', { className: 'ass-alert ass-flash' }, flash) : null,
        notices.map((n, i) => h('div', { key: 'n' + i + (n.ts || n.at || ''), className: 'ass-notice' }, n.text || String(n))),
        state.error ? h('div', { className: 'ass-alert' }, 'Error: ' + state.error) : null,

        h('div', { className: 'ass-section-title' }, 'Roster Agen'),
        h('div', { className: 'ass-roster' }, members.map((m) => {
          const tone = memberTone(m, state);
          return h('button', {
            key: m.id,
            type: 'button',
            className: 'ass-roster-chip ass-tone-' + tone,
            title: 'Buka detail agen ' + (m.name || ''),
            onClick: () => setSelected(m.id),
          },
            h('span', { className: 'ass-dot ass-dot-' + tone }),
            h('span', null, (m.name || 'agen') + ' • ' + roleLabel(m.role)),
          );
        })),

        plan ? h('details', { className: 'ass-box' },
          h('summary', null, 'Rencana (Lead)'),
          plan.approach ? h('div', null, h('div', { className: 'ass-label', style: { marginTop: '6px' } }, 'Pendekatan'), h('div', { style: { whiteSpace: 'pre-wrap' } }, plan.approach)) : null,
          plan.risks && plan.risks.length ? h('div', null, h('div', { className: 'ass-label', style: { marginTop: '6px' } }, 'Risiko'), h('pre', { className: 'ass-pre' }, plan.risks.join('\n'))) : null,
          plan.tasks && plan.tasks.length ? h('div', null,
            h('div', { className: 'ass-label', style: { marginTop: '6px' } }, 'Tugas'),
            h('pre', { className: 'ass-pre' }, plan.tasks.map((t) => '• ' + t.id + ' [' + (t.role || 'writer') + '] ' + (t.title || '') + (t.depends_on && t.depends_on.length ? ' (setelah ' + t.depends_on.join(', ') + ')' : '')).join('\n')),
          ) : null,
        ) : null,

        h('div', { className: 'ass-section-title' }, 'War Room'),
        h('div', {
          className: 'ass-feed',
          ref: feedRef,
          onScroll: (e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          },
        },
          messages.length ? messages.map((m, i) => {
            const author = m.name || m.from || 'system';
            const authorMember = members.find((x) => x.name === author);
            const at = m.ts || m.at;
            if (m.kind === 'done') {
              return h('div', { key: (m.seq || i) + '-' + i, className: 'ass-banner' },
                h('span', { className: 'ass-banner-tag' }, '[FINISHED]'),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { className: 'ass-msg-meta' },
                    h('span', { className: 'ass-msg-from', onClick: authorMember ? (e) => { e.stopPropagation(); setSelected(authorMember.id); } : undefined }, author),
                    h('span', null, fmtTime(at)),
                  ),
                  h('div', { className: 'ass-msg-text' }, m.text || ''),
                ),
              );
            }
            const quoted = m.replyTo ? msgBySeq.get(String(m.replyTo)) : null;
            return h('div', {
              key: (m.seq || i) + '-' + i,
              className: 'ass-msg ass-k-' + kindClass(m.kind) + (authorMember ? ' ass-msg-click' : ''),
              onClick: authorMember ? () => setSelected(authorMember.id) : undefined,
            },
              quoted ? h('div', { className: 'ass-quote' }, '↪ balasan untuk ' + (quoted.name || 'pesan') + ': ' + truncateText(quoted.text, 140)) : null,
              h('div', { className: 'ass-msg-meta' },
                h('span', { className: 'ass-msg-from' }, author),
                m.kind ? h('span', { className: 'ass-msg-kind' }, m.kind) : null,
                m.mention ? h('span', { className: 'ass-msg-kind', style: { color: '#22d3ee' } }, '@' + m.mention) : null,
                h('span', { className: 'ass-msg-time' }, fmtTime(at)),
              ),
              h('div', { className: 'ass-msg-text' }, m.text || ''),
            );
          }) : h('div', { className: 'ass-empty' }, 'Belum ada diskusi. Diskusi antaragen akan muncul di sini.'),
          working.length ? h('div', { className: 'ass-typing' },
            h('span', { className: 'ass-typing-dots' }, '•••'),
            h('span', null, working.map((m) => m.name).join(', ') + ' sedang bekerja…'),
          ) : null,
        ),

        state.qa && state.qa.verdict ? h('details', { className: 'ass-box', open: true },
          h('summary', null, 'QA — ' + state.qa.verdict + ' (ronde ' + (state.qa.round || 1) + ')'),
          h('pre', { className: 'ass-pre', style: { marginTop: '6px' } }, state.qa.report || '(laporan kosong)'),
        ) : null,

        state.finalSummary ? h('div', { className: 'ass-box' },
          h('div', { className: 'ass-label' }, 'Ringkasan akhir'),
          h('div', { className: 'ass-final' }, state.finalSummary),
        ) : null,

        h('div', { className: 'ass-section-title' }, 'Git Checkpoint'),
        h('div', { className: 'ass-cps' },
          checkpoints.length ? checkpoints.slice().reverse().map((cp) =>
            h('div', { key: cp.sha, className: 'ass-cp' },
              h('span', { className: 'ass-cp-label', title: cp.label }, (cp.label || 'checkpoint') + ' ' + fmtTime(cp.ts || cp.at)),
              h('code', null, (cp.sha || '').slice(0, 7)),
              h('button', {
                type: 'button',
                className: 'ass-btn ass-btn-danger',
                disabled: busy,
                title: 'Kembalikan workspace ke checkpoint ini (darurat bila misi aktif)',
                onClick: () => doRollback(cp.sha),
              }, 'Rollback'),
            ),
          ) : h('div', { className: 'ass-empty' }, 'Belum ada checkpoint.'),
        ),
        state.git && state.git.githubUrl ? h('div', { className: 'ass-git' },
          'GitHub: ', h('a', { href: state.git.githubUrl, target: '_blank', rel: 'noreferrer noopener' }, state.git.githubUrl),
        ) : null,

        h(ControlBar, { input, setInput, active: running, paused, busy, onLaunch: doLaunch, onPauseToggle: doPauseToggle }),
      );
    }

    // ---------- auto-open watcher ----------
    function useSessionId(ctx) {
      const sessions = ctx.get('sessions');
      const list = sessions && sessions.list;
      const subscribe = useCallback((onChange) => {
        if (!list || typeof list.subscribe !== 'function') return () => {};
        return list.subscribe(onChange);
      }, [list]);
      const getSnapshot = useCallback(() => {
        try {
          return list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null;
        } catch { return null; }
      }, [list]);
      const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      return currentSessionId(snap);
    }

    function WarWatcher(props) {
      const ctx = props.ctx;
      const right = ctx.sidebarRight || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : undefined);
      const mounted = right && right.mounted;
      const subscribeMounted = useCallback((onChange) => {
        if (!mounted || typeof mounted.subscribe !== 'function') return () => {};
        return mounted.subscribe(onChange);
      }, [mounted]);
      const getMounted = useCallback(() => {
        try { return mounted && typeof mounted.getSnapshot === 'function' ? mounted.getSnapshot() : undefined; }
        catch { return undefined; }
      }, [mounted]);
      const onScreenId = useSyncExternalStore(subscribeMounted, getMounted, getMounted);
      const fallbackId = useSessionId(ctx);
      const sessionId = onScreenId || fallbackId;
      const openedFor = useRef(null);
      const inFlight = useRef(false);

      useEffect(() => {
        if (!sessionId) return undefined;
        let cancelled = false;
        let timer = null;

        async function tick() {
          if (cancelled || inFlight.current) return;
          inFlight.current = true;
          try {
            const r = await fetchState(sessionId);
            if (cancelled || !r || !r.ok || !r.state) return;
            const st = r.state;
            if (ACTIVE.has(st.status) && st.runId && openedFor.current !== st.runId) {
              openedFor.current = st.runId;
              try {
                if (right && typeof right.openTabIn === 'function') await right.openTabIn(sessionId, TAB_KIND);
                else if (right && typeof right.openTab === 'function') await right.openTab(TAB_KIND);
                else console.warn('[ass-war-room] sidebarRight tidak tersedia', { hasRight: !!right });
              } catch (e) {
                openedFor.current = null;
                console.warn('[ass-war-room] auto-open gagal', e);
              }
            }
          } catch { /* host restarting or route unavailable */ }
          finally { inFlight.current = false; }
        }

        tick();
        timer = setInterval(tick, 1500);
        return () => { cancelled = true; clearInterval(timer); };
      }, [sessionId, ctx]);

      return null;
    }

    // ---------- plugin entry ----------
    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        ensureStyle();
        ctx.inject(['sidebarRightTabs', 'sidebarRight', 'slots'], (sc) => {
          const tabs = (typeof sc.get === 'function' && sc.get('sidebarRightTabs')) || sc.sidebarRightTabs;
          const slots = (typeof sc.get === 'function' && sc.get('slots')) || sc.slots;
          if (!tabs || !slots) return;
          sc.effect(() => tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            keepMounted: true,
            priority: 'extension',
            title: () => 'ASS',
            guide: [{
              id: TAB_ID,
              order: 12,
              title: () => 'Autonomous Swarm Studio',
              description: () => 'War Room agen otonom: Lead, penulis, QA, checkpoint Git.',
            }],
          }));
          sc.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: (sessionId) => ({ sessionId }),
          }, WarRoomBody)));
          sc.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: TAB_ID,
            inject: () => ({}),
          }, TabTitle)));
        });
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'ass-war-room-watcher',
          order: 91,
          label: 'ASS watcher',
        }, (slotProps) => h(WarWatcher, { ctx }))));
      },
    };
  },
});
