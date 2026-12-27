# Autonomous Swarm Studio (ASS)

Plugin **DeepSeek Harness (DSH)** untuk menjalankan satu misi dengan swarm agen otonom: Lead menyusun rencana, tim spesialis bekerja langsung di workspace proyek, War Room tampil sebagai tab sidebar kanan, setiap wave di-checkpoint ke Git, dan auditor QA independen memverifikasi hasil lewat perintah nyata sebelum misi dinyatakan selesai.

![ASS War Room di sidebar DeepSeek Harness](docs/screenshot.png)

## Fitur

- **Tool `run_autonomous_swarm_studio`** — satu panggilan dari percakapan berisi `mission_objective` (opsional `context_from_chat`).
- **Anti selesai palsu** — agen penulis hanya berstatus `done` setelah memanggil `finish_task`; balasan teks tanpa tool-call akan dinudge/ulang, dan agen yang tetap gagal memaksa misi berstatus `NEEDS_REVIEW`, bukan `DONE`.
- **Lead planner adaptif** — menyusun DAG `{ approach, risks, tasks[] }` dengan dependency; fallback ke rencana cadangan bila JSON tidak valid.
- **Workspace bersama** — agen menulis langsung di root proyek sesi. Path relatif wajib; `..` dan path absolut ditolak. Ada baseline file, daftar artefak, dan log per agen.
- **Menulis file yang andal** — `workspace_io` `action=write`/`append` menerima hingga 2 MB per operasi; agen dilarang memakai heredoc untuk menulis file (perintah shell dibatasi 12.000 karakter).
- **War Room live** — tab `ASS` di sidebar kanan berisi status/fase/ronde/token, roster agen, rencana, feed diskusi, detail agen (output, hidden thinking setelah turn selesai, log, artefak, audit, inbox), laporan QA, ringkasan akhir, checkpoint + tombol rollback.
- **Auto-open** — watcher membuka tab `ASS` otomatis saat misi berjalan; memperbarui sesi aktif lewat API sidebar, bukan menebak dari daftar sesi.
- **Kontrol penuh** — pause/resume, kirim instruksi manual ke swarm, launch misi baru dari UI, dan rollback ke checkpoint mana pun.
- **Checkpoint Git aman disk** — sebelum misi, tiap wave, dan tiap perbaikan QA. Cache/build/dependency umum dikecualikan otomatis; checkpoint dilewati bila file baru >5 MB, total staged >50 MB, atau >2000 file.
- **QA gate-first + auditor independen** — acceptance gate deterministik mengecek file dan perintah verifikasi; bila lolos, auditor QA tetap harus menjalankan verifikasi nyata, membaca file, lalu memberi `VERDICT: PASS|FAIL` + `FIX: <agen>: <instruksi>`. `FAIL` memicu ronde perbaikan hingga `maxRounds`.
- **Hidden thinking** — `reasoningEffort` route sesi dipertahankan untuk semua panggilan agen, dan `thinking` hanya ditampilkan setelah turn selesai; tidak pernah dikirim ke prompt agen lain.
- **Adaptif, tidak boros** — budget token menyesuaikan jumlah task (150k + 100k/task, maks 750k). Budget habis atau gate gagal berhenti sebagai `NEEDS_REVIEW`, bukan `DONE` palsu.

## Instalasi

Prasyarat: DSH dengan dukungan plugin bundle (Web GUI + host plugin aktif).

```bash
git clone https://github.com/Ikyletwar/dsh-ass-plugin.git
dsh plugin install ./dsh-ass-plugin
```

Setelah aktif, reload halaman Web GUI. Alternatif: Developer → Plugins → Install local bundle di DSH.

> Plugin ini memakai route LLM milik sesi DSH dan tidak menyimpan API key sendiri.

## Cara pakai

1. Minta agen menjalankan misi lewat tool `run_autonomous_swarm_studio`:
   ```json
   {
     "mission_objective": "Bangun REST API todo sederhana beserta tesnya",
     "context_from_chat": "Gunakan Node.js tanpa dependensi eksternal."
   }
   ```
2. Tab **ASS** terbuka otomatis di sidebar kanan (atau buka manual dari tombol `+` tab).
3. Pantau roster, feed War Room, dan checkpoint. Klik kartu agen untuk detail.
4. Gunakan **Pause/Resume**, kirim instruksi manual, atau **Rollback** per checkpoint bila perlu.
5. Saat `DONE`, baca laporan QA + ringkasan akhir. Status `NEEDS_REVIEW` berarti ada gate/budget yang belum terpenuhi.

## Status misi

| Status | Arti |
| --- | --- |
| `DONE` | Gate acceptance `PASS` dan auditor QA `PASS` |
| `NEEDS_REVIEW` | Budget token habis atau hasil belum lolos gate |
| `ERROR` / `ABORTED` | Misi gagal / dihentikan |

## Endpoint host

| Method | Path | Fungsi |
| --- | --- | --- |
| GET | `/ass/state?sessionId=<id>` | Snapshot state misi (atau state kosong + riwayat sesi) |
| POST | `/ass/control` | Body `{ sessionId, action }`: `launch` (+`objective`, opsional `context`), `pause`, `resume`, `message` (+`text`) |
| POST | `/ass/rollback` | Body `{ sessionId, sha }` — rollback workspace ke checkpoint (meng-abort misi aktif dulu) |

Semua route memakai penjaga same-origin lokal; tidak ada autentikasi tambahan.

## Batas & keamanan

- `maxConcurrency` 3, `maxWaves` 12, `maxRounds` 3, `MAX_MEMBERS` 24.
- Budget token default 350k; setelah rencana dibuat menjadi `150k + 100k × jumlah task` (maks 750k).
- Satu misi aktif per sesi; `launch` ditolak bila masih aktif; `message` ditolak (409) bila tidak ada misi aktif.
- Rollback ke sha yang tidak tercatat ditolak; rollback saat misi aktif akan meng-abort misi dulu.
- Output tool agen dipangkas (12k), output anggota (6k), thinking (7k), log per agen (20 entri), pesan War Room (250), notice (500 char).
- **Pengaman disk:** checkpoint mengecualikan `.gradle*`, `node_modules`, `build`, `dist`, `*.apk`, `*.jar`, `*.zip`, dll. lewat `.git/info/exclude`; menolak checkpoint dengan file baru >5 MB, staged >50 MB, atau >2000 file. `workspace_io` write/append maks 2 MB per operasi. Misi baru ditolak bila ruang disk <200 MB.
- `thinking` tidak pernah masuk prompt agen lain; hanya hasil akhir yang dibagikan.

## Struktur

```text
ass-plugin/
├── index.js           # host: tool, engine swarm, planner, gate QA, checkpoint, route
├── client.js          # web: tab sidebar War Room + watcher auto-open
├── cordis.patch.yml   # entri bundle
├── locale/*.json      # label i18n (en/id)
├── icon.svg
├── package.json
├── README.md
├── docs/
│   ├── DETAIL.md      # detail teknis lengkap
│   └── screenshot.png # tangkapan layar War Room
└── .gitignore
```

Dokumentasi teknis lengkap ada di [docs/DETAIL.md](docs/DETAIL.md).

## Lisensi

Belum ditentukan — hubungi pemilik repo bila ingin memakai atau mendistribusikan ulang.
