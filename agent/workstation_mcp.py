"""Local stdio tools for MiniMax H3 and Qwen Image 2.1. No listener, no arbitrary graph or URL tool."""

import argparse
import asyncio
import re
import secrets
import time
from pathlib import PurePosixPath
from typing import Annotated, Literal
from urllib.parse import urlencode

import httpx
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, model_validator

WORKFLOWS = {
    "t2v": "minimaxH3文生视频基础加速流.json",
    "i2v": "minimaxH3图生视频基础加速流.json",
    "flf2v": "minimaxH3首尾帧视频基础加速流.json",
    "ref2va": "minimaxh3全能参考(图片+视频+音频)+ai提示词生成+加速+Lora.json",
    "director": "minimaxH3长视频导演台加速流.json",
}
ASPECTS = {
    "1:1": "Square",
    "2:3": "Portrait Photo",
    "3:2": "Photo",
    "3:4": "Portrait Standard",
    "4:3": "Standard",
    "9:16": "Portrait Widescreen",
    "16:9": "Widescreen",
    "21:9": "Ultrawide",
}
FILE_TYPES = {
    "image": {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"},
    "video": {".mp4", ".mov", ".mkv", ".webm", ".avi"},
    "audio": {".mp3", ".wav", ".flac", ".ogg", ".m4a", ".opus", ".aac"},
}
CLIP = "qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
CLIP_NVFP4 = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"
MAX_SEED = 2**53 - 1
READ = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False)
Name = Annotated[str, Field(min_length=1, max_length=512)]
Prompt = Annotated[str, Field(min_length=1, max_length=12000, pattern=r"\S")]
Seed = Annotated[int, Field(ge=0, le=MAX_SEED)]
Seconds = Annotated[int, Field(ge=1, le=15)]
MediaSeconds = Annotated[float, Field(gt=0, le=86400)]
Catalog = Literal[
    "diffusion_models",
    "text_encoders",
    "vae",
    "loras",
    "latent_upscale_models",
    "h3_temporal_models",
    "samplers",
    "schedulers",
    "images",
    "videos",
    "audio",
]


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Lora(Options):
    name: Name
    strength: float = Field(default=1.0, ge=-10, le=10)
    active: bool = True
    clipStrength: float | None = Field(
        default=None, ge=-10, le=10, description="仅导演台原有的 CLIP 链可设置独立强度。"
    )


class Segment(Options):
    duration: Seconds
    prompt: str = Field(default="", max_length=12000)


class Video(Options):
    mode: Literal["t2v", "i2v", "flf2v", "ref2va", "director"]
    prompt: str = Field(default="", max_length=12000)
    duration: Seconds = 8
    steps: int = Field(default=8, ge=1, le=50)
    seed: Seed | None = None
    aspectRatio: Literal["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"] = "16:9"
    megapixels: float = Field(default=0.7, ge=0.1, le=4)
    samplerName: Name = "res_multistep"
    unet: Name | None = None
    clip: Name | None = None
    videoVae: Name | None = None
    audioVae: Name | None = None
    loras: list[Lora] = Field(default_factory=list, max_length=32)
    loraLoader: Literal["auto", "official"] = "auto"
    teEnabled: bool = False
    teMode: Literal["standard", "4-step LoRA", "8-step LoRA"] = "standard"
    teControl: float = Field(default=0.12, ge=0, le=1)
    tePercent1: float = Field(default=0.1, ge=0, le=1)
    tePercent2: float = Field(default=0.9, ge=0, le=1)
    rtxUpscale: bool = False
    rtxUpscaleScale: int = Field(default=2, ge=1, le=4)
    firstFrame: Name | None = None
    lastFrame: Name | None = None
    referenceImages: list[Name] = Field(default_factory=list, max_length=9)
    referenceVideos: list[Name] = Field(default_factory=list, max_length=3)
    referenceAudios: list[Name] = Field(default_factory=list, max_length=3)
    directorSegments: list[Segment] = Field(default_factory=list, max_length=12)
    directorVideoDurations: list[MediaSeconds] = Field(
        default_factory=list,
        max_length=3,
        description="导演台按 referenceVideos 的顺序提供每个素材的实际秒数。",
    )
    directorAudioDurations: list[MediaSeconds] = Field(
        default_factory=list,
        max_length=3,
        description="导演台按 referenceAudios 的顺序提供每个素材的实际秒数。",
    )
    directorSecondPass: bool = False
    directorSecondPassSteps: int = Field(default=2, ge=1, le=10)
    directorSecondPassModel: Name = "minimax_h3_latent_upscaler_3d_bf16.safetensors"

    @model_validator(mode="after")
    def check_mode(self):
        if bool(self.firstFrame) != (self.mode in ("i2v", "flf2v")) or bool(self.lastFrame) != (
            self.mode == "flf2v"
        ):
            raise ValueError("图生视频需要首帧，首尾帧模式需要两帧，其余模式不接受首尾帧参数。")
        count = len(self.referenceImages) + len(self.referenceVideos) + len(self.referenceAudios)
        if count > 12 or (count and self.mode not in ("ref2va", "director")):
            raise ValueError("参考素材只用于全能参考或导演台，总数最多 12 个。")
        if self.mode == "ref2va" and not (self.referenceImages or self.referenceVideos):
            raise ValueError("全能参考至少需要一张图片或一段视频。")
        if self.mode == "director":
            if len(self.directorVideoDurations) != len(self.referenceVideos) or len(
                self.directorAudioDurations
            ) != len(self.referenceAudios):
                raise ValueError("导演台的视频和音频参考需按顺序提供对应时长，避免素材被截短。")
            filled = [bool(s.prompt.strip()) for s in self.directorSegments]
            if (
                not filled
                or (any(filled) and (not all(filled) or self.prompt.strip()))
                or (not any(filled) and not self.prompt.strip())
            ):
                raise ValueError("导演台需提供分段时长，提示词选择全局或逐段填写。")
        elif (
            not self.prompt.strip()
            or self.directorSegments
            or self.directorSecondPass
            or self.directorVideoDurations
            or self.directorAudioDurations
        ):
            raise ValueError("该模式需要提示词，分段和二采仅用于导演台。")
        if self.mode != "director" and any(l.active and l.clipStrength is not None for l in self.loras):
            raise ValueError("该模板没有 CLIP LoRA 连线，无法应用独立 CLIP 强度。")
        if self.tePercent1 > self.tePercent2:
            raise ValueError("TE-Speed 的起点必须小于或等于终点。")
        return self


class QwenLora(Options):
    name: Name
    strength: float = Field(default=1.0, ge=-4, le=4)
    clipStrength: float | None = Field(default=None, ge=-4, le=4, description="留空时沿用模型强度。")
    active: bool = True


class QwenPicture(Options):
    prompt: Prompt
    negativePrompt: str = Field(default="", max_length=12000)
    images: list[Name] = Field(
        default_factory=list, max_length=16, description="留空为文生图。按顺序传入 ComfyUI input 下的 PNG、JPEG 或 WebP。"
    )
    aspectRatio: Literal["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"] = "16:9"
    megapixels: float = Field(default=2, ge=0.1, le=16)
    sizeMode: Literal["custom", "reference"] | None = Field(
        default=None, description="文生图使用 custom。编辑默认 reference，跟随首张参考图。"
    )
    resolution: int = Field(default=1024, ge=0, le=4096, multiple_of=32)
    seed: Seed | None = None
    steps: int = Field(default=12, ge=1, le=10000)
    cfg: float = Field(default=1, ge=0, le=100)
    samplerName: Name = "euler"
    scheduler: Name = "simple"
    cacheDevice: Literal["auto", "cpu", "gpu", "off"] = "auto"
    cacheDtype: Literal["default", "int8", "int4"] = "default"
    loras: list[QwenLora] = Field(default_factory=list, max_length=32)
    loraLoader: Literal["auto", "official"] = "auto"
    unet: Name = "qwen_image_2.1_int8_convrot.safetensors"
    clip: Name = "qwen3vl_8b_int8_convrot.safetensors"
    vae: Name = "qwen_image_2.1_vae_bf16.safetensors"


class Picture(Options):
    prompt: Prompt
    images: list[Name] = Field(
        default_factory=list,
        max_length=9,
        description="为空则文生图。编辑时第一张为原图，提示词可用 <Picture 1> 等标记。",
    )
    width: int = Field(default=2048, ge=32, le=8192, multiple_of=32)
    height: int = Field(default=2048, ge=32, le=8192, multiple_of=32)
    steps: int = Field(default=6, ge=1, le=50)
    seed: Seed | None = None
    cfg: float = Field(default=1, ge=0, le=30)
    sampler: Name = "euler"
    scheduler: Name = "simple"
    unet: Name = "minimax_h3_image_pruned_int8_convrot.safetensors"
    clip: Name = CLIP
    vae: Name = "minimax_h3_image_vae_fp16.safetensors"


def file_name(value: str, kind: str | None = None) -> str:
    path = value.replace("\\", "/")
    if (
        not path
        or re.search(r"[:\x00-\x1f<>|?*]", path)
        or any(p in ("", ".", "..") or p.rstrip(". ") != p for p in path.split("/"))
    ):
        raise ToolError("仅接受 ComfyUI 的相对文件名。")
    if kind and PurePosixPath(path).suffix.lower() not in FILE_TYPES[kind]:
        raise ToolError(f"不支持的 {kind} 文件类型。")
    return path


def choices(schema: dict, field: str) -> list:
    fields = schema["input"]
    spec = fields.get("required", {}).get(field) or fields.get("optional", {}).get(field)
    if not spec:
        raise ToolError(f"节点未提供参数 {field}")
    if isinstance(spec[0], list):
        return spec[0]
    return spec[1].get("options", []) if len(spec) > 1 else []


def image_graph(c: Picture, seed: int) -> dict:
    # Local MiniMax-H3-Image template, with the supplied prompt used verbatim.
    graph = {}

    def add(key, cls, **params):
        graph[key] = {"class_type": cls, "inputs": params}
        return [key, 0]

    model = add("1", "UNETLoader", unet_name=c.unet, weight_dtype="default")
    clip = add("2", "CLIPLoader", clip_name=c.clip, type="minimax", device="default")
    vae = add("3", "VAELoader", vae_name=c.vae)
    refs = {
        f"images.image_{i}": add(str(i + 10), "LoadImage", image=file_name(name, "image"))
        for i, name in enumerate(c.images, 1)
    }
    positive = add(
        "5",
        "MiniMaxH3ImageConditioning",
        clip=clip,
        vae=vae,
        prompt=c.prompt,
        width=c.width,
        height=c.height,
        **refs,
    )
    negative = add("6", "ConditioningZeroOut", conditioning=positive)
    sampled = add(
        "7",
        "KSampler",
        model=model,
        positive=positive,
        negative=negative,
        latent_image=["5", 1],
        seed=seed,
        steps=c.steps,
        cfg=c.cfg,
        sampler_name=c.sampler,
        scheduler=c.scheduler,
        denoise=1.0,
    )
    decoded = add("8", "VAEDecode", samples=sampled, vae=vae)
    add("9", "SaveImage", images=decoded, filename_prefix="MiniMaxH3/Agent")
    return graph


class Bridge:
    def __init__(self, workstation_port: int, comfy_port: int, allow_submit: bool):
        self.workstation = f"http://127.0.0.1:{workstation_port}"
        self.comfy = f"http://127.0.0.1:{comfy_port}"
        self.allow_submit = allow_submit
        self.plans = {}
        self.te_jobs = {}
        self.client = httpx.AsyncClient(
            trust_env=False, follow_redirects=False, timeout=httpx.Timeout(95, connect=4)
        )

    async def request(self, base, path, body=None):
        try:
            response = await self.client.request(
                "POST" if body is not None else "GET", base + path, json=body
            )
        except httpx.RequestError as exc:
            tip = "请先查队列，避免重复生成。" if path in ("/prompt", "/api/generate") else ""
            raise ToolError(f"{base} 连接失败或超时，请检查本机服务。{tip}") from exc
        try:
            data = response.json()
        except ValueError:
            raise ToolError(f"{path} 未返回 JSON，请确认服务版本和端口。") from None
        if not response.is_success:
            msg = data.get("error", "") if isinstance(data, dict) else ""
            if isinstance(msg, dict):
                msg = msg.get("message", "")
            raise ToolError(f"{path} HTTP {response.status_code} {str(msg)[:360]}")
        return data

    async def node(self, name):
        data = await self.request(self.comfy, "/object_info/" + name)
        if name not in data:
            raise ToolError(f"ComfyUI 缺少 {name}")
        return data[name]

    async def catalog(self, kind: Catalog):
        specs = {
            "samplers": ("KSamplerSelect", "sampler_name"),
            "schedulers": ("BasicScheduler", "scheduler"),
            "images": ("LoadImage", "image"),
            "videos": ("VHS_LoadVideo", "video"),
            "audio": ("LoadAudio", "audio"),
        }
        if kind in specs:
            name, field = specs[kind]
            return choices(await self.node(name), field)
        data = await self.request(self.comfy, "/models/" + kind)
        return data if isinstance(data, list) else data.get("files", [])

    async def check_media(self, name, kind):
        path = file_name(name, kind)
        directory, _, leaf = path.rpartition("/")
        params = {"filename": leaf, "subfolder": directory, "type": "input"}
        # Only verify existence. Do not open a local filesystem path or upload any data.
        try:
            async with self.client.stream(
                "GET", self.comfy + "/view", params=params, headers={"Range": "bytes=0-0"}
            ) as response:
                if response.status_code not in (200, 206):
                    raise ToolError(f"ComfyUI input 中找不到素材 {name}。")
        except httpx.RequestError as exc:
            raise ToolError("无法连接 ComfyUI 检查输入素材。") from exc
        return path

    def remember(self, kind, body, summary):
        summary.update(submitEnabled=self.allow_submit, submitted=False)
        if self.allow_submit:
            now = time.monotonic()
            self.plans = {k: v for k, v in self.plans.items() if v[0] > now}
            if len(self.plans) >= 32:
                del self.plans[next(iter(self.plans))]
            key = secrets.token_urlsafe(24)
            self.plans[key] = (now + 600, kind, body)
            summary.update(planId=key, expiresInSeconds=600)
        return summary

    async def video(self, c: Video):
        cfg = c.model_dump(exclude_none=True)
        ref = c.mode in ("ref2va", "director")
        default_unet = "minimax_h3_" + ("ref2va" if ref else "fl2va") + "_pruned_int8_convrot.safetensors"
        vaes = await self.catalog("vae")
        default_vae = next(
            (
                v
                for v in (
                    "minimax_h3_video_vae_fp16.safetensors",
                    "minimax_h3_video_vae_int8_convrot.safetensors",
                )
                if v in vaes
            ),
            None,
        )
        models = {
            "unet": c.unet or default_unet,
            "clip": c.clip or (CLIP_NVFP4 if ref else CLIP),
            "videoVae": c.videoVae or default_vae,
            "audioVae": c.audioVae or "minimax_h3_audio_vae_fp32.safetensors",
        }
        if not models["videoVae"]:
            raise ToolError("请从 h3_catalog 的 vae 列表选择 videoVae。")
        for name in [*models.values(), *(l.name for l in c.loras if l.active)]:
            file_name(name)
        if c.directorSecondPass:
            file_name(c.directorSecondPassModel)
            if c.directorSecondPassModel not in await self.catalog("latent_upscale_models"):
                raise ToolError("导演台二采模型不在本机 latent_upscale_models 中。")
        cfg.update(models)
        cfg.update(
            workflowFile=WORKFLOWS[c.mode],
            aspectRatio=f"{c.aspectRatio} ({ASPECTS[c.aspectRatio]})",
            seed=c.seed if c.seed is not None else secrets.randbelow(MAX_SEED),
            cleanVram=False,
        )
        for field in ("firstFrame", "lastFrame"):
            if field in cfg:
                cfg[field] = await self.check_media(cfg[field], "image")
        for suffix, kind in (("Images", "image"), ("Videos", "video"), ("Audios", "audio")):
            files = [await self.check_media(v, kind) for v in cfg["reference" + suffix]]
            if c.mode == "director":
                if any(not v.startswith("minimax_h3_timeline_director/") for v in files):
                    raise ToolError(
                        "导演台素材需位于 ComfyUI input/minimax_h3_timeline_director/，文件名带该子目录。"
                    )
                cfg["director" + suffix] = [{"file": v} for v in files]
                if kind != "image":
                    for item, duration in zip(
                        cfg["director" + suffix], cfg.pop("director" + suffix[:-1] + "Durations"), strict=True
                    ):
                        item["duration"] = duration
                del cfg["reference" + suffix]
            else:
                cfg["reference" + suffix] = files
        if c.mode == "director":
            cfg["directorGlobalPrompt"] = c.prompt
        body = {"comfyUrl": self.comfy, "config": cfg}
        summary = await self.request(self.workstation, "/api/preflight", body)
        fingerprint = summary.pop("workflowFingerprint", "")
        if (
            summary.get("preflightOnly") is not True
            or summary.get("mode") != c.mode
            or summary.get("steps") != c.steps
            or summary.get("samplerName") != c.samplerName
            or summary.get("seed") != cfg["seed"]
            or summary.get("loraCount") != sum(item.active for item in c.loras)
            or (not c.teEnabled and summary.get("teEnabled"))
            or not re.fullmatch(r"[0-9A-Fa-f]{64}", fingerprint)
        ):
            raise ToolError("工作流或采样设置未通过核验，请确认工作站已重启并加载新版服务。")
        body["expectedWorkflowFingerprint"] = fingerprint
        summary.update(
            models=models,
            seed=cfg["seed"],
            loras=cfg["loras"],
            duration=sum(s.duration for s in c.directorSegments) if c.mode == "director" else c.duration,
            aspectRatio=c.aspectRatio,
            megapixels=c.megapixels,
        )
        return self.remember("video", body, summary)

    async def qwen(self, c: QwenPicture):
        if c.sizeMode == "reference" and not c.images:
            raise ToolError("仅 Qwen 图片编辑可以跟随首张参考图。")
        for name in (c.unet, c.clip, c.vae, *(lora.name for lora in c.loras)):
            file_name(name)
        if any(not re.search(r"\.(png|jpe?g|webp)$", name, re.I) for name in c.images):
            raise ToolError("Qwen 只接受 PNG、JPEG 和 WebP 参考图。")
        cfg = c.model_dump(exclude_none=True, exclude={"images"})
        cfg.update(
            mode="qwen-edit" if c.images else "qwen-t2i",
            referenceImages=[await self.check_media(name, "image") for name in c.images],
            sizeMode=c.sizeMode or ("reference" if c.images else "custom"),
            aspectRatio=f"{c.aspectRatio} ({ASPECTS[c.aspectRatio]})",
            seed=c.seed if c.seed is not None else secrets.randbelow(MAX_SEED),
            cleanVram=False,
        )
        body = {"comfyUrl": self.comfy, "config": cfg}
        summary = await self.request(self.workstation, "/api/preflight", body)
        expected = {k: cfg[k] for k in ("mode", "steps", "seed", "cfg", "samplerName", "scheduler", "sizeMode")}
        expected.update(imageCount=len(c.images), loraCount=sum(lora.active for lora in c.loras))
        fingerprint = summary.pop("workflowFingerprint", "") if isinstance(summary, dict) else ""
        if (
            not isinstance(fingerprint, str)
            or not re.fullmatch(r"[0-9A-Fa-f]{64}", fingerprint)
            or summary.get("preflightOnly") is not True
            or any(summary.get(field) != value for field, value in expected.items())
        ):
            raise ToolError("Qwen 工作流与请求参数不一致，未创建提交方案。请检查工作站版本。")
        body["expectedWorkflowFingerprint"] = fingerprint
        summary.update(
            models={k: cfg[k] for k in ("unet", "clip", "vae")},
            loras=cfg["loras"], resolution=c.resolution, aspectRatio=c.aspectRatio, megapixels=c.megapixels,
            cacheDevice=c.cacheDevice, cacheDtype=c.cacheDtype,
        )
        return self.remember("qwen", body, summary)

    async def picture(self, c: Picture):
        for name in (c.unet, c.clip, c.vae):
            file_name(name)
        for image in c.images:
            await self.check_media(image, "image")
        seed = c.seed if c.seed is not None else secrets.randbelow(MAX_SEED)
        graph = image_graph(c, seed)
        names = sorted({node["class_type"] for node in graph.values()})
        schemas = dict(zip(names, await asyncio.gather(*(self.node(k) for k in names))))
        for n in graph.values():
            spec = schemas[n["class_type"]]["input"]
            fields = spec.get("required", {}) | spec.get("optional", {})
            for name in spec.get("required", {}):
                if name not in n["inputs"]:
                    raise ToolError(f"{n['class_type']} 缺少必要参数 {name}。")
            for name, v in n["inputs"].items():
                key = name.split(".")[0]
                if key not in fields:
                    raise ToolError(f"{n['class_type']} 未提供 {key}。")
                a = fields[key]
                if isinstance(v, list):
                    origin, slot = v
                    out = schemas[graph[origin]["class_type"]]["output"][slot]
                    t = a[0]
                    if t == "COMFY_AUTOGROW_V3":
                        template = a[1]["template"]
                        if (
                            template.get("prefix") != "image_"
                            or not name.startswith("images.image_")
                            or not template.get("min", 0) <= len(c.images) <= template.get("max", 0)
                        ):
                            raise ToolError("本机 H3 图片参考端口与编辑模板不兼容。")
                        t = template["input"]["required"]["image"][0]
                    if out != t:
                        raise ToolError(f"{name} 连接类型不符。")
                elif (a[0] == "COMBO" or isinstance(a[0], list)) and n["class_type"] != "LoadImage":
                    if v not in choices(schemas[n["class_type"]], name):
                        raise ToolError(f"{name} 在本机不可用，请先查询 h3_catalog。")
                elif a[0] in ("INT", "FLOAT") and len(a) > 1:
                    if v < a[1].get("min", v) or v > a[1].get("max", v):
                        raise ToolError(f"{name} 超出本机节点允许的范围。")
        summary = {
            "mode": "image_edit" if c.images else "t2i",
            "preflightOnly": True,
            "nodeCount": len(graph),
            "seed": seed,
            "width": c.width,
            "height": c.height,
            "steps": c.steps,
            "cfg": c.cfg,
            "samplerName": c.sampler,
            "scheduler": c.scheduler,
            "models": {"unet": c.unet, "clip": c.clip, "vae": c.vae},
            "referenceCount": len(c.images),
        }
        return self.remember("image", {"prompt": graph}, summary)

    async def submit(self, plan_id):
        if not self.allow_submit:
            raise ToolError("当前为只读模式，未开启提交。")
        plan = self.plans.pop(plan_id, None)
        if not plan or plan[0] <= time.monotonic():
            raise ToolError("方案无效、已使用或已过期，请重新预检。")
        _, kind, body = plan
        if kind in ("video", "qwen"):
            result = await self.request(self.workstation, "/api/generate", body)
        elif kind == "image":
            result = await self.request(self.comfy, "/prompt", {**body, "client_id": "h3ws-" + secrets.token_hex(16)})
        else:
            raise ToolError("未知方案，请重新预检。")
        if not result.get("prompt_id"):
            raise ToolError("未收到队列任务编号，请先查询队列。")
        if kind == "video" and body["config"].get("teEnabled"):
            if len(self.te_jobs) >= 64:
                del self.te_jobs[next(iter(self.te_jobs))]
            self.te_jobs[result["prompt_id"]] = True
        return {"promptId": result["prompt_id"], "type": kind, "warnings": result.get("warnings", [])}


def queue_ids(queue, state):
    return [row[1] for row in queue.get("queue_" + state, []) if isinstance(row, list) and len(row) > 1]


def make_server(bridge: Bridge):
    server = MCPServer(
        "MiniMax H3 Workstation",
        version="1.1.0",
        log_level="WARNING",
        instructions="默认仅查询和预检。仅当用户明确要求实际生成且提交工具可用时，才可使用该次预检的方案编号。",
    )

    @server.tool(annotations=READ)
    async def h3_status() -> dict:
        """查询工作站、ComfyUI、硬件负载和当前 MCP 提交权限。"""
        result = {
            "submitEnabled": bridge.allow_submit,
            "videoModes": list(WORKFLOWS),
            "imageModes": ["t2i", "image_edit", "qwen-t2i", "qwen-edit"],
        }
        try:
            stats = await bridge.request(bridge.comfy, "/system_stats")
            if not isinstance(stats, dict) or "system" not in stats:
                raise ToolError("端口未返回 ComfyUI 状态。")
            result["comfy"] = {"connected": True, "version": stats["system"].get("comfyui_version")}
        except ToolError as e:
            result["comfy"] = {"connected": False, "reason": str(e)}
        try:
            stats = await bridge.request(bridge.workstation, "/api/system-stats")
            if not isinstance(stats, dict) or "cpu" not in stats:
                raise ToolError("端口未返回工作站状态。")
            result["workstation"] = {
                "connected": True,
                "performance": {
                    k: stats.get(k)
                    for k in ("cpu", "memory", "gpus", "timestamp", "sampleTimeMs", "collector")
                },
            }
        except ToolError as e:
            result["workstation"] = {"connected": False, "reason": str(e)}
        return result

    @server.tool(annotations=READ)
    async def h3_catalog(kind: Catalog, search: str = "", offset: int = 0, limit: int = 80) -> dict:
        """列出当前本机模型、采样器、调度器或 ComfyUI 节点可选的输入素材名。支持子串过滤。"""
        if offset < 0 or not 1 <= limit <= 200:
            raise ToolError("offset 不可为负，limit 范围为 1 至 200。")
        items = [
            n for n in await bridge.catalog(kind) if isinstance(n, str) and search.casefold() in n.casefold()
        ]
        return {"kind": kind, "total": len(items), "items": items[offset : offset + limit]}

    @server.tool(annotations=READ)
    async def h3_queue() -> dict:
        """查询运行和等待中的任务编号。不返回其他任务的提示词或工作流。"""
        q = await bridge.request(bridge.comfy, "/queue")
        return {k: queue_ids(q, k) for k in ("running", "pending")}

    @server.tool(annotations=READ)
    async def h3_result(prompt_id: str) -> dict:
        """通过任务编号查询状态和本机输出链接，未完成时返回当前队列状态。"""
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", prompt_id):
            raise ToolError("任务编号格式不正确。")
        # Let the workstation recognize TE failures on its own submissions. This GET
        # never invokes the browser's retry POST or reuses a consumed plan.
        history = None
        if prompt_id in bridge.te_jobs:
            try:
                history = await bridge.request(
                    bridge.workstation, "/api/history/" + prompt_id + "?" + urlencode({"comfy": bridge.comfy})
                )
            except ToolError:
                pass
        if history is None:
            history = await bridge.request(bridge.comfy, "/history/" + prompt_id)
        entry = history.get(prompt_id)
        if not entry:
            try:
                query = urlencode({"comfy": bridge.comfy, "promptId": prompt_id})
                live = await bridge.request(bridge.workstation, "/api/progress?" + query)
                if isinstance(live, dict) and live.get("promptId") == prompt_id and live.get("status") in ("running", "queued"):
                    progress = {
                        k: live[k] for k in ("source", "position", "node", "nodeType", "value", "max") if k in live
                    }
                    return {"promptId": prompt_id, "state": "pending" if live["status"] == "queued" else "running",
                            "files": [], "progress": progress}
            except ToolError:
                pass
            queue = await h3_queue()
            state = next((k for k, ids in queue.items() if prompt_id in ids), "unknown")
            return {"promptId": prompt_id, "state": state, "files": []}
        status = entry.get("status", {})
        files = []
        seen = set()
        for group in entry.get("outputs", {}).values():
            for key in ("images", "videos", "gifs", "audio"):
                for item in group.get(key, []):
                    if not isinstance(item, dict) or not item.get("filename"):
                        continue
                    folder = item.get("subfolder", "")
                    kind = item.get("type", "output")
                    if kind not in ("output", "temp"):
                        continue
                    name = item["filename"]
                    try:
                        file_name(f"{folder}/{name}" if folder else name)
                    except ToolError:
                        continue
                    query = urlencode({"filename": name, "subfolder": folder, "type": kind})
                    if query not in seen:
                        files.append({"name": name, "type": kind, "url": bridge.comfy + "/view?" + query})
                        seen.add(query)
        result = {
            "promptId": prompt_id,
            "state": status.get("status_str", "unknown"),
            "completed": bool(status.get("completed")),
            "files": files,
        }
        if result["completed"] or result["state"] in ("success", "error"):
            bridge.te_jobs.pop(prompt_id, None)
        start = end = None
        for message in status.get("messages", []):
            if not isinstance(message, list) or len(message) < 2 or not isinstance(message[1], dict):
                continue
            stamp = message[1].get("timestamp")
            if isinstance(stamp, (int, float)):
                if message[0] == "execution_start":
                    start = stamp
                elif message[0] in ("execution_success", "execution_error", "execution_interrupted"):
                    end = stamp
            if message[0] == "execution_interrupted":
                result["state"] = "interrupted"
            if message[0] != "execution_error":
                continue
            detail = message[1]
            result["error"] = {
                k: str(detail[k])[:128] for k in ("node_id", "node_type", "exception_type") if k in detail
            }
            if history.get("workstationTeSpeedRetry") or (
                detail.get("node_type") == "TESpeedMiniMaxH3"
                and "unsupported MiniMaxH3Model._forward version" in str(detail.get("exception_message", ""))
            ):
                result["error"]["hint"] = (
                    "TE-Speed 与当前模型不兼容。请用 teEnabled=false 重新预检。未自动提交。"
                )
        if start is not None and end is not None and end >= start:
            result["executionMs"] = end - start
            prompt = entry.get("prompt")
            if isinstance(prompt, list) and len(prompt) > 3 and isinstance(prompt[3], dict):
                created = prompt[3].get("create_time")
                if isinstance(created, (int, float)) and 0 < created <= start:
                    result["queueMs"] = start - created
        return result

    @server.tool(annotations=READ)
    async def h3_preflight_video(config: Video) -> dict:
        """只预检工作站视频。t2v 文生、i2v 首帧、flf2v 首尾帧、ref2va 全能参考、director 分段。素材用 ComfyUI input 相对名。TE-Speed 默认关闭。"""
        return await bridge.video(config)

    @server.tool(annotations=READ)
    async def h3_preflight_image(config: Picture) -> dict:
        """只预检本地 H3 文生图或图片编辑。images 为空时文生图，输入图片用 ComfyUI input 相对名。"""
        return await bridge.picture(config)

    @server.tool(annotations=READ)
    async def qwen_preflight_image(config: QwenPicture) -> dict:
        """只预检 Qwen Image 2.1 文生图或多图编辑。支持独立 LoRA 模型和 CLIP 强度。只读模式不创建提交方案。"""
        return await bridge.qwen(config)

    if bridge.allow_submit:

        @server.tool(annotations=WRITE)
        async def h3_submit(plan_id: str) -> dict:
            """实际提交一次生成。只能使用在本进程中预检通过、未使用且未过期的 planId。"""
            return await bridge.submit(plan_id)

    return server


async def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--workstation-port", type=int, default=8000)
    parser.add_argument("--comfy-port", type=int, default=8188)
    parser.add_argument(
        "--enable-submit", action="store_true", help="Enable one-time submission of validated plans."
    )
    args = parser.parse_args()
    if not all(1 <= p <= 65535 for p in (args.workstation_port, args.comfy_port)):
        parser.error("端口超出范围")
    bridge = Bridge(args.workstation_port, args.comfy_port, args.enable_submit)
    async with bridge.client:
        await make_server(bridge).run_stdio_async()


if __name__ == "__main__":
    asyncio.run(main())
