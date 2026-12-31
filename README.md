# MiniMax H3 视频与 Qwen 2.1 图像工作站

在浏览器里使用本机 ComfyUI，生成视频和图片。模型、LoRA、输入素材和成片由 ComfyUI 管理。

**[下载最新 Windows 发行包](https://github.com/Bigesila-B/MiniMax-H3-Workstation-UI/releases/latest)** · [v20261231 更新内容与升级说明](docs/releases/RELEASE_NOTES_v20261231.md)

## 启动

1. 在绘世中启动 ComfyUI，默认地址为 `http://127.0.0.1:8188`。
2. 双击根目录的 **启动工作站.bat**，浏览器会打开 [工作站](http://127.0.0.1:8000/)。
3. 连接成功后，点顶部「依赖管理」查看节点、模型和运行环境。按生成模式筛选，再确认要补装的项目。
4. 在顶部选择 [H3 视频](http://127.0.0.1:8000/#h3) 或 [Qwen 2.1 生图](http://127.0.0.1:8000/#qwen)。需要模型辅助写提示词时，打开 [AI 设置](http://127.0.0.1:8000/ai-settings.html)。

| 想做什么 | 从哪里开始 |
| --- | --- |
| 检查缺少的节点，安装插件或下载默认模型 | 顶部「依赖管理」或右侧「环境自检」→ [环境依赖管理中心](docs/GUIDE.md#环境依赖管理中心) |
| 直接和小梦聊需求、预检或生成 | 点击悬浮吉祥物，打开[创作助手](docs/GUIDE.md#创作助手) |
| 核对模型、LoRA 和采样参数 | 小梦的[生成卡片](docs/GUIDE.md#核对生成参数) → 详情，可查看预检和提交时的配置 |
| 给小梦发图或分享界面参数 | [素材和隐私](docs/GUIDE.md#素材和隐私) · 发送文字时默认带上工作台草稿，可在回形针旁的聊天选项中关闭。单独发图不带草稿 |
| 继续上次对话或查找旧方案 | 小梦 → 顶部时钟 → [聊天记录](docs/GUIDE.md#继续之前的对话) |
| 更换接口协议、调整思考强度 | [AI 设置 → LLM 模型](http://127.0.0.1:8000/ai-settings.html?section=models) |
| 接入外部 Agent | [AI 设置 → MCP 接入](http://127.0.0.1:8000/ai-settings.html?section=mcp) |
| 先让 Qwen 画角色和分镜，再自动拍成整片 | 小梦 → [角色分镜成片](docs/GUIDE.md#角色分镜成片) |
| 从文字、首帧或首尾两张图做短片 | 文生视频、图生视频或首尾帧 |
| 按人物、动作和声音参考生成 | 全能参考 |
| 从已有视频结尾继续 | 无缝续接 |
| 按总秒数安排追逐、切镜或连续动作 | 长视频导演台 → 按总时长 |
| 生成图片或用多张参考图编辑 | Qwen 2.1 生图 |

首次打开助手时，可在聊天框右上角进入[助手设置](http://127.0.0.1:8000/ai-settings.html?section=assistant)，选择对话模型、配置接口和密钥、填写系统提示词。默认单图自动预检并提交，视频需确认。只聊天可说「先不生成」或关闭单图自动生成。

详见[使用指南](docs/GUIDE.md)、[本机 MCP 接入](agent/README.md)、[测试说明](tests/README.md)和[更新记录](docs/CHANGELOG.md)。

## 文件位置

| 位置 | 内容 |
| --- | --- |
| `启动工作站.bat`、`launch.ps1`、`server.ps1` | 双击启动、打开浏览器、运行服务 |
| [workflows/](workflows/) | 6 份 H3 模板和 1 份 Qwen 模板。替换模板时保留原文件名与节点编号 |
| [web/](web/) | 网页、图标、样式和交互脚本 |
| [server/](server/) | 请求处理、性能监控、配置、ComfyUI 适配与工作流构建 |
| [agent/](agent/) | 本机 MCP。默认只读和预检 |
| [tests/](tests/) | 离线、浏览器和本机节点定义测试 |
| [docs/](docs/) | 详细说明、历史截图和发行记录 |

`AI提示词配置.json` 和 `AI提示词配置.json.bak` 可能包含明文密钥。分享项目时只附带 `AI提示词配置.example.json`。`更新配置.json` 管理更新来源。运行时生成的 `.te-speed/` 和 `.lora-library/` 保存本机兼容记录和模型资料。

如需只在本机访问，在项目根目录打开 PowerShell 并运行以下命令。

```powershell
$env:WORKSTATION_LOCAL_ONLY = '1'
powershell -NoProfile -ExecutionPolicy Bypass -File .\server.ps1
```

原项目反馈与整合包资源见 QQ 群 1062979770。

## 📚 Credits / 致谢

- [ComfyUI](https://github.com/comfyanonymous/ComfyUI) —— 底层生成引擎
- MiniMax H3 模型及其社区工作流与加速节点（TE-SpeedMiniMaxH3）
- FoxFurEssence 的 H3 Seed Hunter v3.7 工作流 —— 无缝续接
- [Qwen Image 2.1](https://huggingface.co/Comfy-Org/Qwen-Image-2.1) —— 图像生成与编辑
- [ComfyUI-LoraManager](https://github.com/VU-OArc/ComfyUI-LoraManager) —— LoRA 管理
- VideoHelperSuite —— 参考视频转帧

---

## 📄 License

本仓库默认提供于 GitHub 公开仓库中，适用于个人学习与本地使用。请遵守所使用的模型、节点与 API 服务各自的许可与使用条款。
