# คู่มือติดตั้ง NetMonitor บน VM 2 ตัว (Lab อุปกรณ์จริง)

| VM | ชื่อ | หน้าที่ | IP ในแล็บ | อ้างอิง ทก. |
|---|---|---|---|---|
| VM1 | `netmon-web` | รัน NetMonitor (Collector + หน้าเว็บ) และเปิดออนไลน์ผ่าน Cloudflare Tunnel | 10.10.99.100 | 2.6.2, 2.7.1 |
| VM2 | `srv-test01` | เซิร์ฟเวอร์ Linux ที่ NetMonitor ต้องเฝ้าระวัง (อุปกรณ์ประเภท Server) | 10.10.20.10 | 2.3.3.4, 2.5.5 |

ใช้คู่กับ:
- [testing/lab-configs/README.md](testing/lab-configs/README.md) — config ของ Router/Switch/AP และแผน IP
- [`thesis/manuals/NetMonitor_Installation_Guide.docx`](../thesis/manuals/NetMonitor_Installation_Guide.docx) — คู่มือติดตั้งแบบทั่วไป (คำสั่งชุดเดียวกัน แต่ใช้ IP ตัวอย่าง 192.168.99.x)

> **สถานะเอกสาร:** เขียนจากโค้ดปัจจุบันและคู่มือติดตั้งเดิมที่ทดสอบแล้ว
> ส่วนที่เพิ่มใหม่ในฉบับนี้ (การ์ดสองใบของ VM1, สิทธิ์ bind พอร์ต 514, ย้ายฐานข้อมูล, VM2 ทั้งหมด)
> **ยังไม่ได้ทดลองบน VM จริง** ทำตามแล้วให้จดผลไว้ที่ `thesis/test-results/` ก่อนอ้างในเล่ม

---

## 0. ภาพรวมเครือข่าย

```
                        อินเทอร์เน็ต  <---- Cloudflare Tunnel (ขาออกอย่างเดียว ไม่ต้องเปิดพอร์ต)
                              ^
                              | NIC2: NAT (VMnet8) ผ่าน Wi-Fi ของเครื่องโฮสต์
 +----------------------------|--------------------------- เครื่องโฮสต์ Windows (VMware Workstation)
 |  [ VM1 netmon-web ]  NIC1: Bridged (VMnet0) 10.10.99.100 ----+
 |  [ VM2 srv-test01 ]  NIC1: Bridged (VMnet2) 10.10.20.10 --+  |
 +-----------------------------------------------------------|--|--
                                       การ์ด LAN ใบที่ 2      |  | การ์ด LAN "Ethernet" (ใบที่ต่ออยู่ตอนนี้)
                                                CSW1 Gi1/0/13 |  | CSW1 Gi1/0/24
                                                   (VLAN 20)  v  v (VLAN 99 MGMT)
                                                      [ CSW1 3850 ] --- อุปกรณ์อื่นตามผังแล็บ
```

ทำไมจัดแบบนี้:
- **อุปกรณ์ทุกตัวตอบ SNMP ให้ทั้งวง `10.10.99.0/24`** (`access-list 10`) แต่**ส่ง Syslog ไปที่ `10.10.99.100` ที่เดียว** (`logging host`)
  ให้ VM1 ใช้ .100 จึงได้ทั้ง SNMP และ Syslog โดยไม่ต้องแก้อุปกรณ์ ส่วนเครื่องโฮสต์ย้ายไปใช้ `10.10.99.101` (ยัง SNMP/SSH ได้ แต่ไม่ได้รับ Syslog)
  อุปกรณ์ที่ใส่ config รุ่นแรกไว้ยังอนุญาตแค่ .100 ดูคำสั่งอัปเดตใน [lab-configs/README.md ข้อ 2](testing/lab-configs/README.md)
- **VM1 มีการ์ดสองใบ:** ใบแรกคุยกับอุปกรณ์ในแล็บ ใบที่สองออกอินเทอร์เน็ต (Cloudflare, Telegram)
  ไม่ต้องพึ่ง WAN ของ RTR1 ถ้าเน็ตคณะที่ต่อ RTR1 ใช้ไม่ได้ เว็บก็ยังออนไลน์ได้
- **VM2 อยู่ VLAN 20 (SERVER)** เหมือนเซิร์ฟเวอร์จริงในคณะ: NetMonitor ต้อง route ผ่าน CSW1 ไปหา
  ถ้าไม่มีการ์ด LAN ใบที่ 2 ดูทางเลือก B ในข้อ 3.1

---

## 1. เตรียมเครื่องโฮสต์ (Windows + VMware Workstation)

### 1.1 ตั้งสะพาน (Bridged) ให้ผูกกับการ์ดที่ถูกใบ

VMware ตั้งค่าเริ่มต้นเป็น "Bridged: Automatic" ซึ่งอาจไปผูกกับ Wi-Fi ทำให้ VM ไม่เห็นแล็บเลย

1. เปิด VMware Workstation → **Edit → Virtual Network Editor** → กด **Change Settings** (ต้องเป็น Admin)
2. เลือก **VMnet0** → Bridged to: เลือกการ์ด LAN ที่ต่อสายไป CSW1 Gi1/0/24 (การ์ดที่ Windows ชื่อ `Ethernet`)
   **ห้ามเลือก Automatic**
3. (ทางเลือก A ของ VM2) กด **Add Network → VMnet2** → Bridged to: การ์ด LAN ใบที่ 2 ที่ต่อสายไป CSW1 Gi1/0/13
4. **VMnet8 (NAT)** ปล่อยตามเดิม ใช้ออกอินเทอร์เน็ต

ดูชื่อการ์ดจริงใน Windows: `Get-NetAdapter | Format-Table Name, InterfaceDescription, Status`

### 1.2 ย้าย IP ของเครื่องโฮสต์

ตอนนี้เครื่องโฮสต์ใช้ `10.10.99.100` อยู่ ต้องคืนให้ VM1

1. **หยุด NetMonitor ที่รันบนเครื่องโฮสต์ก่อน** (ปิด terminal ที่รัน `npm run dev` ทั้งสองฝั่ง)
   ไม่งั้นจะมี Collector สองตัว poll พร้อมกัน และตัวบนโฮสต์จะขึ้น SNMP Not Responding ทุกตัวหลังเปลี่ยน IP
2. ถ้าจะย้ายข้อมูลเดิมไป VM1 (ข้อ 2.6) ให้เก็บไฟล์ `server\prisma\netmonitor.db` ไว้ตอนนี้ (หลังหยุดเซิร์ฟเวอร์แล้ว)
3. ตั้ง IP การ์ด `Ethernet` ใหม่: IP `10.10.99.101` mask `255.255.255.0` **Gateway เว้นว่าง**
   (เว้นว่างเพื่อให้ Windows ยังออกเน็ตทาง Wi-Fi; โฮสต์คุยกับ VM1 ได้เพราะอยู่วงเดียวกัน)

หลังย้าย โฮสต์ยัง SNMP/SSH ไปหาอุปกรณ์ได้ (ACL อนุญาตทั้ง 10.10.99.0/24) แต่**อย่ารัน NetMonitor สองเครื่องพร้อมกัน**
เพราะจะ poll ซ้ำ และ Alert/Backup จะแยกอยู่สองฐานข้อมูล งาน poll เป็นของ VM1

---

## 2. VM1 `netmon-web` — เว็บ NetMonitor

### 2.1 สร้าง VM

| รายการ | ค่า |
|---|---|
| ระบบปฏิบัติการ | Ubuntu Server 24.04 LTS (ไม่ใช่ Desktop) |
| vCPU / RAM / ดิสก์ | 2 / 2 GB / 20 GB |
| Network Adapter 1 | Custom: **VMnet0** (Bridged ไปการ์ด `Ethernet`) |
| Network Adapter 2 | **NAT** (VMnet8) |
| ตอนติดตั้ง | ติ๊ก **Install OpenSSH server**; hostname `netmon-web`; ตั้ง network ทีหลัง (ข้อ 2.2) |

ถ่าย **Snapshot** หลังติดตั้ง Ubuntu เสร็จ ก่อนทำข้อต่อไป

### 2.2 ตั้งค่าเครือข่าย (netplan)

ดูชื่อการ์ด: `ip -br link` — ปกติบน VMware คือ `ens33` (ใบที่ 1) และ `ens34` หรือ `ens37` (ใบที่ 2)
ใบที่ 1 = MAC ตรงกับ Adapter 1 ในหน้า VM Settings → Advanced

```bash
sudo nano /etc/netplan/50-cloud-init.yaml
```

```yaml
network:
  version: 2
  ethernets:
    ens33:                      # NIC1 -> แล็บ (VLAN 99)
      dhcp4: false
      addresses: [10.10.99.100/24]
      routes:                   # ไม่มี default route ทางนี้ ใช้แค่วงของแล็บ
        - to: 10.10.0.0/16      # VLAN 10/20/30/99 ทั้งหมด (รวม AP และ VM2)
          via: 10.10.99.1
        - to: 10.255.0.0/16     # ลิงก์ RTR1 <-> CSW1 (IP ของ RTR1 = 10.255.0.1)
          via: 10.10.99.1
    ens34:                      # NIC2 -> อินเทอร์เน็ต (NAT ของ VMware)
      dhcp4: true
      nameservers:
        addresses: [8.8.8.8, 1.1.1.1]
```

```bash
sudo chmod 600 /etc/netplan/50-cloud-init.yaml
sudo netplan apply
ip -br addr                    # ens33 = 10.10.99.100/24, ens34 = 192.168.x.x จาก NAT
ip route                       # default ต้องออก ens34, 10.10.0.0/16 ต้องออก ens33
```

ทางเลือก (การ์ดใบเดียว): ตัด `ens34` ออก แล้วใส่ `- to: default via: 10.10.99.1` ใต้ `ens33` แทนสองบรรทัด route
แบบนี้ออกเน็ตผ่าน RTR1 (NAT ที่ RTR1) ใช้ได้เฉพาะเมื่อ Gi0/0 ของ RTR1 ได้เน็ตจริง

### 2.3 ตรวจว่าเข้าถึงอุปกรณ์ได้ (ห้ามข้าม)

```bash
sudo apt update && sudo apt install -y snmp iputils-ping traceroute
ping -c 2 10.10.99.1                       # CSW1
ping -c 2 10.255.0.1                       # RTR1 (ผ่าน CSW1)
traceroute -n 10.10.99.11                  # ต้องถึงใน 1 hop ทาง ens33
snmpget -v2c -c <SNMP_RO_COMMUNITY> 10.10.99.1 1.3.6.1.2.1.1.5.0    # ต้องได้ CSW1.netmon.lab
ping -c 2 1.1.1.1                          # ออกเน็ตทาง ens34
```

`snmpget` เงียบแต่ ping ได้ = IP ของ VM ไม่อยู่ในวง `10.10.99.0/24`, อุปกรณ์ยังใช้ ACL รุ่นแรก (อนุญาตแค่ .100) หรือพิมพ์ community ผิด

### 2.4 ติดตั้งซอฟต์แวร์

> **ถ้าโค้ดล่าสุดยังไม่ได้ commit ขึ้น GitHub** อย่าใช้ `git clone` ข้างล่าง ให้ทำตาม [deploy-vm1.md](deploy-vm1.md)
> ซึ่งแพ็กโค้ดจากเครื่อง Windows ส่งไปตรง ๆ (clone จะได้โค้ดเก่า และ `prisma db push` จะลบคอลัมน์ใหม่ของฐานข้อมูลที่ย้ายมา)

```bash
sudo apt install -y git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v                                    # v22.x

sudo useradd --system --create-home --home-dir /opt/netmonitor --shell /usr/sbin/nologin netmonitor
sudo git clone https://github.com/TypeN2003/netmronitorV2.git /opt/netmonitor/app
sudo chown -R netmonitor:netmonitor /opt/netmonitor

cd /opt/netmonitor/app
sudo -u netmonitor npm install --legacy-peer-deps   # ต้องมี --legacy-peer-deps (esbuild ปินไว้คนละรุ่นกับ vite)
cd server
sudo -u netmonitor npm install
```

### 2.5 ตั้งค่า `.env`

```bash
cd /opt/netmonitor/app/server
sudo -u netmonitor cp .env.example .env
openssl rand -base64 48                    # คัดลอกไปใส่ JWT_SECRET
sudo -u netmonitor nano .env
sudo chmod 600 .env
```

| ตัวแปร | ค่า | เหตุผล |
|---|---|---|
| `JWT_SECRET` | ค่าจาก `openssl rand` | ถ้ายังเป็นค่าตั้งต้น เซิร์ฟเวอร์จะไม่ยอมเริ่มในโหมด production |
| `NODE_ENV` | `production` | เปิดการตรวจความปลอดภัย และเสิร์ฟหน้าเว็บจาก `dist/` |
| `PORT` | `4000` | Cloudflare Tunnel ชี้มาที่พอร์ตนี้ |
| `SEED_ADMIN_PASSWORD` | รหัสที่ตั้งเอง | ตั้งก่อน `npm run setup` ไม่งั้นได้ `admin123` |
| `SYSLOG_ENABLED` / `SYSLOG_PORT` | `true` / `514` | อุปกรณ์ในแล็บส่งมาที่ 514 (`logging host 10.10.99.100`) สิทธิ์ bind ให้ใน systemd (ข้อ 2.8) |
| `POLLER_ENABLED` | `true` | |

### 2.6 ฐานข้อมูล — เลือกทางใดทางหนึ่ง

**ทาง ก. เริ่มใหม่** (ต้องเพิ่มอุปกรณ์ใหม่ทั้งหมดด้วยไฟล์ `.cfg` ใน `docs/testing/lab-configs/`)

```bash
cd /opt/netmonitor/app/server
sudo -u netmonitor npm run setup           # สร้าง DB + บัญชี Admin แรก
```

**ทาง ข. ย้ายข้อมูลจากเครื่องโฮสต์** (อุปกรณ์ 7 ตัว, Topology, Backup, Alert ตามมาด้วย)

จากเครื่องโฮสต์ (PowerShell) หลังหยุดเซิร์ฟเวอร์แล้ว:
```powershell
scp server\prisma\netmonitor.db <user>@10.10.99.100:/tmp/
```
บน VM1:
```bash
sudo mv /tmp/netmonitor.db /opt/netmonitor/app/server/prisma/netmonitor.db
sudo chown netmonitor:netmonitor /opt/netmonitor/app/server/prisma/netmonitor.db
cd /opt/netmonitor/app/server
sudo -u netmonitor npx prisma generate
sudo -u netmonitor npx prisma db push      # ปรับตารางให้ตรง schema ล่าสุด ไม่ลบข้อมูล
```
บัญชีผู้ใช้ย้ายมาด้วย (รหัสเดิม) แต่ทุกคนต้องล็อกอินใหม่เพราะ `JWT_SECRET` เปลี่ยน
ไฟล์ DB เก็บ SNMP community, รหัส SNMPv3, รหัส SSH และ Bot token **เป็นข้อความธรรมดา** ให้ถือเป็นไฟล์ลับ อย่า commit และลบออกจาก `/tmp` หลังย้าย

### 2.7 Build และลองรัน

```bash
cd /opt/netmonitor/app && sudo -u netmonitor npm run build
cd server && sudo -u netmonitor npm run build
sudo -u netmonitor NODE_ENV=production SYSLOG_PORT=5514 npm start
```
ลองรันด้วย `SYSLOG_PORT=5514` เพราะผู้ใช้ธรรมดา bind 514 ไม่ได้ (ข้อ 2.8 แก้ให้)
ต้องเห็น `[boot] serving the web app from ...` และ `[syslog] listening on udp/5514`
เปิดจากเครื่องโฮสต์: `http://10.10.99.100:4000` → ล็อกอินได้ → Ctrl+C

### 2.8 ตั้งเป็นบริการ systemd (รวมสิทธิ์ Syslog 514)

```bash
sudo nano /etc/systemd/system/netmonitor.service
```

```ini
[Unit]
Description=NetMonitor SNMP Collector, Syslog receiver and Web Dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=netmonitor
Group=netmonitor
WorkingDirectory=/opt/netmonitor/app/server
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

# ให้ผู้ใช้ netmonitor bind udp/514 ได้ (พอร์ตต่ำกว่า 1024) โดยไม่ต้องรันเป็น root
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/netmonitor/app/server/prisma

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now netmonitor.service
sudo journalctl -u netmonitor.service -n 30 --no-pager
```

ต้องเห็นทั้งสามบรรทัด:
- `[boot] serving the web app from /opt/netmonitor/app/dist`
- `[syslog] listening on udp/514 (accepting registered devices and APs only)`
- `[poller] started`

ถ้าเจอ `Permission denied on udp/514` แปลว่าบรรทัด `AmbientCapabilities` ไม่มีผล ตรวจว่าวางใน `[Service]`

**ICMP (สถานะอุปกรณ์ = ICMP + SNMP):** Collector เรียกคำสั่ง `ping` ของระบบ ซึ่งบน Ubuntu ใช้ ICMP socket แบบไม่ต้องเป็น root
ตรวจว่าเปิดอยู่: `sysctl net.ipv4.ping_group_range` ต้องได้ `0 2147483647`
ถ้าในหน้าเว็บทุกตัวขึ้นป้าย `icmp_blocked` ทั้งที่ ping จาก shell ได้ แปลว่าค่านี้ถูกปิด:
`echo 'net.ipv4.ping_group_range = 0 2147483647' | sudo tee /etc/sysctl.d/60-ping.conf && sudo sysctl --system`

### 2.9 Firewall บน VM1

```bash
sudo ufw allow from 10.10.99.0/24 to any port 22 proto tcp     # SSH จาก VLAN จัดการ
sudo ufw allow from 10.10.99.0/24 to any port 4000 proto tcp   # เปิดเว็บตรงจากในแล็บ
sudo ufw allow from 10.10.0.0/16 to any port 514 proto udp     # Syslog จากสวิตช์/AP/VM2
sudo ufw allow from 10.255.0.0/16 to any port 514 proto udp    # Syslog จาก RTR1
sudo ufw enable
sudo ufw status numbered
```
Cloudflare Tunnel เป็นการเชื่อมต่อขาออก ไม่ต้องเปิดพอร์ตขาเข้า
SNMP/ping เป็นฝ่าย VM1 ส่งออกไป ufw ปล่อยคำตอบกลับเอง

### 2.10 เปิดออนไลน์ด้วย Cloudflare Tunnel

1. Cloudflare Dashboard → **Zero Trust → Networks → Tunnels → Create a tunnel** → Cloudflared → ตั้งชื่อ `netmonitor-tunnel`
2. เลือก Debian แล้วรันคำสั่งที่หน้าเว็บให้มาบน VM1:
   ```bash
   curl -L --output cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
   sudo dpkg -i cloudflared.deb
   sudo cloudflared service install <TOKEN ของคุณ>      # อย่าใส่ token ลงเอกสารหรือ repo
   ```
3. **Public Hostname:** Subdomain `netmonit`, Domain โดเมนของคุณ, Type **HTTP**, URL **`localhost:4000`**
4. ทดสอบจากมือถือที่ใช้เน็ตมือถือ: `https://netmonit.<โดเมน>` ต้องเห็นหน้า Login พร้อมกุญแจ

ไม่ต้องแก้ `CORS_ORIGIN` เพราะเว็บและ API มาจาก origin เดียวกัน

**ก่อนเปิดให้คนนอกเห็น:**
- เปลี่ยนรหัส Admin และระงับสิทธิ์บัญชีทดสอบ (`engineer@` / `viewer@` ที่รหัสอยู่ในเอกสาร) ที่หน้า Users
- เปิด **Cloudflare Access** (Zero Trust → Access → Applications) ให้ยืนยันตัวตนก่อนเห็นหน้า Login
- ถ่าย Snapshot ของ VM1 หลังทุกอย่างผ่าน เก็บไว้กู้ก่อนวันนำเสนอ

### 2.11 ตรวจหลังติดตั้ง

| ตรวจอะไร | ผลที่ต้องได้ |
|---|---|
| หน้าอุปกรณ์ | 7 ตัว Online, ป้ายเหตุผล `ok` (ICMP + SNMP) |
| หน้าตั้งค่า → การ์ด Collector | "ตัวรับ Syslog (udp/514): กำลังรับข้อมูล" |
| Syslog | บนสวิตช์ตัวใดก็ได้ `configure terminal` → `end` → หน้า Event Log ต้องมี `%SYS-5-CONFIG_I` จากสวิตช์ตัวนั้น |
| Topology | เส้น 6 เส้นมีเลขพอร์ตจาก LLDP/CDP |
| จากภายนอก | เปิดโดเมนผ่านเน็ตมือถือได้ |

อัปเดตโค้ดภายหลัง:
```bash
cd /opt/netmonitor/app && sudo -u netmonitor git pull
sudo -u netmonitor npm install --legacy-peer-deps && sudo -u netmonitor npm run build
cd server && sudo -u netmonitor npm install && sudo -u netmonitor npx prisma db push && sudo -u netmonitor npm run build
sudo systemctl restart netmonitor.service
```

---

## 3. VM2 `srv-test01` — เซิร์ฟเวอร์ที่ต้องทดสอบ (ทก. 2.3.3.4)

เป็นเครื่อง Linux ธรรมดาที่เปิด SNMP ให้ NetMonitor อ่าน CPU/RAM/Interface (HOST-RESOURCES-MIB)
และส่ง Syslog เข้ามา ใช้ทดสอบกรณีที่ทำกับสวิตช์จริงไม่สะดวก เช่น CPU เต็ม, SNMP ดับ, บล็อก ping, เครื่องดับ

### 3.1 สร้าง VM และเลือกตำแหน่งในเครือข่าย

| รายการ | ค่า |
|---|---|
| ระบบปฏิบัติการ | Ubuntu Server 24.04 LTS |
| vCPU / RAM / ดิสก์ | 1 / 1 GB / 10 GB |
| ตอนติดตั้ง | ติ๊ก Install OpenSSH server; hostname `srv-test01` |

**ติดตั้งแพ็กเกจก่อน (ข้อ 3.2) ตอนการ์ดยังเป็น NAT** แล้วค่อยย้ายเข้าแล็บ (ข้อ 3.3)
เพราะในแล็บ VM2 ออกเน็ตได้ก็ต่อเมื่อ RTR1 มีเน็ต

| ทางเลือก | การ์ดของ VM2 | สาย | IP / Gateway | ใช้เมื่อ |
|---|---|---|---|---|
| **A (แนะนำ)** | VMnet2 (Bridged ไปการ์ด LAN ใบที่ 2 เช่น USB LAN) | การ์ดใบที่ 2 → CSW1 **Gi1/0/13** (VLAN 20) | 10.10.20.10/24 / 10.10.20.1 | มีการ์ด LAN ใบที่ 2 |
| B | VMnet0 (Bridged ใบเดียวกับ VM1) | ใช้สายเดิมที่ Gi1/0/24 (VLAN 99) | 10.10.99.50/24 / 10.10.99.1 | มีการ์ดใบเดียว |

ทาง B ใช้ได้ แต่เซิร์ฟเวอร์จะอยู่ในวงจัดการ ซึ่งไม่ตรงกับการออกแบบจริง (เขียนในเล่มว่าเป็นข้อจำกัดของแล็บ)
ข้อต่อไปเขียนด้วยค่าของทาง A ถ้าใช้ทาง B ให้แทน IP เป็น `10.10.99.50` และ gateway `10.10.99.1`

### 3.2 ติดตั้งแพ็กเกจ (ตอนยังเป็น NAT)

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y snmpd snmp lldpd stress-ng
```

| แพ็กเกจ | ใช้ทำอะไร |
|---|---|
| `snmpd` | SNMP agent ให้ NetMonitor อ่าน CPU/RAM/Interface |
| `lldpd` | ส่ง LLDP ให้ CSW1 เห็นว่า VM2 ต่ออยู่พอร์ตไหน → เลขพอร์ตบนเส้น Topology (ทก. 2.3.4.3) |
| `stress-ng` | ทำให้ CPU เกินเกณฑ์ เพื่อทดสอบ Alert (ทก. 2.3.11.1.3) |
| `rsyslog` | มากับ Ubuntu อยู่แล้ว ใช้ส่ง Syslog ไป NetMonitor |

### 3.3 ตั้งค่าเครือข่าย

ปิด VM → Settings → Network Adapter → **Custom: VMnet2** (ทาง A) หรือ **VMnet0** (ทาง B) → เปิด VM

```bash
sudo nano /etc/netplan/50-cloud-init.yaml
```
```yaml
network:
  version: 2
  ethernets:
    ens33:
      dhcp4: false
      addresses: [10.10.20.10/24]
      routes:
        - to: default
          via: 10.10.20.1
      nameservers:
        addresses: [8.8.8.8, 1.1.1.1]
```
```bash
sudo chmod 600 /etc/netplan/50-cloud-init.yaml
sudo netplan apply
ping -c 2 10.10.20.1          # SVI VLAN 20 บน CSW1
ping -c 2 10.10.99.100        # VM1
```

### 3.4 ตั้งค่า SNMP (snmpd)

ค่าเริ่มต้นของ Ubuntu ฟังแค่ `127.0.0.1` และให้อ่านแค่กลุ่ม system จึงต้องแก้ทั้งสองจุด

```bash
sudo cp /etc/snmp/snmpd.conf /etc/snmp/snmpd.conf.orig
sudo nano /etc/snmp/snmpd.conf
```
ลบหรือใส่ `#` หน้าบรรทัดเดิมที่ขึ้นต้นด้วย `agentaddress`, `rocommunity` และ `rouser` แล้วเพิ่ม:
```
agentaddress  udp:161
view   all    included  .1
# v2c: อ่านอย่างเดียว เฉพาะ VLAN จัดการ (เหมือน access-list 10 บนสวิตช์)
rocommunity   <SNMP_RO_COMMUNITY>  10.10.99.0/24  -V all
# v3: ต้องเข้ารหัส (authPriv)
rouser        netmon     priv  -V all
sysLocation   Lab-Rack1
sysContact    netmon-lab
```

สร้างผู้ใช้ v3 (ต้องหยุด snmpd ก่อน ไม่งั้นค่าที่เขียนจะถูกทับ):
```bash
sudo systemctl stop snmpd
echo 'createUser netmon SHA "<SNMP_AUTH_PASSWORD>" AES "<SNMP_PRIV_PASSWORD>"' | sudo tee -a /var/lib/snmp/snmpd.conf
sudo systemctl start snmpd
sudo systemctl enable snmpd
ss -ulnp | grep 161            # ต้องเห็น 0.0.0.0:161
```
รหัสตัวอย่างตรงกับ config สวิตช์ในแล็บ ถ้าเปลี่ยนให้เปลี่ยนในหน้าเว็บด้วย

ตรวจจาก **VM1**:
```bash
snmpget -v2c -c <SNMP_RO_COMMUNITY> 10.10.20.10 1.3.6.1.2.1.1.5.0                      # srv-test01
snmpwalk -v2c -c <SNMP_RO_COMMUNITY> 10.10.20.10 1.3.6.1.2.1.25.3.3.1.2                # CPU load ต่อคอร์
snmpget -v3 -l authPriv -u netmon -a SHA -A <SNMP_AUTH_PASSWORD> -x AES -X <SNMP_PRIV_PASSWORD> 10.10.20.10 1.3.6.1.2.1.1.5.0
```

### 3.5 ส่ง Syslog ไป NetMonitor

```bash
echo '*.info @10.10.99.100:514' | sudo tee /etc/rsyslog.d/90-netmonitor.conf
sudo systemctl restart rsyslog
logger -p user.warning "NetMonitor syslog test from srv-test01"
```
`@` ตัวเดียว = UDP (ถ้าใส่ `@@` จะเป็น TCP ซึ่งตัวรับไม่รองรับ)
ข้อความจะขึ้นในหน้า Event Log **หลังจากเพิ่ม VM2 เป็นอุปกรณ์แล้ว** (ข้อ 3.7) เพราะตัวรับทิ้งข้อความจาก IP ที่ไม่ได้ลงทะเบียน
ก่อนเพิ่ม จะเห็น `10.10.20.10` ในช่อง "ทิ้งจาก IP ที่ไม่ได้ลงทะเบียน" ของการ์ด Collector แทน (ใช้ยืนยันว่าแพ็กเก็ตมาถึง)

### 3.6 Firewall บน VM2

```bash
sudo ufw allow from 10.10.99.0/24 to any port 22 proto tcp
sudo ufw allow from 10.10.99.0/24 to any port 161 proto udp
sudo ufw enable
```
ufw ของ Ubuntu ตอบ ping อยู่แล้ว (ICMP echo อนุญาตใน `/etc/ufw/before.rules`)

### 3.7 เพิ่มเข้า NetMonitor

หน้าเว็บ → สำรองข้อมูล → เพิ่มอุปกรณ์:
- IP `10.10.20.10`, SNMP v2c, community `<SNMP_RO_COMMUNITY>`, พอร์ต 161 → กด **ทดสอบ SNMP**
- ประเภท **Server**, อุปกรณ์แม่ **CSW1**
- อุณหภูมิจะขึ้น "—" เพราะ VM ไม่มี sensor (ถูกต้องตามข้อตกลง "อย่าแสดงค่าที่ไม่มีที่มา")

---

## 4. กรณีทดสอบบน VM2

ก่อนทดสอบ: ตั้ง SNMP Polling ในหน้าตั้งค่าเป็น 30–60 วินาที (ค่าจริงของคณะ 300 วินาที ตาม ทก. 2.4.6 ทดสอบเสร็จตั้งกลับ)
และ VM2 ต้อง poll สำเร็จแล้วอย่างน้อย 1 รอบ (อุปกรณ์ที่ไม่เคยติดต่อได้จะไม่แจ้ง Unreachable โดยตั้งใจ)

| # | ทำบน VM2 | ผลที่คาดในเว็บ | คืนค่า | ทก. |
|---|---|---|---|---|
| S1 | (ไม่ทำอะไร) | Online, CPU/RAM/Uptime ตรงกับ `top` / `free -m` / `uptime` | – | 2.3.1.1–2.3.1.4, 2.3.1.6, 2.3.3.4 |
| S2 | `stress-ng --cpu 0 --timeout 600` | สถานะ Warning (thresholds) + Alert CPU เกินเกณฑ์ (ลดเกณฑ์ในหน้าตั้งค่าได้ถ้า VM มีหลายคอร์) | Ctrl+C / รอหมดเวลา → Alert ปิดเอง | 2.3.11.1.3 |
| S3 | `sudo systemctl stop snmpd` | Warning `snmp_silent` + Alert "SNMP Not Responding" ครั้งเดียว | `sudo systemctl start snmpd` → Online + Recovery | 2.3.5.1.1, 2.3.11.3.1, 2.3.11.1.2 |
| S4 | `sudo iptables -I INPUT -p icmp --icmp-type echo-request -j DROP` | Online ป้าย `icmp_blocked` ไม่มี Alert | `sudo iptables -D INPUT -p icmp --icmp-type echo-request -j DROP` | 2.3.5.1.1 |
| S5 | ปิด VM (Power Off) หรือถอดการ์ดใน VM Settings | Offline + Critical "Device Unreachable" | เปิด VM → Online + Recovery (Telegramถ้าตั้งไว้) | 2.3.11.1.1–2.3.11.1.2, 2.3.11.3.2 |
| S6 | S3 ค้างไว้ แล้วทำ S5 | รอบแรก `ICMP_MISS` ใน Event Log ไม่มี Alert ใหม่; รอบที่สอง Critical "Device Unreachable" | เปิด VM แล้ว start snmpd | 2.3.11.1.1 |
| S7 | `logger -p user.err "disk test"` | Event Log มีแถว host `srv-test01` ระดับ Error | – | 2.3.7.4 |
| S8 | – | Topology: เส้น CSW1 `Gi1/0/13` ↔ srv-test01 `ens33` (จาก LLDP) | – | 2.3.4.3 |

S8 ขึ้นได้ก็ต่อเมื่อ LLDP ผ่าน bridge ของ VMware ถ้าไม่ขึ้น ให้ลากเส้นเองในโหมดแก้ไขของหน้า Topology
และจดไว้เป็นข้อจำกัดของแล็บ ไม่ใช่บักของระบบ

บันทึกผลทุกข้อ: เวลาเริ่ม, สิ่งที่ทำ, ภาพหน้าจอ (หน้าอุปกรณ์ / Alerts / Event Log), ข้อความ Telegram ที่ได้
เก็บที่ `thesis/test-results/` และ `thesis/test-results/evidence/`

---

## 5. ปัญหาที่พบบ่อย

| อาการ | สาเหตุที่น่าจะเป็น | แก้ |
|---|---|---|
| ทุกอุปกรณ์ Offline ทันทีหลังย้ายมา VM1 | การ์ดใบที่ 1 bridge ผิดใบ (ไป Wi-Fi) | ข้อ 1.1 เลือกการ์ดใน VMnet0 ใหม่ แล้ว `traceroute -n 10.10.99.11` |
| ping ได้ แต่ทุกตัว `snmp_silent` | IP ของ VM1 ชนกับโฮสต์ หรืออุปกรณ์ยังใช้ ACL รุ่นแรก (แค่ .100) | `ip -br addr` บน VM1, ข้อ 1.2, `show access-lists 10` บนสวิตช์ |
| `Permission denied on udp/514` | systemd ไม่ได้ให้ `CAP_NET_BIND_SERVICE` | ข้อ 2.8 |
| Syslog ไม่ขึ้นเลย แต่ตัวรับ "กำลังรับข้อมูล" | ufw บล็อก 514 หรืออุปกรณ์ยังไม่ได้ลงทะเบียน | ข้อ 2.9 และดูช่อง "ทิ้งจาก IP ที่ไม่ได้ลงทะเบียน" |
| ทุกตัวขึ้น `icmp_blocked` | `ping_group_range` ถูกปิด | ข้อ 2.8 ท้ายข้อ |
| เว็บผ่าน Cloudflare เปิดไม่ได้ แต่ในแล็บเปิดได้ | NIC2 ไม่มี default route / DNS ใช้ไม่ได้ | `ip route`, `resolvectl status`, `sudo systemctl status cloudflared` |
| VM2 ไม่มีค่า CPU | snmpd ยังใช้ view `systemonly` | ข้อ 3.4 ลบ `rocommunity` เดิมของ Ubuntu |
