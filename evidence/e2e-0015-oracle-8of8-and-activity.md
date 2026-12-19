# 0015 验收证据(2026-12-19 第二轮追加:oracle 并入 A5/A6/A7 后)

> 命令:`node frontend/test/run-isolated.mjs --seed frontend/test/guest-human-visibility.mjs`(r3docs 基线 + 本分支门禁改动)
> 两份输出均为实跑转写(命令输出原样,未改动判定行;时间戳为运行时刻)。

## 一、绿态:8/8 pass(还原恢复点后复跑,16:15 与 16:17 两次一致)

```
[run-isolated] 隔离实例就绪 http://127.0.0.1:50303(后端 http://127.0.0.1:50302,家目录 /var/folders/19/jm_fm6vd35x97z1p1rv_3g240000gn/T/lifeos-ui-test-7kuTaw,起实例 0s)
[诊断] 助手列全文:"助手\n2\nL\nLife Agent\n我\n我"
✔ A1 访客左栏助手列出现「我」(human)且可点  → 助手列内命中 1 行,visible=true
✔ A2 访客给「我」发消息,消息上屏(user 侧)  → user 侧 1 条:["小\n小明\n16:17\n\n你好,在吗\n\n复制"]
✔ A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)  → 恢复打开=true assistant=["我\n我\n16:17\n\n在的,有事说\n\n复制"] user=["小\n小明\n16:17\n\n你好,在吗\n\n复制"]
✔ A5 reload 后会话恢复渲染(guest-conversation 打开)  → 恢复链走到
✔ A6 恢复的是刚才那条(访客自己的消息仍在屏)  → user 侧 1 条:["小\n小明\n16:17\n\n你好,在吗\n\n复制"]
✔ A7 reload 后 owner 键空间零写入(lifeos.lastSession.*)  → 无 owner 会话键
✔ A4 无 human 授权的访客看不到「我」(同页助手列,ai 行仍在做对照)  → human 行=0,ai 行=1
✔ 全程 console/pageerror 干净  → pageerror= console=
8/8 pass
[run-isolated] 已清理(临时家目录已删除)
```

## 二、活性:注释 App.tsx:3858 恢复 openSession(范围 3843-3860)→ 红 = **断言失败,非 crash**

```
✔ A1 访客左栏助手列出现「我」(human)且可点  → 助手列内命中 1 行,visible=true
✔ A2 访客给「我」发消息,消息上屏(user 侧)  → user 侧 1 条:["小\n小明\n16:14\n\n你好,在吗\n\n复制"]
✖ A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)  → 恢复打开=false assistant=[] user=[]
✖ A5 reload 后会话恢复渲染(guest-conversation 打开)  → reload 后 guest-conversation 未渲染——恢复链未走(见 0080 恢复点)
✖ A6 恢复的是刚才那条(访客自己的消息仍在屏)  → user 侧 0 条:[]
✔ A7 reload 后 owner 键空间零写入(lifeos.lastSession.*)  → 无 owner 会话键
✔ A4 无 human 授权的访客看不到「我」(同页助手列,ai 行仍在做对照)  → human 行=0,ai 行=1
✔ 全程 console/pageerror 干净  → pageerror= console=
5/8 pass
```

要点(与上一轮的 TimeoutError crash 对比):
- 红以**断言失败**形式出现,脚本跑完全部 8 条 check 后退出码 1——A5 明细直接点名「恢复链未走(见 0080 恢复点)」;
- 额外信息:A7(owner 键空间零写入)在恢复链被注释的坏态下**仍然绿**——说明「写键」与「恢复打开」是两条独立链路,键隔离不因恢复断而破坏;
- A4 反向断言不受恢复链影响(访客乙不 reload,不走恢复),照常绿。
