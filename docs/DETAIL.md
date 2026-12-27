# ASS — Detail Teknis

Dokumen ini menjelaskan arsitektur, kontrak data, dan alur internal plugin Autonomous Swarm Studio (ASS).

## 1. Arsitektur

```
Conversation (DSH)
   │  tool call
   ▼
Host plugin (index.js)
   ├─ tool  run_autonomous_swarm_studio ──────────────┐
   ├─ engine swarm (SwarmEngine)                      │
   │    Lead plan → members (waves, workspace proyek) │
   │    → Lead review → QA (perintah nyata) → fix      │
   │    → checkpoint/rollback git, store JSON          │
   └─ webServer routes: /ass/state, /ass/control,      │
         /ass/rollback                                 │
                                                       ▼
Web client (client.js)
   ├─ tab sidebar kanan "ass-war-room"  ◄── state polling 1,2 dtk
   └─ watcher shell.overlay (auto-open saat status aktif, 1,5 dtk)
```

Semua state misi hidup di proses Host per `sessionId`; client hanya membaca snapshot via HTTP dan mengirim kontrol lewat route. State terakhir dipersist ke store sehingga tab menampilkan riwayat setelah reload.

## 2. Kontrak Tool

Nama: `run_autonomous_swarm_studio` (host: independent).

Input:

```jsonc
{
  "mission_objective": "string (wajib)",
  "context_from_chat": "string (opsional)"
}
```

Perilaku:

- Sesi dicari dari `exec.agent.session.id`; `cwd` via `resolveCwd(ctx, sessionId)` (sessions/workingDirectory/header.cwd/snapshot.header.cwd/process.cwd).
- Route model via `resolveModelRoute(ctx, sessionId, exec)`: `exec.agent.model.current()` → agents/`currentInitiator` → `agentDefaultModel.currentSelection()`; harus ada `provider` + `model`, else error `ASS: route model LLM sesi tidak ditemukan (pilih default model dulu).`
- Menolak (error) jika misi sesi yang sama masih `PLANNING`/`RUNNING`: `ASS: masih ada misi aktif (<runId>) ...`.
- Selama misi berjalan tool tidak resolve; hasil akhir adalah `buildReport()`.

Hasil (objek laporan):

`ok (status==='DONE'), status, verdict (PASS|FAIL|UNKNOWN), missionId, objective, summary (≤6000), qa {verdict, round, report (≤5000)} | null, members [{name,title,role,status,task,summary (≤900),files (≤30),toolCalls,turns}], files (≤80), checkpoints (10 terakhir), githubUrl, tokens, turns, warRoomMessages, elapsedMs, error, workspace (relatif), tabKind: 'ass-war-room'`.

Render output tool: Mission ID, Status|QA verdict|Tokens|Turn, summary, Files (≤40), QA report (≤2500), 3 checkpoint terakhir, GitHub, error, plus hint membuka tab ASS.

## 3. Mesin Swarm (`SwarmEngine`)

Status: `IDLE → PLANNING → RUNNING → DONE | NEEDS_REVIEW | ERROR | ABORTED`. `NEEDS_REVIEW` dipakai saat budget token habis atau gate/QA belum lolos.

Batas konstan:

| Parameter | Nilai |
| --- | --- |
| `maxConcurrency` | 3 |
| `maxWaves` | 12 |
| `maxRounds` | 3 |
| `MAX_MEMBERS` | 24 |
| `maxTokensBudget` | 350000, lalu adaptif `150000 + 100000 × jumlah task` (maks 750000) |
| `MAX_WAR_MESSAGES` | 250 |
| `MAX_LOGS` | 20 (per agen) |

Alur `run()`:

1. `checkpoint('sebelum misi')` — commit Git (allow-empty) di root proyek.
2. `planMission()` — Lead menghasilkan JSON `{approach, risks, tasks[{id,title,description,role,depends_on}]}`; fallback plan bila parse/gagal.
3. `addMember` per task — nama unik, workspace = root proyek (relatif `member.workspace`), status `pending`. Setelah rencana terbentuk, budget menyesuaikan jumlah task.
4. Loop ronde 1..`maxRounds`:
   - War Room `— Round n/maxRounds: Lead review —` lalu `runLeadReview` (Lead memeriksa deliverable nyata, boleh `spawn_specialist`, `finish_task` tanpa FIX = selesai).
   - `runWaves()` — batch task yang dependency-nya selesai (maks 3 paralel), maks 12 wave. Tiap anggota:
     - `buildMemberPrompt` (brief, rencana, pesan War Room terkait, inbox); workspace root `${this.cwd}`.
     - `runAgentTurn` — loop LLM dengan tools; `thinking` di-stream ke `member.thinking` (≤7000 char), dipotong & dibersihkan setelah turn selesai; hanya output akhir dibagikan. Timeout per panggilan LLM 180 dtk.
       - Untuk agen penulis (`isWriter`), `done` hanya sah lewat `finish_task`. Balasan teks tanpa tool-call di-nudge maksimal sekali (bila `finish` length/max/token, token cap dinaikkan); streak kedua menandai agen `error`. Loop yang habis tanpa `finish_task` juga menjadi `error`.
     - Output dibatasi 6000 char, pesan 3500 char, hasil tool 12000 char.
     - `setMemberDeps` retry otomatis sekali bila status `error`.
     - Setelah wave: `checkpoint('setelah wave')`.
   - Acceptance gate deterministik (`runAcceptanceGate`) dijalankan lebih dulu; bila FAIL, auditor LLM dilewati dan gate FAIL menjadi verdict ronde.
   - War Room `— Round n/maxRounds: QA audit —` lalu `runQa` (bila gate belum gagal).
     - QA wajib menjalankan perintah verifikasi nyata (`workspace_io` action `run`) dan membaca file; tidak boleh percaya ringkasan; memberi `VERDICT: PASS|FAIL` + `FIX: <agen>: <instruksi>`.
      - Verdict efektif: `FAIL` bila ada agen penulis `error` atau gate/QA FAIL; `PASS` bila agen penulis tidak ada yang error, gate PASS, dan QA tidak FAIL; selain itu mengikuti QA. `PASS` → selesai (`verdict = PASS`).
     - FAIL → `applyFixes` mengirim instruksi ke anggota penulis terkait, `runWaves` ulang, `checkpoint('round n: perbaikan dari QA')`.
     - Ronde mencapai `maxRounds` → berhenti.
5. `finalSummary()` — ringkasan akhir LLM (fallback draft bila error).
6. `status = DONE` bila verdict PASS, `NEEDS_REVIEW` bila budget habis atau gate belum lolos, `ABORTED` bila `abort()`, `ERROR` bila exception. `verdict` fallback `UNKNOWN`, `finishedAt`, `report=buildReport()`, `persistSession()`, `history.unshift()`, `saveStore()`, `resolveDone(report)`.

Kontrol engine: `pause()` set `paused=true`; `resume()` resolve penantian pause; `waitIfPaused()` dipanggil di antara langkah; `abort(reason)` abort internal + lepas pause. Status tetap `RUNNING` saat pause. `rollback(sha)` menolak sha tak dikenal, menghapus file yang ditambahkan setelah sha, `git restore --source sha --staged --worktree -- .`, `git clean -fd -- .`, lalu refresh files.

## 4. Agent Tools Internal

Tool yang tersedia bagi agen misi (bukan tool global DSH):

| Tool | Fungsi |
| --- | --- |
| `finish_task` | Member menandai tugas selesai: `summary`, `artifacts` (maks 30), `confidence` 0–100. Untuk QA, summary WAJIB diawali `VERDICT: PASS` atau `VERDICT: FAIL` + baris `FIX: <nama member>: <instruksi>`. |
| `workspace_io` | `action` enum `read`/`write`/`list`/`run` (alias `shell`/`exec` diterima). Path relatif root proyek; `write` memakai `content_or_command`/`content` (maks 2 MB per file); `run` menjalankan shell (timeout 60 dtk, maxBuffer 1 MB). `../` dan path absolut ditolak. Menambah `member.files`/`engine.files`, log kind `file`/`terminal`. |
| `chat_group` | Menulis pesan ke War Room: `message`/`text`, `mention_agent`, `reply_to_id`, `kind`. |
| `peer_audit` | Menjalankan `verification_cmd` via `runCommand`, mencatat `{ts,target,passed,command,exitCode,notes}`, mengirim pesan ke inbox agen lain. Item terakhir di snapshot (≤5). Tidak bisa membaca thinking. |
| `spawn_specialist` | Tersedia untuk semua agen (termasuk Lead): `role_name` (enum `WRITER_ROLES`: engineer, backend, frontend, designer, integration, verifier, security, devops, docs, researcher), `specialty_description`, `assigned_task`; menambah anggota `isWriter` status `pending` (maks 24). |

## 5. Media Antar-agen

- **War Room** (`messages[]`, maks 250; snapshot 150 terakhir): `{ seq, ts, name, role, kind, text, ...extra }`; `kind` mis. `progress`, `message`, `done`, `error`, `system`, `plan`, `final`.
- **Inbox member**: pesan langsung ditambahkan oleh `peer_audit`/fix; snapshot `inbox` (jumlah) + `inboxItems` (6 terakhir).
- **Thinking**: `member.thinking` hanya di memory engine + snapshot (≤6000 di snapshot), dikosongkan setelah turn selesai, tidak pernah masuk prompt agen lain (hanya `member.output` setelah selesai).
- **Notices**: `{ts,text}` ≤500 char, snapshot 5 terakhir.

## 6. Checkpoint & Rollback Git

- `checkpoint(label)`:
  - `git init` bila belum repo; `.git/info/exclude` ditambah `.ass/`.
  - `.git/info/exclude` juga diisi daftar `ASS_HEAVY_EXCLUDES`: `.gradle-home/`, `.gradle/`, `.kotlin/`, `.cxx/`, `.externalNativeBuild/`, `.dart_tool/`, `node_modules/`, `__pycache__/`, `.venv/`, `.cache/`, `.turbo/`, `.next/`, `.nuxt/`, `coverage/`, `target/`, `dist/`, `out/`, `**/build/`, `.idea/`, `*.apk`, `*.aab`, `*.jar`, `*.aar`, `*.zip`, `*.tar.gz`, `*.tgz`, `*.iso`, `*.img`, `*.mp4`, `*.mov`.
  - Sebelum `git add`, daftar untracked (`git ls-files -o --exclude-standard -z`) dicek: bila ada file baru >5 MB (`MAX_CHECKPOINT_FILE_BYTES`) checkpoint dilewati + notice.
  - `git add -A -- .` lalu cek `git diff --cached --numstat`: bila total baris ditambah >50 MB (`MAX_CHECKPOINT_BYTES`) atau >2000 file (`MAX_CHECKPOINT_FILES`), index di-reset dan checkpoint dilewati + notice.
  - `git commit -m "ass-checkpoint: <label>" --allow-empty` (pathspec `.`).
  - Misi baru ditolak (tool & `/ass/control launch`) bila ruang disk <200 MB (`statfsSync`).
  - Mencatat `{sha,label,at}`; snapshot menyimpan 12 checkpoint terakhir (`lastCheckpoint` = terbaru).
- `rollback(sha)` — lihat §3. Rollback lewat route: bila misi aktif → `engine.abort('rollback darurat')` dan tunggu status bukan `PLANNING`/`RUNNING` (maks 12 dtk; lewat itu 504 `agen belum berhenti dalam 12 detik; rollback dibatalkan, coba lagi`).
- `githubUrl` dideteksi dari remote `origin` dan dinormalisasi ke https.
- `git.files` dari `git status --porcelain` (snapshot files ≤80).

## 7. Penyimpanan

- Data plugin: `${DSH_HOME:-~/.dsh}/ass/store.json` — `{ version:1, sessions:{ [sessionId]:{ts,state:snapshot} }, history:[...] }`.
- Maks 8 sesi terakhir dan 25 riwayat. History entry: `{runId,sessionId,ts,status,verdict,objective (≤400),summary (≤4000),files (≤60),members[{name,title,status}],checkpoints (10),githubUrl,tokens,elapsedMs}`.
- Penyimpanan atomik (temp + rename); store korup → kosong.
- API key/secret: plugin hanya memakai route LLM sesi DSH (tidak menyimpan API key sendiri).

## 8. HTTP Routes

Di-register via `ctx.webServer.register` dengan fence same-origin lokal (`localSameOrigin` / `localSameOriginNode`). `/ass/control` dan `/ass/rollback` memakai handler Node `(req,res)`.

### GET `/ass/state?sessionId=<id>`

- 403 `forbidden` bila lintas origin; non-GET 405; tanpa `sessionId` 400 `sessionId required`.
- Ada engine → `{ok:true, state: engine.snapshot()}`.
- Tidak ada → `{ok:true, state: stored?.state || emptyState(sessionId, resolveCwd(ctx,sessionId)), history: [...] (maks 8)}`.

### POST `/ass/control`

Body `{ sessionId, action, ... }`.

| action | Syarat | Hasil |
| --- | --- | --- |
| `pause` | ada misi aktif (else 404 `tidak ada misi untuk sesi ini`) | `{ok:true,paused:true,state}` |
| `resume` | ada misi aktif | `{ok:true,paused:false,state}` |
| `message` | `text` wajib (400); misi aktif (else 409 `tidak ada misi aktif; gunakan action=launch untuk memulai`) | `{ok:true,state}` — instruksi masuk inbox/turn berikutnya |
| `launch` | `objective` wajib (400 `objective required`); tidak ada misi aktif (else 409 `masih ada misi aktif untuk sesi ini`) | menjalankan `SwarmEngine.start`, `{ok:true, runId, state}` |

Action tak dikenal → 400 `action tidak dikenal (pause|resume|message|launch)`.

### POST `/ass/rollback`

Body `{ sessionId, sha }`. 404 bila tidak ada misi; abort misi aktif dulu (12 dtk); `engine.rollback(sha)` → 200 `{ok:true,...}` atau 400 `{ok:false,error}`.

## 9. Skema Snapshot

```jsonc
{
  "sessionId": "s1",
  "runId": "ass-<timestamp>-<rand>",
  "status": "IDLE|PLANNING|RUNNING|DONE|ERROR|ABORTED",
  "phase": "Idle|Plan|Eksekusi wave|Integrasi & review|QA & Audit|Selesai|Gagal",
  "round": 1, "maxRounds": 3,
  "objective": "...", "chatContext": "...", "verdict": "PASS|FAIL|UNKNOWN|''",
  "error": "", "paused": false, "model": {"provider":"...","model":"..."},
  "workspace": ".", "projectName": "proj",
  "createdAt": 0, "updatedAt": 0, "finishedAt": 0,
  "assay": {"agents":2,"busy":0,"tokens":1234,"inputTokens":0,"outputTokens":0,"turns":5},
  "members": [{
    "id":"m1","name":"Engineer-2","title":"...","role":"engineer",
    "status":"pending|working|done|error",
    "task":{"id":"...","title":"...","description":"... (≤500)"},"dependsOn":[],
    "workspace":"...relatif...","files":[],"toolCalls":0,"turns":1,
    "output":"... (≤1800)","thinking":"... (≤6000)","thinkingAt":0,
    "inbox":0,"inboxItems":[],"isWriter":true,"confidence":80,
    "artifacts":[],"audits":[],"logs":[{"ts":0,"kind":"file|terminal","text":"..."}]
  }],
  "plan": {"approach":"","risks":[],"tasks":[]},
  "messages": [{"seq":1,"ts":0,"name":"Name","role":"...","kind":"...","text":"..."}],
  "checkpoints": [{"sha":"...","label":"sebelum misi","at":0}],
  "lastCheckpoint": {"sha":"...","label":"...","at":0},
  "git": {"isRepo":true,"files":[],"githubUrl":""},
  "qa": {"verdict":"PASS","round":1,"report":"... (≤5000)"},
  "notices": [{"ts":0,"text":"..."}],
  "finalSummary": "... (≤6000)", "report": "...", "files": ["..."],
  "history": [], // hanya bila disertakan route
  "tabKind": "ass-war-room",
  "empty": false
}
```

`emptyState` (belum ada misi): `{sessionId,projectName,workspace,paused:false,lastCheckpoint:null,empty:true,status:'IDLE',phase:'Belum ada misi',assay{agents,busy,tokens,turns},members:[],messages:[],checkpoints:[],files:[],notices:[],git:{isRepo:false,githubUrl:''},tabKind:'ass-war-room'}`.

## 10. Client UI

- Registrasi tab: `sidebarRightTabs.register({ id:'ass-war-room', kind:'ass-war-room', keepMounted:true, priority:'extension', title:()=> 'ASS', guide:[...] })`.
- Slot body: `sidebar.right.pane.tab` key `ass-war-room`, inject `(sessionId) => ({ sessionId })`.
- Slot judul: `sidebar.right.pane.tab.title`.
- Watcher: slot `shell.overlay` (render `null`), membaca sesi aktif dari `ctx.sessions.list` (`useSyncExternalStore`), polling `/ass/state` tiap 1,5 dtk, memanggil `sidebarRight.openTab('ass-war-room')` (fallback `openContent`) sekali per `runId` saat status `PLANNING`/`RUNNING`.
- Body polling `/ass/state` tiap 1,2 dtk (dilewati saat request sebelumnya belum selesai). Data: header status/fase/ronde/model/elapsed/chip assay, banner notice/flash/error, plan (details), roster anggota, detail anggota terpilih (log, output, thinking, artefak, confidence, audit, inbox), feed War Room auto-scroll, laporan QA (details), ringkasan akhir, checkpoint + tombol rollback, link GitHub.
- Kontrol UI: tombol Launch (idle) / Send (misi aktif → `action:'message'`) memakai `POST ass/control`; Pause/Resume saat misi aktif; tombol Rollback per checkpoint dengan konfirmasi lalu `POST ass/rollback`; error/flash ditampilkan.
- Transport memakai resolusi relatif terhadap `document.baseURI` agar tetap benar di bawah prefix reverse-proxy.
- Gaya memakai CSS variable-safe (tidak hardcode tema), di-inject sekali ke `<head>` dengan id `ass-war-room-style`.

## 11. Penanganan Kesalahan

- Error LLM/timeout 180 dtk → status `ERROR`/`ABORTED`, `report` tetap dibuat, engine di-resolve, notice + pesan error di War Room.
- QA FAIL dengan fixes → ronde perbaikan sampai `maxRounds`; setelah itu `verdict` apa adanya, laporan menyatakan FAIL/UNKNOWN.
- `applyFixes` hanya menarget anggota penulis yang relevan; tidak ada goal-loop tanpa akhir.
- Route menolak body non-JSON (400), aksi tak dikenal (400), sesi tanpa misi (404/409 sesuai aksi).
- Rollback hanya ke sha yang tercatat; abort misi aktif dulu.

## 12. Verifikasi

- `node --check index.js` dan `node --check client.js` valid.
- Route live dicek: `GET /ass/state?sessionId=smoke-test` → `{ok:true,state:{...empty:true...}}`; `POST /ass/control` `{action:'pause'}` tanpa misi → 404 `tidak ada misi untuk sesi ini`; `{action:'launch'}` tanpa objective → `{ok:false,error:'objective required'}`.
- Belum diverifikasi: smoke test engine dengan LLM palsu, misi nyata end-to-end, interaksi UI (auto-open, Launch/Pause/Message/Rollback) di browser.
- Verifikasi manual di DSH: install bundle, reload Web GUI, jalankan misi nyata, cek auto-open + refresh + rollback.

## 13. Titik Perluasan

- Timeout/limit per engine (konstanta `SwarmEngine`).
- `ROLE_TITLES` untuk label peran.
- `resolveModelRoute` bila ingin model khusus misi.
- Slot UI baru (mis. tab setting) tinggal registrasi di `apply` client.
- Skill agen: `.dsh/skills/autonomous-swarm-studio/SKILL.md` — perbarui bila kontrak tool/route berubah.
