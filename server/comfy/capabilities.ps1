# ComfyUI 节点能力缓存（键为 ComfyUI 地址），避免每次生成都重新拉一遍 /object_info。
$script:CapabilityCache = @{}

function ConvertFrom-JsonStringLiteral {
    # 把 JSON 字符串字面量（已去掉两端引号）里的转义序列还原成真实字符。
    # 只处理常见的几类，避免引入完整 JSON 解析器的复杂度：
    #   \" \\ \/ \b \f \n \r \t 以及 \uXXXX（含 UTF-16 代理对）
    # 目的：让文本扫描回退路径与 JavaScriptSerializer 路径返回**完全一致**的节点名集合。
    # 例：ComfyUI 返回 "LoRA Syntax \u2192 Path (LoraManager)"，
    #     解码后应为 "LoRA Syntax → Path (LoraManager)"。
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text) -or $Text.IndexOf('\') -lt 0) { return $Text }
    $sb = New-Object System.Text.StringBuilder
    $i = 0
    $len = $Text.Length
    while ($i -lt $len) {
        $ch = $Text[$i]
        if ($ch -ne '\' -or $i -eq ($len - 1)) {
            [void]$sb.Append($ch)
            $i++
            continue
        }
        $next = $Text[$i + 1]
        switch ($next) {
            '"'  { [void]$sb.Append('"');  $i += 2; continue }
            '\'  { [void]$sb.Append('\');  $i += 2; continue }
            '/'  { [void]$sb.Append('/');  $i += 2; continue }
            'b'  { [void]$sb.Append([char]8);  $i += 2; continue }
            'f'  { [void]$sb.Append([char]12); $i += 2; continue }
            'n'  { [void]$sb.Append([char]10); $i += 2; continue }
            'r'  { [void]$sb.Append([char]13); $i += 2; continue }
            't'  { [void]$sb.Append([char]9);  $i += 2; continue }
            'u'  {
                if ($i + 6 -le $len) {
                    $hex = $Text.Substring($i + 2, 4)
                    $code = 0
                    if ([int]::TryParse($hex, [System.Globalization.NumberStyles]::HexNumber,
                            [System.Globalization.CultureInfo]::InvariantCulture, [ref]$code)) {
                        [void]$sb.Append([char]$code)
                        $i += 6
                        continue
                    }
                }
                # 不是合法 \uXXXX，原样保留
                [void]$sb.Append($next)
                $i += 2
                continue
            }
            default {
                [void]$sb.Append($next)
                $i += 2
                continue
            }
        }
    }
    return $sb.ToString()
}

function Get-ObjectInfoNodeNamesFromText {
    # 【回退实现】逐字符扫描 JSON 文本，收集「顶层节点类名」。
    # 只在 Get-ObjectInfoNodeNames 的首选方案（JavaScriptSerializer）不可用或抛异常时才走到这里，
    # 属于最后一道保险，保证再极端的环境下能力探测也不会因为解析问题而整体失败。
    #
    # 只需要「顶层键」，也就是紧跟在 { 或 , 之后、深度为 1 的键名。
    # 用逐字符扫描统计深度（跳过字符串内部），比正则更准确：正则会把嵌套层里
    # 形如 "output":{ 的键也当成节点名（实测多出 27 个 → 16319 个误匹配）。
    # 5.6MB / 3027 节点实测约 0.8 秒，只在缓存过期时执行一次，可接受。
    param([string]$JsonText)
    $names = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $depth = 0
    $i = 0
    $length = $JsonText.Length
    while ($i -lt $length) {
        $ch = $JsonText[$i]
        if ($ch -eq '"') {
            # 读一个完整字符串（处理 \" 转义），并记录它在扫描结束时的下标
            $i++
            $start = $i
            while ($i -lt $length) {
                if ($JsonText[$i] -eq '\') { $i += 2; continue }
                if ($JsonText[$i] -eq '"') { break }
                $i++
            }
            $text = $JsonText.Substring($start, [Math]::Max(0, $i - $start))
            # 字符串结束后紧跟 ':' 说明它是键；再看它前面第一个非空白字符是不是 '{' 或 ','
            $after = $i + 1
            while ($after -lt $length -and [char]::IsWhiteSpace($JsonText[$after])) { $after++ }
            if ($after -lt $length -and $JsonText[$after] -eq ':') {
                $before = $start - 2
                while ($before -ge 0 -and [char]::IsWhiteSpace($JsonText[$before])) { $before-- }
                if ($before -ge 0 -and ($JsonText[$before] -eq '{' -or $JsonText[$before] -eq ',')) {
                    # 深度 1 = 顶层
                    if ($depth -eq 1) {
                        # 【必须做转义解码，否则与 JavaScriptSerializer 路径结果不一致】
                        # ComfyUI 会把节点名里的非 ASCII 字符写成 \uXXXX 转义，
                        # 例如 "LoRA Syntax \u2192 Path (LoraManager)"（→ 被转义）。
                        # JS 路径会自动解码成 "LoRA Syntax → Path (LoraManager)"，
                        # 这里若不解码，两条路径返回的节点名集合就会有差异（实测差 1 项）。
                        $names.Add((ConvertFrom-JsonStringLiteral $text)) | Out-Null
                    }
                }
            }
            $i++
            continue
        }
        if ($ch -eq '{' -or $ch -eq '[') { $depth++ }
        elseif ($ch -eq '}' -or $ch -eq ']') { $depth-- }
        $i++
    }
    # 【踩坑记录】必须写 return ,$names（逗号前缀）：
    # 直接 return $names 会让 PowerShell 把 HashSet 展开成 Object[]，
    # 调用方的 .Contains() 就退化成大小写敏感的线性查找。详见 Get-ObjectInfoNodeNames 的说明。
    return ,$names
}

function Get-ObjectInfoNodeNames {
    # 从 /object_info 的原始 JSON 文本中取出「顶层节点类名」集合。
    #
    # 【为什么不用 ConvertFrom-Json】
    # Windows PowerShell 5.1 的 ConvertFrom-Json 会把对象解析成「大小写不敏感」的
    # PSCustomObject/字典，一旦 ComfyUI 里存在仅大小写不同的两个节点名，就直接抛
    # 「转换的字典包含重复的键」并让整个探测失败。本机实测就有一例：
    #   dynamicThresholdingFull 与 DynamicThresholdingFull（3027 个节点、5.6MB 响应）
    # 这类重复只影响解析，不影响节点本身是否可用。
    #
    # 【实现策略：双保险】
    # 首选 JavaScriptSerializer（.NET Framework 内置 System.Web.Extensions，无需装包）：
    #   它的反序列化结果是 Dictionary[string,object]，**【大小写敏感】**，
    #   两个仅大小写不同的键可以共存，因此天然绕开了 ConvertFrom-Json 的坑；
    #   实测 5.6MB / 3027 节点约 190 毫秒，比逐字符扫描快约 4 倍。
    # 回退 逐字符扫描（Get-ObjectInfoNodeNamesFromText）：
    #   万一 JavaScriptSerializer 不可用（被裁剪的 .NET 运行时、极简 Nano Server 等）
    #   或抛异常，自动降级到纯文本扫描，保证功能不中断。
    #
    # 【关键陷阱：MaxJsonLength 默认只有 2MB】
    # JavaScriptSerializer 默认 MaxJsonLength = 2097152（2MB），
    # ComfyUI 装了较多自定义节点后 object_info 很容易超过 2MB（本机 5.6MB），
    # 不改这个值会直接抛「已超出 maxJsonLength」。
    # 必须显式把 MaxJsonLength 设成 [int]::MaxValue。
    param([string]$JsonText)
    if ([string]::IsNullOrWhiteSpace($JsonText)) {
        # 同样用逗号前缀，保证返回的是 HashSet 而不是被展开的数组
        return ,(New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase))
    }

    # —— 首选：JavaScriptSerializer ——
    try {
        # 【踩坑记录】判断类型是否可用不能用 [System.Type]::GetType('System.Web.Script.Serialization.JavaScriptSerializer')：
        # Type.GetType 只在「已加载的程序集」和 mscorlib 里找，System.Web.Extensions 默认没加载，
        # 于是会静默返回 $null，导致首选路径被无声跳过（实测就是这样退化成文本扫描的）。
        # 正确做法是先显式 Add-Type 加载程序集，再创建实例。
        Add-Type -AssemblyName System.Web.Extensions -ErrorAction Stop
        $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
        # 见上方【关键陷阱】：不设这一行，>2MB 的 object_info 会直接失败
        $serializer.MaxJsonLength = [int]::MaxValue
        $dict = $serializer.DeserializeObject($JsonText)
        if ($dict -is [System.Collections.IDictionary]) {
            # JavaScriptSerializer 返回的是 Dictionary[string,object]，键是**【大小写敏感】**的，
            # 所以 dynamicThresholdingFull 与 DynamicThresholdingFull 能同时存在、互不覆盖。
            $names = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            foreach ($key in $dict.Keys) { $names.Add([string]$key) | Out-Null }
            # 【踩坑记录】必须写 return ,$names（逗号前缀），不能写 return $names！
            # PowerShell 的 return 会把「可枚举对象」自动展开并重新打包：
            #   return $names        → 调用方拿到的是 System.Object[]（数组），
            #                          它的 .Contains() 是大小写敏感的线性查找，
            #                          会漏判 DynamicThresholdingFull 这类仅大小写不同的节点名。
            #   return ,$names       → 原样返回 HashSet，.Contains() 走 OrdinalIgnoreCase 比较器。
            # 实测：不加逗号时 $classes.GetType() 是 System.Object[]，行为与预期不符。
            if ($names.Count -gt 0) { return ,$names }
        }
    } catch {
        # 静默降级：把失败原因记到构建警告里，方便排查，但不阻断能力探测
        Add-BuildWarning "节点列表解析已降级为文本扫描模式（原因：$($_.Exception.Message)）。功能正常，仅首次探测略慢。"
    }

    # —— 回退：纯文本扫描 ——
    # 同样必须用逗号前缀，避免 HashSet 被 PowerShell 展开成 Object[]。
    return ,(Get-ObjectInfoNodeNamesFromText $JsonText)
}

function Get-ComfyCapabilities {
    # 读取 ComfyUI 的 /object_info，判断哪些「可选节点」存在。
    # 目的是兼容性：用户没装 RTX / TE-Speed / LoraManager 这类非关键节点时，
    # 工作站应自动降级继续出片，而不是直接报错阻断整个生成。
    # 结果按 ComfyUI 地址缓存 60 秒；用户手动点「测试连接」时用 -Force 立即重新探测
    # （例如刚装完节点包，不想等缓存过期）。
    param([string]$ComfyUrl, [switch]$Force)
    $now = Get-Date
    $cached = $script:CapabilityCache[$ComfyUrl]
    if (-not $Force -and $cached -and ($now - $cached.At).TotalSeconds -lt 60) { return $cached.Data }

    if ($Force) { Clear-ComfyNodeSchemaCache $ComfyUrl }
    $remote = Invoke-Comfy 'GET' "$ComfyUrl/object_info"
    if (-not $remote.Success) { throw "无法读取 ComfyUI 节点列表（HTTP $($remote.StatusCode)），请确认 ComfyUI 已启动。" }
    $jsonText = [Text.Encoding]::UTF8.GetString($remote.Bytes)
    # 双保险解析（优先 JavaScriptSerializer，失败回退文本扫描）：
    # 见 Get-ObjectInfoNodeNames 的完整说明。绝不要改回 ConvertFrom-Json——
    # 节点名存在仅大小写不同的重复时它会直接抛异常。
    $classes = Get-ObjectInfoNodeNames $jsonText
    # 【防御性收口】显式包成 HashSet[string] 并用 OrdinalIgnoreCase 比较器。
    # 原因：PowerShell 的 return 可能把集合展开成 Object[]，而数组的 .Contains()
    # 是大小写敏感的线性查找，会漏判仅大小写不同的节点名。
    # 这里统一收口，保证后续所有 .Contains() 都是正确的大小写不敏感语义。
    $nodeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($n in @($classes)) { [void]$nodeSet.Add([string]$n) }

    $teStatus = Get-TeSpeedStatus $ComfyUrl $nodeSet.Contains('TESpeedMiniMaxH3')
    $manager = $nodeSet.Contains('Lora Loader (LoraManager)')
    if ($manager) {
        $loaderSchema = Get-ComfyNodeSchema $ComfyUrl 'Lora Loader (LoraManager)'
        $manager = $loaderSchema -and ($loaderSchema.input.required.loras -or $loaderSchema.input.optional.loras) -and
            $loaderSchema.output[0] -eq 'MODEL' -and $loaderSchema.output[1] -eq 'CLIP'
    }
    $data = [pscustomobject]@{
        # 可选节点：缺失时按降级继续
        RtxUpscale   = $nodeSet.Contains('RTXVideoSuperResolution') -and $nodeSet.Contains('GetVideoComponents')
        LoraManager  = $manager
        LoraLoaderModelOnly = $nodeSet.Contains('LoraLoaderModelOnly')
        LoraLoader   = $nodeSet.Contains('LoraLoader')
        TEspeed      = $teStatus -in @('unknown','verified')
        TEspeedStatus = $teStatus
        VhsLoadVideo = $nodeSet.Contains('VHS_LoadVideo')
        # RTX 放大前插「透传式清显存」节点用（ComfyUI-Easy-Use 的 easy cleanGpuUsed）。
        # 缺失时只是没法在放大前腾显存，放大本身照常尝试，不当作错误。
        ClearVramNode = $nodeSet.Contains('easy cleanGpuUsed')
        # 两种导演台共用 Planner。按总时长需要 Encoder，手动分段需要 FiniteSegmentSampler。
        MiniMaxH3TimelinePlanner      = $nodeSet.Contains('MiniMaxH3TimelinePlanner')
        MiniMaxH3TimelineEncoder      = $nodeSet.Contains('MiniMaxH3TimelineEncoder')
        MiniMaxH3FiniteSegmentSampler = $nodeSet.Contains('MiniMaxH3FiniteSegmentSampler')
        HybridDiskAssembly            = $nodeSet.Contains('MiniMaxH3SafeAVSaveT8Advanced') -and $nodeSet.Contains('ConcatenateVideo')
        HybridFrameAssembly           = $nodeSet.Contains('BatchImagesNode')
        # 导演台链路里的「可选」节点：缺失时从模型链/SIGMAS 链上摘除并重连，不影响出片。
        SageAttentionKJ         = $nodeSet.Contains('PathchSageAttentionKJ')
        MiniMaxLowVRAMAttention = $nodeSet.Contains('MiniMaxLowVRAMAttention')
        MiniMaxChunkFeedForward = $nodeSet.Contains('MiniMaxChunkFeedForward')
        # 关键节点：缺失时对应模式直接不可用，需要给出明确提示
        SaveVideo                 = $nodeSet.Contains('SaveVideo')
        MiniMaxH3ImageToVideo     = $nodeSet.Contains('MiniMaxH3ImageToVideo')
        MiniMaxH3ReferenceToVideo = $nodeSet.Contains('MiniMaxH3ReferenceToVideo')
        ResolutionSelector        = $nodeSet.Contains('ResolutionSelector')
        ComfyMathExpression       = $nodeSet.Contains('ComfyMathExpression')
        CreateVideo               = $nodeSet.Contains('CreateVideo')
    }
    foreach ($name in $script:SelfCheckNodeInfo.Keys) {
        if (-not $data.PSObject.Properties[$name]) {
            $data | Add-Member -NotePropertyName $name -NotePropertyValue $nodeSet.Contains($script:SelfCheckNodeInfo[$name].Node)
        }
    }
    $script:CapabilityCache[$ComfyUrl] = [pscustomobject]@{ At = $now; Data = $data; Nodes = $nodeSet }
    return $data
}
