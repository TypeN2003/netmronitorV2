# Agent Office

หน้าเว็บออฟฟิศพิกเซลอาร์ตที่แสดงว่า AI agent ใน `.claude/agents/` ตัวไหนกำลังทำงาน
เป็นเครื่องมือแยกจาก NetMonitor ไม่แตะโค้ดของโปรเจกต์ ไม่ต้องติดตั้ง dependency (ใช้แค่ Node 18+)

## เริ่มใช้

```bash
node tools/agent-office/server.mjs      # เปิด http://127.0.0.1:8782
```

ถ้าต้องการเปลี่ยนพอร์ต: `PORT=9000 node tools/agent-office/server.mjs`

## ทำงานอย่างไร

1. **Hook** (`.claude/settings.json`) เรียก `hook.mjs` ทุกครั้งที่เกิด `SubagentStart`, `SubagentStop`, `PreToolUse`
   - `hook.mjs` เขียนหนึ่งบรรทัดลง `.claude/activity.jsonl` เช่น
     `{"event":"PreToolUse","agentType":"tester","tool":"Edit","detail":"VlansPage.tsx"}`
   - hook ตั้งเป็น `async` และ exit 0 เสมอ จึงไม่ทำให้ Claude ช้าลงหรือหยุด
   - บันทึกแค่ชื่อ tool กับคำอธิบายสั้น ๆ (ชื่อไฟล์ หรือ description ของคำสั่ง) ไม่บันทึกเนื้อหาไฟล์
   - ไฟล์ log ถูกหมุนเป็น `.1` เมื่อเกิน 5 MB และอยู่ใน `.gitignore`
2. **Server** (`server.mjs`) อ่าน log ทุก 0.4 วินาที แล้วส่งเหตุการณ์ใหม่ให้หน้าเว็บผ่าน Server-Sent Events
   - ฟังที่ `127.0.0.1` เท่านั้น เพราะ log มีชื่อไฟล์และคำสั่ง
3. **หน้าเว็บ** (`public/`)
   - มีโต๊ะหนึ่งตัวต่อ agent หนึ่งตัวใน `.claude/agents/` บวกโต๊ะสีม่วงของ "Claude (หลัก)" สำหรับบทสนทนาหลัก
   - agent ที่กำลังทำงานจะเดินไปนั่งพิมพ์ที่โต๊ะ จอเปิด และมีบับเบิลบอก tool ที่ใช้อยู่
   - agent ที่ว่างจะเดินเล่นในมุมพัก ทุกตัวมีป้ายชื่อบนหัว
   - agent แบบ built-in (เช่น `general-purpose`, `Explore`) จะแวะมาเป็นแขกชั่วคราว และหายไปเมื่อทำงานเสร็จ
   - ช่องแชทด้านล่างแสดงเหตุการณ์ล่าสุด ส่วนช่องพิมพ์สั่งงานยังปิดอยู่ (ขั้นถัดไป)

## ใส่ภาพเอง (`assets/`)

วางไฟล์ในโฟลเดอร์ `tools/agent-office/assets/` แล้วรีเฟรชหน้าเว็บ ถ้าไม่มีไฟล์ จะใช้ภาพวาดด้วย CSS

| ไฟล์ | ใช้แทน |
|---|---|
| `<ชื่อ agent>.png` เช่น `tester.png` | ตัวละครของ agent นั้น (แสดงขนาด 24×40) |
| `__main__.png` | ตัวละครของ Claude หลัก |
| `character.png` | ตัวละครของทุก agent ที่ไม่มีภาพเฉพาะ |
| `desk.png` | พื้นโต๊ะ |
| `floor.png` | พื้นห้อง (ปูซ้ำแผ่นละ 64×64) |

## ปิดการทำงาน

- ปิดหน้าเว็บ: กด Ctrl+C ที่ server
- ปิดการเก็บ log: ลบบล็อก `hooks` ใน `.claude/settings.json` หรือเปิด `/hooks` ใน Claude Code

## ขั้นถัดไป (ยังไม่ทำ)

- ช่องแชทส่งคำสั่งไปที่ Claude Code จริง
- เดิน/นั่งแบบ sprite sheet หลายเฟรมจากภาพใน `assets/`
