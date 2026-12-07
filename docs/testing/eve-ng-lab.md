# แผน Lab EVE-NG สำหรับทดสอบ NetMonitor

> **สถานะ: ยังไม่ได้ทดลองจริง** เพราะตอนนี้ยังไม่มีเครื่องที่รัน EVE-NG
> เอกสารนี้เป็นแผนสำหรับใช้เมื่อมีเครื่อง ผลทดสอบที่มีอยู่ตอนนี้มาจาก `server/scripts/fake-switch.mjs`
> (ดู `docs/testing/results/`) ทุกขั้นในนี้ต้องทำซ้ำและบันทึกผลจริงก่อนอ้างว่า "ผ่านบน EVE-NG"

อ้างอิง ทก.01 ข้อ 2.7.1.4 (EVE-NG ใช้จำลองและทดสอบอุปกรณ์) และ 2.3.4.1 (ลำดับชั้น ISP/Firewall → Core → Distribution → Access)

**อุปกรณ์ใน Lab เป็นของเราเอง** ทำ SNMP SET / shutdown / ACL ได้ แต่ **ห้ามนำคำสั่งในหัวข้อ 5 ไปใช้กับอุปกรณ์จริงของคณะ**
(อุปกรณ์จริง = อ่านอย่างเดียว เว้นแต่ผู้ใช้อนุญาตในรอบนั้น)

---

## 1. Topology

```
                 [ Cloud0 / pnet0 ]  <-- เครื่องที่รันเว็บ NetMonitor อยู่ subnet เดียวกัน
                        |  (management, out-of-band ทุกตัวต่อเข้า Cloud0 ผ่าน Gi0/0)
                        |
 ชั้น 1   [ RTR1  (vIOS router) ]          ISP/edge  (Gi0/1 = "ISP" จำลองด้วย loopback/NAT)
                        | Gi0/2
 ชั้น 2   [ FW1  (FortiGate VM / ข้ามได้) ]  ถ้าไม่มี image ให้ต่อ RTR1 -> CSW1 ตรง
                        |
 ชั้น 3   [ CSW1 (vIOS-L2) ]                 Core
              Gi0/1 /       \ Gi0/2
 ชั้น 4 [ DisFloor1 ]     [ DisFloor2 ]      Distribution (vIOS-L2)
          Gi0/2 |  \ Gi0/3       | Gi0/2
 ชั้น 5 [ AccF1-1 ] [ AccF1-2 ] [ AccF2-1 ]  Access (vIOS-L2)  -> ในเว็บเลือกประเภท "Edge Switch"
          Gi1/0 |
         [ PC1 (VPCS) ]                      เครื่องผู้ใช้ไว้สร้าง traffic / ทดสอบพอร์ต
```

ชื่ออุปกรณ์ `CSW1`, `DisFloor1` ใช้ตามที่ `server/scripts/ui-check.mjs` คาดไว้ (บรรทัด 36–39) จะได้ไม่ขึ้น "missing expected text"

| โหนด | Image ที่แนะนำ | ประเภทในเว็บ | ชั้น Topology | IP management (ตัวอย่าง) |
|---|---|---|---|---|
| RTR1 | `vios-adventerprisek9-m` (IOSv 15.x) หรือ CSR1000v (IOS-XE) | Router | 1 | 192.168.10.11 |
| FW1 (ไม่บังคับ) | FortiGate VM (eval) หรือ pfSense | Firewall | 2 | 192.168.10.12 |
| CSW1 | `viosl2-adventerprisek9-m` (IOSvL2) | Core Switch | 3 | 192.168.10.21 |
| DisFloor1, DisFloor2 | IOSvL2 | Distribution Switch | 4 | 192.168.10.31-32 |
| AccF1-1, AccF1-2, AccF2-1 | IOSvL2 | Edge Switch | 5 | 192.168.10.41-43 |
| PC1 | VPCS | (ไม่เพิ่มในเว็บ) | - | - |

`192.168.10.0/24` เป็นตัวอย่าง **ให้เปลี่ยนเป็น subnet ของ pnet0 จริง** (ดูด้วย `ip addr show pnet0` บนเครื่อง EVE-NG)

ทรัพยากรโดยประมาณ: IOSvL2 ~768 MB RAM/ตัว, IOSv ~512 MB, CSR1000v ~3–4 GB, FortiGate VM ~2 GB
ทั้ง lab (ไม่มี CSR/FortiGate) ประมาณ 6–7 GB RAM

### 1.1 ให้เครื่องที่รันเว็บเข้าถึง Lab

1. ใน EVE-NG: Add Network → Type `Management(Cloud0)` (= bridge `pnet0`)
2. ต่อ Gi0/0 ของทุกโหนดเข้า Cloud0 นี้ (ใช้ Gi0/0 เป็นพอร์ต management แยกจากพอร์ตที่ต่อกันเป็น topology)
3. เครื่องที่รัน NetMonitor ต้องอยู่ subnet เดียวกับ pnet0 (เช่น EVE-NG บน VMware แบบ Bridged หรือ NAT แล้วเครื่อง host อยู่ใน VMnet เดียวกัน)
   ถ้าอยู่คนละ subnet ให้เพิ่ม route ไปหา 192.168.10.0/24 ผ่าน IP ของ EVE-NG
4. ตรวจจากเครื่องที่รันเว็บ: `ping 192.168.10.21` ต้องตอบ ก่อนเริ่มทดสอบ SNMP
5. ถ้า Windows Firewall ของเครื่องที่รันเว็บบล็อก ICMP ขาเข้า ไม่มีผล (เว็บเป็นฝ่ายส่ง echo) แต่ Syslog UDP 514 ขาเข้า (เมื่อทำแล้ว) ต้องเปิด

---

## 2. Config พื้นฐาน (ทุกตัว)

แทนค่า `<WEB_IP>` = IP ของเครื่องที่รัน NetMonitor, ตั้งรหัสใหม่เองทุกตัว (ตัวอย่างข้างล่างใช้แค่ใน lab)

```
hostname CSW1
clock timezone ICT 7 0
service timestamps log datetime msec localtime
!
! ---- Management (OOB) ----
interface GigabitEthernet0/0
 no switchport                 ! เฉพาะ IOSvL2; IOSv/CSR ไม่ต้อง
 ip address 192.168.10.21 255.255.255.0
 no shutdown
!
! ---- SNMP v2c: RO สำหรับ poll, RW แยกไว้ทดสอบ SET (กำหนด VLAN / ปิด-เปิดพอร์ต) ----
access-list 10 permit host <WEB_IP>
snmp-server community NetMon-RO RO 10
snmp-server community NetMon-RW RW 10
snmp-server location Lab-Building-A-Floor1
snmp-server contact netmon-lab
snmp-server ifindex persist
!
! ---- SNMP v3 (ตัวอย่าง authPriv SHA + AES128) ----
snmp-server view NETMON-VIEW iso included
snmp-server group NETMON-G v3 priv read NETMON-VIEW access 10
snmp-server user netmon NETMON-G v3 auth sha AuthPass-Lab1 priv aes 128 PrivPass-Lab1
!
! ---- LLDP / CDP: ให้เว็บรู้เลขพอร์ตต้นทาง-ปลายทางบนเส้น Topology (ทก. 2.3.4.3) ----
lldp run
cdp run
!
! ---- Syslog (สำหรับฟีเจอร์รับ Syslog UDP 514 ที่ยังไม่ได้ทำ) ----
logging host <WEB_IP> transport udp port 514
logging trap informational
logging source-interface GigabitEthernet0/0
!
! ---- SSH (สำหรับฟีเจอร์ดึง Config ที่ยังไม่ได้ทำ / ปุ่ม SSH ในเว็บ) ----
ip domain-name lab.local
crypto key generate rsa modulus 2048
ip ssh version 2
username netmon privilege 15 secret NetmonSsh-Lab1
line vty 0 4
 transport input ssh
 login local
end
write memory
```

หมายเหตุ:
- `snmp-server user ...` ไม่ถูกเก็บใน running-config (เป็นพฤติกรรมของ IOS) ต้องจดไว้เอง
- IOSv/IOSvL2 **ไม่มี sensor อุณหภูมิ** เว็บจะแสดง "—" (ไม่ใช่ 0°C) ข้อ ทก. 2.3.1.5 ต้องทดสอบด้วย fake-switch `--temp 78` หรืออุปกรณ์จริง
- IOSvL2 ไม่มี PoE และพอร์ตเป็น `GigabitEthernet0/x`, `1/x` ... ไม่ใช่ `Gi1/0/x` แบบ C9200
- Router (RTR1): ไม่ต้องมี VLAN, ใช้ config เดียวกันยกเว้น `no switchport`

### 2.1 Link ระหว่างชั้น (ตัวอย่าง)

```
! CSW1
vlan 10,20,30,99
interface range GigabitEthernet0/1 - 2
 description to-Distribution
 switchport trunk encapsulation dot1q
 switchport mode trunk
!
! DisFloor1
interface GigabitEthernet0/1
 description to-CSW1
 switchport trunk encapsulation dot1q
 switchport mode trunk
interface range GigabitEthernet0/2 - 3
 description to-Access
 switchport trunk encapsulation dot1q
 switchport mode trunk
!
! AccF1-1
interface GigabitEthernet1/0
 description PC1
 switchport mode access
 switchport access vlan 10
```

VLAN ตัวอย่าง: 10 = PC, 20 = Server, 30 = AP, 99 = Management (ให้กฎ VLAN ในหน้า VLAN จัดประเภทได้)

---

## 3. เพิ่มอุปกรณ์ในเว็บ

1. รัน `cd server && npm run dev` และ `npm run dev` (หรือโหมด production พอร์ตเดียว)
2. ล็อกอิน Admin → หน้า "สำรองข้อมูล/นำเข้า Config" → เพิ่มอุปกรณ์
3. กรอก IP management, SNMP v2c community `NetMon-RO`, ช่อง RW = `NetMon-RW`, พอร์ต 161 → กด "ทดสอบ SNMP" ต้องขึ้นชื่อ/รุ่น/จำนวนพอร์ต
   (หรือเลือก v3: user `netmon`, authPriv, SHA, AES, รหัสตามข้างบน)
4. เพิ่มเรียงจากบนลงล่าง: RTR1 → FW1 → CSW1 → DisFloor1/2 → AccF1-1/2, AccF2-1 แล้วเลือก "อุปกรณ์แม่" ตามผัง
5. ตั้งค่า → SNMP Polling: lab ตั้ง 15–30 วินาทีได้เพื่อทดสอบเร็ว (ค่าจริงของคณะใช้ 300 วินาที ตาม ทก. 2.4.6) หรือกดปุ่ม Refresh
6. รอ 2 รอบ (Traffic ต้องใช้ผลต่าง counter สองรอบ) แล้วตรวจหน้า Topology ว่าเส้นมีเลขพอร์ตจาก LLDP

---

## 4. ตรวจสถานะ ICMP + SNMP

ดูผลได้ 2 ทาง:

```bash
# token จาก POST /api/auth/login
curl -s -H "Authorization: Bearer $TOKEN" http://<WEB_IP>:4000/api/devices/<id>/status
# {"id","name","ip","status","statusReason","icmp":{"alive","rttMs"},"snmp":{"ok","rttMs"},"lastSeen","lastPolledAt","lastError"}
```

และในหน้าเว็บ: หน้าอุปกรณ์ (ป้ายเหตุผลสถานะ), Dashboard (การ์ด Online/Offline/Warning), Topology (สีโหนด), Alerts, Event Log
ทดสอบซ้ำด้วยบัญชี Viewer: ต้องเห็นแค่สถานะ ไม่เห็น CPU/RAM/lastError และ `/status` ไม่มี `lastError`

---

## 5. กรณีทดสอบ 4 แบบ (ตามตารางสถานะ) — ทำบน CSW1 หรือ DisFloor1

ก่อนเริ่ม: อุปกรณ์ต้อง poll สำเร็จแล้วอย่างน้อย 1 รอบ (`lastSeen` ไม่ใช่ `Never`) ไม่งั้นระบบตั้งใจไม่แจ้ง Alert

| # | ทำอะไร (บนอุปกรณ์ lab) | ผลที่คาด: status / statusReason | Alert ที่คาด | ทก. |
|---|---|---|---|---|
| L1 | `no snmp-server community NetMon-RO` และ `no snmp-server community NetMon-RW` (หรือ `no snmp-server`) | `warning` / `snmp_silent`, icmp.alive=true, snmp.ok=false | Warning "SNMP Not Responding" (ครั้งเดียว ไม่ซ้ำทุกรอบ) | 2.3.5.1.1, 2.3.11.3.1 |
| L2 | คืน community (L1) → รอ 1 รอบ | `online` / `ok` | Alert L1 ถูก resolve, Event Log `DEVICE_RECOVERED`, Telegram/อีเมล "กลับสู่ปกติ" | 2.3.11.1.2 |
| L3 | `interface Gi0/0` → `shutdown` (ทำจาก console ของ EVE-NG) หรือ Stop node | `offline` / `icmp_timeout` | Critical "Device Unreachable" ทันทีในรอบแรก (ถ้าก่อนหน้าเป็น online); ถ้าก่อนหน้าเป็น `snmp_silent` ต้องหลุด 2 รอบติดกัน | 2.3.11.1.1, 2.3.11.3.2 |
| L4 | `no shutdown` (L3) | `online` / `ok` | "Device Unreachable" resolve + แจ้ง Recovery | 2.3.11.1.2 |
| L5 | บล็อก ICMP: `ip access-list extended MGMT-IN` / `deny icmp any any echo` / `permit ip any any` แล้ว `interface Gi0/0` / `ip access-group MGMT-IN in` | `online` / `icmp_blocked`, icmp.alive=false, snmp.ok=true | ไม่มี Alert, มี Event Log `STATUS_CHANGE` | 2.3.5.1.1 |
| L6 | `no ip access-group MGMT-IN in` | `online` / `ok` | ไม่มี Alert | - |
| L7 | ทำ L1 ค้างไว้ แล้วทำ L3 (silent → offline) | รอบที่ 1: `offline`/`icmp_timeout` + Event Log `ICMP_MISS` ไม่มี Alert; รอบที่ 2: Critical "Device Unreachable" | "SNMP Not Responding" ยังเปิดอยู่ | 2.3.11.1.1 |
| L8 | จาก L3 ทำ `no shutdown` แต่ยังไม่คืน community | `warning` / `snmp_silent` | "Device Unreachable" ปิดแบบเงียบ (ไม่ส่ง Recovery) "SNMP Not Responding" เปิด | 2.3.11.1.2 |

บันทึกผลแต่ละข้อ: เวลาเริ่ม, output ของ `/status`, ภาพหน้าจอหน้าอุปกรณ์/Alerts (`PROBE_SCREENSHOT`), ข้อความ Telegram ที่ได้

---

## 6. รายการตรวจ ทก. 2.3 ที่ทดสอบได้ใน Lab

| ข้อ ทก. | ทดสอบใน Lab อย่างไร | ทำได้ใน Lab? |
|---|---|---|
| 2.3.1.1–2.3.1.4, 2.3.1.6 | ชื่อ, IP, CPU, RAM, Uptime ของทุกโหนด เทียบกับ `show processes cpu`, `show memory statistics`, `show version` | ได้ |
| 2.3.1.5 อุณหภูมิ | IOSv ไม่มี sensor → ต้องขึ้น "—" | ได้แค่ทดสอบกรณีไม่มี sensor (ค่าจริงใช้ fake-switch/อุปกรณ์จริง) |
| 2.3.1.7 Traffic | VPCS `ping -t` / iperf ระหว่าง PC, เทียบกับ `show interface` | ได้ (traffic ต่ำ) |
| 2.3.2.1–2.3.2.4 Dashboard | การ์ดสถานะเปลี่ยนตามข้อ 5, กราฟ, Alert ล่าสุด | ได้ |
| 2.3.3.1 Router / 2.3.3.2 Switch | RTR1, CSW1, DisFloor*, AccF* | ได้ |
| 2.3.3.3 Access Point | ไม่มี image AP; ใช้ VPCS ที่มี IP แทน AP (หน้า AP ใช้ ICMP) | ได้บางส่วน |
| 2.3.3.4 Server | Linux node (เช่น Ubuntu + `snmpd`) | ได้ถ้ามี image |
| 2.3.4.1–2.3.4.3 Topology | ผังครบ 5 ชั้น, สีโหนดตามสถานะ, เลขพอร์ตบนเส้นจาก LLDP | ได้ |
| 2.3.5.1.1 สถานะอุปกรณ์ | ข้อ 5 (L1–L8) | ได้ |
| 2.3.5.1.2 AP ตามชั้น | อัปโหลดผังชั้น วาง "AP" (VPCS) แล้ว Stop node → Down | ได้ |
| 2.3.5.1.3 Traffic ต่อ VLAN | traffic จาก PC ใน VLAN 10 | ได้ |
| 2.3.6 สิทธิ์ผู้ใช้ | `ui-check.mjs` ทั้ง 3 role ชี้ไปที่เว็บที่ต่อ lab | ได้ |
| 2.3.7.1–2.3.7.4 Alerts / Event Log | จากข้อ 5 และ Port Down | ได้ |
| 2.3.7.5 Telegram | ต้องมีเน็ตออก Telegram | ได้ถ้ามีเน็ต |
| 2.3.8.1–2.3.8.2 นำเข้า/สำรอง Config | `show running-config` แล้ววางในเว็บ | ได้ |
| 2.3.8.3 Template | สร้างจาก Template แล้ววางลงอุปกรณ์ lab | ได้ |
| 2.3.8.4 กำหนด VLAN / ปิด-เปิดพอร์ต | ใช้ community RW กับ AccF1-1 Gi1/0 แล้วยืนยันด้วย `show vlan brief` / `show int status` | ได้ (lab เท่านั้น) |
| 2.3.9.1 สองภาษา | สลับภาษาในหน้าเว็บ | ได้ (ไม่ขึ้นกับ lab) |
| 2.3.10.1–2.3.10.2 ค้นหา/กรอง | ค้นด้วย `CSW1`, IP, รุ่น `IOSv`, สถานที่ | ได้ |
| 2.3.11.1.1–2.3.11.1.2 Down/Recovery | ข้อ 5 + `shutdown` พอร์ต Gi0/1 ของ CSW1 (มีเพื่อนบ้าน LLDP) → Port Down Critical → `no shutdown` → Recovery | ได้ |
| 2.3.11.1.3 CPU/RAM เกินเกณฑ์ | ลดเกณฑ์ในหน้าตั้งค่าให้ต่ำกว่าค่าปัจจุบัน (เช่น CPU 1%) | ได้ |
| 2.3.11.1.4 Traffic พอร์ต/VLAN เกินเกณฑ์ | ลดเกณฑ์ `portUtilThreshold` / `vlanTrafficThresholdMbps` | ได้ |
| 2.3.11.1.5 AP Up/Down | Stop/Start VPCS ที่แทน AP | ได้ |
| 2.3.11.2.1 แจ้งเตือนเข้าสู่ระบบ | ล็อกอินแล้วดู Telegram/อีเมล | ได้ (ไม่ขึ้นกับ lab) |
| 2.4.6 ภาระ traffic จาก poll | `monitor capture` / Wireshark บนลิงก์ pnet0 นับแพ็กเก็ต SNMP+ICMP ต่อรอบ (ICMP ต้องเป็น 1 echo/อุปกรณ์/รอบ) | ได้ |
| 2.4.6 รองรับ 20/50 อุปกรณ์ | lab 7–8 โหนดไม่พอ ใช้ fake-switch หลายตัวร่วม | บางส่วน |
| Syslog UDP 514, ดึง Config ผ่าน SSH | config เตรียมไว้แล้ว (ข้อ 2) แต่ฟีเจอร์ฝั่งเว็บยังไม่ทำ | ยังทดสอบไม่ได้ |

---

## 7. คืนค่าหลังทดสอบ

- `no ip access-group MGMT-IN in`, `no shutdown` ทุกพอร์ตที่ปิด, ใส่ community คืน, `write memory`
- ตั้ง SNMP Polling ในเว็บกลับเป็น 300 วินาที
- export lab (`.unl`) เก็บไว้ใน repo ได้ แต่ **อย่า commit รหัส/community จริง**
