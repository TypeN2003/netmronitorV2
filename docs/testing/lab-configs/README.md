# Config อุปกรณ์จริงใน Lab (ชุด 8 ตัว)

อ้างอิง ทก.01: 2.5.5 / 2.7.1.4 (ทดสอบกับอุปกรณ์), 2.3.4.1 (ลำดับชั้น Router → Core → Distribution → Access),
2.3.3.1–2.3.3.3 (Router / Switch / AP), 2.3.8.1 (นำเข้า Config = สร้างอุปกรณ์), 2.3.1.5 (อุณหภูมิจาก sensor จริง)

ใช้คู่กับ [../eve-ng-lab.md](../eve-ng-lab.md) — ชื่ออุปกรณ์ตั้งให้ตรงกัน (`CSW1`, `DisFloor1`, VLAN `MGMT`)
เพื่อให้ `server/scripts/ui-check.mjs` ไม่ขึ้น "missing expected text"

| ไฟล์ | อุปกรณ์ในรูป | ประเภทในเว็บ | ชั้น | IP ที่ NetMonitor ใช้ |
|---|---|---|---|---|
| [RTR1.cfg](RTR1.cfg) | Cisco 2911 | Router | 1 | 10.255.0.1 |
| [CSW1.cfg](CSW1.cfg) | Catalyst 3850-24 (L3) | Core Switch | 3 | 10.10.99.1 |
| [DisFloor1.cfg](DisFloor1.cfg) | Catalyst 2960 (L2) ตัวที่ 1 | Distribution Switch | 4 | 10.10.99.11 |
| [DisFloor2.cfg](DisFloor2.cfg) | Catalyst 2960 (L2) ตัวที่ 2 | Distribution Switch | 4 | 10.10.99.12 |
| [AccF1-1.cfg](AccF1-1.cfg) | Catalyst 2960 (L2) ตัวที่ 3 | Edge Switch | 5 | 10.10.99.21 |
| [AccF2-1.cfg](AccF2-1.cfg) | Catalyst 2960 (L2) ตัวที่ 4 | Edge Switch | 5 | 10.10.99.22 |
| [AccF1-PoE.cfg](AccF1-PoE.cfg) | Catalyst 2960 PoE-48 | Edge Switch | 5 | 10.10.99.31 |
| [AP-2802-01.txt](AP-2802-01.txt) | Aironet AP2802I | (หน้า AP, ICMP) | – | 10.10.30.10 |
| เครื่องที่รัน NetMonitor | โน้ตบุ๊ก/PC | – | – | **10.10.99.100** (ตั้ง static เอง) |

ไม่มี Firewall ในชุดนี้ ชั้น 2 จึงว่าง (RTR1 ต่อ CSW1 ตรง)

## 1. ผังและการเดินสาย

```
             [ WAN / เน็ตคณะ ]
                    | Gi0/0 (DHCP)
 ชั้น 1        [ RTR1  2911 ]          NAT ออกเน็ต
                    | Gi0/1  10.255.0.1/30
                    | Gi1/0/1 10.255.0.2/30 (routed)
 ชั้น 3        [ CSW1  3850 ]  ---- Gi1/0/24 ---- [ เครื่อง NetMonitor 10.10.99.100 ]
              Gi1/0/2 /     \ Gi1/0/3
                Fa0/24       Fa0/24
 ชั้น 4   [ DisFloor1 ]     [ DisFloor2 ]
          Fa0/23 |   \ Fa0/22    | Fa0/23
          Fa0/24 |    \ Gi0/3    | Fa0/24
 ชั้น 5   [ AccF1-1 ] [ AccF1-PoE ] [ AccF2-1 ]
                        | Fa0/1 (PoE, VLAN 30)
                   [ AP-2802-01 ]  พอร์ต POE ของ AP
```

| สาย | ฝั่ง A | ฝั่ง B | ชนิด |
|---|---|---|---|
| 1 | RTR1 Gi0/0 | ปลั๊กเน็ตคณะ / WAN | – |
| 2 | RTR1 Gi0/1 | CSW1 Gi1/0/1 | routed /30 |
| 3 | CSW1 Gi1/0/2 | DisFloor1 Fa0/24 | trunk |
| 4 | CSW1 Gi1/0/3 | DisFloor2 Fa0/24 | trunk |
| 5 | DisFloor1 Fa0/23 | AccF1-1 Fa0/24 | trunk |
| 6 | DisFloor1 Fa0/22 | AccF1-PoE Gi0/3 (RJ45 uplink ช่อง 3) | trunk |
| 7 | DisFloor2 Fa0/23 | AccF2-1 Fa0/24 | trunk |
| 8 | AccF1-PoE Fa0/1 | AP พอร์ต **POE** (ไม่ใช่ AUX) | access VLAN 30 + PoE |
| 9 | CSW1 Gi1/0/24 | เครื่องที่รัน NetMonitor | access VLAN 99 |

## 2. แผน IP / VLAN

| VLAN | ชื่อ | Subnet | Gateway (CSW1) | หมายเหตุ |
|---|---|---|---|---|
| 10 | PC | 10.10.10.0/24 | .1 | DHCP จาก CSW1 (.51 ขึ้นไป) |
| 20 | SERVER | 10.10.20.0/24 | .1 | static, พอร์ต CSW1 Gi1/0/13–20 |
| 30 | AP | 10.10.30.0/24 | .1 | DHCP (.51 ขึ้นไป), AP ใช้ .10 |
| 99 | MGMT | 10.10.99.0/24 | .1 | IP ของสวิตช์ทุกตัว + เครื่อง NetMonitor |
| – | RTR1↔CSW1 | 10.255.0.0/30 | – | ลิงก์ routed |

พอร์ตที่เหลือของทุกสวิตช์ = access VLAN 10 (portfast + bpduguard), พอร์ต Fa0/1–8 ของ AccF1-PoE = VLAN 30 สำหรับ AP เพิ่ม

เครื่อง NetMonitor: IP `10.10.99.100` mask `255.255.255.0` gateway `10.10.99.1` DNS `8.8.8.8`

**SNMP อนุญาตทั้งวง `10.10.99.0/24`** (`access-list 10`, ผู้ใช้เลือก 2026-12-09) เครื่องไหนใน VLAN 99 ก็ poll ได้
เช่น VM1 และเครื่อง Windows พร้อมกัน ไม่ต้องแก้อุปกรณ์เมื่อย้าย NetMonitor ไป IP อื่นในวงนี้
**Syslog ยังส่งไปที่ `10.10.99.100` ที่เดียว** (`logging host` ต้องเป็น IP ของเครื่องจริง ใส่ทั้งวงไม่ได้)
ถ้าเครื่องที่รับ Syslog ไม่ใช่ .100 ให้เพิ่ม `logging host <IP>` อีกบรรทัด (ส่งได้หลายปลายทาง)

### อัปเดตอุปกรณ์ที่ใส่ config เดิมไปแล้ว

config เดิมอนุญาตแค่ `host 10.10.99.100` วางชุดนี้ใน console ทั้ง 7 ตัว (เพิ่มต่อท้าย ไม่ลบของเดิม SNMP จึงไม่หลุดระหว่างแก้):

```
configure terminal
access-list 10 remark NetMonitor: any host in the management VLAN (10.10.99.0/24)
access-list 10 permit 10.10.99.0 0.0.0.255
end
write memory
show access-lists 10
```

`show access-lists 10` ต้องเห็นทั้ง `permit 10.10.99.100` (เดิม) และ `permit 10.10.99.0, wildcard bits 0.0.0.255`
บรรทัดเดิมซ้ำซ้อนแต่ไม่มีผลเสีย อย่าใช้ `no access-list 10` เพื่อล้าง เพราะระหว่างนั้น community ที่ผูก ACL 10 จะไม่มีตัวกรอง

## 3. วิธีใส่ Config

1. **สำรองของเดิมก่อน** ถ้าเครื่องมี config อยู่แล้ว (`show running-config` เก็บไว้)
   จะล้างเครื่อง (`write erase`, `delete flash:vlan.dat`, `reload`) ให้ทำเองหลังสำรองแล้ว
2. ต่อสาย console (9600 8N1) → `enable` → `configure terminal` → วางเนื้อหาไฟล์ทั้งไฟล์
   (ไฟล์จบด้วย `end` + `write memory` ให้แล้ว)
3. ถ้าวางแล้วตัวอักษรหาย ให้วางทีละท่อน หรือตั้ง line delay ใน Tera Term / PuTTY
4. ตั้งเวลา RTR1 ครั้งแรก: `clock set 14:00:00 9 Dec 2026` (สวิตช์ทุกตัวดึงเวลาจาก RTR1 ผ่าน NTP)
5. AP: ดู [AP-2802-01.txt](AP-2802-01.txt) เป็นคำสั่งระดับ exec บน console ของ AP

ลำดับที่แนะนำ: RTR1 → CSW1 → DisFloor1/2 → AccF1-1, AccF2-1, AccF1-PoE → AP
ตรวจจากเครื่อง NetMonitor ว่า `ping` ได้ทุก IP ในตารางด้านบนก่อนไปข้อ 4

## 4. เพิ่มเข้า NetMonitor

ทางที่ 1 (ทก. 2.3.8.1): หน้า สำรองข้อมูล/นำเข้า Config → อัปโหลดไฟล์ `.cfg` ระบบจะเติมชื่อและ IP ให้
(ไฟล์วาง management IP เป็น `ip address` บรรทัดแรกโดยตั้งใจ เพราะตัว parse อ่านบรรทัดแรก)
**ต้องแก้ประเภทเองสองจุด:** CSW1 ถูกเดาเป็น Distribution Switch → เปลี่ยนเป็น Core Switch,
DisFloor1/2 ถูกเดาเป็น Edge Switch → เปลี่ยนเป็น Distribution Switch

ทางที่ 2: กรอก IP + SNMP v2c community `<SNMP_RO_COMMUNITY>` พอร์ต 161 แล้วกด "ทดสอบ SNMP"
(หรือ v3: user `netmon`, authPriv, SHA `<SNMP_AUTH_PASSWORD>`, AES-128 `<SNMP_PRIV_PASSWORD>`)

AP: หน้า Access Point → เพิ่ม AP IP `10.10.30.10` (ใช้ ICMP อย่างเดียว ไม่มีช่อง SNMP)

หลังเพิ่มครบ รอ 2 รอบ polling แล้วดูหน้า Topology: เส้นควรมีเลขพอร์ตจาก LLDP/CDP

## 5. ข้อควรรู้เฉพาะรุ่น

- **รุ่น L2 ทั้ง 4 ตัว:** config เขียนไว้สำหรับ 2960 แบบ 24 พอร์ต `FastEthernet0/1–24` uplink `Fa0/24`
  ถ้าตัวไหนเป็น 48 พอร์ต หรือมีพอร์ต `Gi0/1–2` ให้เปลี่ยนชื่อพอร์ต uplink ตาม `show ip interface brief`
- **Catalyst 2950 (มีในรูป):** ไม่มี `lldp run` (ใช้ CDP แทนได้ เว็บอ่าน CDP), ไม่มี `logging host` (ใช้ `logging 10.10.99.100`),
  SSH ต้องเป็น image ที่มี crypto — บรรทัดที่ขึ้น `% Invalid input` ข้ามได้ ส่วน SNMP ใช้ได้ปกติ
- **2960 SI (LAN Lite):** ถ้า `crypto key` / `ip ssh` ขึ้น Invalid input แปลว่า image ไม่มี crypto ใช้ SSH ไม่ได้ แต่ SNMP ใช้ได้
- **AccF1-PoE (WS-C2960-48PST-L):** uplink ที่ใช้จริงคือ `Gi0/3` (RJ45 ช่อง 3, ยืนยันจาก LLDP/CDP 2026-12-09)
  SFP ช่อง 1–2 = `Gi0/1–2`
- **ไฟ AP:** จ่ายไฟได้จริง (`pethPsePortDetectionStatus` ของ Fa0/1 = deliveringPower, 2026-12-09)
  ถ้าภายหลัง AP ดับ หรือ `show power inline` ขึ้น denied/faulty ให้ใช้ power injector (AP2802 ออกแบบให้ใช้ PoE+ 802.3at)
- **AP ไม่มี WLC:** AP2802I-K9 เป็นแบบ lightweight ถ้าไม่มี Wireless Controller จะไม่ปล่อย Wi-Fi
  ถ้าต้องการ SSID จริงต้องมี WLC หรือแปลงเป็น Mobility Express
  ผลจริง 2026-12-09: AP ได้ IP จาก DHCP (10.10.30.51, อยู่ใน ARP ของ CSW1, CDP เห็น) แต่ **ไม่ตอบ ping**
- **3850:** ต้องมี license อย่างน้อย `ipbase` จึงทำ `ip routing` + SVI ได้ ดูด้วย `show version`
- **อุณหภูมิ (ทก. 2.3.1.5):** อ่านได้จริงจาก 2911 (55°C) และ 3850 (44°C)
  2960 ทั้ง 5 ตัวไม่รายงานอุณหภูมิผ่าน SNMP หน้าเว็บจึงแสดง "—" (ตรงกับข้อตกลง "อย่าแสดงค่าที่ไม่มีที่มา")

## 6. ความปลอดภัย

- **ไฟล์ใน repo ใส่ค่าแทนที่ไว้** (`<ENABLE_SECRET>`, `<SSH_PASSWORD>`, `<SNMP_RO_COMMUNITY>`, `<SNMP_AUTH_PASSWORD>`, `<SNMP_PRIV_PASSWORD>`)
  **เปลี่ยนเป็นค่าจริงก่อนวางลงอุปกรณ์** ไม่งั้นรหัสจะกลายเป็นข้อความ `<...>` ตามตัวอักษร และอย่า commit ค่าจริงกลับเข้า repo
- SNMP และ SSH รับเฉพาะ VLAN 99 `10.10.99.0/24` (`access-list 10`, `11`) — VLAN ผู้ใช้ (10/20/30) อ่าน SNMP ไม่ได้
  แลกกับความสะดวก: เครื่องไหนใน VLAN 99 ที่รู้ community ก็อ่าน SNMP ได้ จึงห้ามเสียบเครื่องผู้ใช้ทั่วไปเข้า VLAN 99
- community RW ถูก comment ไว้ เปิดเฉพาะตอนทดสอบปิด/เปิดพอร์ตและกำหนด VLAN (ทก. 2.3.8.4) แล้วปิดคืน
- `snmp-server user` ไม่ถูกเก็บใน running-config (พฤติกรรมของ IOS) จดรหัส v3 ไว้เอง
