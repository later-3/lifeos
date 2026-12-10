#!/usr/bin/env node
/**
 * 别名表：同一个上游项目在文档里的各种写法 → 登记表里的规范名。
 * 依据：baseline.md / design 文档里实际出现过的写法（2026-12-02 采集）。
 */
export const ALIASES = {
  // 规范名 -> 自身（便于遍历）
  "lobe-chat": ["lobe-chat", "LobeChat", "lobehub/lobe-chat", "lobe-chat@867a15a"],
  "lobehub": ["lobehub", "LobeHub", "lobehub/lobehub"],
  "pi-web": ["pi-web", "piweb", "Pi Web", "later-3/pi-web", "agegr/pi-web", "pi-web-upstream"],
  "pi": ["pi", "Pi SDK", "earendil-works/pi"],
  "pi-desktop": ["pi-desktop", "PI-Desktop", "vastsa/PI-Desktop"],
  "open-webui": ["open-webui", "Open WebUI", "WebUI", "open-webui/open-webui"],
  "plane": ["plane", "Plane", "makeplane/plane"],
  "mattermost": ["mattermost", "Mattermost"],
  "Rocket.Chat": ["Rocket.Chat", "RocketChat"],
  "zulip": ["zulip", "Zulip"],
  "gitea": ["gitea", "Gitea"],
  "LibreChat": ["LibreChat", "danny-avila/LibreChat", "LibreChat-AI/LibreChat"],
  "opencode": ["opencode", "sst/opencode"],
  "deepseek-harness-chat": ["deepseek-harness-chat", "dsh", "deepseek-harness", "deepseek-ai/deepseek-harness", "later-3/deepseek-harness-chat"],
  "ZCode": ["ZCode", "zai-org/ZCode"],
  "twenty": ["twenty", "Twenty", "twentyhq/twenty"],
  "vscode": ["vscode", "VSCode", "VS Code", "microsoft/vscode"],
  "cal.com": ["cal.com", "Cal.com", "calcom", "calcom/cal.com"],
  "ai-chatbot": ["ai-chatbot", "vercel/ai-chatbot"],
  "koharu": ["koharu", "astro-koharu", "cosZone/astro-koharu"],
  "tailwind-typography": ["tailwind-typography", "tailwindlabs/tailwindcss-typography"],
  "butterfly": ["butterfly", "hexo-theme-butterfly", "jerryc127/hexo-theme-butterfly"],
  "hoppscotch": ["hoppscotch", "hoppscotch/hoppscotch"],
  "novu": ["novu", "novuhq/novu"],
  "Astryx": ["Astryx", "astryx", "astryxdesign"],
  "oh-my-pi": ["oh-my-pi", "oh-my-pi (omp)", "omp", "omp.sh", "can1357/oh-my-pi"],
  "orca": ["orca", "Orca", "stablyai/orca", "orca.dev"],
};

/** 把文档里的写法归一到登记名；返回 null 表示不认识。 */
export function canonicalName(raw) {
  const low = raw.toLowerCase();
  for (const [canon, aliases] of Object.entries(ALIASES)) {
    for (const a of aliases) {
      if (a.toLowerCase() === low) return canon;
    }
  }
  return null;
}
