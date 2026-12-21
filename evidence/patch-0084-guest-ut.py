#!/usr/bin/env python3
# 0084：修 guest 断言（deny 规则里也会出现该字符串，要断言的是没有 allow 行）
from pathlib import Path

p = Path("test/sandbox-profile.test.mjs")
s = p.read_text()

old = '  assert.ok(!profile.includes(join(LIFEOS, "state", "ext")), "guest 不得写 state/ext");'
new = '''  // 注意：guest 的 profile 里会**出现** state/ext 字符串（那是 deny 规则的 regex）。
  // 要断言的是"没有 allow file-write* 指向它"。
  const allowLine = `(allow file-write* (subpath "${join(LIFEOS, "state", "ext")}"))`;
  assert.ok(!profile.includes(allowLine), "guest 不得写 state/ext");'''
assert old in s, "anchor missing"
s = s.replace(old, new, 1)
p.write_text(s)
print("fixed guest assertion")
