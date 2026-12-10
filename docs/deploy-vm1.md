# คู่มือติดตั้ง NetMonitor บนเซิร์ฟเวอร์ (VM1)

**MongoDB · เปิดออนไลน์ด้วยโดเมนฟรี · Tailscale SSH · กู้คืนตัวเองเมื่อระบบล้ม**

คู่มือนี้พาติดตั้ง NetMonitor บน VM1 `netmon-web` (Ubuntu Server 24.04) ทีละขั้น ตั้งแต่ย้ายข้อมูลจากเครื่องพัฒนา
จนเปิดใช้จากอินเทอร์เน็ตได้ และทุกบริการกลับมาทำงานเองเมื่อโปรแกรมล้มหรือเครื่องรีบูต
อ้างอิง ทก.01 ข้อ 2.6.2 (สถาปัตยกรรม) และ 2.7.1 (เครื่องมือพัฒนา)

> **สถานะเอกสาร (10 ธ.ค. 2569):** ส่วนที่ทดสอบแล้วบนเครื่องพัฒนา Windows คือ
> NetMonitor บน MongoDB 8.0 (ชุดทดสอบ 81 + 19 + 32 ข้อผ่าน), การย้ายข้อมูลแบบ export/import
> และคำสั่งแพ็กโค้ด ส่วนคำสั่งบน Ubuntu, Tailscale และ Funnel **ยังไม่ได้ทดลองบน VM จริง**
> ทำเสร็จแล้วให้จดผลไว้ที่ `docs/testing/results/` ก่อนอ้างในเล่ม

---

## สารบัญ

0. ภาพรวมและสิ่งที่ต้องมี
1. เตรียมเครื่อง Windows: export ข้อมูล แพ็กโค้ด ย้าย IP
2. เตรียม Ubuntu บน VM1
3. ติดตั้ง MongoDB (replica set + รหัสผ่าน)
4. ติดตั้ง Node.js และโค้ด NetMonitor
5. ตั้งค่า `.env`
6. สร้างฐานข้อมูลและนำข้อมูลเข้า
7. Build และลองรัน
8. ตั้งเป็นบริการที่กลับมาเองเมื่อล้ม (systemd + watchdog)
9. Firewall
10. Tailscale สำหรับ SSH ระยะไกล
11. เปิดออนไลน์ด้วยโดเมนฟรีที่ไม่เปลี่ยน (Tailscale Funnel) + ส่ง URL เข้า Telegram
12. ให้ VM เปิดเองเมื่อเครื่องจริงเปิด
13. ทดสอบการกู้คืนตัวเอง
14. สำรองฐานข้อมูลอัตโนมัติ
15. ตรวจหลังติดตั้ง
16. อัปเดตโค้ดครั้งต่อไป
17. ปัญหาที่พบบ่อย

---

## 0. ภาพรวมและสิ่งที่ต้องมี

```
 มือถือ / คอมนอกคณะ                          เครื่องผู้ดูแล (ที่บ้าน, อยู่ใน tailnet)
   https://netmon-web.<tailnet>.ts.net                 ssh netmon-web
        |  (Funnel, ทุกคนเข้าได้)                           |  (เฉพาะเครื่องของเรา)
        v                                                    v
 [ Tailscale Funnel relay ] <--- ขาออก --- tailscaled ---> [ Tailscale ]
                                              |
                    +---------------+------------------+----------------+
                    |  VM1 netmon-web (Ubuntu 24.04)                     |
                    |   netmonitor.service  :4000  (เว็บ + API + poller)   |
                    |   mongod.service      :27017 (127.0.0.1 เท่านั้น)    |
                    |   Syslog udp/514 <--- สวิตช์/Router                  |
                    +--------------------+-------------------------------+
                                         | NIC1 10.10.99.100 (VLAN 99)
                                         v
                                [ CSW1 ] --- อุปกรณ์ในแล็บ (SNMP / ping / SSH)
```

| บริการบน VM1 | หน้าที่ | กลับมาเองเมื่อ |
|---|---|---|
| `mongod` | ฐานข้อมูล MongoDB 8.0 (replica set `rs0` 1 ตัว) | ล้ม: systemd restart ใน 5 วินาที |
| `netmonitor` | เว็บ + API + SNMP/ICMP poller + Syslog | ล้ม: restart ใน 5 วินาที |
| `netmonitor-watchdog.timer` | ตรวจ `/api/health` ทุก 2 นาที | ค้างแต่ไม่ล้ม: สั่ง restart ให้ |
| `tailscaled` | Tailscale: SSH ระยะไกล + Funnel เปิดเว็บที่ URL ถาวร `https://netmon-web.<tailnet>.ts.net` | ตั้งมาให้ restart เองอยู่แล้ว; ค่า Funnel จำไว้ถาวร |
| `netmonitor-url` | ส่ง URL เข้า Telegram ทุกครั้งที่บูต | ส่งไม่สำเร็จ: ลองใหม่ทุก 60 วินาที |
| VMware Autostart | เปิด VM1 เองเมื่อเครื่อง Windows เปิด | ข้อ 12 |

**ทำไม MongoDB ต้องเป็น replica set:** NetMonitor บันทึกพอร์ตของแต่ละอุปกรณ์ใน transaction เดียว
และ MongoDB ยอมให้ใช้ transaction เฉพาะบน replica set (ใช้เครื่องเดียวก็ได้) ถ้าต่อแบบ standalone
NetMonitor จะไม่ยอมเริ่ม และขึ้นข้อความบอกวิธีแก้

**สิ่งที่ต้องมีก่อนเริ่ม**

- [ ] VM1 ติดตั้ง Ubuntu Server 24.04 แล้ว: vCPU 2, RAM **4 GB** (MongoDB + Node), ดิสก์ 30 GB
- [ ] การ์ด 1 = Bridged **VMnet0** ผูกกับการ์ด `Ethernet` (ไม่ใช่ Automatic) → IP `10.10.99.100/24`
      การ์ด 2 = **NAT** (ออกอินเทอร์เน็ต) ตาม [vm-setup-guide.md ข้อ 1.1, 2.1–2.2](vm-setup-guide.md)
- [ ] บน VM1 `ping 10.10.99.1` (แล็บ) และ `ping 1.1.1.1` (อินเทอร์เน็ต) ได้ทั้งคู่
- [ ] บัญชี Tailscale (สมัครฟรีด้วย Google/GitHub) และติดตั้ง Tailscale บนเครื่องที่จะใช้ SSH แล้ว
- [ ] Telegram Bot token และ Chat ID (ตัวเดียวกับที่ใช้แจ้งเตือนใน NetMonitor) ถ้าต้องการรับ URL ใหม่ทาง Telegram

ในคู่มือนี้ `<user>` = ชื่อผู้ใช้ Ubuntu ที่สร้างตอนติดตั้ง

---

## 1. เตรียมเครื่อง Windows

### 1.1 Export ข้อมูลเดิม

ข้อมูลปัจจุบัน (อุปกรณ์ 7 ตัว, Topology, Backup, Alert, บัญชีผู้ใช้, SSH login ของ CSW1) อยู่ใน MongoDB ของเครื่องพัฒนา

1. ปิด terminal ที่รัน `npm run dev` ทั้งฝั่ง server และหน้าเว็บ **แต่เปิด `npm run mongo:dev` ทิ้งไว้**
2. PowerShell ที่โฟลเดอร์ `netmronitorV2\server`:
   ```powershell
   npm run db:export -- $env:TEMP\netmonitor-export.json
   ```
   ต้องเห็นจำนวนแถวของแต่ละ collection และบรรทัด `written to ...`
3. ปิด `npm run mongo:dev` (Ctrl+C)

**ไฟล์ export เป็นไฟล์ลับ** มี SNMP community, รหัส SSH และ Bot token เป็นข้อความธรรมดา
ห้าม commit ห้ามส่งทางแชต ลบทิ้งหลังนำเข้าเสร็จ

> ถ้าจะเริ่มฐานข้อมูลใหม่ว่าง ๆ ข้ามข้อ 1.1 แล้วใช้ทาง ข. ในข้อ 6

### 1.2 แพ็กโค้ด

โค้ดล่าสุดยังไม่ได้ commit ขึ้น GitHub จึงแพ็กจากเครื่องนี้ PowerShell ที่โฟลเดอร์ `netmronitorV2`:

```powershell
git ls-files -co --exclude-standard | Out-File -Encoding ascii $env:TEMP\nm-files.txt
tar -czf $env:TEMP\netmonitor-src.tgz -T $env:TEMP\nm-files.txt
(Get-Item $env:TEMP\netmonitor-src.tgz).Length / 1MB      # ประมาณ 2 MB
```

คำสั่งนี้แพ็กเฉพาะไฟล์ที่ git รู้จัก จึงไม่ติด `node_modules`, `.env`, `.mongo-data` หรือ `*.db` ไปด้วย
ถ้าไฟล์ใหญ่เป็นร้อย MB แปลว่ารันผิดโฟลเดอร์

### 1.3 ย้าย IP ของ Windows ให้ VM1 ใช้ .100

VM1 ต้องใช้ `10.10.99.100` เพราะอุปกรณ์ทุกตัวส่ง Syslog มาที่ IP นี้ (`logging host`)
ถ้าสองเครื่องใช้ IP เดียวกัน Windows จะปิด IP ตัวเองเป็น `169.254.x.x` และติดต่อแล็บไม่ได้

1. Control Panel → Network Connections → `Ethernet` → Properties → IPv4
   - IP `10.10.99.101` · Subnet mask `255.255.255.0` · **Default gateway เว้นว่าง** (อินเทอร์เน็ตออกทาง Wi-Fi)
2. คลิกขวา `Ethernet` → **Disable** แล้ว **Enable**
3. ตรวจ:
   ```powershell
   Get-NetIPAddress -InterfaceAlias Ethernet -AddressFamily IPv4 | Format-Table IPAddress, AddressState
   ```
   ต้องเป็น `10.10.99.101  Preferred` (ถ้าเป็น `Duplicate` = มีเครื่องอื่นใช้ IP นี้อยู่)

### 1.4 ส่งไฟล์ไป VM1

```powershell
scp $env:TEMP\netmonitor-src.tgz      <user>@10.10.99.100:/tmp/
scp $env:TEMP\netmonitor-export.json  <user>@10.10.99.100:/tmp/
```

---

## 2. เตรียม Ubuntu บน VM1

SSH เข้า VM1 จาก Windows: `ssh <user>@10.10.99.100`

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl gnupg git snmp iputils-ping ufw

# เวลาไทย: NetMonitor บันทึกเวลาตามเวลาของเครื่อง ถ้าเป็น UTC ทุกอย่างจะช้า 7 ชั่วโมง
sudo timedatectl set-timezone Asia/Bangkok
timedatectl | grep "Time zone"                    # Asia/Bangkok (+07, +0700)

# MongoDB 5.0 ขึ้นไปต้องใช้ CPU ที่มี AVX
grep -c avx /proc/cpuinfo                         # ต้องได้ตัวเลขมากกว่า 0

# ให้ service ใช้คำสั่ง ping ได้โดยไม่เป็น root (สถานะ = ICMP + SNMP)
sysctl net.ipv4.ping_group_range                  # ต้องได้ 0 2147483647
```

ถ้า `grep -c avx` ได้ 0: ปิด VM → VM Settings → Processors → ติ๊กปิด "Virtualize Intel VT-x/EPT"
ถ้าเปิดอยู่ และอัปเดต VMware ให้ใหม่ ถ้ายังได้ 0 แปลว่า CPU ของเครื่องจริงไม่มี AVX ใช้ MongoDB 8 ไม่ได้

ถ้า `ping_group_range` ไม่ใช่ `0 2147483647`:
```bash
echo 'net.ipv4.ping_group_range = 0 2147483647' | sudo tee /etc/sysctl.d/60-ping.conf
sudo sysctl --system
```

---

## 3. ติดตั้ง MongoDB 8.0

### 3.1 ติดตั้งจาก repository ทางการของ MongoDB

```bash
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list
sudo apt update
sudo apt install -y mongodb-org                   # mongod + mongosh + mongodump
```

### 3.2 เปิดเป็น replica set (ยังไม่ใส่รหัส)

```bash
sudo tee -a /etc/mongod.conf > /dev/null <<'EOF'

replication:
  replSetName: rs0
EOF
grep -A2 "^net:" /etc/mongod.conf                 # bindIp ต้องเป็น 127.0.0.1 (รับเฉพาะในเครื่อง)

sudo systemctl enable --now mongod
sleep 3
mongosh --quiet --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] })'
mongosh --quiet --eval 'while (!db.hello().isWritablePrimary) sleep(500); print("PRIMARY พร้อม")'
```

ใช้ `127.0.0.1:27017` ใน `rs.initiate` (ไม่ใช่ชื่อเครื่อง) ไม่งั้นถ้าเปลี่ยน hostname ทีหลังจะต่อไม่ติด

### 3.3 สร้างผู้ใช้ฐานข้อมูล

สร้างรหัสสุ่มเป็นตัวเลขฐาน 16 (ไม่มีอักขระพิเศษ จึงใส่ใน URL ได้เลยโดยไม่ต้อง encode):

```bash
MONGO_ADMIN_PW=$(openssl rand -hex 16)
MONGO_APP_PW=$(openssl rand -hex 16)
echo "admin      : $MONGO_ADMIN_PW"
echo "netmonitor : $MONGO_APP_PW"                 # จดทั้งสองรหัสไว้ในที่ปลอดภัย

mongosh --quiet admin --eval "db.createUser({ user: 'admin', pwd: '$MONGO_ADMIN_PW', roles: ['root'] })"
mongosh --quiet netmonitor --eval "db.createUser({ user: 'netmonitor', pwd: '$MONGO_APP_PW', roles: [{ role: 'readWrite', db: 'netmonitor' }] })"
```

- `admin` = ผู้ดูแล ใช้ตอนกู้ข้อมูลหรือแก้ปัญหา
- `netmonitor` = ที่โปรแกรมใช้ อ่าน/เขียนได้เฉพาะฐาน `netmonitor`

### 3.4 เปิดการบังคับใช้รหัสผ่าน

replica set ที่เปิด authorization ต้องมี keyFile ด้วย (ใช้เครื่องเดียวก็ต้องมี)

```bash
sudo sh -c 'openssl rand -base64 756 > /etc/mongod.keyfile'
sudo chmod 400 /etc/mongod.keyfile
sudo chown mongodb:mongodb /etc/mongod.keyfile

sudo tee -a /etc/mongod.conf > /dev/null <<'EOF'

security:
  authorization: enabled
  keyFile: /etc/mongod.keyfile
EOF
sudo systemctl restart mongod
```

### 3.5 ให้ MongoDB กลับมาเองเมื่อล้ม

ค่าเริ่มต้นของ `mongod.service` ไม่ restart เอง:

```bash
sudo mkdir -p /etc/systemd/system/mongod.service.d
sudo tee /etc/systemd/system/mongod.service.d/override.conf > /dev/null <<'EOF'
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=5
EOF
sudo systemctl daemon-reload
sudo systemctl restart mongod
```

### 3.6 ตรวจ

```bash
mongosh --quiet "mongodb://netmonitor:$MONGO_APP_PW@127.0.0.1:27017/netmonitor?replicaSet=rs0&authSource=netmonitor&directConnection=true" \
  --eval 'printjson({ ping: db.runCommand({ ping: 1 }).ok, replicaSet: db.hello().setName })'
# { ping: 1, replicaSet: 'rs0' }

mongosh --quiet --eval 'db.getSiblingDB("netmonitor").getCollectionNames()'
# ไม่ใส่รหัส: ต้องขึ้น MongoServerError: Command listCollections requires authentication
```

---

## 4. ติดตั้ง Node.js และโค้ด NetMonitor

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v                                           # v24.x

# ผู้ใช้ระบบสำหรับรันบริการ (ล็อกอินไม่ได้)
sudo useradd --system --create-home --home-dir /opt/netmonitor --shell /usr/sbin/nologin netmonitor

sudo mkdir -p /opt/netmonitor/app
sudo tar -xzf /tmp/netmonitor-src.tgz -C /opt/netmonitor/app
sudo chown -R netmonitor:netmonitor /opt/netmonitor

cd /opt/netmonitor/app
sudo -u netmonitor npm install --legacy-peer-deps          # หน้าเว็บ (ต้องมี --legacy-peer-deps)
cd server
sudo -u netmonitor env MONGOMS_DISABLE_POSTINSTALL=1 npm install
```

- `MONGOMS_DISABLE_POSTINSTALL=1` กันแพ็กเกจทดสอบ (`mongodb-memory-server`) ดาวน์โหลด mongod อีกชุดหลายร้อย MB
  ซึ่งบนเซิร์ฟเวอร์ไม่ได้ใช้ (ใช้ MongoDB ตัวจริงจากข้อ 3)
- ห้ามตั้ง `NODE_ENV=production` ใน shell ตอน `npm install` ไม่งั้นจะข้ามเครื่องมือ build (`vite`, `typescript`, `prisma`)

---

## 5. ตั้งค่า `.env`

```bash
cd /opt/netmonitor/app/server
sudo -u netmonitor cp .env.example .env
openssl rand -base64 48                           # คัดลอกไปใส่ JWT_SECRET
sudo -u netmonitor nano .env
sudo chmod 600 .env
```

แก้เฉพาะบรรทัดเหล่านี้ (ที่เหลือคงไว้):

```ini
DATABASE_URL="mongodb://netmonitor:<MONGO_APP_PW>@127.0.0.1:27017/netmonitor?replicaSet=rs0&authSource=netmonitor&directConnection=true"
JWT_SECRET="<ผลจาก openssl rand>"
NODE_ENV=production
PORT=4000
SEED_ADMIN_PASSWORD="<รหัส Admin ใหม่>"           # ใช้เฉพาะตอนเริ่มฐานข้อมูลใหม่ (ข้อ 6 ทาง ข.)
SYSLOG_ENABLED=true
SYSLOG_PORT=514
```

| ตัวแปร | เหตุผล |
|---|---|
| `DATABASE_URL` | `replicaSet=rs0` จำเป็น (transaction), `authSource=netmonitor` เพราะสร้างผู้ใช้ไว้ในฐานนี้ |
| `JWT_SECRET` | ถ้ายังเป็นค่าตัวอย่าง เซิร์ฟเวอร์จะไม่ยอมเริ่มในโหมด production (ตั้งใจ) |
| `NODE_ENV=production` | เสิร์ฟหน้าเว็บจาก `dist/` ที่พอร์ต 4000 พอร์ตเดียว |
| `CORS_ORIGIN` | ไม่ต้องแก้ หน้าเว็บกับ API มาจาก origin เดียวกันทั้งผ่าน tunnel และ Tailscale |

---

## 6. สร้างฐานข้อมูลและนำข้อมูลเข้า

```bash
cd /opt/netmonitor/app/server
sudo -u netmonitor npx prisma generate
sudo -u netmonitor npx prisma db push            # สร้าง collection + index: ต้องขึ้น "in sync"
```

**ทาง ก. นำข้อมูลเดิมจาก Windows เข้า** (จากข้อ 1.1)

```bash
sudo cp /tmp/netmonitor-export.json /opt/netmonitor/
sudo chown netmonitor:netmonitor /opt/netmonitor/netmonitor-export.json
sudo -u netmonitor npm run db:import -- /opt/netmonitor/netmonitor-export.json
sudo rm /tmp/netmonitor-export.json /opt/netmonitor/netmonitor-export.json     # ไฟล์ลับ ลบเมื่อเสร็จ
```

บัญชีและรหัสผ่านเดิมใช้ได้ แต่ทุกคนต้องล็อกอินใหม่ เพราะ `JWT_SECRET` เปลี่ยน

**ทาง ข. เริ่มใหม่ว่าง ๆ**

```bash
sudo -u netmonitor npm run db:seed                # บัญชี Admin จาก SEED_ADMIN_* ใน .env
```

แล้วเพิ่มอุปกรณ์ในหน้าเว็บด้วยไฟล์ใน `docs/testing/lab-configs/`

> มีไฟล์ SQLite (`netmonitor.db`) จาก NetMonitor รุ่นก่อนย้ายมา MongoDB?
> ใช้ `npm run db:import-sqlite -- <ไฟล์.db>` แทนทาง ก. ได้

---

## 7. Build และลองรัน

```bash
cd /opt/netmonitor/app && sudo -u netmonitor npm run build          # หน้าเว็บ -> dist/
cd server && sudo -u netmonitor npm run build                       # server -> server/dist/
sudo -u netmonitor env SYSLOG_PORT=5514 npm start
```

ผู้ใช้ธรรมดา bind พอร์ต 514 ไม่ได้ จึงลองที่ 5514 ก่อน (ข้อ 8 ให้สิทธิ์) ต้องเห็น:

```
[boot] serving the web app from /opt/netmonitor/app/dist
[boot] NetMonitor collector listening on http://localhost:4000
[poller] started
[syslog] listening on udp/5514 (accepting registered devices and APs only)
[poller] ... polled 7 device(s) ... (7 reachable, 0 failed)
```

จาก Windows เปิด `http://10.10.99.100:4000` → ล็อกอินได้ → อุปกรณ์ Online ครบ → กลับมากด **Ctrl+C**

ถ้าขึ้น `MongoDB is running as a standalone server` = ลืม `replicaSet=rs0` ใน `DATABASE_URL` หรือยังไม่ได้ `rs.initiate` (ข้อ 3.2)

---

## 8. ตั้งเป็นบริการที่กลับมาเองเมื่อล้ม

### 8.1 บริการหลัก `netmonitor`

```bash
sudo tee /etc/systemd/system/netmonitor.service > /dev/null <<'EOF'
[Unit]
Description=NetMonitor (web, API, SNMP/ICMP poller, Syslog receiver)
After=network-online.target mongod.service
Wants=network-online.target mongod.service
# ไม่หยุดพยายาม restart ไม่ว่าจะล้มกี่ครั้ง
StartLimitIntervalSec=0

[Service]
Type=simple
User=netmonitor
Group=netmonitor
WorkingDirectory=/opt/netmonitor/app/server
ExecStart=/usr/bin/node dist/index.js
Environment=NODE_ENV=production
Restart=always
RestartSec=5

# bind udp/514 (Syslog) ได้โดยไม่ต้องเป็น root
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now netmonitor
sudo journalctl -u netmonitor -n 30 --no-pager                   # ต้องเห็น udp/514 (ไม่ใช่ 5514)
```

`Restart=always` ครอบคลุมทั้งโปรแกรมล้มเอง, โดน kill และกรณี MongoDB ยังไม่พร้อมตอนบูต
(NetMonitor เช็กฐานข้อมูลก่อนเริ่ม ถ้ายังไม่พร้อมจะออก แล้ว systemd ลองใหม่ทุก 5 วินาทีจนสำเร็จ)

### 8.2 Watchdog: กรณีโปรแกรมค้างแต่ไม่ล้ม

systemd รู้แค่ว่า process ตายหรือไม่ watchdog จึงเรียก `/api/health` (ซึ่ง ping MongoDB ด้วย) ทุก 2 นาที
ถ้าไม่ตอบ 3 ครั้งติดจะ restart ให้

```bash
sudo tee /usr/local/bin/netmonitor-watchdog > /dev/null <<'EOF'
#!/bin/sh
# MongoDB ไม่ได้รันอยู่ (เช่นถูก stop ด้วยมือ) -> เปิดก่อน
systemctl is-active --quiet mongod || systemctl start mongod
for i in 1 2 3; do
  curl -fsS --max-time 10 http://127.0.0.1:4000/api/health > /dev/null 2>&1 && exit 0
  sleep 10
done
echo "NetMonitor did not answer /api/health 3 times in a row: restarting"
systemctl restart netmonitor
EOF
sudo chmod 755 /usr/local/bin/netmonitor-watchdog

sudo tee /etc/systemd/system/netmonitor-watchdog.service > /dev/null <<'EOF'
[Unit]
Description=Restart NetMonitor when it stops answering /api/health

[Service]
Type=oneshot
ExecStart=/usr/local/bin/netmonitor-watchdog
EOF

sudo tee /etc/systemd/system/netmonitor-watchdog.timer > /dev/null <<'EOF'
[Unit]
Description=Check NetMonitor health every 2 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now netmonitor-watchdog.timer
systemctl list-timers netmonitor-watchdog.timer
```

ดูว่า watchdog เคย restart ไหม: `journalctl -u netmonitor-watchdog --since today`

---

## 9. Firewall

```bash
sudo ufw allow from 10.10.99.0/24 to any port 22 proto tcp      # SSH จากวงจัดการในแล็บ
sudo ufw allow in on tailscale0 to any port 22 proto tcp        # SSH ผ่าน Tailscale (ข้อ 10)
sudo ufw allow from 10.10.99.0/24 to any port 4000 proto tcp    # เว็บจากในแล็บ
sudo ufw allow in on tailscale0 to any port 4000 proto tcp      # เว็บผ่าน Tailscale
sudo ufw allow from 10.10.0.0/16  to any port 514 proto udp     # Syslog จากสวิตช์/AP
sudo ufw allow from 10.255.0.0/16 to any port 514 proto udp     # Syslog จาก RTR1
sudo ufw enable
sudo ufw status numbered
```

- **เพิ่มกฎพอร์ต 22 ก่อน `ufw enable` เสมอ** ไม่งั้น SSH เข้าไม่ได้อีก (ต้องใช้หน้าจอ VMware)
- ไม่เปิดพอร์ต 27017 (MongoDB รับเฉพาะ `127.0.0.1` อยู่แล้ว) และไม่ต้องเปิดพอร์ตให้ Funnel (tailscaled ต่อออกไปเอง แล้วส่งเข้า `127.0.0.1:4000`)

---

## 10. Tailscale สำหรับ SSH ระยะไกล

Tailscale สร้างเครือข่ายส่วนตัวที่เข้ารหัสระหว่างเครื่องของเรา SSH เข้า VM1 ได้จากทุกที่โดยไม่ต้องเปิดพอร์ตบนเราเตอร์
SSH เข้าได้เฉพาะเครื่องใน tailnet ของเรา (คนนอกที่ใช้ลิงก์ Funnel ในข้อ 11 เห็นแค่หน้าเว็บ)

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --hostname=netmon-web
```

คำสั่งจะแสดงลิงก์ `https://login.tailscale.com/a/...` → เปิดในเบราว์เซอร์ → ล็อกอินบัญชีเดียวกับเครื่องที่จะใช้ SSH

```bash
tailscale ip -4                                   # IP ของ VM1 ในเครือข่าย Tailscale (100.x.y.z)
tailscale status                                  # ต้องเห็นเครื่องของเราด้วย
```

**ปิดวันหมดอายุของ key** (ไม่งั้นอีก 180 วัน VM1 จะหลุดจาก Tailscale เอง):
[Tailscale admin console](https://login.tailscale.com/admin/machines) → เครื่อง `netmon-web` → `...` → **Disable key expiry**

**SSH จากเครื่องที่บ้าน** (ติดตั้ง Tailscale และล็อกอินบัญชีเดียวกันแล้ว):

```bash
ssh <user>@netmon-web              # ชื่อเครื่องผ่าน MagicDNS
ssh <user>@100.x.y.z               # หรือใช้ IP จาก tailscale ip -4
```

เว็บผ่าน Tailscale: `http://netmon-web:4000` (หลังทำข้อ 11 ใช้ `https://netmon-web.<tailnet>.ts.net` ได้ทั้งในและนอก tailnet)

ทางเลือก Tailscale SSH (ใช้บัญชี Tailscale ยืนยันตัวตนแทนรหัสผ่าน/คีย์ของ Ubuntu): `sudo tailscale up --ssh --hostname=netmon-web`

---

## 11. เปิดออนไลน์ด้วยโดเมนฟรีที่ไม่เปลี่ยน (Tailscale Funnel)

Funnel ของ Tailscale เปิดเว็บใน VM1 ให้คนบนอินเทอร์เน็ตเข้าได้ที่ URL ถาวร
`https://netmon-web.<ชื่อ tailnet>.ts.net` ฟรี (แพ็กเกจ Personal) มี HTTPS (ใบรับรอง Let's Encrypt ออกให้อัตโนมัติ)
ใช้บัญชี Tailscale เดียวกับข้อ 10 ไม่ต้องลงโปรแกรมเพิ่ม และไม่ต้องเปิดพอร์ตบนเราเตอร์

**URL ไม่เปลี่ยน** แม้ VM รีบูตหรือบริการ restart เพราะมาจากชื่อเครื่อง (`netmon-web`) + ชื่อ tailnet ซึ่งคงที่
ส่วน Telegram มีไว้แจ้งว่า "เซิร์ฟเวอร์กลับมาออนไลน์แล้ว" พร้อมลิงก์ ทุกครั้งที่ VM บูต

**ข้อจำกัดที่ต้องรู้ (เขียนในเล่มด้วย):**

| ข้อจำกัด | ผลกับ NetMonitor | ทางแก้ / หมายเหตุ |
|---|---|---|
| ตั้งชื่อโดเมนเองไม่ได้ทั้งหมด: ได้แค่ `<ชื่อเครื่อง>.<ชื่อ tailnet>.ts.net` | ลิงก์ยาวกว่าโดเมน .com | เปลี่ยนชื่อ tailnet เป็นคำที่อ่านง่ายได้ (ข้อ 11.1) ใช้จริงระยะยาว: ซื้อโดเมน |
| ใช้ได้เฉพาะพอร์ต 443, 8443, 10000 | ไม่มีผล ใช้ 443 อยู่แล้ว | — |
| Tailscale จำกัดแบนด์วิดท์ของ Funnel (ไม่ประกาศตัวเลข) | หน้า Dashboard ใช้ข้อมูลน้อย ไม่มีปัญหา | ไม่เหมาะเสิร์ฟไฟล์ใหญ่ |
| ถ้า `tailscaled` บน VM ล่ม เว็บภายนอกและ SSH ระยะไกลหายพร้อมกัน | เข้าจากบ้านไม่ได้ชั่วคราว | `tailscaled` restart เอง; ในแล็บยังเข้า `http://10.10.99.100:4000` ได้ |

ข้อมูลวิ่งผ่าน relay ของ Tailscale แบบเข้ารหัส และถอดรหัส HTTPS ที่ VM1 เอง Tailscale ไม่เห็นเนื้อหา
Funnel ส่งต่อเข้า `127.0.0.1:4000` ภายในเครื่อง จึงไม่ต้องแก้กฎ ufw ในข้อ 9
คนนอกเห็นแค่หน้าเว็บ ส่วน SSH ยังเข้าได้เฉพาะเครื่องที่อยู่ใน tailnet ของเรา

### 11.1 เปิดสิทธิ์ใน Tailscale admin console (ครั้งเดียว)

1. [DNS](https://login.tailscale.com/admin/dns) → **MagicDNS** = Enabled
2. หน้าเดียวกัน → **HTTPS Certificates** → **Enable HTTPS**
3. (แนะนำ ทำก่อนแจกลิงก์) หน้าเดียวกัน → **Tailnet name** → **Rename tailnet...** เลือกชื่อที่อ่านง่าย
   (Tailscale สุ่มชุดคำมาให้เลือก เช่น `<คำ>-<คำ>.ts.net`) **เปลี่ยนชื่อ tailnet ทีหลัง = URL เปลี่ยน**

### 11.2 เปิด Funnel

```bash
sudo tailscale funnel --bg 4000
```

- ครั้งแรกคำสั่งจะแสดงลิงก์ให้อนุญาต Funnel ใน access policy → เปิดลิงก์ → กดอนุญาต → รันคำสั่งเดิมอีกครั้ง
- `--bg` = ทำงานเบื้องหลังและ **จำค่าไว้ถาวร** หลังรีบูตเปิดเองโดยไม่ต้องสั่งซ้ำ

```bash
tailscale funnel status
```

ต้องเห็นประมาณนี้:

```
# Funnel on:
#     - https://netmon-web.<ชื่อ tailnet>.ts.net

https://netmon-web.<ชื่อ tailnet>.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:4000
```

DNS สาธารณะอาจใช้เวลาไม่เกิน ~10 นาทีในครั้งแรก จากนั้นเปิดลิงก์จากมือถือ (ปิด Wi-Fi ใช้เน็ตมือถือ) ต้องเห็นหน้า Login พร้อมกุญแจ HTTPS

ปิด Funnel (เลิกเปิดสู่อินเทอร์เน็ต แต่ยังใช้ผ่าน Tailscale ได้): `sudo tailscale funnel --https=443 off`

**อย่าลบเครื่อง `netmon-web` ออกจาก admin console แล้วเพิ่มใหม่** ชื่ออาจกลายเป็น `netmon-web-1` ทำให้ URL เปลี่ยน
ถ้าเกิดขึ้น ให้เปลี่ยนชื่อเครื่องกลับใน admin console (Machines → `...` → Edit machine name)

### 11.3 สคริปต์ส่ง URL เข้า Telegram

```bash
sudo apt install -y jq
sudo tee /usr/local/bin/netmonitor-url > /dev/null <<'EOF'
#!/bin/bash
# Announce NetMonitor's public Tailscale Funnel URL on Telegram after boot.
# Waits for Tailscale, makes sure Funnel still points at :4000, keeps the URL in a file.
set -u
URL_FILE="${STATE_DIRECTORY:-/var/lib/netmonitor-url}/url"

host=""
for _ in $(seq 1 60); do
  status=$(tailscale status --json 2>/dev/null) || status=""
  if [ "$(printf '%s' "$status" | jq -r '.BackendState // empty')" = "Running" ]; then
    host=$(printf '%s' "$status" | jq -r '.Self.DNSName // empty' | sed 's/\.$//')
    [ -n "$host" ] && break
  fi
  sleep 5
done
if [ -z "$host" ]; then
  echo "[url] Tailscale is not running after 5 minutes"
  exit 1
fi

tailscale funnel --bg 4000 > /dev/null || echo "[url] could not turn Funnel on"
url="https://${host}"
if tailscale funnel status 2>/dev/null | grep -q 'Funnel on'; then state="ออนไลน์"; else state="Funnel ปิดอยู่ (เข้าได้เฉพาะผ่าน Tailscale)"; fi

echo "$url" > "$URL_FILE"
echo "[url] $url ($state)"
if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
  curl -fsS --max-time 15 "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
    --data-urlencode "text=NetMonitor ${state}: ${url} (บูตเมื่อ $(uptime -s))" > /dev/null \
    || { echo "[url] sending the URL to Telegram failed"; exit 1; }
fi
EOF
sudo chmod 755 /usr/local/bin/netmonitor-url
```

### 11.4 ใส่ Telegram token (ไฟล์ลับ อ่านได้เฉพาะ root)

```bash
sudo tee /etc/netmonitor-url.env > /dev/null <<'EOF'
TELEGRAM_BOT_TOKEN=<token ของบอท>
TELEGRAM_CHAT_ID=<chat id>
EOF
sudo chmod 600 /etc/netmonitor-url.env
```

ใช้บอทและ chat เดียวกับที่ตั้งในหน้า ตั้งค่า → การแจ้งเตือน ของ NetMonitor ได้ ไม่ใช้ Telegram ข้ามข้อนี้ได้ (ดู URL จากไฟล์หรือ `tailscale funnel status` แทน)

### 11.5 บริการ `netmonitor-url` (ทำงานทุกครั้งที่บูต)

```bash
sudo tee /etc/systemd/system/netmonitor-url.service > /dev/null <<'EOF'
[Unit]
Description=Announce NetMonitor public URL (Tailscale Funnel) on Telegram
After=network-online.target tailscaled.service netmonitor.service
Wants=network-online.target tailscaled.service
StartLimitIntervalSec=0

[Service]
Type=oneshot
RemainAfterExit=yes
StateDirectory=netmonitor-url
EnvironmentFile=-/etc/netmonitor-url.env
ExecStart=/usr/local/bin/netmonitor-url
Restart=on-failure
RestartSec=60

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now netmonitor-url
sudo cat /var/lib/netmonitor-url/url                          # URL ปัจจุบัน
```

ควรได้ข้อความ Telegram พร้อมลิงก์ทันที ถ้าส่งไม่สำเร็จ (เช่น เน็ตยังไม่มา) บริการจะลองใหม่ทุก 60 วินาทีจนกว่าจะส่งได้
บริการนี้รันด้วย root เพราะคำสั่ง `tailscale funnel` ต้องใช้สิทธิ์ root; token Telegram อ่านได้เฉพาะ root

ส่งลิงก์อีกครั้งเมื่อไหร่ก็ได้: `sudo systemctl restart netmonitor-url`

**ก่อนส่งลิงก์ให้คนอื่น:** เปลี่ยนรหัส Admin และลบหรือเปลี่ยนรหัสบัญชีทดสอบ `engineer@` / `viewer@`
(รหัสเดิมอยู่ในเอกสารโปรเจกต์) เพราะใครได้ลิงก์ก็เห็นหน้า Login

**ทางเลือกเดิม (Cloudflare Quick Tunnel):** ได้ URL `*.trycloudflare.com` ที่สุ่มใหม่ทุกครั้งที่ restart และไม่รองรับอัปเดตสด (SSE)
จึงเปลี่ยนมาใช้ Funnel ซึ่ง URL คงที่และใช้บัญชี Tailscale เดิม

---

## 12. ให้ VM เปิดเองเมื่อเครื่องจริงเปิด

บริการทั้งหมดใน VM กลับมาเองแล้ว แต่ถ้าเครื่อง Windows ที่รัน VMware รีบูต (เช่น Windows Update) VM จะไม่เปิดเอง

**VMware Workstation 17 ขึ้นไป:**
1. VMware Workstation → แถบ Library → คลิกขวา **My Computer** → **Configure Auto Start VMs**
   (ถ้าไม่มีเมนูนี้ ให้เปิดบริการ Windows ชื่อ "VMware Autostart Service")
2. ติ๊ก `netmon-web` → OK
   VM จะเปิดตอน Windows บูต โดยไม่ต้องมีคนล็อกอิน

**Windows ต้องไม่หลับ:** Settings → System → Power → Screen and sleep → "When plugged in, put my device to sleep after" = **Never**
(ถ้า Windows หลับ VM หยุดทันที และ poll อุปกรณ์ไม่ได้)

**Windows Update:** Settings → Windows Update → Advanced options → Active hours ตั้งช่วงที่ใช้งาน เพื่อไม่ให้รีบูตกลางวัน

---

## 13. ทดสอบการกู้คืนตัวเอง

ทำทุกข้อแล้วจดผล (เวลา, ใช้เวลากลับมากี่วินาที, ภาพหน้าจอ) เป็นหลักฐานในบทที่ 4

| # | ทำ | ผลที่ต้องได้ | ตรวจด้วย |
|---|---|---|---|
| R1 | `sudo kill -9 $(systemctl show -p MainPID --value netmonitor)` | กลับมาใน ~5 วินาที | `systemctl status netmonitor` (Active: active, เวลาเริ่มใหม่) |
| R2 | `sudo kill -9 $(pidof mongod)` | mongod กลับมาใน ~5 วินาที; หน้าเว็บอาจ error ไม่กี่วินาทีแล้วใช้ได้ต่อ | `systemctl status mongod`, เปิดหน้าเว็บ |
| R3 | `sudo kill -STOP $(systemctl show -p MainPID --value netmonitor)` (ค้างแต่ไม่ตาย) | ภายใน ~5 นาที watchdog สั่ง restart | `journalctl -u netmonitor-watchdog` |
| R4 | `sudo systemctl kill -s KILL tailscaled` | tailscaled กลับมาเอง ลิงก์ Funnel เดิมเปิดได้อีก (URL เดิม) | `tailscale funnel status`, เปิดลิงก์ด้วยเน็ตมือถือ |
| R5 | `sudo reboot` | ทุกบริการกลับมา, Tailscale SSH ได้, Telegram ได้ข้อความพร้อม URL เดิม | `systemctl is-active mongod netmonitor netmonitor-url tailscaled` |
| R6 | รีบูต Windows | VM1 เปิดเอง (ข้อ 12) แล้วเป็นแบบ R5 | หน้าจอ VMware / Telegram |

R3: ถ้าไม่ต้องการรอ ให้รัน `sudo /usr/local/bin/netmonitor-watchdog` เองได้เลย

---

## 14. สำรองฐานข้อมูลอัตโนมัติ

ทุกวันตี 2:30 ด้วย `mongodump` (มากับ `mongodb-org`) เก็บย้อนหลัง 14 วัน

```bash
sudo install -d -m 700 /var/backups/netmonitor
sudo tee /usr/local/sbin/netmonitor-backup > /dev/null <<'EOF'
#!/bin/sh
set -e
URL=$(grep '^DATABASE_URL=' /opt/netmonitor/app/server/.env | cut -d= -f2- | tr -d '"')
mongodump --quiet --uri="$URL" --gzip --archive="/var/backups/netmonitor/netmonitor-$(date +%F).gz"
find /var/backups/netmonitor -name 'netmonitor-*.gz' -mtime +14 -delete
EOF
sudo chmod 700 /usr/local/sbin/netmonitor-backup
echo '30 2 * * * root /usr/local/sbin/netmonitor-backup' | sudo tee /etc/cron.d/netmonitor-backup
sudo /usr/local/sbin/netmonitor-backup && sudo ls -lh /var/backups/netmonitor/       # ลองทันที 1 ครั้ง
```

**กู้คืน** (ทับข้อมูลปัจจุบันทั้งหมด):

```bash
sudo systemctl stop netmonitor
URL=$(sudo grep '^DATABASE_URL=' /opt/netmonitor/app/server/.env | cut -d= -f2- | tr -d '"')
sudo mongorestore --uri="$URL" --gzip --archive=/var/backups/netmonitor/netmonitor-<วันที่>.gz --drop
sudo systemctl start netmonitor
```

สำรองไว้ในเครื่องเดียวกันไม่ช่วยถ้าดิสก์ VM เสีย ควรคัดลอกไฟล์ออกไปเก็บที่อื่นเป็นระยะ
(เช่น `scp` ผ่าน Tailscale มาเครื่องผู้ดูแล) และถ่าย Snapshot VM ก่อนวันนำเสนอ

---

## 15. ตรวจหลังติดตั้ง

| ตรวจ | ผลที่ต้องได้ |
|---|---|
| `systemctl is-active mongod netmonitor netmonitor-url tailscaled` | `active` ทั้ง 4 บรรทัด |
| `systemctl is-enabled mongod netmonitor netmonitor-url netmonitor-watchdog.timer` | `enabled` ทั้งหมด |
| `tailscale funnel status` | `(Funnel on)` และ `proxy http://127.0.0.1:4000` |
| หน้าอุปกรณ์ | 7 ตัว Online ป้าย `ok` |
| ตั้งค่า → การ์ด Collector | ตัวรับ Syslog udp/514 "กำลังรับข้อมูล" |
| Syslog | บนสวิตช์ `conf t` → `end` → Event Log ขึ้น `%SYS-5-CONFIG_I` |
| SSH ดึง Config | ตั้งค่า → สำรองข้อมูล Config → CSW1 → "ดึง Config ผ่าน SSH" สำเร็จ |
| เวลา | เวลาใน Event Log ตรงกับนาฬิกาจริง (ไม่ช้า 7 ชม.) |
| จากในแล็บ | `http://10.10.99.100:4000` |
| ผ่าน Tailscale | `ssh <user>@netmon-web` และ `http://netmon-web:4000` |
| จากอินเทอร์เน็ต | ลิงก์ `https://netmon-web.<tailnet>.ts.net` จาก Telegram เปิดได้ด้วยเน็ตมือถือ |
| อัปเดตสดผ่าน Funnel | เปิดลิงก์ Funnel ค้างไว้ แล้วถอดสายพอร์ตที่มีเพื่อนบ้าน → Alert ขึ้นเองโดยไม่ต้องรีเฟรช (ถ้าไม่ขึ้นจนครบ 5 นาที = SSE ไม่ผ่าน จดลงผลทดสอบ) |
| การกู้คืน | ข้อ 13 ผ่านครบ |

---

## 16. อัปเดตโค้ดครั้งต่อไป

บน Windows ทำข้อ 1.2 แล้วส่งเฉพาะ `netmonitor-src.tgz` (ไม่ต้อง export ข้อมูล) จากนั้นบน VM1:

```bash
sudo systemctl stop netmonitor
sudo tar -xzf /tmp/netmonitor-src.tgz -C /opt/netmonitor/app        # ทับโค้ด ไม่แตะ .env
sudo chown -R netmonitor:netmonitor /opt/netmonitor/app
cd /opt/netmonitor/app && sudo -u netmonitor npm install --legacy-peer-deps && sudo -u netmonitor npm run build
cd server
sudo -u netmonitor env MONGOMS_DISABLE_POSTINSTALL=1 npm install
sudo -u netmonitor npx prisma db push                               # เพิ่ม index ใหม่ (ถ้ามี) ไม่ลบข้อมูล
sudo -u netmonitor npm run build
sudo systemctl start netmonitor
```

**ห้ามอัป Prisma เป็นเวอร์ชัน 7** (คำสั่ง `npm i prisma@latest`) เพราะ Prisma 7 ยังไม่รองรับ MongoDB
`package.json` ล็อกไว้ที่ `^6` อยู่แล้ว

เมื่อโค้ดขึ้น GitHub แล้วเปลี่ยนเป็น `git pull` แทน tar ได้

---

## 17. ปัญหาที่พบบ่อย

| อาการ | สาเหตุ | แก้ |
|---|---|---|
| `scp` ค้าง / หมดเวลา | Windows ยังไม่ได้ IP .101 (เป็น 169.254) | ข้อ 1.3 |
| `MongoDB is running as a standalone server` | `DATABASE_URL` ไม่มี `replicaSet=rs0` หรือยังไม่ `rs.initiate` | ข้อ 3.2, ข้อ 5 |
| `Authentication failed` | รหัสใน `DATABASE_URL` ผิด หรือไม่มี `authSource=netmonitor` | ข้อ 3.6 ลองต่อด้วย mongosh |
| `mongod` ไม่ขึ้นหลังเปิด security | สิทธิ์ keyfile ผิด | `sudo chmod 400 /etc/mongod.keyfile && sudo chown mongodb:mongodb /etc/mongod.keyfile`, ดู `/var/log/mongodb/mongod.log` |
| `Illegal instruction` ตอนเปิด mongod | CPU ไม่มี AVX | ข้อ 2 |
| `JWT_SECRET must be set ...` | ลืมแก้ `.env` | ข้อ 5 |
| log ขึ้น `[boot] no web app found at ...` | ยังไม่ `npm run build` ที่โฟลเดอร์หลัก | ข้อ 7 |
| `Permission denied on udp/514` | ไม่ได้รันผ่าน systemd หรือบรรทัด `AmbientCapabilities` หาย | ข้อ 8.1 |
| เวลาในเว็บช้า 7 ชั่วโมง | timezone ของ VM เป็น UTC | ข้อ 2 แล้ว `sudo systemctl restart netmonitor` |
| ping ได้แต่ทุกตัว `snmp_silent` | IP ชนกับ Windows หรือ ACL บนอุปกรณ์ยังเป็นรุ่นแรก | ข้อ 1.3, [lab-configs/README.md ข้อ 2](testing/lab-configs/README.md) |
| ทุกตัว `icmp_blocked` | `ping_group_range` ถูกปิด | ข้อ 2 |
| ไม่ได้ URL ใน Telegram | token/chat id ผิด หรือ VM ออกเน็ตไม่ได้ | `journalctl -u netmonitor-url -n 50`, ดู URL จาก `/var/lib/netmonitor-url/url` |
| `tailscale funnel` ขึ้นว่า Funnel ไม่ได้รับอนุญาต | ยังไม่อนุญาตใน access policy หรือยังไม่เปิด HTTPS Certificates | ข้อ 11.1 แล้วเปิดลิงก์ที่คำสั่งแสดง |
| ลิงก์ Funnel เปิดจากเน็ตมือถือไม่ได้ (ในเครื่องเปิดได้) | DNS สาธารณะยังไม่อัปเดต (ครั้งแรก) | รอ ~10 นาที แล้ว `tailscale funnel status` |
| URL กลายเป็น `netmon-web-1` | ลบเครื่องแล้วล็อกอินใหม่ | เปลี่ยนชื่อเครื่องใน admin console (ข้อ 11.2) |
| SSH ผ่าน Tailscale ไม่ได้ | ufw ไม่ได้เปิดบน `tailscale0` หรือ key หมดอายุ | ข้อ 9, ข้อ 10 |

ดู log: `journalctl -u netmonitor -f` · `journalctl -u mongod` · `journalctl -u netmonitor-url` · `journalctl -u tailscaled`
