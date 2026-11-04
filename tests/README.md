LoRA 模型库集成测试使用临时模型和自己生成的媒体，不提交真实 ComfyUI 生成任务。界面验证包括独立选择面板、关闭后返回强度配置，以及模型下载、删除入口的移除。

在项目根目录启动独立测试服务（保留原工作站服务）：

```powershell
$env:WORKSTATION_PORT = '8907'
$env:WORKSTATION_LORA_DATA = Join-Path (Get-Location) '.workbuddy\tmp\lora-test-data'
powershell -NoProfile -ExecutionPolicy Bypass -File .\server.ps1
```

另开终端运行：

```powershell
# NODE_PATH 指向包含 playwright 的 node_modules；ffmpeg 已在 PATH 时无需配置 LORA_FFMPEG。
$env:NODE_PATH = '<包含 playwright 的 node_modules 目录>'
$env:LORA_FFMPEG = '<ffmpeg.exe 的绝对路径>'
node tests/lora-library-smoke.cjs
```

测试会在 `127.0.0.1:8908` 建立临时 ComfyUI 列表服务，生成的模型、媒体、截图和报告保存在 `.workbuddy/tmp/`。自定义 `LORA_FIXTURE_DIR` 也必须位于该目录内。不要把测试资料目录设为真实模型目录。

覆盖元数据读取与保存、所有支持媒体格式、视频首帧和悬停播放、GIF 悬停切换、筛选收藏、多选、复制路径、上传、单文件与 ZIP 下载、Range 请求、路径与跨站保护、删除预检查、移动端布局，以及生成请求中的 LoRA 强度。失败时返回非零退出码。结束后关闭独立测试服务。

同时覆盖文件夹导航、实际提交后的最近使用、启用与停用卡片状态、显式进入多选和全选本页、推荐强度范围及首次应用、重新启用保留强度、触发词编辑和复制，以及 Esc 关闭后的页面滚动恢复。

更新检测使用离线测试，不访问 GitHub 或启动服务：

```powershell
powershell -NoProfile -File tests/update-info-test.ps1
```

覆盖旧版发现新发行版、当前发行版无更新、缺少版本号、没有发行版时回退提交比较，以及缓存结果。

AI 配置页的验证会自行启动独立测试服务（8911）和模拟 AI 接口（8912），并使用 `.workbuddy/tmp/ai-settings-check/config.json`，不会修改真实 AI 配置或提交视频生成任务：

```powershell
# NODE_PATH 指向包含 playwright 的 node_modules。
node tests/ai-settings-smoke.cjs
```

覆盖统一齿轮在当前页面打开配置弹窗、未保存修改的关闭保护、Esc 与遮罩关闭、嵌套删除确认、重新打开时保留当前选择、Ctrl/Cmd+S 保存、模型与模板编辑、复制和删除、默认项、旧 Key 保留/替换/清除、未知字段保留、备份、主页面同步、配置冲突、缺失文件创建、请求校验、移动布局，以及模拟 AI 调用读取新配置。兼容直接访问配置页。脚本结束后关闭自己启动的服务。

LoRA 编辑页还覆盖单一预览上传区、视频和 GIF 的可选封面展开、切换为图片后清除未提交封面、清空选择恢复原预览类型、单独更新封面、无上传时保留已有封面，以及移动端编辑布局。

发行配置的首次启动保护使用离线测试，不读取个人配置：

```powershell
powershell -NoProfile -File tests/ai-config-bootstrap-test.ps1
```

覆盖首次从公开示例生成本机配置、示例不含真实接口或密钥、已有配置不被覆盖、独立配置路径不产生额外文件，以及缺少示例时仍可使用编辑器创建配置。
