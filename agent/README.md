# MiniMax H3 与 Qwen Image 2.1 本机 MCP

本机工具通过标准输入输出（stdio）与 Agent 通信，不开新的网络端口。默认只提供查询和预检。工作站网页仍按原有方式使用，MCP 的权限开关只控制这组工具。

## 先试一次只读检查

在运行工作站的电脑上打开 [AI 设置 → MCP 接入](http://127.0.0.1:8000/ai-settings.html?section=mcp)，可以复制本机的 stdio 连接配置。示例会带上当前工作站端口、默认 ComfyUI 端口 8188 和脚本路径。若客户端已有其他服务，请将 minimax_h3 条目合并到现有配置。此页面不会注册服务或修改权限。需要安装依赖或注册到 Codex 时，请看下面的「注册与权限」。

1. 启动 ComfyUI，默认地址为 `http://127.0.0.1:8188`。使用 H3 视频预检、Qwen 预检、实时进度或硬件监控时，运行项目根目录的 `启动工作站.bat`，默认端口为 `8000`。仅查询 ComfyUI 或预检 H3 Image 可以不启动工作站。
2. 如果已注册 `minimax_h3`，重启 Codex 后直接使用。可运行 `codex mcp get minimax_h3` 查看本机配置。使用其他客户端时，选择 stdio 并使用同样的命令和参数。
3. 可以直接告诉 Agent “先用 h3_status 检查连接和提交权限。用 h3_catalog 查一下 Ref2VA 的 Turbo LoRA，再预检一个 8 秒、8 步的全能参考视频，关闭 TE-Speed，只返回预检结果。”

## 注册与权限

以下命令在工作站项目根目录的 PowerShell 中运行。已配置的电脑可以跳过安装。使用独立的 Python 3.10 或更新版本，避免改动 ComfyUI 整合包的 Python。

~~~powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r .\agent\requirements.txt
powershell -NoProfile -ExecutionPolicy Bypass -File .\agent\register-codex.ps1 -Python .\.venv\Scripts\python.exe
~~~

注册脚本会把单个 MCP 程序复制到 `%LOCALAPPDATA%\MiniMaxH3Workstation\MCP`，并在当前用户的 Codex 中注册为 `minimax_h3`。同一用户的其他项目也能看见它。更新源码后重新注册。使用默认 Python 时可省略 `-Python`，自定义端口使用 `-WorkstationPort` 和 `-ComfyPort`。两端地址固定为 `127.0.0.1`。

如果希望工作站本身也只监听回环地址，在同一个 PowerShell 窗口执行 `$env:WORKSTATION_LOCAL_ONLY='1'`，然后运行 `.\启动工作站.bat`。

**默认关闭提交。** 仅在确实希望 Agent 能消耗显存并产生文件时，才给注册命令追加 `-EnableSubmit`。脚本会在 MCP 启动参数中加入完整的 `--enable-submit`。还原只读时，使用相同的 Python 和端口，去掉 `-EnableSubmit` 后重新注册。修改后退出并重新打开 Codex，让旧进程和预检编号失效。用 `h3_status` 的 `submitEnabled` 确认当前权限。完全解除注册可用 `codex mcp remove minimax_h3`。

其他 stdio 客户端使用 Python 作为可执行文件，依次传入 `-I`、`-B`、`-X`、`utf8`、`workstation_mcp.py` 的绝对路径。默认不传提交开关。

## 工具

| 工具 | 用途 |
|---|---|
| `h3_status` | 查看连接、工作站 CPU、内存、GPU 和 MCP 的提交权限 |
| `h3_catalog` | 按 `kind` 枚举模型、LoRA、采样器、调度器或节点列出的素材。可用 `search`、`offset`、`limit` 筛选分页 |
| `h3_queue` | 只返回正在执行与等待中的任务编号 |
| `h3_result` | 用 `prompt_id` 查询状态和本机输出链接。运行时尽可能返回 `progress` 的节点和采样数值，完成后按事件时间戳返回 `executionMs` 和 `queueMs` |
| `h3_preflight_video` | 按五种工作站模板构建并检查 API 图，返回实际种子、步数、调度器、帧数、基础画幅、加速状态、LoRA 数量和加载器 |
| `h3_preflight_image` | 检查 H3 图片模型、编码器、VAE、采样配置、节点定义和素材引用 |
| `qwen_preflight_image` | 使用 Qwen Image 2.1 基础工作流检查文生图、图片编辑、参考图顺序和 LoRA 模型及 CLIP 双路连接 |
| `h3_submit` | 仅显式开启后出现。唯一参数 `plan_id` 必须来自本进程刚通过预检的 `planId` |

开启提交后，预检编号只保存在内存中，10 分钟内可用一次，最多保留 32 个。一次提交只对应一个任务。H3 视频和 Qwen 图片会在入队前再次核对工作流指纹。工作流变化时需要重新预检。提交超时或失去连接时先查队列，避免重复生成。MCP 不会自动补交失败的任务，也不提供任意工作流执行、上传、删除、清显存或管理插件的入口。

## 参数示例

以下 JSON 是工具参数。在 `input` 里准备好相应素材。路径写成相对文件名，禁止盘符、上级目录和网址。预检会检查文件可访问性，不解码整个素材、加载模型或评估画质。

`h3_preflight_video` 全能参考沿用已验证的 Turbo 配置。将 `example.png` 替换为自己的图片。

~~~json
{
  "config": {
    "mode": "ref2va",
    "prompt": "保持参考图片的构图，镜头缓慢推进。",
    "referenceImages": ["example.png"],
    "duration": 8,
    "steps": 8,
    "samplerName": "res_multistep",
    "teEnabled": false,
    "loraLoader": "official",
    "loras": [{
      "name": "MiniMax H3\\minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
      "strength": 1.0,
      "active": true
    }]
  }
}
~~~

- `t2v` 只需提示词。`i2v` 增加 `firstFrame`，`flf2v` 再加 `lastFrame`。
- `ref2va` 接受 `referenceImages`、`referenceVideos`、`referenceAudios`，至少要有图片或视频。默认使用本机 H3 的 Ref2VA 或 FL2VA 模型，可用 `unet`、`clip`、`videoVae`、`audioVae` 指定实际文件名。MCP 的默认视频参数为 8 秒、8 步、16∶9、0.7 MP、TE-Speed 关闭，不读取浏览器里的个人设置。
- `director` 需要 `directorSegments`，例如 `[{"duration":4},{"duration":6}]`。全局提示词和逐段提示词二选一。素材文件名带 `minimax_h3_timeline_director/` 前缀。使用音视频参考时，按素材顺序用 `directorVideoDurations`、`directorAudioDurations` 填写实际秒数。分段重叠和合法帧数会影响总时长，以 `frames`、`estimatedSeconds` 为准。
- LoRA 按列表顺序应用，`active:false` 表示停用。H3 视频中仅导演台的 CLIP 链接受独立的 `clipStrength`。`loraLoader:auto` 优先使用兼容的 LoRA Manager。`official` 选择官方加载器。

`h3_preflight_image` 使用 MiniMax H3 Image 模板。省略 `images` 可文生图，编辑时第一张图为原图。宽高为 32 的倍数。

~~~json
{"config":{"prompt":"保留 <Picture 1> 的主体，将背景调整为傍晚的海边。","images":["example.png"],"width":2048,"height":2048,"steps":6}}
~~~

### Qwen Image 2.1

`qwen_preflight_image` 使用工作站内的 `qwen-image-2.1.json`。省略 `images` 或填写空数组时进行文生图预检，默认 16∶9、2 MP、12 步、CFG 1、`euler` 和 `simple`。

~~~json
{"config":{"prompt":"薄雾里的竹林","negativePrompt":"文字","seed":0,"steps":12}}
~~~

图片编辑按顺序传入 1 至 16 个 ComfyUI 输入目录中的 PNG、JPEG 或 WebP 文件名。默认跟随处理后的首图尺寸，改为 `sizeMode: "custom"` 时使用 `aspectRatio` 和 `megapixels`。参考分辨率 `resolution` 为 0 至 4096 的 32 倍数。0 表示按原图尺寸对齐。

~~~json
{"config":{"prompt":"把背景改为傍晚的竹林，保留主体","images":["example.png"],"resolution":1024,"sizeMode":"reference","loras":[]}}
~~~

用 `h3_catalog` 选择本机模型文件名。LoRA 按列表顺序生效，`active: false` 表示停用。模型强度 `strength` 和文字编码器强度 `clipStrength` 支持 -4 至 4。省略后者时跟随模型强度，填 0 时不影响 CLIP。预检只核对参数、模型文件和连接，不运行采样。默认只读时没有 `planId`。

当前视频接口覆盖工作站内置五种模式。Seed Hunter 是单独的 ComfyUI 工作流，需在 ComfyUI 中打开。
