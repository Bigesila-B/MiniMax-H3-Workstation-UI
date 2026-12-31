# 工作站测试

## 目录与加载

在根目录运行下列命令，检查后端模块能否独立加载、七份模板是否可读、网页引用是否有效、私有文件隔离和分块上传限制。无需联网或启动 ComfyUI。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/project-layout-test.ps1
```

浏览器测试共用 `browser-fixture.cjs`。它与 MCP 测试通过 `new-fixture.ps1` 在系统临时目录创建独立服务副本，仅监听本机。测试结束会清理副本。默认不会把模拟模型、密钥、截图或日志写入项目。

## 环境依赖管理中心

在项目根目录运行。浏览器测试需要 Node.js、Playwright 和 Chromium。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/dependencies-test.ps1
node tests/dependencies-smoke.cjs
```

第一组检查工作流映射、八种模式的必需项、可选降级、插件状态、Python 版本、文件校验和一次性确认。第二组在一次性副本中启动工作站和模拟的 ComfyUI、Manager、注册表与文件流，测试页面交互、队列等待和取消、批量处理、禁用后启用、重启和复检等路径。两组都不接触生产队列，不联网安装节点或下载权重。设置 `TEST_ARTIFACTS` 可把界面截图保存在指定目录。

## 悬浮创作助手

在项目根目录运行。对话服务和 ComfyUI 均使用测试进程模拟，不需要真实密钥，不调用外部模型或 GPU。

```powershell
node tests/assistant-plan-test.mjs
node tests/assistant-storyboard-test.mjs
node tests/assistant-chat-test.cjs
node tests/ai-protocols-test.cjs
node tests/chat-storage-test.cjs
node tests/assistant-images-test.cjs
node tests/workflow-ui-smoke.cjs --assistant
```

前两项检查方案参数、附件、越权字段、Turbo 与 TE 默认值、单张生图指令和仅预检的优先级、Qwen 尺寸与采样器名称匹配，以及分镜补全、逐镜绑定和中断保护。第三项覆盖大数值 `max_tokens` 透传、设置兼容性、对话上下文、密钥遮罩、接口切换、读图回退和主线程响应。

协议测试通过本地 HTTP 服务核对六种 API 的认证、路径、图片、上下文、思考强度、推理用量和实际输出字段，并检查 MCP 接入配置仅限本机读取。浏览器记录测试使用 Chromium 的 IndexedDB，覆盖跨页冲突、换接口、超过 8 轮的历史、撤回后立即刷新和存储不可用。工作流界面测试会从旧对话恢复成图并继续编辑，检查旧任务没有重放。

撤回测试会检查同文消息、历史中间轮次、报错回填、新草稿、迟到的回复、预检期间撤回、任务和结果引用。模拟模型会故意挂起两个请求，检查按编号取消只影响指定请求，并能打断重试。单图自动生成测试覆盖直接描述画面、连续编辑、收起聊天、保留工作台已有参考图、只看方案和手动关闭。

图片测试覆盖单发图片、图文粘贴、多图顺序、拖放、预览切换、撤回、重试、隐私开关、历史缩略图和窄屏布局。还会验证草稿默认开启、手动开关持久化、只发图片不附参数、跨工作台隔离提示词、固定与随机种子、Qwen 缓存、两种导演台和无缝续接配置。模拟对话服务核对 12 镜长草稿及输入上限。工作流测试将小梦收到的模型、TE 和 LoRA 设置与提交到模拟 ComfyUI 的参数逐项比对。

卡片测试对照各模式的预检请求、提交请求和模拟工作流，核对主模型、CLIP、VAE、LoRA 顺序与强度、TE 状态、种子和采样器。覆盖修改工作台后的预计配置、提交后的参数保留、历史恢复、续接选段和角色分镜的两组配置。纯参数测试另覆盖 TE 跳过与自动重试、零强度和停用项。

工作流测试核对 Qwen 图片编辑和 H3 图生视频拿到原图。普通后续消息的附件数为零，新建文生图不会带上旧图。用户明确要求沿用时，只在本机为生成工具绑定原图。只发图片即使模型误给生成方案也不会执行。

自动提交保护测试会让模拟模型在叫停或只读图时返回生图方案，检查没有触发预检和生成。更换附件后，旧方案须重新预检。另有用例覆盖任务乱序完成、等待出图期间追问、撤回后恢复先前结果，以及分镜暂停时单独生成新图。

浏览器测试需要 Playwright 和 Chromium，验证小梦的吸附、拖拽、键盘和窗口尺寸，以及 8 种模式、LoRA、仅预检与结果复用。角色分镜成片用模拟任务检查角色定稿、同一张图编辑多镜、分镜失败后继续、整片提交和实际 API 工作流中的逐镜文件顺序。可用 `TEST_CHROMIUM` 指定浏览器，用 `TEST_ARTIFACTS` 指定已存在的截图目录。

多图回归用模拟接口跑完整的“9 张原图和 15 秒要求同发，下一轮改成 60 秒长视频”。逐一检查 7 个编码节点所用的时间线、每镜 9 张图片的文件和 ID 顺序，另测分批同名图、刷新后从原任务恢复、撤回与普通聊天不重复发图。PowerShell 测试还会篡改图像端口和分镜绑定，断言预检能拦截错图、缺图。

## 工作流兼容性

在项目根目录运行下列测试。默认测试通过 `server/load.ps1` 加载正式模块，模拟 ComfyUI 网络响应。它会从五份真实模板构建 API 工作流，检查所有连线、基础画幅对齐、原始音频连接、实际种子、调度器步数、采样器、模型和 CLIP 链、LoRA 包装与顺序、旁路提示、重试幂等性及中断保护。另有故意绕过启用 LoRA 的反例，预检应阻止提交。

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/workflow-compat-test.ps1
~~~

本机已有 ComfyUI 时可额外核对节点定义。此模式仅允许 GET 访问 127.0.0.1:8188 的 object_info 路径，使用隔离的兼容性状态，不会清除真实的不兼容标记。它检查必填参数、连线来源、输出槽及已知端口类型，不校验素材是否存在或执行权重加载。

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/workflow-compat-test.ps1 -LiveSchema
~~~

Seed Hunter 的独立测试组合三种导出、三档重叠帧和三种音轨情况，另检查原片编号绑定、裁切、过短选段、调度器、LoRA 和指纹。可选参数 `-ExportGraphs` 接收文件路径，写入使用虚拟素材名的测试图。两条命令都不会调用真实生成接口。

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/seed-hunter-test.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tests/seed-hunter-test.ps1 -LiveSchema
~~~

浏览器集成测试需要 Node.js、Playwright 和 Chromium。NODE_PATH 可指向包含 playwright 的 node_modules，TEST_CHROMIUM 可指定浏览器可执行文件。测试只用临时工作站副本和本机随机端口上的模拟 ComfyUI，检查 Ref2VA 的首次运行失败、单次降级、任务编号切换、手动关闭、设置持久化和手机宽度。还验证六种视频模式按需上传，同名首尾帧不会覆盖，导演台分段选择跟随实际上传名，H3 与 Qwen 预检步数不一致时不会提交。

设置 `SEED_ONLY=1` 可只运行任务通信和续接界面测试。默认使用模拟素材，可设置 `SEED_FIXTURE` 指向一段 8 秒、16:9 的 WebM 测试片，额外验证浏览器读取画幅和选择播放位置。测试包括仅预检不提交、三种输出、从任务续接、普通模式参数恢复、刷新后不保存素材和手机布局。

测试会优先使用 `ws` 模拟 WebSocket，未安装时使用兼容版本 Playwright 自带的 WebSocket 服务。测试覆盖任务编号隔离、二进制预览帧、断线降级和重连、排队位置、采样步数、解码阶段、执行与排队计时。可设置 `TEST_ARTIFACTS` 保存截图。

~~~powershell
node tests/workflow-ui-smoke.cjs
~~~

## 混合导演台

在项目根目录运行下面的命令。时间轴测试使用 Node.js 22 或更新版本，无需安装浏览器。PowerShell 测试不会排队、加载模型或调用外部 AI。`-LiveSchema` 仅从本机 ComfyUI 读取节点定义。可附加 `-ExportGraphs <文件路径>` 保存测试用 API 图。

~~~powershell
node tests/hybrid-layout-test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File tests/hybrid-director-test.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tests/hybrid-director-test.ps1 -LiveSchema
~~~

使用 ComfyUI 自带的 Python 运行 `python -B tests/director-memory-test.py "ComfyUI 根目录"`，可用实际 CPU 执行器验证分镜缓存回收、尾帧保留、低提交余量停止和检查点校验。测试不加载模型、不连接队列、不输出视频。加 `--compare` 可对比关闭回收时的缓存量，另需约 2 GiB 空闲内存。

- 时间轴测试遍历 1–120 秒、自动或指定镜头数、三档重叠及三种策略，检查成片帧数、续接范围、预检不匹配、素材顺序、导入格式、进度和重做范围。
- 后端测试检查开场、续接、切镜、音频、单一模型和采样计划、LoRA 与 TE-Speed 开关、按帧合成、可选 T8 分段合成、恢复已完成镜头和只重试合成。
- 浏览器回归会在隔离的工作站里运行模拟的 AI 和 ComfyUI，覆盖逐镜编辑、真实 HTTP 调用、错误回复、预检、重做、刷新和移动布局。仅运行这一组可在启动 `node tests/workflow-ui-smoke.cjs` 前设置 `$env:HYBRID_ONLY='1'`。

## Qwen Image 2.1

`tests/qwen-workflow.ps1` 从实际模板构建文生图、单图和多图编辑工作流，覆盖 16 张参考图上限、模型与 CLIP 双路 LoRA、停用旁路、官方加载器回退、可选对比节点和无效输入。默认使用离线模拟。加 `-LiveSchema` 时只读取本机 `127.0.0.1:8188` 的节点和模型列表，测试样例需要模板中的三个模型、LoRA Manager 和两个名称含 Qwen2.1 的 LoRA 文件。可用 `-ExportDir` 导出供 ComfyUI 单独校验的样例，编辑用例引用 `example.png`。

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/qwen-workflow.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tests/qwen-workflow.ps1 -LiveSchema
~~~

上面的 `node tests/workflow-ui-smoke.cjs` 也会在同一浏览器中切换 H3 与 Qwen，检查独立设置、模型库添加、强度为零、预检不一致时禁止提交、模拟上传与下载、成图对比、参数预设和复用、Qwen 成图转 H3 各类图片输入、继续编辑、分开清空记录，以及 320 至 1440 像素宽度下的布局。只向测试进程的模拟队列提交，实际模型不会加载。

## 性能监控和本机 MCP

性能监控测试需要 Windows PowerShell、Node.js、Playwright 和 Chromium。使用独立的工作站进程与真实硬件计数器，模拟工作流及模型接口。覆盖并发订阅、主请求阻塞期间继续推送、断流降级、暂停和恢复、模拟双卡、桌面固定及手机布局。可设置 `TEST_ARTIFACTS` 保存截图。

~~~powershell
node tests/performance-smoke.cjs
~~~

设置 `$env:TEST_PERF_WINDOW='1'` 可额外跑完整的 30 秒窗口，检查推送间隔、曲线长度及旧样本淘汰。

MCP 测试需要 [Agent 依赖](../agent/README.md)。默认仅使用随机本机端口和模拟 ComfyUI。`--local-definitions` 会先从 `127.0.0.1:8188` 通过 GET 读取本机节点和模型定义，随后关闭连接。两个版本的提交测试都只针对模拟服务。覆盖默认只读、独立开启、错误参数、五种视频模式、H3 Image 与 Qwen Image 2.1 的文生图和图片编辑预检、Qwen 的 CLIP 强度与参考图、两类工作流的变更拦截与一次性编号。

~~~powershell
python -I -B -X utf8 tests/mcp-smoke.py
python -I -B -X utf8 tests/mcp-smoke.py --local-definitions
~~~

如已安装 H3 Image 的默认模型，可另用 ComfyUI 自带的验证器在 CPU 上检查两个图片模板。传入本机 ComfyUI 文件夹及其 Python 路径。测试只检查节点参数，不创建任务队列或执行采样。

~~~powershell
python -I -B -X utf8 tests/mcp-image-validate.py "D:\ComfyUI" "D:\python\python.exe"
~~~

## 模型库、AI 设置和更新测试

LoRA 模型库集成测试使用临时模型和自己生成的媒体，不提交真实 ComfyUI 生成任务。界面验证包括独立选择面板、关闭后返回强度配置，以及模型下载、删除入口的移除。

确保安装 Playwright、Chromium 和 FFmpeg 后，在根目录运行下列命令。

```powershell
# NODE_PATH 指向包含 playwright 的 node_modules；ffmpeg 已在 PATH 时无需配置 LORA_FFMPEG。
$env:NODE_PATH = '<包含 playwright 的 node_modules 目录>'
$env:LORA_FFMPEG = '<ffmpeg.exe 的绝对路径>'
node tests/lora-library-smoke.cjs
```

测试会在 `127.0.0.1:8908` 建立模拟模型服务。使用 `LORA_TEST_ARTIFACTS` 可以将报告和截图保存到指定的测试目录。若沿用 `LORA_FIXTURE_DIR`，它必须在 `.workbuddy/tmp/` 内，切勿指向正式模型目录。

覆盖元数据读取与保存、所有支持媒体格式、视频首帧和悬停播放、GIF 悬停切换、筛选收藏、多选、复制路径、上传、单文件与 ZIP 下载、Range 请求、路径与跨站保护、删除预检查、移动端布局，以及生成请求中的 LoRA 强度。失败时返回非零退出码。

同时覆盖文件夹导航、实际提交后的最近使用、启用与停用卡片状态、显式进入多选和全选本页、推荐强度范围及首次应用、重新启用保留强度、触发词编辑和复制，以及 Esc 关闭后的页面滚动恢复。

更新检测使用离线测试，不访问 GitHub 或启动服务：

```powershell
powershell -NoProfile -File tests/update-info-test.ps1
```

覆盖旧版发现新发行版、当前发行版无更新、缺少版本号、没有发行版时回退提交比较，以及缓存结果。

AI 设置测试使用临时工作站，在本机 8912 端口模拟 LLM。可用 `AI_SETTINGS_TEST_ARTIFACTS` 指定专用测试目录，使用 `TEST_CHROMIUM` 指定浏览器。测试不修改个人配置，不调用真实 LLM，不提交生成任务。

```powershell
# NODE_PATH 指向包含 playwright 的 node_modules。
node tests/ai-settings-smoke.cjs
```

覆盖 H3 和 Qwen 顶栏入口、模板快捷入口、移动布局、草稿与焦点保留、模型与模板增删改、默认设置、原子保存、冲突、兼容旧字段及模拟 LLM 请求。测试超过 262144 的输出上限、正整数校验、切换对话模型时的显示、保存后重新打开以及发送给模拟服务的实际值。验证已保存密钥只显示 `***`、原值留空保留、替换和清除、禁止将旧密钥带到新接口，以及上游错误、配置读取和保存响应均不回传密钥。

LoRA 编辑页还覆盖单一预览上传区、视频和 GIF 的可选封面展开、切换为图片后清除未提交封面、清空选择恢复原预览类型、单独更新封面、无上传时保留已有封面，以及移动端编辑布局。

发行配置的首次启动保护使用离线测试，不读取个人配置：

```powershell
powershell -NoProfile -File tests/ai-config-bootstrap-test.ps1
```

覆盖首次从公开示例生成本机配置、示例不含真实接口或密钥、已有配置不被覆盖、独立配置路径不产生额外文件，以及缺少示例时仍可使用编辑器创建配置。
