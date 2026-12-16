# NetMonitor

ระบบจัดการและเฝ้าระวังอุปกรณ์เครือข่ายและจุดกระจายสัญญาณไร้สายผ่านเว็บแอปพลิเคชัน
(Web-Based Network Device and Wireless Access Point Monitoring and Management System)

โครงงานพิเศษ สาขาวิชาวิศวกรรมสารสนเทศและเครือข่าย (INET) ภาควิชาเทคโนโลยีสารสนเทศ
คณะเทคโนโลยีและการจัดการอุตสาหกรรม มหาวิทยาลัยเทคโนโลยีพระจอมเกล้าพระนครเหนือ

> **สถานะ: เวอร์ชัน 2 — ต่อกับอุปกรณ์จริงแล้ว**
> ข้อมูลทุกอย่างบนหน้าจอมาจากอุปกรณ์จริง (SNMP + ICMP) เก็บใน MongoDB ฝั่งเซิร์ฟเวอร์ ไม่มีข้อมูลจำลอง
> รับ Syslog จากอุปกรณ์ (UDP 514), ดึง Config ผ่าน SSH, แจ้งเตือนผ่าน Telegram ทำงานจริงแล้ว
> ครอบคลุมขอบเขต ทก.01 ฉบับแก้ไข (2.3.1–2.3.11) ดูรายข้อได้ที่ [docs/tk01.md](docs/tk01.md)

## สถาปัตยกรรม

```
อุปกรณ์เครือข่ายจริง (Router / Switch / Firewall)      AP
   │  SNMP v2c/v3 (udp/161) + ping                       │  ping (ICMP)
   │  Syslog → udp/514,  SSH (show running-config)       │
   ▼                                                     ▼
server/  ── Collector + REST API + SSE ── MongoDB (replica set)
   │        Node.js + Express + Prisma 6          │
   │                                              └── Telegram Bot API (แจ้งเตือน)
   │  HTTP /api  +  Server-Sent Events (gzip ยกเว้น SSE)
   ▼
src/     ── หน้าเว็บ React + Vite (production: server เสิร์ฟ dist/ พอร์ตเดียว)
```

## เริ่มใช้งาน (เครื่องพัฒนา)

ต้องมี [Node.js](https://nodejs.org) 22 ขึ้นไป (สคริปต์ทดสอบบางตัวใช้ 24) ใช้สาม terminal
ไม่ต้องติดตั้ง MongoDB เอง

**Terminal 0 — ฐานข้อมูล:**

```bash
cd server
npm install
npm run mongo:dev        # ครั้งแรกดาวน์โหลด mongod (~740 MB) แล้วเปิด replica set rs0 ที่ 127.0.0.1:27017
```

**Terminal 1 — เซิร์ฟเวอร์ (ดึงข้อมูลจากอุปกรณ์):**

```bash
cd server
cp .env.example .env     # แก้ JWT_SECRET ให้เป็นค่าสุ่มยาว ๆ
npm run setup            # สร้าง collection + บัญชี Admin แรก
npm run dev              # http://localhost:4000
```

**Terminal 2 — หน้าเว็บ:**

```bash
npm install --legacy-peer-deps
npm run dev              # http://localhost:3000
```

เปิด http://localhost:3000 — Vite ส่ง `/api` ต่อไปที่พอร์ต 4000 ให้เอง ไม่ต้องตั้ง CORS เพิ่ม
รายละเอียดฝั่งเซิร์ฟเวอร์อยู่ใน [server/README.md](server/README.md)

### ติดตั้งใช้งานจริง (VM)

ใช้ Ubuntu + systemd (รีสตาร์ทเองเมื่อล่ม) + Tailscale (SSH ระยะไกล และ Funnel เปิดเว็บที่ URL ถาวร `https://netmon-web.<tailnet>.ts.net`)
โหมด production เซิร์ฟเวอร์เสิร์ฟทั้งหน้าเว็บและ API ที่พอร์ตเดียว
คู่มือทีละขั้นอยู่ที่ [docs/deploy-vm1.md](docs/deploy-vm1.md) (ข้อ 16 = อัปเดตโค้ดรอบถัดไป)

### บัญชีผู้ใช้

- `npm run setup` (หรือ `npm run db:seed`) สร้าง Admin แรก ค่าเริ่มต้น `admin@netmonitor.internal` / `admin123`
  **ตั้ง `SEED_ADMIN_PASSWORD` ใน `server/.env` ก่อนใช้งานจริง**
- สมัครเองจากหน้า Login ได้สิทธิ์ **Viewer** แล้ว Admin ปรับสิทธิ์ให้ในหน้า Users
  (ยกเว้นคนแรกตอนยังไม่มี Admin จะได้ Admin)
- การสมัครต้อง**ยืนยันอีเมล**ด้วยรหัส 6 หลัก และลืมรหัสผ่านก็รีเซ็ตด้วยรหัสทางอีเมล
  ต้องตั้ง `SMTP_*` ใน `server/.env` ถ้าไม่ตั้ง การสมัครเอง/รีเซ็ตเองจะปิด ให้ Admin สร้างบัญชีหรือตั้งรหัสให้แทน
- รหัสผ่านต้อง ≥ 8 ตัว มีตัวพิมพ์ใหญ่ ตัวพิมพ์เล็ก ตัวเลข และอักขระพิเศษ (มีรายการติ๊กถูกให้ดูตอนพิมพ์)
- ไม่ได้ใช้งานเกินเวลาที่ตั้งในหน้าตั้งค่า (Session Timeout) = ออกจากระบบอัตโนมัติ
  token อยู่ใน sessionStorage ปิดแท็บ = ออกจากระบบ ปุ่ม "จดจำ" จำแค่ชื่อผู้ใช้/อีเมล

รหัสผ่านเก็บเป็น bcrypt hash; ความลับ (SNMP community/key, รหัส SSH, Bot token) ไม่ถูกส่งกลับไปที่เบราว์เซอร์

### เพิ่มอุปกรณ์จริง

หน้า **ตั้งค่า → สำรองข้อมูล Config → นำเข้า Config / เพิ่มอุปกรณ์**: ใส่ IP, เลือก SNMP v2c หรือ v3,
กด **ทดสอบเชื่อมต่อ SNMP** ระบบเติมยี่ห้อ/รุ่น/เฟิร์มแวร์/จำนวนพอร์ตจากที่อุปกรณ์ตอบมาเอง
(หรืออัปโหลดไฟล์ Config แทนก็ได้) อยากให้ดึง Config ผ่าน SSH ได้ ให้ตั้งชื่อผู้ใช้/รหัสที่ แก้ไขอุปกรณ์ → SSH

ยังไม่มีอุปกรณ์จริง? มีสวิตช์ปลอมที่พูด SNMP จริงให้ทดสอบ:

```bash
cd server && node scripts/fake-switch.mjs                         # udp/11611 แบบ C9200L-24T-4X
node scripts/fake-switch.mjs 11612 --name Lab-Dist-SW-01           # ตัวที่สอง (ได้เส้น Topology พร้อมเลขพอร์ต)
node scripts/fake-switch.mjs 11613 --model 2960                    # 2960 พร้อมค่า PoE ต่อพอร์ต
# เพิ่มอุปกรณ์ด้วย IP 127.0.0.1 / 127.0.0.2 / 127.0.0.3 พอร์ต SNMP ตามที่รัน community "public"
```

### คำสั่งอื่น

| คำสั่ง | ใช้ทำอะไร |
|---|---|
| `npm run build` | build หน้าเว็บ (ผลอยู่ใน `dist/`) |
| `npm run lint` | ตรวจ type ฝั่งหน้าเว็บ |
| `cd server && npm run build` | build ฝั่งเซิร์ฟเวอร์ |
| `cd server && npm run db:push` | อัปเดตโครงสร้าง collection หลังแก้ `schema.prisma` (ไม่ลบข้อมูล) |
| `cd server && npm run db:export` / `db:import` | ส่งออก/นำเข้าข้อมูลทั้งฐาน |
| `cd server && npm run db:studio` | เปิดดู/แก้ฐานข้อมูลด้วย Prisma Studio |
| `cd server && node scripts/scope-check.mjs` | ทดสอบฟีเจอร์ตาม ทก. ฉบับแก้ไข |
| `cd server && node scripts/icmp-check.mjs` | ทดสอบสถานะ ICMP+SNMP, Alert, สิทธิ์ Viewer |
| `cd server && node scripts/monitoring-path-check.mjs` | ทดสอบกรณี NetMonitor หลุดเอง = Alert เดียว |
| `cd server && node scripts/ui-check.mjs` | เปิดทุกหน้าใน Chrome headless แล้วรายงานหน้าที่พัง |
| `cd server && bash scripts/smoke-test.sh` | ทดสอบ API 66 ข้อ (ต้องมี python) |

## ความสามารถ

| หน้า | สิ่งที่ทำได้ |
|---|---|
| **แดชบอร์ดภาพรวม** | จำนวนอุปกรณ์ Online / Warning / Offline (กดการ์ดเพื่อดูรายการ), กราฟทราฟฟิกรวม (อัปเดตสด), Traffic ตาม VLAN, Alert วิกฤตล่าสุด (Viewer เห็นเฉพาะสถานะและกราฟรวม) |
| **คลังอุปกรณ์** | ตารางอุปกรณ์พร้อม CPU, RAM, อุณหภูมิ, Uptime, Traffic เข้า/ออก, เวลาตอบ ping/SNMP · ค้นหาด้วยชื่อ/IP/รุ่น/สถานที่/เลขครุภัณฑ์ · กรองตามประเภท สถานะ สถานที่ · แก้ไขสถานที่/ตู้แร็ค/เลขครุภัณฑ์/SNMP/SSH · เปิด SSH ด้วย PuTTY |
| **สร้างอุปกรณ์จาก Config** | อัปโหลด `.cfg` / `.txt` (เช่น `show running-config`) หรือเริ่มจาก Template ระบบอ่านชื่อ, IP, ผู้ผลิต, เวอร์ชัน OS แล้วสร้างอุปกรณ์พร้อมวางในผัง Topology |
| **เมทริกซ์สถานะพอร์ตสวิตช์** | หน้าสวิตช์จำลอง: เขียว = เชื่อมต่อ, แดง = พอร์ตเสีย (CRC / err-disabled / ติ๊กเสียเอง), ส้ม = error เล็กน้อย, เทา = ไม่ได้เสียบสาย · สถานะ PoE ต่อพอร์ต · เปิด/ปิดพอร์ตและกำหนด VLAN (SNMP SET จริง) · อุปกรณ์ปลายทางจาก LLDP/CDP |
| **ปริมาณการใช้งานของ VLAN** | ลำดับชั้น ตึก → ชั้น → ห้อง → VLAN → อุปกรณ์ · Traffic, Subnet ของแต่ละ VLAN · กฎจัดวาง VLAN อัตโนมัติ (ช่วงเลข / subnet / ชื่อ) |
| **จุดกระจายสัญญาณไร้สาย** | อัปโหลดรูปผังแต่ละชั้น วาง AP เป็นจุด (โหมดแก้ไข) เขียว = Up / แดง = Down ตรวจด้วย ping ทุกรอบ · เลขครุภัณฑ์ของ AP |
| **แผนผังระบบเครือข่าย** | ผังตามชั้น ISP/Firewall → Core → Distribution → Access สีตามสถานะจริง · เลขพอร์ตบนเส้นจาก LLDP/CDP (หรือพิมพ์เอง) · โหมดแก้ไข: ลากจัดตำแหน่ง, จัดเรียงตามชั้นอัตโนมัติ, เพิ่ม/ลบโหนดและสาย, กด "เสร็จสิ้น" = บันทึกผัง |
| **แจ้งเตือนเหตุการณ์ผิดปกติ** | Alert อัตโนมัติ 3 ระดับ: อุปกรณ์ล่ม/SNMP เงียบ, พอร์ตเชื่อมต่อหลุด + Recovery, CPU/RAM/อุณหภูมิเกินเกณฑ์, ทราฟฟิกพอร์ต/VLAN เกินเกณฑ์, AP Down, อินเทอร์เน็ตใช้งานไม่ได้ (Ping 1.1.1.1 / 8.8.8.8 ไม่ได้ 2 รอบติด), NetMonitor หลุดเอง (รวมเป็น Alert เดียว) · ส่ง Telegram (ตั้งระดับ/คูลดาวน์ได้) · แจ้งทุกครั้งที่มีผู้ใช้เข้าสู่ระบบ · รับทราบ (ต้องเขียนบันทึก) → แก้ไขแล้ว · แบ่งหน้า |
| **บันทึกเหตุการณ์ (Syslog)** | Syslog จากอุปกรณ์ (UDP 514) + เหตุการณ์ที่ระบบตรวจพบ + การกระทำของผู้ใช้ · ระดับตาม RFC 5424 · ค้นหา กรอง แบ่งหน้า · ส่งออก Excel (.xlsx) |
| **แนวโน้มทราฟฟิกและทรัพยากร** | กราฟทราฟฟิกเข้า/ออกย้อนหลังตามช่วงเวลาที่เลือก (จากตัวนับ SNMP ที่เก็บไว้) · พอร์ตที่ใช้งานมากที่สุด 10 อันดับ |
| **จัดการผู้ใช้งานและสิทธิ์** | สร้างผู้ใช้, กำหนดสิทธิ์, ระงับ/คืนสิทธิ์ (แทนการลบ เพื่อเก็บประวัติ) — เฉพาะ Admin |
| **ตั้งค่าระบบ** | รอบ SNMP Polling (ค่าเริ่มต้น 5 นาที), timeout, เกณฑ์แจ้งเตือน, Session Timeout, Telegram (มีปุ่มทดสอบส่งจริง), สถานะ Collector/Syslog · **สำรองข้อมูล Config:** ดึงผ่าน SSH, คลังไฟล์สำรองหลายเวอร์ชัน (แบ่งหน้า), ดู / เปรียบเทียบกับ Config ปัจจุบันหรือไฟล์สำรองเวอร์ชันอื่น (ตามลำดับบรรทัด แสดงเฉพาะส่วนที่เปลี่ยน) / ดาวน์โหลด / ย้อนกลับ · จัดการ Template |

ทุกหน้าสลับภาษาไทย/อังกฤษ และธีมสว่าง/มืดได้ (เริ่มต้น: ไทย + สว่าง)
การลบทุกอย่าง (อุปกรณ์, ไฟล์สำรอง, AP, ชั้น, Template, กฎ VLAN, โหนด/สาย Topology) ต้องพิมพ์ `DELETE` ยืนยันก่อน

### สถานะอุปกรณ์ (ICMP + SNMP)

| ping | SNMP | สถานะ |
|---|---|---|
| ได้ | ได้ | Online |
| ได้ | ไม่ตอบ | Warning (`snmp_silent`) + Alert Warning |
| ไม่ได้ | ได้ | Online (ป้าย `icmp_blocked` — firewall บล็อก ping ไม่แจ้งเตือน) |
| ไม่ได้ | ไม่ได้ | Offline + Alert Critical |

AP ใช้ ping อย่างเดียว

### สิทธิ์ผู้ใช้

| ความสามารถ | Admin | Engineer | Viewer |
|---|---|---|---|
| Dashboard, Topology, AP, สถานะอุปกรณ์ (Online / Warning / Offline) | ✓ | ✓ | ดูอย่างเดียว |
| รายละเอียดอุปกรณ์ (CPU, RAM, Traffic, พอร์ต, เลขครุภัณฑ์) | ✓ | ✓ | – |
| Alerts, พอร์ต, VLAN, Syslog, สถิติ | ✓ | ✓ | – |
| สร้างอุปกรณ์จาก Config, สำรอง Config, SSH, ตั้งค่าระบบ | ✓ | ✓ | – |
| ลบอุปกรณ์, จัดการผู้ใช้ | ✓ | – | – |

กันสามชั้น: ซ่อนเมนู + กัน route หน้าเว็บ + **กันที่ API ฝั่งเซิร์ฟเวอร์** (Viewer ไม่ได้รับข้อมูลรายละเอียดจาก API เลย ไม่ใช่แค่ซ่อนบนหน้าจอ)

## แจ้งเตือนหลายคน (Telegram)

ใส่ Chat ID ของ**กลุ่ม** Telegram แทนแชตส่วนตัว แล้วทุกคนในกลุ่มจะได้รับแจ้งเตือน:
เพิ่มบอตเข้ากลุ่ม → ส่ง `/start@<ชื่อบอต>` ในกลุ่ม → เปิด `https://api.telegram.org/bot<TOKEN>/getUpdates` เอา `chat.id`
→ ใส่ในหน้า ตั้งค่า → ปลายทางส่งข้อความเตือน → กดทดสอบ → บันทึก (อย่าเอาบอตออกจากกลุ่ม)

## ปุ่ม SSH (PuTTY)

ปุ่ม SSH ในหน้าคลังอุปกรณ์เปิดลิงก์ `ssh://<IP>` ต้องติดตั้งตัวเปิดลิงก์ครั้งเดียวต่อเครื่อง
โดยดับเบิลคลิก [`tools/ssh-handler/install.cmd`](tools/ssh-handler/install.cmd)
รายละเอียดอยู่ใน [`tools/ssh-handler/README.md`](tools/ssh-handler/README.md)

## เทคโนโลยี

| ส่วน | ที่ใช้ |
|---|---|
| หน้าเว็บ | [React 19](https://react.dev) + TypeScript, [Vite](https://vite.dev), [Tailwind CSS 4](https://tailwindcss.com), [Recharts](https://recharts.org), [Lucide](https://lucide.dev), React Router |
| เซิร์ฟเวอร์ | Node.js + Express (REST + SSE), zod, JWT, compression |
| ฐานข้อมูล | MongoDB 8 (replica set) ผ่าน Prisma 6 — **อย่าอัปเป็น Prisma 7** (ยังไม่รองรับ MongoDB) |
| คุยกับอุปกรณ์ | `net-snmp` (SNMP v2c/v3), คำสั่ง `ping` ของ OS, Syslog UDP, SSH (อ่านอย่างเดียว) |
| แจ้งเตือน | Telegram Bot API; อีเมล (SMTP) ใช้แค่รหัสยืนยันสมัครและรหัสรีเซ็ตรหัสผ่าน |

## โครงสร้างโปรเจกต์

```
src/
├── pages/            หน้าต่างๆ (Dashboard, Devices, Topology, ...)
│   └── auth/         Login, สมัครสมาชิก, ลืม/ตั้งรหัสผ่านใหม่
├── components/
│   ├── layout/       Header, Sidebar, การแจ้งเตือนในแอป, ตัวแบ่งหน้า, ตัวจับ idle
│   ├── common/       หน้าต่างยืนยันการลบ (พิมพ์ DELETE)
│   ├── devices/      ฟอร์ม SNMP, หน้าต่างสร้างอุปกรณ์จาก Config
│   └── settings/     คลังไฟล์สำรอง Config, Template
├── context/
│   ├── NetworkDataContext.tsx   โหลดข้อมูลจาก /api/bootstrap แล้วอัปเดตสดจาก SSE
│   ├── AuthContext.tsx          Login และสิทธิ์ผู้ใช้
│   ├── LanguageContext.tsx      คำแปลไทย/อังกฤษ
│   └── ThemeContext.tsx         ธีมสว่าง/มืด
├── services/api.ts   ที่เดียวที่คุยกับ backend
├── utils/            เทียบ Config, นโยบายรหัสผ่าน, ส่งออก xlsx
└── types/            ชนิดข้อมูล (ตรงกับ server/src/services/serialize.ts)
tools/ssh-handler/    สคริปต์ให้ลิงก์ ssh:// เปิดด้วย PuTTY บน Windows

server/               Collector + REST API (ดู server/README.md)
├── prisma/
│   ├── schema.prisma         โครงสร้าง collection (MongoDB)
│   └── seed.ts               สร้างบัญชี Admin แรก
├── scripts/
│   ├── dev-mongo.mjs         MongoDB สำหรับเครื่องพัฒนา (npm run mongo:dev)
│   ├── fake-switch.mjs       สวิตช์ปลอมที่พูด SNMP จริง
│   └── *-check.mjs           สคริปต์ทดสอบ (scope, icmp, monitoring-path, ui)
└── src/
    ├── snmp/                 OID, session, walk, อ่านค่าจากอุปกรณ์
    ├── services/             poller, AP poller, Alert, Telegram, Syslog listener, SSH config, topology
    ├── routes/               REST API แยกตามหมวด
    └── middleware/           ตรวจ token และสิทธิ์

docs/                 เอกสารที่ใช้ตอนทำงาน: ขอบเขต ทก.01 (tk01.md), คู่มือ deploy, แผน lab + config lab
thesis/               เอกสารวิชาการ: เล่ม, สไลด์/คู่มือนำเสนอ, คู่มือ .docx/.pdf, ผลทดสอบ + หลักฐาน (ดู thesis/README.md)
```

## ข้อจำกัดของเวอร์ชันนี้

- **"ย้อน Config" ย้อนแค่ในระบบ:** SSH ใช้อ่าน Config อย่างเดียว (`show running-config`) ไม่ส่งคำสั่งตั้งค่า
  ต้องนำ Config ไปใส่ที่อุปกรณ์เอง สิ่งที่แก้อุปกรณ์จริงได้จากหน้าเว็บมีแค่เปิด/ปิดพอร์ตและกำหนด VLAN (SNMP SET)
- **ไม่มีการแยกทราฟฟิกตามโปรโตคอล:** ตัวนับ SNMP บอกได้แค่ปริมาณข้อมูล ถ้าต้องการต้องเพิ่ม NetFlow/IPFIX
- **ทราฟฟิกระดับอุปกรณ์ = ผลรวมทุกพอร์ต** (นับข้อมูลที่วิ่งผ่านสวิตช์สองครั้ง) ใช้ดูแนวโน้ม ไม่ใช่ตัวเลข WAN จริง;
  ทราฟฟิก VLAN = ผลรวมพอร์ตที่อยู่ใน VLAN นั้น (ไม่มี counter ต่อ VLAN จริง)
- **AP รู้แค่ Up/Down และตำแหน่ง:** ตรวจด้วย ping ไม่มีจำนวนไคลเอนต์ ช่องสัญญาณ หรือ RSSI (ไม่ทำ RUCKUS One API)
- **กำหนด VLAN เฉพาะ access/native VLAN:** ไม่แก้ trunk allowed list
- **เลขพอร์ตบน Topology ต้องการ LLDP หรือ CDP:** ถ้าอุปกรณ์ปิดไว้ ให้พิมพ์เลขพอร์ตเองในโหมดแก้ไขผัง
- **ไม่มี Packet Loss threshold:** ping 1 ครั้งต่อรอบ วัด loss ไม่ได้ ช่องนี้มีป้ายบอกว่ายังไม่มีผล
- **อุปกรณ์ที่ไม่เคยติดต่อได้เลยจะไม่มี Alert "Unreachable"** (กันใส่ IP ผิดแล้วเด้ง Alert วิกฤต) ดูสาเหตุที่ `lastError` ของอุปกรณ์
- **ตรวจอินเทอร์เน็ตจากเส้นทางของเครื่อง NetMonitor:** ping 1.1.1.1 / 8.8.8.8 ออกตาม default route ของเครื่อง ถ้าเครื่องมีการ์ดออกเน็ตแยก (เช่น VM1 ออกทาง NAT ของ VMware ไม่ใช่ RTR1) ผลคือเน็ตของเส้นนั้น ไม่ใช่ของเครือข่ายที่เฝ้าดู
- **Tailscale Funnel จำกัดแบนด์วิดท์:** เปิดเว็บครั้งแรกอาจช้า (ลดลงแล้วด้วย gzip + cache) คนที่มี Tailscale ใช้ `http://netmon-web:4000` จะเร็วกว่า

## แผนเวอร์ชันถัดไป

- แยกทราฟฟิกตามโปรโตคอลด้วย NetFlow / IPFIX
- ดึง Config ผ่าน SSH อัตโนมัติตามรอบ (ตอนนี้กดดึงเอง)

## ผู้จัดทำ

- นาย วิทวัส แก้ววิเศษ
- นาย อนันต์ยศ สายวงษ์

อาจารย์ที่ปรึกษา: ผู้ช่วยศาสตราจารย์ ดร.ศรายุทธ ธเนศสกุลวัฒนา
