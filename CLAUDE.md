# CLAUDE.md

คู่มือสำหรับ Claude Code (และคนในทีม) เวลาแก้โปรเจกต์นี้ อ่านคู่กับ [README.md](README.md)

## โปรเจกต์คืออะไร

NetMonitor: เว็บเฝ้าระวังอุปกรณ์เครือข่ายและ AP ของคณะ เป็นโครงงานพิเศษ (ปริญญานิพนธ์) สาขา INET
ขอบเขตงานอ้างอิงจากเอกสาร **ทก.01 ฉบับที่ผ่านการพิจารณาแล้ว** ฉบับข้อความอยู่ที่ [docs/tk01.md](docs/tk01.md)
ข้อ 2.3 (2.3.1–2.3.11) ทุกฟีเจอร์ต้องตรงกับข้อในเอกสารนี้
(ฉบับแก้ไขเพิ่ม: อุณหภูมิ 2.3.1.5, Topology ถึงชั้น Access + หมายเลขพอร์ตบนเส้น 2.3.4.1/2.3.4.3,
ตำแหน่ง AP ตามชั้น 2.3.5.1.2, Template / กำหนด VLAN ให้พอร์ต 2.3.8.3–2.3.8.4 และเงื่อนไขแจ้งเตือนทั้งหมด 2.3.11)

**เวอร์ชัน 2 = ต่อกับอุปกรณ์จริงแล้ว:** มี backend ใน `server/` ดึงข้อมูลผ่าน SNMP v2c/v3 จริง
เก็บใน MongoDB ผ่าน Prisma ไม่มี mock data และไม่ใช้ `localStorage` เก็บข้อมูลอุปกรณ์อีกแล้ว
(เหลือแค่ธีม ภาษา และชื่อผู้ใช้/อีเมลที่ติ๊ก "จดจำ" ไว้; JWT อยู่ใน sessionStorage ปิดแท็บ = ออกจากระบบ) — ทก. ข้อ 2.7.1.5–2.7.1.7 ยังบรรยาย V1 (UI + Mock Data, ยังไม่มี Express) ซึ่งเก่ากว่าโค้ดแล้ว
**รับ Syslog UDP 514 ทำแล้ว** (ทก. 2.3.7.4, `server/src/services/syslog-listener.ts`): รับเฉพาะ IP ของอุปกรณ์/AP ที่ลงทะเบียน,
เขียนเป็นชุดทุก 1 วินาที, เวลาที่เก็บ = เวลาที่รับ (นาฬิกาอุปกรณ์ในแล็บมักผิด), ตั้งพอร์ตด้วย `SYSLOG_PORT` (Linux ต้องใช้ 5514 หรือให้สิทธิ์ bind), สถานะอยู่ที่การ์ด Collector หน้าตั้งค่า
**ดึง Config ผ่าน SSH ทำแล้ว** (ทก. 2.3.8.2, `server/src/services/ssh-config.ts`, `POST /api/backups/pull`): ส่งแค่ `terminal length 0`/`show running-config`/`exit`,
จำ host key ครั้งแรก (TOFU) แล้วปฏิเสธถ้าเปลี่ยน, รหัส SSH/enable ไม่ถูก serialize; ตั้ง login ที่ แก้ไขอุปกรณ์ → SSH, ปุ่มดึงอยู่หน้า สำรองข้อมูล Config
**Deploy:** VM1 Ubuntu + systemd (restart เอง) + Tailscale (SSH ระยะไกล + Funnel เปิดเว็บที่ URL ถาวรฟรี `https://netmon-web.<tailnet>.ts.net`, บริการ `netmonitor-url` ส่ง URL เข้า Telegram ทุกครั้งที่บูต)
คู่มือ `docs/deploy-vm1.md` และ `thesis/manuals/NetMonitor_Deploy_Guide.pdf`
ไม่ทำ: RUCKUS One API (แจ้งเตือนมีช่องทางเดียวคือ Telegram)

## Tech stack

| ส่วน | ที่ใช้ | อ้างอิง ทก. |
|---|---|---|
| หน้าเว็บ | React + TypeScript + Vite, Tailwind CSS (utility class ในตัว component), Recharts | 2.7.1.2–2.7.1.3, 2.10 |
| สองภาษา | `src/context/LanguageContext.tsx` (`t('key')`, th/en) | 2.3.9 |
| Backend / Collector | Node.js + Express (REST API + SSE), zod ตรวจ input, JWT | 2.4.2.3, 2.6.2 |
| ดึงข้อมูลอุปกรณ์ | SNMP v2c/v3 (`net-snmp`) สำหรับ Router/Switch/Server; ICMP ping (คำสั่ง `ping` ของ OS) สำหรับ AP | 2.3.1, 2.4.2.1–2.4.2.2 |
| ฐานข้อมูล | MongoDB 8 (replica set 1 ตัว) ผ่าน Prisma 6 — **อย่าอัปเป็น Prisma 7** (ยังไม่รองรับ MongoDB) | 2.6.2 |
| แจ้งเตือน | Telegram Bot API | 2.3.7.5, 2.3.11 |
| ทดสอบ | fake-switch (SNMP agent ปลอม), scope-check, ui-check (Chrome headless), EVE-NG (เมื่อมีเครื่อง) | 2.5.5, 2.7.1.4 |

## กฎขอบเขต: งานทุกชิ้นต้องตรงกับ ทก.01

- **ทุกงาน (ฟีเจอร์, แก้บัค, เทสต์, เนื้อหาเล่ม) ต้องอ้างข้อใน [docs/tk01.md](docs/tk01.md) ได้** ระบุเลขข้อในคำอธิบายงาน/commit (เช่น `ทก. 2.3.11.1.4`)
- งานที่ไม่มีข้อใดรองรับ = **นอกขอบเขต** ต้องถามผู้ใช้ก่อนทำ อย่าเพิ่มเองเพราะ "น่าจะดี"
- ถ้าโค้ดต่างจาก ทก. โดยผู้ใช้ตัดสินใจเอง ให้บันทึกในหัวข้อ "การตัดสินใจที่ผู้ใช้เลือกแล้ว" ด้านล่าง (เล่มต้องอธิบายเหตุผลได้)
- ตารางว่าข้อไหนทำแล้ว ไฟล์ไหน เทสต์อะไร อยู่ที่ `docs/scope-matrix.md` (ดูแลโดย agent `lead`)

## ทีม AI Agent (`.claude/agents/`)

ผู้ใช้แบ่งงานแบบ: คนหนึ่งเขียนโค้ดเป็นหลัก อีกคนทำเอกสารและทดสอบ
งานที่อยากให้ช่วยมากที่สุด: ทดสอบให้ผ่านทุกข้อ ทก., เขียนเล่มบทที่ 3–5, ทำ Syslog/SSH ที่ยังขาด, ตรวจขอบเขตและแก้บัค

| Agent | หน้าที่ | ข้อ ทก. หลัก | แก้โค้ดได้ไหม |
|---|---|---|---|
| `lead` | แตกงาน จับคู่กับข้อ ทก. ดูแล `docs/scope-matrix.md` ตรวจรอบสุดท้าย | 2.3, 2.5 | ไม่ (เฉพาะ `docs/`) |
| `backend-collector` | Express API, SNMP/ICMP poller, Alert, Telegram, Prisma | 2.3.1, 2.3.5, 2.3.7, 2.3.11 | ได้ |
| `network-integration` | Syslog UDP 514, SSH ดึง Config, นำเข้า/สำรอง Config, Template, SNMP SET พอร์ต/VLAN | 2.3.7.4, 2.3.8 | ได้ |
| `frontend` | React + Tailwind, สองภาษา, ค้นหา/กรอง, ซ่อนเมนูตามสิทธิ์ | 2.3.2, 2.3.4, 2.3.9, 2.3.10, 2.10 | ได้ |
| `tester` | เทสต์อัตโนมัติ, แผน lab EVE-NG, ผลทดสอบ + หลักฐานใน `docs/testing/` | 2.3 ทุกข้อ, 2.5.5 | เฉพาะเทสต์/เอกสารทดสอบ |
| `reviewer` | ตรวจ diff: บัค, สิทธิ์, ความลับ, กฎในไฟล์นี้ | 2.3.6, 2.3.11.2 | ไม่ (รายงานอย่างเดียว) |
| `thesis-writer` | เล่มบทที่ 3–5 ภาษาไทย ใน `thesis/manuscript/` | 2.1–2.8 | ไม่ (เฉพาะ `thesis/manuscript/`) |

ลำดับงานปกติ: `lead` แตกงาน → agent ที่รับผิดชอบทำ → `reviewer` ตรวจ → `tester` ทดสอบและเก็บหลักฐาน → `thesis-writer` สรุปลงเล่ม

## กฎอุปกรณ์จริง

- **ตอนนี้ยังไม่มีอุปกรณ์จริง** ทดสอบกับ fake-switch และเตรียมแผน EVE-NG ไว้
- เมื่อมีอุปกรณ์จริง (สวิตช์ห้องแล็บ, AP ของคณะ): **อ่านอย่างเดียว** (SNMP GET/WALK, ping)
- SNMP SET (ปิด/เปิดพอร์ต, เปลี่ยน VLAN) และ SSH เข้าอุปกรณ์จริง **ต้องได้รับอนุญาตจากผู้ใช้ทุกครั้ง** ทำได้อิสระเฉพาะกับ fake-switch (`127.0.0.x`) หรือ lab EVE-NG

## คำสั่ง

ต้องรันสองฝั่งพร้อมกัน

```bash
# MongoDB สำหรับ dev (terminal 0) ไม่ต้องติดตั้ง MongoDB: ดาวน์โหลด mongod ครั้งแรก (~740 MB) แล้วเก็บข้อมูลใน server/.mongo-data
cd server && npm run mongo:dev # replica set rs0 ที่ 127.0.0.1:27017 (DATABASE_URL ใน .env.example)

# ฝั่งเซิร์ฟเวอร์ (terminal 1)
cd server && npm run dev       # http://localhost:4000

# ฝั่งหน้าเว็บ (terminal 2)
npm run dev                    # http://localhost:3000 (proxy /api ไป 4000 ให้แล้ว)
```

ตรวจงานหลังแก้:

```bash
./node_modules/.bin/tsc --noEmit                 # type ฝั่ง frontend
./node_modules/.bin/vite build                   # build ผ่านไหม
cd server && npx tsc --noEmit -p tsconfig.json   # type ฝั่ง backend
cd server && bash scripts/smoke-test.sh          # ทดสอบ API 66 ข้อ (ต้องรัน fake-switch ก่อน, ต้องมี python ใน PATH)
cd server && node scripts/scope-check.mjs        # ทดสอบฟีเจอร์ ทก. ฉบับแก้ไข 32 ข้อ (DB ใหม่ + fake-switch 2 ตัว ดูหัวไฟล์)
cd server && node scripts/icmp-check.mjs         # สถานะ ICMP+SNMP, Alert, สิทธิ์ Viewer 81 ข้อ (API :4001 + DB + fake-switch 11621/11622 ของตัวเอง ไม่แตะ :4000)
cd server && node scripts/monitoring-path-check.mjs  # NetMonitor หลุดเองทั้งหมด = Alert เดียว 19 ข้อ (API :4003 + DB + fake-switch 11631/11632 ของตัวเอง)
cd server && node scripts/topology-links-check.mjs  # สายแยก/Port-channel/แยกลิงก์เก่าที่รวมผิด 15 ข้อ (API :4004 + DB + fake-switch 11641/11642 ของตัวเอง)
cd server && node scripts/ui-check.mjs           # เปิดทุกหน้าใน Chrome headless แล้วรายงานที่พัง
```

**`scripts/ui-check.mjs`** ขับ Chrome ผ่าน DevTools Protocol (ใช้ WebSocket ที่มีใน Node 24
ไม่ต้องลง Playwright) ล็อกอินผ่านฟอร์มจริง เดินทุก route แล้วจับ:
uncaught exception, console.error, HTTP 4xx/5xx, **คีย์แปลที่หาย** (จะ render เป็นชื่อคีย์ดิบ),
**ค่าที่ hardcode ไว้สมัยข้อมูลจำลอง** และตรวจว่าหน้าที่ role นั้นไม่ควรเข้าได้ขึ้น 403 จริง
อ่าน role จาก `/api/auth/me` เอง จึงรันเทียบได้ทั้ง 3 สิทธิ์:

```bash
node scripts/ui-check.mjs                                                  # Admin
node scripts/ui-check.mjs http://localhost:3000 <engineer-email> <pass>    # Engineer
node scripts/ui-check.mjs http://localhost:3000 <viewer-email> <pass>      # Viewer
```

ถ้าหน้าไหนพัง ใช้ `node scripts/ui-probe.mjs /ports` ดูข้อความที่ render จริงทั้งหน้า
(ใน Git Bash ต้องใส่ `MSYS_NO_PATHCONV=1` ข้างหน้า ไม่งั้น `/ports` จะถูกแปลงเป็น path ของ Windows)
ใส่ `PROBE_SCREENSHOT=shot.png` เพื่อเก็บภาพหน้าจอด้วย (`PROBE_TALL=1` = หน้าต่างสูง 2400px)
ข้อ "missing expected text: CSW1 ..." ใน ui-check คือชื่ออุปกรณ์ใน lab EVE-NG จริง ถ้าทดสอบกับ fake-switch จะขึ้นเสมอ
ข้อ "hardcoded mock value: 10.10.0.1" ขึ้นถ้า DB มีอุปกรณ์ IP นั้นจริง (หัวเว็บแสดงอุปกรณ์ต้นทาง) ไม่ใช่ค่าที่ hardcode
ทดสอบ ui-check แบบ Viewer: `KEEP=1 node scripts/icmp-check.mjs` แล้วใช้บัญชี `icmp-viewer@netmonitor.internal` / `ViewerTest-2026` (ดูหัวไฟล์)
แผน lab และผลทดสอบอยู่ที่ `docs/testing/` (`eve-ng-lab.md`, `results/`)

**ทดสอบโดยไม่มีอุปกรณ์จริง:** `cd server && node scripts/fake-switch.mjs`
สร้างสวิตช์ Cisco ปลอมที่พูด SNMP จริงบน udp/11611 แบบ C9200L-24T-4X: ทองแดง Gi1/0/1–24 + Uplink 10G SFP+ Te1/1/1–4
(Te1/1/1 ต่ออยู่และมีเพื่อนบ้าน LLDP, พอร์ต 8 มี CRC error, ถอดสายไว้บางพอร์ต, CPU เกินเกณฑ์)
เพิ่มในหน้าเว็บด้วย IP `127.0.0.1` พอร์ต SNMP `11611`
ตัวเลือก: `--ports 48` `--uplinks 4` (จำนวนพอร์ต), `--name` `--peer` `--peer-port` (เพื่อนบ้าน LLDP ของ Te1/1/1), `--temp 78` (เกินเกณฑ์อุณหภูมิ),
`--flap 6` (Te1/1/1 ขึ้น/ลงทุก 6 วิ ทดสอบ Port Down/Recovery), `--model 2960` (WS-C2960-48PST-L: Fa0/1–48 + Gi0/1–2 พร้อมค่า PoE ต่อพอร์ต)
`--bundle "Po1=Te1/1/1+Te1/1/2"` (สร้างอินเทอร์เฟซ Port-channel + ifStackTable ทดสอบการรวมสาย)
`--svi 305:10.55.10.1/24,10:10.99.3.1/24` (SVI มี IP ทำให้สวิตช์นี้เป็นเกตเวย์ของ VLAN นั้น ทดสอบ VLAN เลขเดียวกันคนละตึก)
และ vmVlan เขียนได้ (ทดสอบกำหนด VLAN)
รันสองตัว (`11611` + `11612 --name Lab-Dist-SW-01`) แล้วเพิ่มเป็น `127.0.0.1` / `127.0.0.2` จะได้เส้น Topology พร้อมเลขพอร์ต

**npm install ฝั่ง frontend ต้องใช้ `--legacy-peer-deps`** เพราะ `package.json` ปิน `esbuild ^0.25`
แต่ `vite@8` ต้องการ `^0.27 || ^0.28` (ปัญหาเดิมของโปรเจกต์ `esbuild` ไม่ได้ถูก import ที่ไหนเลย
แก้จริงคือลบออกหรือ bump เป็น `^0.28.0`)

## โครงสร้างที่ต้องรู้

### ฝั่งเซิร์ฟเวอร์ (`server/`)

- `src/snmp/oids.ts`: OID ทั้งหมดที่ใช้ แยกตาม MIB + `detectVendor()` (อ่านยี่ห้อจาก `sysObjectID`)
- `src/snmp/client.ts`: หุ้ม `net-snmp` ให้เป็น Promise **`walk()` เขียน GETBULK loop เอง ไม่ใช้ `subtree()`**
  เพราะ `subtree()` ของ net-snmp ไม่เรียก callback เลยถ้า agent ตอบ `NoSuchObject` ที่ OID เดิม
  (เจอจริงตอนลองอ่าน OID ของ PoE ที่อุปกรณ์ไม่มี) loop นี้หยุดเมื่อออกนอก subtree /
  เจอ varbind error / OID ไม่เดินหน้า / เกิน deadline
- `src/snmp/collector.ts`: `pollDevice()` อ่านทุกอย่างในหนึ่ง session **ไม่ throw** คืน `{reachable:false, error}`
  ลอง vendor MIB ก่อน แล้ว fallback เป็น HOST-RESOURCES / ENTITY-SENSOR
- `src/services/poller.ts`: รอบการดึงข้อมูล คำนวณ Mbps จากผลต่าง counter, สร้าง/ปิด Alert,
  อัปเดตสถานะโหนด Topology, ตัดข้อมูลเก่า **หนึ่งรอบต่อครั้ง** (`cycleInFlight`) ไม่งั้น delta จะเพี้ยน
- `src/routes/*.ts`: REST API แยกตามหมวด กันสิทธิ์ด้วย `requireOperator` / `requireAdmin` / `requirePermission`
- `src/services/serialize.ts`: แปลง row เป็น JSON ให้ตรงกับ `src/types/index.ts` เป๊ะ
  **BigInt ต้องไม่หลุดออกไป** (`JSON.stringify` จะ throw)
- `prisma/schema.prisma`: โครงสร้าง collection (MongoDB) แก้แล้วต้อง `npm run db:push`
  ทุก `@id` ต้องมี `@map("_id")`, ห้าม `autoincrement()` (ใช้ `@default(auto()) @db.ObjectId`), ห้าม `$queryRaw` (ใช้ `$runCommandRaw`)
  `$transaction` ใช้ได้เพราะเป็น replica set — boot จะหยุดพร้อมข้อความถ้าต่อ MongoDB แบบ standalone (`assertReplicaSet()` ใน `src/prisma.ts`)
- `scripts/sqlite-to-mongo.mjs`: ย้ายข้อมูลจากไฟล์ SQLite รุ่นเก่า (`netmonitor.db`) เข้า MongoDB ครั้งเดียว (ใช้ `node:sqlite`)
- สคริปต์เทสต์ที่เปิด API ของตัวเอง (`icmp-check`, `monitoring-path-check`) เปิด MongoDB ชั่วคราวผ่าน `scripts/lib/test-mongo.mjs`
  **ห้ามใช้ `spawnSync` ในสคริปต์เหล่านี้** — mongod เป็นลูกของ process เดียวกัน spawnSync ทำให้ pipe log ของ mongod เต็มแล้วค้างทั้งคู่

### ฝั่งหน้าเว็บ (`src/`)

- `src/services/api.ts`: ที่เดียวที่คุยกับ backend เก็บ token ในตัวแปร + `setUnauthorizedHandler`
  (401 = เด้งออกไปหน้า Login) `subscribeToEvents()` คือ SSE
- `src/context/NetworkDataContext.tsx`: โหลด `/api/bootstrap` ครั้งเดียว แล้วอัปเดตจาก SSE
  มี interval สำรองเผื่อ SSE หลุด **ทุก mutation เรียก API ก่อน แล้วจึงอัปเดต state**
  ไม่อัปเดตแบบ optimistic เพราะหน้าจอต้องไม่โชว์สิ่งที่เซิร์ฟเวอร์ปฏิเสธ
  คืนค่าเป็น `{success, error}` ให้หน้าเอาไปแสดง
- `src/context/AuthContext.tsx`: ทุกฟังก์ชันเป็น `async` แล้ว (เมื่อก่อนเป็น sync)
  `isRestoringSession` = กำลังเช็ก token กับเซิร์ฟเวอร์ `ProtectedRoute` ต้องรอค่านี้
  ไม่งั้น refresh หน้าแล้วจะเด้งออก
- `src/components/devices/snmp-fields.tsx`: ฟอร์ม SNMP + ปุ่มทดสอบ ใช้ร่วมกันทั้งตอนเพิ่มและแก้อุปกรณ์
- `src/context/LanguageContext.tsx`: คำแปล `th` และ `en` **ทุกข้อความบนหน้าจอต้องผ่าน `t('key')` และต้องเพิ่มคีย์ทั้งสองภาษา**
  ถ้าคีย์หาย หน้าจอจะโชว์ชื่อคีย์ดิบ (เคยเกิดกับ `configImportTitle`, `backupManagerTitle`)
  เช็กคีย์ที่หายด้วยการ grep หา `t(` ทั้ง `src/` แล้วเทียบกับสองบล็อกในไฟล์นี้
- `src/types/index.ts`: ชนิดข้อมูลทั้งหมด ต้องตรงกับ `server/src/services/serialize.ts`
- `tools/ssh-handler/`: สคริปต์ Windows ให้ลิงก์ `ssh://` เปิด PuTTY (ตรวจรูปแบบลิงก์ก่อนส่งให้ PuTTY เสมอ)
- **โค้ดกับเอกสารงานแยกกัน** (ผู้ใช้สั่ง 2026-12-15):
  - `docs/` = เอกสารที่โค้ด/agent/คนทำงานใช้: `tk01.md` (ขอบเขต), `deploy-vm1.md`, `vm-setup-guide.md`, `testing/eve-ng-lab.md`, `testing/lab-configs/`, `testing/test-plan.md`
  - `thesis/` = เอกสารวิชาการ/นำเสนอ: `manuscript/` (เล่ม, ที่ thesis-writer เขียน), `presentation/` (คู่มือนำเสนอ, สไลด์),
    `manuals/` (คู่มือติดตั้ง .docx/.pdf บน Ubuntu; คู่มือเก่าที่อ้างว่าเป็นภาษา C ใช้ไม่ได้กับโปรเจกต์นี้), `test-results/` (ผลทดสอบ + `evidence/` สำหรับบทที่ 4)

## ข้อตกลงในการแก้โค้ด

- **ข้อมูลอยู่ที่เซิร์ฟเวอร์:** อย่าเพิ่ม mock data หรือ `INITIAL_*` กลับมา ถ้าหน้าจอว่าง
  ให้แสดงข้อความอธิบาย (ดู `noDevicesYet`, `noTelemetryYet`) ไม่ใช่เติมตัวเลขปลอม
- **อย่าแสดงค่าที่ไม่มีที่มา:** ถ้า SNMP ตอบไม่ได้ ให้บอกตรง ๆ ว่าทำไม
  (ดู `missing` ใน `pollDevice`, `noProtocolBreakdown`, `noEffectYet`)
- **เวลา:** ใช้ `nowTimestamp()` (เวลาท้องถิ่น) ห้ามใช้ `toISOString()` ซึ่งเป็น UTC ช้ากว่าไทย 7 ชม.
  มีทั้งใน `src/context/NetworkDataContext.tsx` และ `server/src/utils/time.ts`
- **ID:** ใช้ `uid(prefix)` กัน ID ซ้ำ (ฝั่งเซิร์ฟเวอร์ใช้ `randomUUID`)
- **ความลับไม่ส่งออกจากเซิร์ฟเวอร์:** `serializeDevice` ไม่ส่ง community / auth key / priv key
  ส่งแค่ `canWriteSnmp` เป็น boolean ตอนแก้อุปกรณ์ ช่องรหัสจึงว่างเสมอ (ว่าง = ใช้ค่าเดิม)
- **กันสิทธิ์สามชั้น:** ซ่อนเมนูใน `Sidebar.tsx` + ครอบ `ProtectedRoute` ใน `App.tsx`
  + **กันที่ route ฝั่งเซิร์ฟเวอร์ด้วย** (ชั้นสุดท้ายนี้คือชั้นที่ bypass ไม่ได้)
- **ห้ามใช้ `useState` ตั้งค่าเริ่มต้นจากข้อมูลใน context:** ข้อมูลโหลดแบบ async
  ตอน render ครั้งแรก `devices`/`vlans`/`portsByDevice` ยังว่าง ค่าที่ตั้งไว้จะค้างผิดตลอด
  ต้องใช้ `useEffect` ที่มี dependency เป็นข้อมูลนั้นด้วย (เคยพลาดที่ `PortsPage` —
  หน้าพอร์ตว่างเปล่าเพราะ fallback ไปที่ id ของข้อมูลจำลองเดิม `dev-core-01`)
- **ไฟล์บางไฟล์เป็น CRLF** (เช่น `DashboardPage.tsx`, `DevicesPage.tsx`, `api.ts`, `LanguageContext.tsx`; `AccessPointsPage.tsx` เป็น LF) ถ้าแก้ด้วยสคริปต์ต้องจัดการ line ending
- **อย่าเพิ่มช่องตั้งค่าที่ไม่มีผลจริง** ผู้ใช้ขอให้ลบทุกช่องที่ไม่มีโค้ดใช้ค่า (ดูการตัดสินใจด้านล่าง)
- commit เฉพาะเมื่อผู้ใช้สั่ง, ไม่ commit `node_modules/`; ทำงานบน branch `ui-theme-topology-improvements` แล้วเปิด PR เข้า `main`
  (เครื่องนี้ไม่มี `gh` CLI ให้ส่งลิงก์ compare แบบกรอก title/body ไว้ให้ผู้ใช้กดเอง)

## สิทธิ์ผู้ใช้ (ตาม ทก. 2.3.6)

| | Admin | Engineer | Viewer |
|---|---|---|---|
| Dashboard, Topology, สถานะอุปกรณ์ | ✓ | ✓ | ดูอย่างเดียว |
| รายละเอียดอุปกรณ์ (CPU/RAM/Traffic/พอร์ต) | ✓ | ✓ | ซ่อน |
| Alerts, Ports, VLAN, Syslog, Statistics | ✓ | ✓ | ไม่เห็นเมนู + route ถูกกัน |
| สร้างอุปกรณ์จาก Config, Backup, SSH, Settings | ✓ | ✓ | – |
| ลบอุปกรณ์, Users | ✓ | – | – |

บัญชีทดสอบ: `admin@` / `engineer@` / `viewer@netmonitor.internal` รหัส `admin123` / `engineer123` / `viewer123`

## การตัดสินใจที่ผู้ใช้เลือกแล้ว (อย่าย้อนกลับโดยไม่ถาม)

- **ปุ่ม SSH ถอยไป Telnet ได้เมื่ออุปกรณ์ไม่เปิด SSH** (ผู้ใช้สั่ง 2026-12-23, ทก. ไม่มีข้อ Telnet — Router แกนกลางของคณะรับ Telnet อย่างเดียว): `tools/ssh-handler/ssh-launch.ps1` ลองต่อ TCP 22 จากเครื่องผู้ใช้ ถ้าปิดแต่ 23 ตอบจะเตือน "รหัสไม่เข้ารหัส" ก่อนเปิด PuTTY `-telnet`; ลิงก์ที่ระบุพอร์ตเองใช้ SSH อย่างเดียว; **ดึง Config (`ssh-config.ts`) ยังเป็น SSH อย่างเดียว ห้ามเพิ่ม Telnet** (เซิร์ฟเวอร์จะต้องส่งรหัสอุปกรณ์เป็นข้อความธรรมดา)
- **ค้นหาอุปกรณ์อัตโนมัติจาก LLDP/CDP** (ผู้ใช้สั่งเพิ่ม ต่อยอด ทก. 2.3.4.1/2.3.4.3, ไม่มีข้อตรงใน ทก.) ปุ่ม "ค้นหาอุปกรณ์" หน้า Topology → `POST /api/topology/discover`
  (`server/src/services/discovery.ts`): เริ่มจากอุปกรณ์ที่ลงทะเบียน อ่านตารางเพื่อนบ้านด้วย SNMP GET/WALK เท่านั้น ไล่ต่อสูงสุด 5 ชั้น ใช้ community/v3 ของอุปกรณ์ที่เจอ
  **ไม่เพิ่มอุปกรณ์เอง** ต้องให้คนติ๊กแล้วกดเพิ่ม (ผ่าน `POST /api/devices` + `copySnmpFromDeviceId` รหัส SNMP ไม่ออกไปถึงเบราว์เซอร์)
- **EtherChannel = เฉพาะพอร์ตใน Port-channel เดียวกันตามที่อุปกรณ์รายงาน** (ผู้ใช้อนุมัติ 2026-12-23 หลังเจอ Router Gi0/0/2 และ Gi0/0/3 ไปคนละสายกับ Core แต่แผนผังรวมเป็น "2 × 1 Gbps"): poller อ่านสมาชิกจาก IF-MIB `ifStackStatus` (`readBundles()` ใน collector, GET/WALK อย่างเดียว) พอร์ตที่อยู่ Port-channel เดียวกัน = ลิงก์เดียว `members` = จำนวนสาย เก็บพอร์ตเป็นรายการ "Gi3/41,Gi3/43" วาดเป็นเส้นขนาน + วงรีคร่อม; สายอื่นไปอุปกรณ์เดียวกัน = ลิงก์แยกของตัวเอง (`members` 1) วาดเยื้องข้างกัน (`PAIR_SPACING` ใน `TopologyPage.tsx`) อุปกรณ์ที่ไม่มีตาราง `ifStackTable` = ทุกสายแยก **ยกเว้นอีกฝั่งของสายรายงานว่าอยู่ Port-channel เดียวกัน** (ฝั่งใดฝั่งหนึ่งบอกก็ถือเป็นบันเดิล จำใน memory ชั่วคราว `peerBundles` ใน `services/topology.ts` ไม่งั้นสองฝั่งเขียนทับกัน) และลิงก์เดี่ยวที่ discovery สร้างไว้ก่อนหน้าสำหรับสายเดียวกันจะถูกลบทิ้ง; คู่โหนดเดียวกันมีได้หลายลิงก์ (`POST /api/topology/links` ต้องใส่ชื่อพอร์ตที่ไม่ซ้ำพอร์ตที่ใช้แล้ว ไม่งั้น 409 `LINK_EXISTS`); ลิงก์เก่าที่เคยรวมผิดจะถูกแยกเองรอบ poll ถัดไป (`syncLinksNow()` ใน `services/topology.ts`); เทสต์ `scripts/topology-links-check.mjs` เส้นแบบหักมุม/จุดหัก (`route`, `points`) ตั้งเองในโหมดแก้ไข (ผู้ใช้ขอให้ดูเหมือนแผนผัง FITM ปี 2017)
  เส้นแบบหักมุม/จุดหัก (`route`, `points`) ตั้งเองในโหมดแก้ไข (ผู้ใช้ขอให้ดูเหมือนแผนผัง FITM ปี 2017)
- **สถานะอุปกรณ์ = ICMP + SNMP** (ผู้ใช้เปลี่ยนจาก SNMP อย่างเดียว, ทก. 2.4.2.2) ping 1 ครั้งต่ออุปกรณ์ในรอบ polling เดิม ไม่มี loop แยก (2.4.6)
  ping ไม่ได้ + SNMP ไม่ได้ = Offline (Critical); ping ได้ + SNMP ไม่ตอบ = Warning `snmp_silent` (Alert Warning);
  ping ไม่ได้ + SNMP ได้ = Online ป้าย `icmp_blocked` (ไม่แจ้ง — firewall บล็อก ICMP ไม่ใช่เครื่องล่ม); `pingMs` = ICMP, `snmpMs` = เวลาตอบ SNMP
  CPU/RAM/Traffic/พอร์ตยังมาจาก SNMP; AP ใช้ ICMP อย่างเดียว (เดิมไม่เอา Syslog listener / SSH backup แต่ผู้ใช้เปลี่ยนใจ ให้ทำแล้ว ดูหัวข้อด้านบน)
- **Viewer ได้แค่ข้อมูลสถานะจาก API** (ทก. 2.3.6.2.3) ไม่ได้ CPU/RAM/Traffic/lastError — กันที่ serialize ฝั่งเซิร์ฟเวอร์ ไม่ใช่แค่ซ่อนบนหน้าจอ
  ครอบคลุม bootstrap, devices, `/:id/status` (ไม่มี rttMs), AP (`serializeAccessPointForRole`), Settings (`serializeSettingsForRole` เหลือเกณฑ์ + snmpInterval),
  `/telemetry/history` (resource ว่าง เหลือ traffic) และ SSE (ไม่ส่ง alert/syslog, ตรวจ role ซ้ำทุก heartbeat ถ้าเปลี่ยน/ระงับจะส่ง event `session` แล้วปิด)
  Viewer สั่ง poll / refresh ไม่ได้ (403)
- **กัน Alert กระพริบ:** จาก snmp_silent ต้อง ping หาย 2 รอบติดจึงแจ้ง Unreachable (ตัวนับ `pendingUnreachable` อยู่ใน memory);
  offline → snmp_silent ปิด Unreachable แบบเงียบ (`notify:false`) ส่ง "กลับมาปกติ" เฉพาะเมื่อ SNMP กลับมา;
  รอบที่ SNMP อ่านไม่ได้ไม่เขียนสถานะพอร์ต (คงค่าล่าสุดที่อ่านได้ ไม่ให้ Port Down หาย/ไม่ลง UPDOWN ปลอม)
- **NetMonitor หลุดเอง = Alert เดียว** (ผู้ใช้อนุมัติ 2026-12-09 หลังเจอ Critical 7 ตัวพร้อมกันตอนเปลี่ยน IP เครื่อง):
  รอบเต็มที่อุปกรณ์ ≥ 2 ตัวไม่ตอบทั้ง ping และ SNMP พร้อมกัน → Critical `Monitoring Path Lost` (host `NetMonitor-Core`) แทน Unreachable รายตัว
  สถานะยังบันทึกเป็น Offline ตามจริง พอติดต่อได้ ตัวที่ยังล่มจะได้ Alert ของตัวเอง (`monitoringLost` ใน poller.ts, เทสต์ `scripts/monitoring-path-check.mjs`)
- **โหนด Internet + Alert "Internet Down"** (ผู้ใช้เลือก 2026-12-17, ทก. 2.3.4.1 ชั้น ISP + 2.3.11, `services/internet-check.ts`):
  รอบเต็มทุกรอบ ping ปลายทาง `Settings.internetTargets` (null = `1.1.1.1,8.8.8.8`, ว่าง = ปิด, สูงสุด 5 IPv4) พร้อมกับอุปกรณ์ ไม่มี loop แยก
  ไม่มีตัวไหนตอบ 2 รอบติด = Critical `Internet Down` (host `Internet`) ตัวใดตอบ = ปิดพร้อมระยะเวลาที่ล่ม; ถ้า Monitoring Path Lost อยู่ จะไม่แจ้ง (สาเหตุอยู่ใกล้กว่า)
  โหนดแผนผัง id `node-internet` (type wan, ไม่มี deviceId) อยู่ **tier 0 = แถบ "1. ISP / อินเทอร์เน็ต" สูง 120px เหนือชั้น Router** (ผู้ใช้สั่ง 2026-12-17; หน้าแผนผังแสดงเลขชั้น = tier + 1 จึงเป็น 6 ชั้น: ISP / อินเทอร์เน็ต → Router → Firewall → Core → Distribution / Server → Access) แถบมีเฉพาะตอนมีโหนดนี้ เพิ่ม/ลบโหนดแล้วโหนดอื่นเลื่อนลง/ขึ้น 120px ให้ (`INTERNET_BAND_HEIGHT` ใน `services/topology.ts` ต้องตรงกับ `TopologyPage.tsx`); poller สร้าง/อัปเดต/ลบเอง; ลบโหนดนี้ในแผนผัง = ปิดการตรวจ (`internetTargets` = "", `switchInternetCheckOff()`) เปิดกลับที่หน้าตั้งค่า;
  โหนดที่เพิ่มเองชนิด "WAN / Internet" ลงชั้น 1 ด้วย (tier 0) แถบมีเมื่อ tier 0 มีโหนด `withInternetBandShift()` เลื่อนโหนดอื่นทุกครั้งที่แถบเกิด/หาย; ลากเส้นไป Router เอง
  **ไม่ทำ Warning "เน็ตช้า"** (ผู้ใช้เลือก) ping ออกตาม default route ของเครื่อง NetMonitor (VM1 ออก ens37 NAT ไม่ผ่าน RTR1)
- **Log พอร์ตจาก poller ใช้ป้าย `%NETMON-4-PORT_DOWN` / `%NETMON-5-PORT_UP`** ไม่ใช่ `%LINK-3-UPDOWN` เพราะอุปกรณ์ส่งของจริงมาทาง Syslog แล้ว
- **ฐานข้อมูล = MongoDB** (ผู้ใช้เลือก 2026-12-10 แทน SQLite; ทก. 2.6.2 เขียนแค่ "Database" ไม่ระบุยี่ห้อ) ต้องเป็น replica set เพราะใช้ transaction
- **ออนไลน์ด้วยโดเมนฟรีที่ไม่เปลี่ยน** (ผู้ใช้เลือก 2026-12-10): Tailscale Funnel (`*.ts.net`) แทนโดเมน .com ที่ซื้อ; เดิมเลือก Cloudflare Quick Tunnel แต่ URL สุ่มใหม่ทุก restart และไม่รองรับ SSE จึงเปลี่ยน; SSH ระยะไกลผ่าน Tailscale
- **ไม่มีข้อมูลจำลอง** DB เริ่มว่าง มี seed แค่บัญชี Admin (+ อุปกรณ์ตัวอย่างถ้าตั้ง `SEED_DEVICE_IP`)
- **เพิ่มอุปกรณ์ได้ 2 ทาง:** ทดสอบ SNMP ผ่าน หรือมีไฟล์ Config อย่างน้อยหนึ่งอย่าง
  (เดิมบังคับต้องมี Config — ผ่อนลงเพราะอุปกรณ์จริงที่ยืนยันตัวตนด้วย SNMP แล้ว
  ไม่ควรต้องหาไฟล์ Config มาแปะก่อน)

- **แจ้งเตือนช่องทางเดียว = Telegram** (ผู้ใช้สั่งลบอีเมล/SMTP 2026-12-10; ทก. 2.3.7.5 กำหนดแค่ Telegram) อย่าใส่อีเมลกลับเข้าระบบแจ้งเตือนโดยไม่ถาม
  **ยกเว้นรหัสลืมรหัสผ่าน** (ผู้ใช้สั่ง 2026-12-10, ทก. 2.3.6.1): ส่งอีเมลข้อความธรรมดาด้วย `services/mailer.ts` ตั้งค่า `SMTP_*` ใน `server/.env` เท่านั้น
  ห้ามคืน OTP ใน response; ไม่ได้ตั้ง SMTP = ปิดการรีเซ็ตเอง ให้ Admin รีเซ็ตแทน
  จำกัดจำนวนครั้งที่ลองผิด (`server/src/middleware/rate-limit.ts`, ใน memory, หน้าต่าง 15 นาที): ล็อกอินผิด 10 ครั้ง/บัญชี และ 50 ครั้ง/IP,
  รหัสรีเซ็ตผิด 5 ครั้ง/อีเมล, ขอรหัสรีเซ็ต 10 ครั้ง/IP → 429 `RATE_LIMITED` พร้อม `Retry-After`; restart เซิร์ฟเวอร์ = นับใหม่
  header ความปลอดภัยอยู่ที่ `middleware/security.ts` (ยังไม่มี CSP เต็ม เพราะต้องทดสอบกับ Google Fonts ในเบราว์เซอร์ก่อน)
  ตรรกะระดับความรุนแรง/คูลดาวน์/คิวส่งอยู่ใน `services/notify-policy.ts`; อีเมลที่ใช้ล็อกอิน (`User.email`) ไม่เกี่ยว ยังอยู่เหมือนเดิม
- **ไม่มีผล = ลบ:** ลบช่องตั้งค่าที่ไม่ได้ใช้ไปแล้ว: ชื่อองค์กร, Gateway IP, Timezone, นโยบาย Backup อัตโนมัติ, MFA/2FA, Slack Webhook
- **ธีมเริ่มต้น = สว่าง**, **ภาษาเริ่มต้น = ไทย**, **หน้าแรก = Login** (ไม่มี auto-login)
- **SNMP Polling เริ่มต้น 300 วินาที (5 นาที)** เพื่อลด Traffic (ตามผลสัมภาษณ์ใน ทก. 2.4.6)
- **นำเข้า Config = สร้างอุปกรณ์ใหม่** (ไม่ใช่ deploy ลงอุปกรณ์เดิม); ปุ่ม "เพิ่มอุปกรณ์" แบบกรอกมือถูกแทนด้วยปุ่มไปหน้า Backup
- **Topology ถึงชั้น Access แล้ว (ทก. ฉบับแก้ไข 2.3.4.1):** tier 5 = Access Switch (ชนิด node `edge_ap`, อุปกรณ์ประเภท Edge Switch)
- **แผนผังแบ่งแถบตามชั้น:** แต่ละชั้นมีได้หลายบรรทัด บรรทัดละ 6 ตัว (`PER_LINE`) สูงบรรทัดละ 150px
  ความสูงตั้งต้น Core ลงไป: ชั้น 1–3 = 1 บรรทัด, Distribution = 2, Access = 3 (`TIER_DEFAULT_LINES`) ชั้นที่เต็มจะงอกบรรทัดเพิ่มและดันชั้นล่างลง
  `tierBands()` มีสองที่ต้องตรงกัน: `server/src/services/topology.ts` (วางโหนด) และ `src/pages/TopologyPage.tsx` (วาดแถบ)
  สร้างอุปกรณ์จาก Config แล้ว `layoutTiers()` จัดแถวของชั้นนั้นและชั้นที่ต่ำกว่าให้อยู่กึ่งกลาง ลูกอยู่ใต้แม่ ชั้นที่สูงกว่าไม่ขยับ
  ปุ่ม "จัดเรียงตามชั้น" (โหมดแก้ไข, `POST /api/topology/auto-layout`) จัดทั้งผัง; ลากย้ายเองได้ตามเดิม
- **เลขพอร์ตบนเส้น Topology มาจาก LLDP/CDP** (`readNeighbors()` ใน collector, `syncDiscoveredLinks()` ใน `services/topology.ts`)
  แต่ละสวิตช์เป็นเจ้าของชื่อพอร์ตฝั่งตัวเอง ถ้าคนพิมพ์เลขพอร์ตเองในหน้า Topology (`discovered=false`) poller จะไม่ทับ
  poller ไม่สร้าง node เอง ต้องมีอุปกรณ์ทั้งสองฝั่งอยู่บนแผนผังก่อน
- **อุปกรณ์ Offline จำลอง:** `Dist-SW-Library` (10.10.0.4) ใส่กลับทุกครั้งที่โหลด เพื่อใช้เดโม
- **พอร์ตเสีย = สีแดง:** พอร์ต 24 (CRC) และ 36 (err-disabled) ทุกสวิตช์; ส้ม = error เล็กน้อย; เทา = ไม่ได้เสียบ
- **หน้า AP = แผนผังชั้น (ทก. 2.3.5.1.2):** อัปโหลดรูปผังชั้น (เก็บ base64 ในตาราง `Floor` ≤ 4 MB) แล้ววาง AP เป็นจุด (x,y = 0..1)
  Up/Down มาจาก **ICMP ping** ไปที่ IP ของ AP ทุกรอบ Polling (`services/ap-poller.ts`, `utils/ping.ts` เรียกคำสั่ง `ping` ของ OS
  ไม่ต้องรันเป็น root) ผู้ใช้สั่งให้ AP ใช้ ICMP อย่างเดียว ไม่มีช่อง SNMP ในฟอร์ม AP — **เป็นข้อยกเว้นเดียวของ "SNMP เท่านั้น"**
  timeout ใช้ค่า `pingTimeoutMs` ในหน้าตั้งค่า
  **ลบลิงก์ RUCKUS One ออกแล้ว** (ช่องตั้งค่า + ปุ่มในหน้า AP) ผู้ใช้บอกว่าไม่ได้ใช้ อย่าใส่กลับโดยไม่ถาม
- **ไม่แสดงรหัสผ่านผู้ใช้ในตาราง Users** (แม้แต่ Admin)
- **เลขครุภัณฑ์ (`assetNumber`) ของอุปกรณ์และ AP** (ผู้ใช้อนุมัติ 2026-12-15 แม้ ทก. ไม่มีข้อตรง ๆ — อ้าง 2.3.3 / 2.3.5.1.1 แบบเดียวกับสถานที่/ตู้แร็ค)
  คนพิมพ์เองในหน้าต่างแก้ไขอุปกรณ์ / ฟอร์ม AP, ว่าง = ไม่ได้บันทึก, ค้นหาในหน้าอุปกรณ์ได้; ไม่ส่งให้ Viewer (ตัดที่ serialize)
- **Admin ระงับสิทธิ์ผู้ใช้แทนการลบ** (ผู้ใช้สั่ง 2026-12-15; ทก. 2.3.6.2.1 เขียน "เพิ่ม ลบ แก้ไข" — ในเล่มให้อธิบายว่า "ลบ" ทำเป็นการระงับสิทธิ์)
  ไม่มี route `DELETE /api/users/:id` แล้ว ปุ่มในหน้า Users สลับ Active ↔ Suspended (`PATCH status`) ลง Event Log `%AUTH-4-USER_SUSPENDED` / `%AUTH-5-USER_REACTIVATED`
  เหตุผล: เก็บประวัติว่าใครทำอะไร (Event Log, การรับทราบ Alert, การติ๊กพอร์ตเสีย) และคืนสิทธิ์ได้ บัญชีที่ถูกระงับเข้าระบบไม่ได้, token เดิมโดน 403 ทุก API, SSE ตัดทันที
  ระงับตัวเองไม่ได้ และต้องเหลือ Admin ที่ Active อย่างน้อย 1 คน
- **สมัครสมาชิกเองได้สิทธิ์ Viewer** (ผู้ใช้สั่ง 2026-12-15, เดิมได้ Engineer) ยกเว้นคนแรกตอนยังไม่มี Admin ที่ Active จะได้ Admin
  Admin ค่อยเปลี่ยนสิทธิ์ให้ที่หน้า Users (`POST /api/auth/register` ใน `routes/auth.ts`)
- **สมัครต้องยืนยันอีเมลก่อน** (ผู้ใช้สั่ง 2026-12-15, ทก. 2.3.6.1): ปุ่ม "ส่งรหัส" → `POST /api/auth/register/send-code` ส่งรหัส 6 หลักทาง `mailer.ts`
  (เก็บ hash ในตาราง `EmailVerification` อายุ 15 นาที, ขอใหม่ได้ทุก 60 วิ, ผิดได้ 5 ครั้ง, ไม่คืนรหัสใน response) แล้ว `/register` ต้องส่ง `code` ที่ถูก
  ไม่ได้ตั้ง SMTP = ปิดการสมัครเอง (503 `MAIL_NOT_CONFIGURED`) ยกเว้นบัญชีแรกตอนยังไม่มี Admin ที่ Active (ไม่ต้องยืนยัน ไม่งั้นเครื่องใหม่ไม่มีทางได้ Admin)
  นี่คือข้อยกเว้นที่สองของ "แจ้งเตือนช่องทางเดียว = Telegram" (อีเมลใช้แค่รหัสรีเซ็ตรหัสผ่าน + รหัสยืนยันสมัคร)
- **รหัสผ่านต้องปลอดภัย** (ผู้ใช้สั่ง 2026-12-15, ทก. 2.3.6.1): ≥ 8 ตัว + ตัวพิมพ์ใหญ่ + ตัวพิมพ์เล็ก + ตัวเลข + อักขระพิเศษ
  บังคับทุกจุดที่ตั้งรหัส (สมัคร, เปลี่ยนรหัส, รีเซ็ตด้วยรหัสทางอีเมล, Admin สร้าง/ตั้งรหัสให้ผู้ใช้) ที่ `server/src/utils/password-policy.ts`
  หน้าเว็บมีรายการติ๊กถูกสด `src/components/auth/PasswordChecklist.tsx` (กติกาชุดเดียวกันใน `src/utils/password-policy.ts` ต้องตรงกัน)
  ไม่ตรวจตอนล็อกอิน บัญชีเดิม/บัญชีจาก seed (`admin123` ฯลฯ) ยังเข้าได้จนกว่าจะเปลี่ยนรหัส
- **"จดจำ" ในหน้า Login = จำแค่ชื่อผู้ใช้/อีเมล** (ผู้ใช้สั่ง 2026-12-15, เดิมคือค้างการเข้าระบบ): เก็บใน localStorage `netmonitor_remembered_identifier`
  ไม่เก็บรหัสผ่านหรือ token; token อยู่ใน sessionStorage เท่านั้น token เก่าใน localStorage ถูกลบตอนโหลดหน้า
- **Session Timeout = ตัดเมื่อไม่ได้ใช้งาน** (ผู้ใช้สั่ง 2026-12-15, ทก. 2.10.1.11): ค่า `sessionTimeoutMinutes` ในหน้าตั้งค่ามีผลจริงแล้ว สองชั้น
  หน้าเว็บ `components/layout/IdleWatcher.tsx` จับเมาส์/แป้น/scroll เตือนนาทีสุดท้าย แล้ว `endSession('idle_timeout')`; ระหว่างใช้งานส่ง `POST /api/auth/activity` ทุก ≤ 30 วิ
  เซิร์ฟเวอร์ `services/session-activity.ts` จำเวลาใช้งานล่าสุดต่อ token (ใน memory) นับเฉพาะ login, request ที่ไม่ใช่ GET และ /auth/activity — GET เบื้องหลัง/SSE ไม่นับ
  เงียบเกิน timeout + 60 วิ = 401 `SESSION_IDLE` และ token นั้นใช้ต่อไม่ได้อีก; SSE ตัดด้วย event `session` reason `idle_timeout`; restart เซิร์ฟเวอร์ = นับใหม่
  ทุก token มี `jti` สุ่ม (สองการล็อกอินในวินาทีเดียวกันจะได้ token ต่างกัน) `JWT_EXPIRES_IN` ยังเป็นเพดานสูงสุด
- **Alert มี 3 ระดับ** (Critical/Warning/Info) ส่วน Syslog ใช้ระดับตาม RFC 5424 ตั้งใจให้ต่างกัน
  ทก. ฉบับแก้ไขเขียนแค่ Warning/Critical แต่ผู้ใช้เลือกเก็บ Info ไว้ (ใช้กับ Recovery / แจ้งเข้าสู่ระบบ)
- **เกณฑ์แจ้งเตือนอยู่ในตาราง Settings** (`cpuThreshold` `ramThreshold` `tempThreshold` `portUtilThreshold` `vlanTrafficThresholdMbps`)
  แก้ได้ในหน้าตั้งค่า poller อ่านทุกรอบ ค่าใน `.env` (`CPU_ALERT_THRESHOLD`/`RAM_ALERT_THRESHOLD`) ใช้แค่ตอนสร้างแถว Settings ครั้งแรก
- **อุณหภูมิ: เกณฑ์ = Warning, เกณฑ์ +20°C = Critical** (ผู้ใช้เลือก 2026-12-17 เดิม +10°C) เช่น ตั้ง 70 → 70–89 Warning, ≥ 90 Critical
- **Alert ที่เปิดอยู่แล้วแย่ลง = ยกระดับ** (ผู้ใช้สั่ง 2026-12-17, `escalateAlert()` ใน `services/alerts.ts`): Warning → Critical ใช้แถวเดิม เปลี่ยนระดับ/ข้อความ,
  กลับเป็น active ถ้าเคยรับทราบ และส่ง Telegram ทันทีโดยข้ามคูลดาวน์ ใช้กับทุกหมวดที่มีสองระดับ (อุณหภูมิ, CPU/RAM, ทราฟฟิกพอร์ต)
- **Alert ระดับพอร์ต/VLAN ใช้ฟิลด์ `subject`** (เช่นชื่อพอร์ต) กันซ้ำด้วย deviceName+category+subject ทำให้สองพอร์ตหลุด = สอง Alert
- **Port Down/Recovery แจ้งเฉพาะ "พอร์ตเชื่อมต่อ":** มีเพื่อนบ้าน LLDP/CDP, อยู่ปลายเส้น Topology หรือติ๊ก `monitored` ในหน้าพอร์ต
  พอร์ตเครื่องผู้ใช้ไม่แจ้ง (ไม่งั้นปิดคอมตอนเย็น = Alert วิกฤตทุกวัน) แต่ทุกการเปลี่ยนสถานะยังลง Event Log
- **ผู้ใช้ทุกบัญชีเข้าสู่ระบบ = ส่ง Telegram ทันที** (ทก. 2.3.11.2.1 เขียนแค่ Admin แต่ผู้ใช้เลือกให้แจ้งทุก role)
  ใช้สวิตช์ `notifyAdminLogin` เดิม (ชื่อคอลัมน์คงไว้ ไม่ต้อง migrate) ข้ามตัวกรองระดับและคูลดาวน์ หัวข้อข้อความบอก role
  ล็อกอินผิดและเปลี่ยนรหัสผ่านลง Event Log
- **กำหนด VLAN ให้พอร์ต = SNMP SET จริง** Cisco ใช้ `vmVlan` อื่น ๆ ใช้ `dot1qPvid` เปลี่ยนแค่ access/native VLAN ไม่แตะ trunk
- **Template Config อยู่ในตาราง `ConfigTemplate`** จัดการที่ ตั้งค่า → สำรองข้อมูล Config ถ้าตารางว่างจะใส่ 4 ตัวเริ่มต้นกลับให้
- **หน้า VLAN เป็นลำดับชั้น ตึก → ชั้น → ห้อง → VLAN → อุปกรณ์** (ข้อเสนอแนะอาจารย์) ตึก/ชั้นใช้ตาราง `Floor` ร่วมกับหน้า AP
  VLAN มี `room`, `purpose` (pc/server/ap/management/voice/other) และ `assignedBy`: manual = คนกำหนด (กฎไม่ทับ),
  rule = ตรงกฎใน `VlanRule` (ช่วงเลข VLAN / subnet ขึ้นต้น / ชื่อมีคำ ต้องตรงทุกเงื่อนไขที่ใส่ ลำดับน้อยชนะ), auto = ไม่ตรงกฎ ประเภทเดาจากชื่อ (VLAN 99 = management)
  `applyVlanRules()` (`services/vlan-placement.ts`) รันตอนบูต ตอนแก้กฎ และตอนพบ VLAN ใหม่ ยังไม่ได้ใส่แผน IP จริงของคณะ ผู้ใช้ต้องตั้งกฎเอง
- **VLAN แยกตามสวิตช์เกตเวย์** (ผู้ใช้สั่ง 2026-12-17 หลังเห็น config R101C/R330A ที่ใช้ VLAN 305 คนละ subnet, ทก. 2.3.1 / 2.3.11.1.4 / หน้า VLAN):
  หนึ่งแถว = เลข VLAN (`vlanId`) + สวิตช์ที่มี SVI แบบมี IP ของ VLAN นั้น (`deviceId`, อ่านจาก IP-MIB ipAddrTable + ชื่อ interface `Vl305`/`Vlan305` ใน `readSvis()`)
  `Vlan.id` เป็น string แล้ว (เดิมคือเลข VLAN) แถวเก่าย้ายเองตอนบูต (`migrateLegacyVlans()` → id `vlan-legacy-<เลข>`, deviceId null)
  `deviceId` null = เห็นแค่ชั้น L2 / คนเพิ่มเองไม่ผูกสวิตช์ — เกตเวย์ตัวแรกของเลขนั้นรับแถวนี้ไป (ตำแหน่งตึก/ห้องคงเดิม) ตัวถัดไปได้แถวใหม่
  พอร์ตนับเข้าแถวไหน (`vlanRowResolver()` ใน `services/vlan-owners.ts`): SVI ของตัวเอง → มีแถวเดียว → เกตเวย์ที่ใกล้ที่สุดตามเส้น Topology → แถว null
  ผลเก็บใน `memberDeviceIds` (หน้า VLAN ใช้แสดงสวิตช์/พอร์ต) Alert ทราฟฟิก VLAN ชื่อ `VLAN 305 (ชื่อ) @ <สวิตช์>`; กฎจัดตำแหน่งมีเงื่อนไข "สวิตช์เกตเวย์" (`gatewayDeviceId`) เพิ่ม
  ไม่ใส่ unique index (เอกสารเก่าไม่มีฟิลด์ใหม่ db push จะล้ม) กันซ้ำในโค้ด + discovery ทำทีละตัว (`discoveryChain`); กำหนด VLAN ให้พอร์ตยังใช้เลข VLAN
- **Alert แสดงภาษาไทยได้:** ใช้ฟิลด์ `categoryTh` / `messageTh` ผ่าน `alertText(alert, lang)`

## สิ่งที่เปลี่ยนตอนต่อ backend (รอบล่าสุด)

- ลบข้อมูลจำลองทั้งหมด: `INITIAL_DEVICES/PORTS/VLANS/ALERTS/SYSLOGS/APS`, `OFFLINE_DEMO_*`,
  `generateSwitchPorts`, `generateMockSha256`, `fluctuate`, `randomMac`
- ลบปุ่มสลับสิทธิ์ใน Header และปุ่ม quick-login ในหน้า Login (สิทธิ์มาจากบัญชีจริงแล้ว)
- ลบตัวเลขที่ไม่มีที่มา: "96.4% NOMINAL", "BGP 2/2 Established", "Peak 8.6 Gbps",
  กราฟแยกโปรโตคอล และตาราง Top Talkers ปลอมในหน้า Statistics
- กราฟ Dashboard/Statistics อ่านจาก `/api/telemetry/history` (ตาราง `TelemetrySample`)
- `pingTimeoutMs` ใช้งานจริงแล้ว (เป็น SNMP timeout), `snmpInterval` เปลี่ยนรอบได้ทันทีไม่ต้อง restart
- ปุ่มปิด/เปิดพอร์ตสั่ง SNMP SET จริง ถ้าไม่มี community ที่เขียนได้จะตอบ 400 พร้อมเหตุผล
- **โหมด production = พอร์ตเดียว** `server/src/app.ts` เสิร์ฟไฟล์จาก `dist/` ของโฟลเดอร์หลัก
  (ตั้ง path อื่นได้ด้วย `FRONTEND_DIST`) มี SPA fallback ให้ refresh ที่ `/devices` แล้วไม่ 404
  ตอน dev ไม่มีผลเพราะ Vite เสิร์ฟเอง — **CORS ย้ายไปครอบเฉพาะ `/api`** และอนุญาต origin
  ที่ตรงกับ host ของคำขอเสมอ (เดิมบล็อก origin ของตัวเอง ทำให้ asset ตอบ 500 ตอนเสิร์ฟพอร์ตเดียว
  และจะพังตอน deploy หลัง tunnel ด้วย)
- **Telegram ส่งจริงแล้ว** (`server/src/services/telegram.ts` ใช้ `fetch` ที่มีใน Node ไม่ต้องลง SDK)
  ผูกกับ `raiseAlert()` และ `autoResolveAlerts()` ตั้งระดับ/คูลดาวน์/ปิดชั่วคราวได้ในหน้าตั้งค่า
  ปุ่ม "ทดสอบ Webhook" ส่งจริงและรายงานสิ่งที่ Telegram ตอบ (เดิมขึ้น toast ว่าสำเร็จโดยไม่ได้ส่งอะไร)
  **Bot token ไม่ถูก serialize กลับมาที่เบราว์เซอร์** เหมือน SNMP community (ว่าง = ใช้ค่าเดิม)
- หัวเว็บเคยโชว์ `GW: 10.10.0.1` ไฟเขียวตลอดกับ `0.8 ms` ตายตัว → เปลี่ยนเป็นอุปกรณ์ต้นทาง
  จริง (Router > Firewall > Core Switch) พร้อมสถานะและเวลาตอบ SNMP จริง
- แก้ป้ายที่ผิดหน่วย/ผิดเทคโนโลยี: หัวกราฟ Dashboard `(Gbps)` → `(Mbps)` ให้ตรงกับแกนและ API,
  การ์ด OFFLINE เขียน `ICMP unreachable` → `ไม่ตอบ SNMP`

## ทำอะไรไปแล้ว (ตามลำดับ commit)

1. `37fca73`: ปรับธีม, Topology, หน้า Login/สมัคร
2. `7d9ae1e`: เติมให้ตรง ทก.: การ์ดสถานะ Dashboard, คอลัมน์ Traffic, ค้นหาด้วยรุ่น, กรองสถานที่, Alert อัตโนมัติ + แจ้งเตือนในแอป,
   จำกัดสิทธิ์ Viewer, หน้าต่างนำเข้า Config 3 ขั้นตอน, ปุ่มแก้ไข Location/Rack, ธีมสว่างเป็นค่าเริ่มต้น
3. `3bed0bd`: หน้าแรกเป็น Login, session + "จดจำการเข้าระบบ"
4. `85b2bf5`: อุปกรณ์ Offline จำลอง, ลบชั้น Access ใน Topology, Alert ภาษาไทย, แก้บัค 20 จุด
   (persist syslog/VLAN/AP/พอร์ต, เวลา UTC, Warning ไม่หาย, Topology สีไม่ตรงอุปกรณ์, จำนวนพอร์ตไม่ตรง, Settings ทับ Backup ฯลฯ)
5. `0271b16`: สร้างอุปกรณ์จาก Config, ปุ่ม SSH (PuTTY), พอร์ตเสียสีแดง, RUCKUS One, การ์ด Dashboard กดได้, ลบช่องตั้งค่าที่ไม่มีผล
6. `80634c7`: เขียน README ใหม่

หลัง commit ล่าสุด (ยังไม่ commit ณ ตอนเขียนไฟล์นี้): ลบคอลัมน์รหัสผ่านในหน้า Users,
ซ่อนรายละเอียดอุปกรณ์และหน้า Alerts จาก Viewer ให้ตรง ทก. 2.3.6, ไฟล์สไลด์ `thesis/presentation/slide-tools.png` / `.pdf`

## ที่ยังไม่ได้ทำ / ข้อจำกัดที่รู้อยู่

- **ยังไม่มีผลจริง:** Packet Loss threshold (SNMP วัดไม่ได้)
  — ทั้งสองจุดมีป้ายบอกในหน้าจอแล้วว่ายังไม่มีผล
- **ทราฟฟิก VLAN = ผลรวมพอร์ตที่ access/PVID อยู่ใน VLAN นั้น** (ไม่มี counter ต่อ VLAN จริง) trunk นับเข้าแค่ native VLAN
- **อุณหภูมิ `null` = อุปกรณ์ไม่มี sensor ที่อ่านได้** หน้าจอขึ้น "—" ไม่ใช่ 0°C; ในตาราง TelemetrySample เก็บเป็น 0 และกราฟข้ามค่า 0
- **`scripts/smoke-test.sh` ใช้ `python` แปลง JSON** เครื่องที่ไม่มี Python จะ FAIL เกือบทุกข้อ ใช้ `scope-check.mjs` แทนได้สำหรับฟีเจอร์ใหม่
- **อุปกรณ์ที่ไม่เคยติดต่อได้เลยจะไม่สร้าง Alert "Device Unreachable"** เพราะ poller ยิงเฉพาะตอน
  *เปลี่ยน* สถานะเป็น offline และอุปกรณ์ที่เพิ่งสร้างเริ่มต้นเป็น offline อยู่แล้ว
  (ตั้งใจ: ใส่ IP ผิดตอนเพิ่มอุปกรณ์ไม่ควรเด้ง Alert วิกฤต — ดูสาเหตุได้ที่ `lastError` ของอุปกรณ์
  และที่การ์ดสถานะ Collector ในหน้าตั้งค่า)
- **ไม่ดึง Config เองได้ (ยังไม่ทำ SSH):** ไม่ได้ล็อกอินเข้าอุปกรณ์ การสำรอง Config ต้องวาง/อัปโหลดไฟล์เข้ามา
  และ restore = ย้อนในฐานข้อมูล ยังต้องเอาไปใส่ที่อุปกรณ์เอง
- **PoE ต่อพอร์ตจับคู่จากชื่อพอร์ต:** Cisco index ตาราง PoE ด้วย `group.port` ไม่ใช่ `ifIndex` (group เริ่มที่ 1)
  `Gi1/0/7` -> `1.7`, 2960 รุ่นเดิม `Fa0/7` -> `1.7` (slot 0 = group 1) ถ้าสองพอร์ตได้ key เดียวกัน
  (`Fa0/1` กับ uplink `Gi0/1`) ยกให้ชนิดพอร์ตที่มีใน PoE มากที่สุด (`assignPoeToInterfaces()`) แมปไม่ได้ = 0 W
  ยังไม่ได้ลองกับ 2960 จริง ทดสอบด้วย `fake-switch --model 2960`
  สถานะ PoE (`poeStatus`: delivering/searching/disabled/fault) มาจาก POWER-ETHERNET-MIB มาตรฐาน ทุกยี่ห้อ
  `null` = สวิตช์ไม่รายงาน PoE หน้าพอร์ตแสดง "ไม่รองรับ PoE" / "PoE ปิดอยู่" แทน 0 W (วัตต์จริงมีเฉพาะ Cisco)
- **ทราฟฟิกระดับอุปกรณ์ = ผลรวมทุกพอร์ต** จึงนับ traffic ที่วิ่งผ่านสวิตช์สองครั้ง
  (เข้าพอร์ตหนึ่ง ออกอีกพอร์ตหนึ่ง) เหมาะใช้ดูแนวโน้ม ไม่ใช่ตัวเลข WAN จริง
- **`npm audit` ฝั่ง server ขึ้น 3 high** มาจาก `deepmerge-ts` ใน Prisma CLI (dev-only, ยังไม่มีเวอร์ชันที่แก้)
  ไม่ได้อยู่ใน path ที่เซิร์ฟเวอร์รันตอน production
- **พอร์ตของแต่ละอุปกรณ์เขียนใน transaction เดียว** (เดิม `Promise.all` ทำให้ Socket timeout เมื่อ poll หลายตัวพร้อมกัน)
- **Tailscale Funnel ยังไม่ได้ทดลองบน VM จริง:** SSE ผ่าน Funnel ควรใช้ได้ (relay TCP + proxy ในเครื่อง) แต่ยังไม่ยืนยัน ถ้าไม่ผ่าน หน้าเว็บมี interval สำรองทุก `snmpInterval`; แบนด์วิดท์ Funnel ถูกจำกัด (Tailscale ไม่ประกาศตัวเลข)
- **ภาษาไทยยังไม่ครบทุกหน้า:** ยังมีข้อความภาษาอังกฤษพิมพ์ตรงในหลายหน้า (คำอธิบายใต้หัวข้อ, ป้ายในตาราง)
- **คู่มือนำเสนอ `thesis/presentation/NetMonitor_Presentation_Guide.docx` ล้าสมัย:** ยังเขียนว่า Polling 30 วินาที, การ์ด AP บน Dashboard,
  นำเข้า Config แบบ deploy, Viewer ดู Alerts ได้
