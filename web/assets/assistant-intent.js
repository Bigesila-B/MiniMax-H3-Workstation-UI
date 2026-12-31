// Decide from the user's current message and switches. A reply cannot
// override a hold or authorize a different tool.
const veto = /(?:不(?:要|用|许|必|能|需要?|想|打算|准|可以|急着)?|没(?:有)?(?:让你|叫你|要你|打算|说要)|别(?:急着)?|禁止|请勿|无需|暂缓|暂停|取消|停止)(?:实际|真[的正实]?|直接|自动|开始|马上|立刻|立即|现在|再|重新|去|给我|帮我|发起|调用工具|进行|用qwen){0,6}(?:生成|提交|执行|生图|出图|改图|画(?!成|得|太)|绘制|作画|做(?:这个)?图|出片|拍片|排队|调用|运行|开?跑|动手|操作)/iu;
const reviewOnly = /预检|(?:仅|只|先)(?:做|看|进行|要|给我?|聊|提供|输出|写|返回|展示|一下){0,4}(?:一[个份下版])?(?:方案|建议|讨论|模拟|草稿|提示词|思路|预览|文案|规划|文字|构思)|先等等|先等一下|暂停一下|只聊聊|手动确认/u;
const waiting = /等我|(?:经我|需我|让我|给我|提交前|生成前|我先|先).{0,8}(?:确认|同意|批准|审核)|(?:确认|同意|批准|审核)(?:后|了再|再)|(?:稍后|晚点|等下|待会儿?)再/u;
const holdEnglish = /\b(?:do\s+not|don['’]?t|never|no)\s+(?:(?:actually|automatically)\s+)?(?:submit|generate|draw|render|create|run|queue|generation)\b|\b(?:preflight|dry[ -]?run|preview only|plan only|prompt only)\b/i;
// These clauses apply even when "仅下一条消息直接生成" was selected.
// Keep "不要画成动漫" and "不要改动背景" as visual constraints.
const stopClause = /(?:^|[,。!;、]|小梦|这次|本次|请)(?:现在|暂时|稍微|先|就|都|请)*(?:取消(?:任务|生成)?|停(?:下|止|一下|一停)?|暂停|等(?:等|一下|一等)|算了|(?:别|不(?:要|用|必|需要|想)?)(?:再|直接|真的|实际|开始|自动|着急)*(?:做|动|弄|生|继续|开始|跑|处理)?)(?:了|吧|哈|啊|哦|一下|下)?(?=$|[,。!;、?])/u;
const stopAction = /(?:别|不(?:要|用|想|需要|许)?)(?:让|叫|等)?(?:你|小梦)(?:帮我|去|再|直接|自动|实际){0,4}(?:生成|执行|提交|生图|出图|作画|调用|动手)|(?:先别|暂不|先不|暂时不)(?:着急|直接|实际|自动)?(?:做|生)(?=$|[,。!;、?])/u;
const confirmFirst = /(?:生成|提交|开跑|执行|画图)前.{0,8}(?:问我|问下我|征求|看一下|看看)|(?:先|等)(?:给我|让我|问我|我)(?:过目|看下|看一?看|看一下|决定|点头|说可以|说好|说生成)|(?:过会儿?|一会儿?|回头|之后)再(?:画|生成|做|提交|出图|生图)/u;
const readOnly = /(?:仅|只)(?:需要?|想|要|请|帮我|让你){0,3}(?:看图|读图|看一下|描述|识别|辨认|分析|提取|回答|说说|解释|告诉我|讨论|问问)|\b(?:describe only|only describe|only analyze|cancel|stop generating)\b/iu;
const describeImage = /(?:识别|辨认|描述|读出|说说|提取|解读|点评|看看|数一数|看一下).{0,15}(?:图[中里像片]?|照片|人物|画面|文字|背景|发色|颜色|配饰|长相|穿着|衣服)|(?:图[中里]|这张图|照片上).{0,15}(?:是谁|有谁|有几|写的|几个|几个人)|(?:你|小梦)(?:看得见|能看见|能看到|收到了).{0,8}(?:图片?|照片|附件)/u;

// Strip only the confirmation phrase. Other conditions, especially a
// separate "先别生成", still apply in full.
const skipConfirmation = /(?:不(?:用|必|需要)|无需)(?:再|先|另外|单独|反复|额外|手动|跟我|让我|找我|我|给我|向我){0,5}(?:确认|同意|批准|审核|点击生成|看方案)/gu;
const politeRequest = /^(?:小梦[,!]?)?你?(?:可以|能否|能)(?:帮我|给我|为我|帮忙)(?=.{0,24}(?:画|生成|生图|出图|绘制|做|改|换|来[一1]张))/u;
const usePlan = /(?:按|照|按照|就用|沿用|根据|试试)(?:刚才|刚刚|上次|上面|前面|这|那|你给|之前|原来|当前|咱们定|我们定|你说|第[一二三1-9]){0,3}(?:的|个|份)?(?:生图)?方案/gu;
const sourceCount = /(?:用|参考|把|将|结合|根据|上传|附件|对照|使用)(?:这|那|前|上|下|面|了|第|的){0,4}(?:[0-9]+|[两二三四五六七八九十]+)(?:张|幅)(?:图片?|照片|参考图|素材)?/gu;
const multiple = /(?:[2-9两二三四五六七八九十多几]|[0-9]{2})(?:张|幅)|批量|分镜|(?:视频|动画|电影|短片)(?!感|级|风|封面|海报|角色|人物|场景|插画)/u;
const questionOrProblem = /[?？]|能否|行不行|有没有|怎么|什么|如何|是否|假如|如果|多久|多少|多长时间|哪[里样个种儿]|报错|失败|有问题|手动点击|还得我|为什么|(?:吗|么|呢)[。!]*$/u;
const discussion = /比如|例如|举例|教程|方案|建议|讨论|解释|提示词(?!用|是|为|:)|参数设置|工作流|分析|告诉我|聊聊|聊一下|话题|换个思路|请教|咨询|问问|评价|点评|翻译|总结|检查|排查|对比一下|看看参数|帮我看看|(?:写|给|优化|润色|整理|修改).{0,6}(?:文案|描述|提示|脚本|大纲|构思)|\b(?:prompt|tutorial|workflow|how much|how long)\b/iu;
const greeting = /^(?:小梦[,!]?)?(?:在吗|你好|您好|早上好|晚安|好的?|行|嗯+|谢谢你?|知道了|收到|继续聊|没事|测试|hi|hello|ok|thanks)[~。!,]*$/iu;

// Explicit requests get immediate feedback in the composer. For descriptions
// and follow-up edits, decide whether the returned plan is a single image.
const imageCommand = /(?:生成|生|画|绘制|做|制作|出|来|要)(?:一|1)?[张幅]|画(?:一|1)?[个只朵座棵条]|生图|出图|重画|重绘|(?:生成|画|绘制|制作|做|来|要).{0,40}(?:图|照片|头像|海报|插画|壁纸|肖像|立绘|封面|写真|人像)|改成|换成|画成|换个背景|抠图|扩图|(?:图[一二三1-9]|这张|上张|上一张).{0,12}(?:改|换|增加|加|删|移除)/u;
const imageEnglish = /^(?:please\s+)?(?:draw|generate|create|render)\s+(?:me\s+)?(?:an?\s+|one\s+)?(?:image|photo|picture|illustration|portrait|poster)\b/i;
const readSettings = /(?:列出|显示|读出|读取|核对|查看|看下|看看|告诉我|说说|能看到|能看见).{0,30}(?:参数|设置|配置|模型|种子|步数|采样器|调度器|分辨率|加速|lora|te-?speed)|(?:参数|设置|配置|模型|种子|步数|采样器|调度器|分辨率|加速|lora|te-?speed).{0,12}(?:是什么|是多少|是几|有哪些|开了吗|打开了吗|开没开|用的哪个)/iu;

function settingsQuery(text) {
  if (!readSettings.test(text)) return false;
  // "生图参数" names the controls. A separate "生成一张图" remains a command.
  const action=text.replace(/(?:生成|生图|出图|生视频|绘图)(?=的?(?:参数|设置|配置|模型|种子|步数|采样器|调度器|分辨率|加速))/gu,"");
  return !imageCommand.test(action) && !/(?:生成|画一|绘制|制作|出片|开跑|提交|执行|拍一|做一)/u.test(action);
}

export function submissionIntent(question, {direct=false, autoImage=true, storyboard=false} = {}) {
  const raw = question.trim().normalize("NFKC").replace(/能不能/gu,"能否").replace(skipConfirmation,"");
  const text = raw.replace(/\s+/gu,"");
  if (!text) return "review";
  if (veto.test(text) || reviewOnly.test(text) || waiting.test(text) || holdEnglish.test(raw) ||
      stopClause.test(text) || stopAction.test(text) || confirmFirst.test(text) || readOnly.test(raw)) return "hold";
  if (describeImage.test(text) && !imageCommand.test(text) && !/(?:生成|绘制|制作|动起来|拍一)/u.test(text)) return "review";
  // A settings lookup alone must not auto-submit a provider's unexpected plan.
  if (settingsQuery(text)) return "review";

  const manual = direct ? "once" : "review";
  if (storyboard || (!autoImage && !direct) || multiple.test(text.replace(sourceCount,""))) return manual;
  const request = text.replace(politeRequest,"帮我");
  const command = request===text ? text : request.replace(/吗?[?。!]*$/u,"");
  if (questionOrProblem.test(command) || discussion.test(raw.replace(usePlan,"")) || greeting.test(text)) return manual;
  if (imageCommand.test(command) || imageEnglish.test(raw)) return "image";
  return direct ? "once" : "if-image";
}
