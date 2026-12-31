const labels = {auto:"模型默认",none:"关闭",enabled:"开启",minimal:"最低",low:"低",medium:"中",high:"高",xhigh:"很高",max:"最大"};
const budgets = {low:1024,medium:4096,high:8192,xhigh:16384};
export const effortName = value => labels[value] || labels.auto;
export const protocolName = (list,id) => list?.find(row=>row.id===id)?.name || "OpenAI Chat 兼容";

function legacyGemini(item) {
  return item.protocol==="gemini" && /^(?:models\/)?gemini-2\.5(?:-|$)/i.test(item.id.trim());
}
function choices(def,item) {
  if (!legacyGemini(item)) return def.efforts;
  const levels = ["auto",...Object.keys(budgets)];
  if (!/2\.5-pro/i.test(item.id)) levels.splice(1,0,"none");
  return levels;
}

// The server revalidates the destination before keeping an existing secret.
export function modelEndpoint(address,protocol="openai-chat",modelId="") {
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      /[\x00-\x1f\x7f\\]/.test(address) ||
      [...url.searchParams.keys()].some(key=>/^(?:api[-_]?key|x-api-key|x-goog-api-key|key|(?:access[-_]?)?token|secret|signature|authorization)$/i.test(key))) {
    throw new Error("Invalid API address");
  }
  let path = url.pathname.replace(/\/+$/,"");
  const full = /\/(?:chat\/completions|responses|messages|api\/chat|models\/[^/]+:generateContent)$/i.test(path);
  const append = (test,suffix) => {
    if (test.test(path)) return;
    if (full) throw new Error("Wrong endpoint");
    path+=suffix;
  };
  switch (protocol) {
    case "openai-chat":
    case "deepseek": append(/\/chat\/completions$/i,"/chat/completions"); break;
    case "openai-responses": append(/\/responses$/i,path?"/responses":"/v1/responses"); break;
    case "anthropic": append(/\/messages$/i,/\/v1$/i.test(path)?"/messages":"/v1/messages"); break;
    case "ollama": append(/\/api\/chat$/i,/\/api$/i.test(path)?"/chat":"/api/chat"); break;
    case "gemini": {
      const name = modelId.trim().replace(/^models\//,"");
      if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new Error("Invalid Gemini ID");
      const suffix="/models/"+name+":generateContent";
      if (full && !path.endsWith(suffix)) throw new Error("Wrong model");
      if (!full) {
        path=path.replace(/\/models$/i,"");
        if (!/\/v\d+(?:beta|alpha)?$/i.test(path)) path+="/v1beta";
        path+=suffix;
      }
      break;
    }
    default: throw new Error("Unknown protocol");
  }
  url.pathname=path;
  return url.href;
}

export function renderProtocol($,protocols,item) {
  const selector=$("modelProtocol"), strength=$("modelReasoningEffort");
  const def=protocols?.find(row=>row.id===item.protocol);
  selector.replaceChildren(...(protocols||[]).map(row=>new Option(row.name,row.id)));
  selector.disabled=!protocols?.length;
  strength.disabled=!def;
  if (!def) {
    selector.add(new Option(item.protocol || "未配置",item.protocol || ""));
    selector.value=item.protocol;
    strength.replaceChildren(new Option(effortName(item.reasoningEffort),item.reasoningEffort));
    $("modelReasoningHint").textContent=protocols?.length ? "请选择有效的接口协议。" : "服务端需要重启才能使用新协议和思考设置。";
    return;
  }
  selector.value=def.id;
  const levels=choices(def,item);
  const name=key=>legacyGemini(item) && budgets[key] ? labels[key]+" · "+budgets[key]+" Token" : labels[key];
  if (!levels.includes(item.reasoningEffort)) item.reasoningEffort="auto";
  strength.replaceChildren(...levels.map(value=>new Option(name(value),value)));
  strength.value=item.reasoningEffort;
  $("modelUrl").placeholder=def.example;
  $("modelUrlHint").textContent="可填 "+def.example+" 或完整的 "+def.path+" 地址。";
  const custom=item.reasoningEffort!=="auto";
  $("modelReasoningHint").textContent=def.tip+" "+(custom
    ? "不同模型支持的等级不同。高强度可能增加延迟和用量，服务拒绝时会提示。"
    : "模型默认不额外指定思考强度。");
  const omitTemperature=def.id==="anthropic"
    ? custom || !/^claude-(?:3-|(?:haiku|sonnet|opus)-4-[0156](?:-|$))/i.test(item.id)
    : def.id==="deepseek" ? custom && item.reasoningEffort!=="none"
    : def.id.startsWith("openai-") && (custom || /^(o[1-9]|gpt-[5-9])/i.test(item.id));
  $("modelTemperature").disabled=omitTemperature;
  $("temperatureHint").textContent=omitTemperature ? "此模式不发送温度，保留原设置。" :
    def.id==="anthropic" ? "发送时最高为 1。" : "较低更稳定，较高更有变化。";
}

export function setupMcpPanel($) {
  const box=$("mcpConfig"), button=$("mcpCopy"), status=$("mcpStatus");
  let loading=false;
  button.onclick=async()=>{
    if (!box.value) return;
    try {
      await navigator.clipboard.writeText(box.value);
      status.textContent="已复制。请粘贴到外部 Agent 的 MCP 配置中。";
    } catch {
      box.focus();box.select();
      status.textContent="已选中全部配置，按 Ctrl+C 复制。";
    }
  };
  return async ()=>{
    if (loading || box.value) return;
    loading=true;
    status.textContent="正在读取本机启动参数…";
    try {
      const response=await fetch("/api/ai-settings/mcp",{headers:{"X-H3UI-Config":"1"},cache:"no-store",signal:AbortSignal.timeout(7000)});
      const data=await response.json();
      if (!response.ok || !data.mcpServers?.minimax_h3) throw new Error(data.error || "请重启工作站后查看。");
      box.value=JSON.stringify(data,null,2);
      button.disabled=false;
      status.textContent="配置含本机文件路径，不含密钥。默认连接本机 ComfyUI 8188 端口。";
    } catch (e) {
      status.textContent="读取失败。"+(e.name==="Error"?e.message:"请检查工作站是否在线。");
    } finally { loading=false; }
  };
}
