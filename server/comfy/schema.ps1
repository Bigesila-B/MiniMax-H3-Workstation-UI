# 单节点定义缓存（键为 "ComfyUI地址|节点名"），存 /object_info/<节点名> 返回的 input.required 等定义。
# 用途见 Complete-RequiredInputs：提交前按 ComfyUI 当前实际节点定义补齐缺失的必需输入，
# 这样上游节点包升级后新增必需字段（例如 TE-Speed 3.5 新增 mode）也不会让整单生成失败。
$script:NodeSchemaCache = @{}

# 节点定义缓存的存活时间。
# 【为什么成功和失败要用两套 TTL】探测失败（ComfyUI 刚重启、正在扫模型、网络抖动）如果也按
# 10 分钟缓存 $null，整个兼容层就会在最需要它的时候静默失效：用户看到的是 ComfyUI 的
# required_input_missing，根本想不到是工作站这边的缓存，而唯一的手动刷新入口是网页上的「测试连接」，
# 谁也不会为一个"节点明明装好了"的问题去点它。30 秒足以避免「节点确实不存在」时每次提交都重试，
# 又不会把一次抖动放大成 10 分钟。
$script:NodeSchemaTtlMinutes = 10
$script:NodeSchemaNegativeTtlSeconds = 30

# ---------------------------------------------------------------------------
# 必需输入自动补齐（跨节点包版本的兼容层）
#
# 背景（真实踩坑）：
#   ComfyUI 0.35.x 的 execution.py 里 validate_inputs() 会逐个检查每个 required 输入
#   是否出现在 prompt 中，缺失就写一条 required_input_missing 并整体拒绝请求（HTTP 400）。
#   而本工作站的工作流 JSON 是「发布时的快照」，上游节点包一旦升级并新增了必需输入，
#   快照里就没有这个字段，于是整单生成全部失败。
#   实例：TE-Speed-MiniMaxH3 从 3.2 升到 3.5 时新增了必需输入
#         mode = ["standard", "4-step LoRA", "8-step LoRA"]，
#         模型里没有 mode 就会被 ComfyUI 判为 required_input_missing，三种基础模式与
#         全能参考模式一起挂掉。
#
# 另一侧的关键事实：多余输入是安全的。
#   execution.py 的 get_input_data() 只遍历节点自己声明过的输入（input_category 非空）才
#   会塞进调用参数，未声明的键被静默忽略；validate_inputs() 也只报「缺必需输入」，不报
#   「多了未知输入」。所以按当前定义补出来的字段，对旧版节点同样无害。
#
# 因此这里不做版本判断、不硬编码字段名，而是每次提交前向 ComfyUI 询问
# 「这个节点现在声明了哪些必需输入」，把工作流里缺的按声明默认值补上。
# 上游以后再改字段，这里是自动跟随的，不需要再改工作流 JSON。
# ---------------------------------------------------------------------------

function Get-ComfyNodeSchema {
    # 读取单个节点类型的完整定义：GET /object_info/<节点名>。
    # 结果按「ComfyUI 地址 + 节点名」缓存（成功 10 分钟 / 失败 30 秒，见 $script:NodeSchemaTtl*）。
    # 探测失败（节点不存在、ComfyUI 临时抽风）时返回 $null，由调用方按「不补齐」处理——
    # 兼容层只能帮上忙，绝不能在它自己出问题时阻断生成。
    param([string]$ComfyUrl, [string]$ClassType)
    if (-not $ComfyUrl -or [string]::IsNullOrWhiteSpace($ClassType)) { return $null }

    $key = "$ComfyUrl|$ClassType"
    $cached = $script:NodeSchemaCache[$key]
    if ($cached -and $cached.At) {
        # 失败结果用短 TTL：缓存里躺着一个 $null 时，下一次提交必须很快能重试。
        $ttlSeconds = $script:NodeSchemaTtlMinutes * 60
        if ($cached.PSObject.Properties['Negative'] -and $cached.Negative) {
            $ttlSeconds = $script:NodeSchemaNegativeTtlSeconds
        }
        if (((Get-Date) - $cached.At).TotalSeconds -lt $ttlSeconds) { return $cached.Data }
    }

    $data = $null
    try {
        # 节点名可能带空格和括号（例如 Lora Loader (LoraManager)），必须转义后再拼进路径。
        $encoded = [System.Uri]::EscapeDataString($ClassType)
        $remote = Invoke-Comfy 'GET' "$ComfyUrl/object_info/$encoded"
        if ($remote.Success) {
            $text = [Text.Encoding]::UTF8.GetString($remote.Bytes)
            $parsed = $text | ConvertFrom-Json
            # 返回体形如 { "节点名": { input = { required = ...; optional = ... }, ... } }。
            # 用 PSObject.Properties 取值而不是 $parsed.$ClassType，避免节点名里的特殊字符被当成
            # 属性路径解析。这里只请求了一个节点，不存在「仅大小写不同的重复键」问题。
            $entry = $parsed.PSObject.Properties[$ClassType]
            if ($entry) { $data = $entry.Value }
        }
    } catch {
        # 静默降级：兼容层失败不该影响本次生成，最多是少补一个字段。
        $data = $null
    }
    $script:NodeSchemaCache[$key] = [pscustomobject]@{
        At       = (Get-Date)
        Data     = $data
        Negative = ($null -eq $data)
    }
    return $data
}

function Test-LooksLikeFileList {
    # 判断一组组合框候选是不是「文件列表」（模型/图片/音频/LoRA 的文件名枚举）。
    # 为什么需要：文件列表型 combobox 的第一项就是某个真实文件名，把它当默认值补进工作流
    # **不会报错**（它确实是节点声明的候选之一，ComfyUI 的 combo 校验会放行），
    # 结果就是用户静默地用错了模型/素材——比直接报错更难发现。
    # 判定口径：
    #   1) 候选数 > 20 —— ComfyUI 自己在回传超长候选列表时也是这个口径（execution.py 里
    #      对 len(options) > 20 的列表直接截断描述，认为那是"一大堆扫描出来的路径"）；
    #   2) 候选里出现路径分隔符或常见素材扩展名 —— 枚举型候选（standard/auto/high）不会长这样。
    param($Candidates)
    $list = @($Candidates)
    if ($list.Count -gt 20) { return $true }
    foreach ($item in $list) {
        $text = [string]$item
        if ($text -match '[\\/]') { return $true }
        if ($text -match '\.(safetensors|ckpt|pt|pth|bin|gguf|onnx|sft|pkl|npz|json|txt|png|jpe?g|webp|gif|bmp|tiff?|mp4|mov|mkv|webm|avi|wav|mp3|flac|ogg|m4a|aac)$') { return $true }
    }
    return $false
}

function Test-RangeAllowsZero {
    # 数字类型没有声明默认值时，能不能安全地补 0？
    # ComfyUI 会对 widget 值做区间校验：val < min → value_smaller_than_min、val > max →
    # value_bigger_than_max，两种情况都直接 400。所以"补 0"在 min=1 这类输入上不是兜底，
    # 而是把「缺少必需输入」换成一句更难懂的错误。只有区间包含 0（或没声明区间）时才敢补。
    param($Options, [double]$Value = 0)
    if (-not $Options) { return $true }
    $minProperty = $Options.PSObject.Properties['min']
    if ($minProperty -and $null -ne $minProperty.Value) {
        try { if ($Value -lt [double]$minProperty.Value) { return $false } } catch { }
    }
    $maxProperty = $Options.PSObject.Properties['max']
    if ($maxProperty -and $null -ne $maxProperty.Value) {
        try { if ($Value -gt [double]$maxProperty.Value) { return $false } } catch { }
    }
    return $true
}

function Get-ComfyInputDefinition {
    # 按输入名取定义，required 优先、optional 兜底。
    # 【为什么两个桶都要看】只查 required 会把「节点把它声明成可选」误判成「节点没有这个输入」，
    # 于是对着一个其实支持该参数的节点打出「不支持」的结论并丢弃用户的选择——正是兼容层要消灭的静默。
    # 注意：这里只服务于「探测/读取」；补齐仍然只补 required（见 Complete-RequiredInputs），
    # 不能因为可选输入有默认值就凭空给工作流加端口。
    param($Schema, [string]$InputName)
    if (-not $Schema -or -not $Schema.input -or [string]::IsNullOrWhiteSpace($InputName)) { return $null }
    foreach ($bucketName in @('required', 'optional')) {
        $bucket = $Schema.input.$bucketName
        if (-not $bucket) { continue }
        $property = $bucket.PSObject.Properties[$InputName]
        # 旧式 COMBO 可以只有一项 [[候选...]]。禁止管道拆掉这一层。
        if ($property) { return ,$property.Value }
    }
    return $null
}

function Get-InputDefaultValue {
    # 从 /object_info 的单个输入定义里取出可用的默认值。
    # 定义形态：
    #   ["FLOAT", { default = 0.08; min = 0; max = 1; step = 0.005 }]
    #   [["standard", "4-step LoRA"], { default = "standard" }]      ← 组合框
    #   ["MODEL"]                                                     ← 连线类型，无默认值
    # 返回 @{ Found = $true/$false; Value = 值; Guessed = $true/$false }。
    # Guessed 表示「这不是节点声明的默认值，而是工作站按类型/首项取的保守值」——
    # 调用方要把这类单独告警，让用户知道哪一项其实"是猜的"。见 Complete-RequiredInputs。
    # 无法确定默认值时返回 Found = $false（典型是 MODEL/LATENT 这类必须连线的输入）——
    # 那种缺失说明工作流本身有问题，应该让 ComfyUI 正常报错，而不是伪造一个假值。
    param($Definition)
    $result = @{ Found = $false; Value = $null; Guessed = $false }
    if ($null -eq $Definition) { return $result }

    $items = @($Definition)
    if ($items.Count -ge 1) {
        $optionsProperty = $null
        if ($items.Count -ge 2) {
            try { $optionsProperty = $items[1] } catch { $optionsProperty = $null }
        }

        # 1) 优先取显式声明的 default（唯一"节点作者亲口说的"值，可信）。
        if ($optionsProperty) {
            $defaultProperty = $optionsProperty.PSObject.Properties['default']
            if ($defaultProperty) {
                $result.Found = $true
                $result.Value = $defaultProperty.Value
                return $result
            }
        }

        $typeSpec = $items[0]
        # 2) 组合框没有 default：只有当候选像「枚举值」时才敢取第一项。
        if ($null -ne $typeSpec -and -not ($typeSpec -is [string]) -and
            ($typeSpec -is [System.Array] -or $typeSpec -is [System.Collections.IList])) {
            $candidates = @($typeSpec)
            if ($candidates.Count -gt 0 -and -not (Test-LooksLikeFileList $candidates)) {
                $result.Found = $true
                $result.Value = $candidates[0]
                $result.Guessed = $true
            }
            return $result
        }

        # 3) 基本类型没有 default：数字要先确认区间包含 0，否则宁可不补（让 ComfyUI 正常报「缺必需输入」）。
        switch ([string]$typeSpec) {
            'INT' {
                if (Test-RangeAllowsZero $optionsProperty 0) { $result.Found = $true; $result.Value = 0; $result.Guessed = $true }
            }
            'FLOAT' {
                if (Test-RangeAllowsZero $optionsProperty 0.0) { $result.Found = $true; $result.Value = 0.0; $result.Guessed = $true }
            }
            'STRING' { $result.Found = $true; $result.Value = ''; $result.Guessed = $true }
            'BOOLEAN' { $result.Found = $true; $result.Value = $false; $result.Guessed = $true }
            default { }
        }
    }
    return $result
}

function Complete-RequiredInputs {
    # 提交前兜底：对照 ComfyUI 当前实际节点定义，把工作流里缺失的必需输入补成声明默认值。
    # 这是「节点包升级后工作站还能继续用」的关键一步，原因见本节的块注释。
    # 只补必需输入，且只在默认值可确定时补；已存在的输入（含所有连线）一律不动。
    param($Workflow, [string]$ComfyUrl)
    if (-not $Workflow -or -not $ComfyUrl) { return }

    $filled = @()
    $guessed = @()
    foreach ($nodeProperty in @($Workflow.PSObject.Properties)) {
        $node = $nodeProperty.Value
        if (-not $node -or -not $node.class_type) { continue }

        $classType = [string]$node.class_type
        $schema = Get-ComfyNodeSchema $ComfyUrl $classType
        if (-not $schema) { continue }
        $required = $schema.input.required
        if (-not $required) { continue }

        # 工作流里已声明的输入名（连线和普通值都在这里），这些绝不覆盖。
        $present = @()
        if ($node.inputs) { $present = @($node.inputs.PSObject.Properties.Name) }

        foreach ($inputProperty in @($required.PSObject.Properties)) {
            $inputName = $inputProperty.Name
            if ($present -contains $inputName) { continue }

            $default = Get-InputDefaultValue $inputProperty.Value
            if (-not $default.Found) { continue }

            Set-InputValue $Workflow $nodeProperty.Name $inputName $default.Value
            $present += $inputName
            $entry = '{0}.{1}={2}' -f $classType, $inputName, $default.Value
            if ($default.Guessed) { $guessed += $entry } else { $filled += $entry }
        }
    }

    if ($filled.Count -gt 0 -or $guessed.Count -gt 0) {
        $parts = @()
        if ($filled.Count -gt 0) {
            $parts += ("已按 ComfyUI 当前节点定义自动补齐必需输入：{0}（节点包升级新增的字段，无需修改工作流）。" -f ($filled -join '，'))
        }
        if ($guessed.Count -gt 0) {
            # 这些字段节点没有声明默认值，是工作站按类型/首项取的保守值，必须单独点名：
            # 用户看到「自动补齐」就不会去核对，而"猜错"的典型后果是静默用错模型或参数。
            $parts += ("以下输入节点未声明默认值，工作站按其类型取了保守值，请确认是否符合预期：{0}。" -f ($guessed -join '，'))
        }
        Add-BuildWarning ($parts -join ' ')
    }
}

function Get-ComfyChoiceOptionsInfo {
    # 与 Get-ComfyChoiceOptions 同源，但额外带一个「探测是否成功」的状态位：Ok / Options。
    # 【为什么必须要这个状态位】PowerShell 里 `return @()` 和 `return $null` **对调用方是一回事**：
    # 空数组不会产生任何管道输出，赋值后拿到的都是 $null。所以单靠返回值分不清
    # 「探测失败，不知道节点支持什么」和「确认节点没有这个输入」——
    # 而这两种情况的处理刚好相反：前者必须保持安静（免得对着一个其实支持该输入的节点说"接口里没有它"），
    # 后者必须明确告警（否则用户选的参数会被静默丢弃，正是兼容层要消灭的现象）。
    # 想用返回值表达三种结果，就得有个明确的载体。
    param([string]$ComfyUrl, [string]$ClassType, [string]$InputName)
    $result = [pscustomobject]@{ Ok = $false; Options = @() }
    $schema = Get-ComfyNodeSchema $ComfyUrl $ClassType
    if (-not $schema) { return $result }

    $result.Ok = $true
    # 输入的归属不看 required/optional，两个桶都找（原因见 Get-ComfyInputDefinition）。
    $definition = Get-ComfyInputDefinition $schema $InputName
    if ($null -eq $definition) { return $result }
    $items = @($definition)
    if ($items.Count -lt 1) { return $result }
    $typeSpec = $items[0]
    if ($typeSpec -is [string] -and $typeSpec -eq 'COMBO' -and $items.Count -gt 1) {
        $result.Options = @($items[1].options | Where-Object { $_ })
        return $result
    }
    # 组合框的形态是 [ [候选...], { default = ... } ]：第一个元素是数组，而不是 "FLOAT" 这类字符串。
    if ($null -eq $typeSpec -or $typeSpec -is [string]) { return $result }
    if ($typeSpec -is [System.Array] -or $typeSpec -is [System.Collections.IList]) {
        $result.Options = @($typeSpec)
    }
    return $result
}

function Get-ComfyChoiceOptions {
    # 只要候选数组的入口（网页下拉、以及不关心探测状态的调用点用这个）。
    # 需要区分「探测失败」与「确认没有这个输入」时，请用 Get-ComfyChoiceOptionsInfo。
    # 关联数组约定：这里直接逐个输出元素，调用方一律用 @(...) 收口成数组。
    # 不要用 PowerShell 那个 `return ,@(...)` 的「防拆包」写法——它会和调用方的 @() 叠成
    # 「数组套数组」，导致 .Count 恒为 1、-contains 永远不成立（本函数第一版就踩了这个坑，
    # 结果「节点支持 mode」被判成「不认识 mode」，用户选的模式被静默丢弃）。
    param([string]$ComfyUrl, [string]$ClassType, [string]$InputName)
    $info = Get-ComfyChoiceOptionsInfo $ComfyUrl $ClassType $InputName
    return @($info.Options)
}

function Clear-ComfyNodeSchemaCache {
    # 清掉某个 ComfyUI 地址下的节点定义缓存。
    # 场景：用户刚更新了自定义节点包并重启 ComfyUI，点网页上的「测试连接」（fresh=1）期望立即生效；
    # 若不清理，Get-ComfyNodeSchema 的 10 分钟缓存会继续返回旧定义——例如 TE-Speed 刚升到 3.5，
    # 加速模式下拉却还是「不支持选择」，用户会以为新版本没装上。
    param([string]$ComfyUrl)
    if (-not $ComfyUrl) { $script:NodeSchemaCache = @{}; return }
    $prefix = "$ComfyUrl|"
    # 先复制一份键再删，避免边遍历边修改哈希表。
    foreach ($key in @($script:NodeSchemaCache.Keys)) {
        if ($key.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            $script:NodeSchemaCache.Remove($key) | Out-Null
        }
    }
}

function Assert-SelectedModelsExist {
    param($Config, [string]$ComfyUrl)
    # VAE visibility in /models/vae does not guarantee the tensor layout required by H3.
    # Block known mismatches, while allowing custom video and audio VAE filenames.
    if ($Config.mode -notin @('qwen-t2i','qwen-edit')) {
        $image = '^(?:ae$|minimax_h3_image_vae(?:_|$)|qwen[_-]?image.*vae|flux.*vae)'
        $videoName = [IO.Path]::GetFileNameWithoutExtension(([string]$Config.videoVae).Replace('\','/'))
        $audioName = [IO.Path]::GetFileNameWithoutExtension(([string]$Config.audioVae).Replace('\','/'))
        if ($videoName -match $image -or $videoName -match '^minimax_h3_audio_vae(?:_|$)') {
            throw '视频 VAE 类型不匹配。请选择 MiniMax H3 视频 VAE，图像或音频 VAE 无法编码 H3 首帧。'
        }
        if ($audioName -match $image -or $audioName -match '^minimax_h3_video_vae(?:_|$)') {
            throw '音频 VAE 类型不匹配。请选择 MiniMax H3 音频 VAE。'
        }
    }
    $required = @(
        [pscustomobject]@{ Label = 'UNET'; Type = 'unet'; Name = [string]$Config.unet },
        [pscustomobject]@{ Label = 'CLIP'; Type = 'clip'; Name = [string]$Config.clip }
        if ($Config.mode -in @('qwen-t2i','qwen-edit')) {
            [pscustomobject]@{ Label = '图像 VAE'; Type = 'vae'; Name = [string]$Config.vae }
        } else {
            [pscustomobject]@{ Label = '视频 VAE'; Type = 'vae'; Name = [string]$Config.videoVae }
            [pscustomobject]@{ Label = '音频 VAE'; Type = 'vae'; Name = [string]$Config.audioVae }
        }
    )
    $availableByType = @{}
    foreach ($item in $required) {
        if ([string]::IsNullOrWhiteSpace($item.Name)) { throw "未选择 $($item.Label) 模型，请重新扫描后选择。" }
        if (-not $availableByType.ContainsKey($item.Type)) {
            $availableByType[$item.Type] = Get-ComfyModelNames $ComfyUrl $item.Type
        }
        if ($availableByType[$item.Type] -notcontains $item.Name) {
            throw "本地 ComfyUI 未找到已选 $($item.Label) 模型：$($item.Name)。请重新扫描并选择存在的模型。"
        }
    }

    $loraNames = @(Get-ActiveLoras $Config.loras | ForEach-Object { [string]$_.name })
    if ($loraNames.Count -gt 0) {
        $availableLoras = Get-ComfyModelNames $ComfyUrl 'loras'
        foreach ($name in $loraNames) {
            if ($availableLoras -notcontains $name) {
                throw "本地 ComfyUI 未找到已选 LoRA：$name。请重新扫描并移除无效 LoRA。"
            }
        }
    }
}
