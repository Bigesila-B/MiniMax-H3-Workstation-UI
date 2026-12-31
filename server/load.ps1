# 正式服务和测试共用。加载时只定义函数与本次进程的初始状态。
$root = Split-Path -Parent $PSScriptRoot
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.Drawing

. (Join-Path $PSScriptRoot 'http.ps1')
. (Join-Path $PSScriptRoot 'comfy\client.ps1')
. (Join-Path $PSScriptRoot 'comfy\capabilities.ps1')
. (Join-Path $PSScriptRoot 'comfy\schema.ps1')
. (Join-Path $PSScriptRoot 'comfy\self-check.ps1')
. (Join-Path $PSScriptRoot 'comfy\queue.ps1')
. (Join-Path $PSScriptRoot 'comfy\dependency-local.ps1')
. (Join-Path $PSScriptRoot 'comfy\dependencies.ps1')
. (Join-Path $PSScriptRoot 'comfy\dependency-actions.ps1')
. (Join-Path $PSScriptRoot 'comfy\dependency-worker.ps1')
. (Join-Path $PSScriptRoot 'comfy\dependency-routes.ps1')

. (Join-Path $PSScriptRoot 'workflows\graph.ps1')
. (Join-Path $PSScriptRoot 'workflows\lora.ps1')
. (Join-Path $PSScriptRoot 'workflows\te-speed.ps1')
. (Join-Path $PSScriptRoot 'workflows\rtx.ps1')
. (Join-Path $PSScriptRoot 'workflows\reference.ps1')
. (Join-Path $PSScriptRoot 'workflows\director.ps1')
. (Join-Path $PSScriptRoot 'workflows\seed-hunter.ps1')
. (Join-Path $PSScriptRoot 'workflows\hybrid-director.ps1')
. (Join-Path $PSScriptRoot 'workflows\qwen.ps1')
. (Join-Path $PSScriptRoot 'workflows\build.ps1')
. (Join-Path $PSScriptRoot 'workflows\preflight.ps1')
. (Join-Path $PSScriptRoot 'workflows\submit.ps1')

. (Join-Path $PSScriptRoot 'task-progress.ps1')
. (Join-Path $PSScriptRoot 'lora-library.ps1')
. (Join-Path $PSScriptRoot 'ai-prompts.ps1')
. (Join-Path $PSScriptRoot 'ai-settings.ps1')
. (Join-Path $PSScriptRoot 'assistant.ps1')
. (Join-Path $PSScriptRoot 'updates.ps1')
. (Join-Path $PSScriptRoot 'performance.ps1')
. (Join-Path $PSScriptRoot 'listener.ps1')
. (Join-Path $PSScriptRoot 'routes.ps1')
