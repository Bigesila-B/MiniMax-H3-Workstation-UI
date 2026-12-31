"""Real stdio client + isolated Windows PowerShell server + simulated ComfyUI.

--local-definitions reads node and model metadata only. All queue, history, media
and submission endpoints always belong to the test fixture.
"""

import argparse
import asyncio
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.server.mcpserver.exceptions import ToolError

ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
TURBO = r"MiniMax H3\minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"
VIDEO = "h3_preflight_video"
IMAGE = "h3_preflight_image"
QWEN = "qwen_preflight_image"
READ = {"h3_status", "h3_catalog", "h3_queue", "h3_result", VIDEO, IMAGE, QWEN}
MODELS = {
    "diffusion_models": [
        f"minimax_h3_{key}_pruned_int8_convrot.safetensors" for key in ("fl2va", "ref2va", "image")
    ],
    "text_encoders": [f"qwen3vl_32b_minimax_h3_{key}.safetensors" for key in ("int8_convrot", "nvfp4_awq")],
    "vae": [
        f"minimax_h3_{key}.safetensors"
        for key in ("video_vae_int8_convrot", "image_vae_fp16", "audio_vae_fp32")
    ],
    "loras": [TURBO, r"Qwen2.1\test.safetensors"],
    "latent_upscale_models": ["minimax_h3_latent_upscaler_3d_bf16.safetensors"],
}


WORKFLOWS = ROOT / "workflows"
Q_TEMPLATE = WORKFLOWS / "qwen-image-2.1.json"
q_graph = json.loads(Q_TEMPLATE.read_text(encoding="utf-8-sig"))
MODELS["diffusion_models"].append(q_graph["459:451"]["inputs"]["unet_name"])
MODELS["text_encoders"].append(q_graph["459:453"]["inputs"]["clip_name"])
MODELS["vae"].append(q_graph["459:454"]["inputs"]["vae_name"])


def offline_nodes():
    nodes = {}
    for file in [*WORKFLOWS.glob("minimax*.json"), Q_TEMPLATE]:
        graph = json.loads(file.read_text(encoding="utf-8-sig"))
        for node in graph.get("nodes", graph.values()):
            nodes[node.get("class_type", node.get("type"))] = {}
    nodes.update(LoraLoader={}, LoraLoaderModelOnly={})

    def schema(outputs, **inputs):
        return {
            "output": outputs,
            "input": {"required": {k: [v] if isinstance(v, str) else v for k, v in inputs.items()}},
        }

    samplers = ["COMBO", {"options": ["euler", "res_multistep"]}]
    schedulers = [["simple", "beta57"]]
    nodes.update(
        ResolutionSelector=schema(["INT", "INT"], aspect_ratio=[["16:9 (Widescreen)", "9:16 (Portrait Widescreen)"]]),
        KSamplerSelect=schema(["SAMPLER"], sampler_name=samplers),
        BasicScheduler=schema(["SIGMAS"], scheduler=schedulers),
        UNETLoader=schema(["MODEL"], unet_name=[MODELS["diffusion_models"]], weight_dtype=[["default"]]),
        CLIPLoader=schema(
            ["CLIP"], clip_name=[MODELS["text_encoders"]], type=[["minimax"]], device=[["default"]]
        ),
        VAELoader=schema(["VAE"], vae_name=[MODELS["vae"]]),
        LoadImage=schema(["IMAGE"], image=[["first.png", "last.png"]]),
        MiniMaxH3ImageConditioning=schema(
            ["CONDITIONING", "LATENT"], clip="CLIP", prompt="STRING", width="INT", height="INT"
        ),
        ConditioningZeroOut=schema(["CONDITIONING"], conditioning="CONDITIONING"),
        KSampler=schema(
            ["LATENT"],
            model="MODEL",
            positive="CONDITIONING",
            negative="CONDITIONING",
            latent_image="LATENT",
            seed="INT",
            steps="INT",
            cfg="FLOAT",
            denoise="FLOAT",
            sampler_name=samplers,
            scheduler=schedulers,
        ),
        VAEDecode=schema(["IMAGE"], samples="LATENT", vae="VAE"),
        SaveImage=schema([], images="IMAGE", filename_prefix="STRING"),
    )
    nodes["MiniMaxH3ImageConditioning"]["input"]["optional"] = {
        "vae": ["VAE"],
        "images": [
            "COMFY_AUTOGROW_V3",
            {
                "template": {
                    "input": {"required": {"image": ["IMAGE"]}},
                    "prefix": "image_",
                    "min": 0,
                    "max": 100,
                }
            },
        ],
    }
    return nodes


def definitions(use_local):
    if not use_local:
        return offline_nodes(), MODELS
    # No forwarding proxy. Close this GET-only metadata client before starting any tools.
    with httpx.Client(base_url="http://127.0.0.1:8188", trust_env=False, timeout=60) as client:
        nodes = client.get("/object_info").raise_for_status().json()
        models = {k: client.get("/models/" + k).raise_for_status().json() for k in MODELS}
    print("Read local node definitions:", len(nodes))
    return nodes, models


@contextmanager
def fake_comfy(use_local):
    nodes, models = definitions(use_local)
    writes = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, obj, status=200):
            data = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            url = urlsplit(self.path)
            path = unquote(url.path)
            name = path.split("/")[-1]
            if path == "/object_info":
                return self.reply(nodes)
            if path.startswith("/object_info/"):
                return self.reply({name: nodes[name]} if name in nodes else {})
            if path.startswith("/models/") and name in models:
                return self.reply(models[name])
            if path == "/system_stats":
                return self.reply({"system": {"comfyui_version": "fixture"}})
            if path == "/queue":
                return self.reply(
                    {"queue_running": [[1, "running-id", {"prompt": "secret"}]], "queue_pending": []}
                )
            if path == "/view":
                q = parse_qs(url.query)
                valid = (
                    self.headers.get("Range") == "bytes=0-0"
                    and q.get("type") == ["input"]
                    and q["filename"][0] in ("first.png", "last.png", "ref.mp4", "ref.wav")
                )
                return self.reply(1, 206 if valid else 404)
            if path.startswith("/history/"):
                if name == "te-error":
                    failure = {
                        "node_type": "TESpeedMiniMaxH3",
                        "node_id": "168",
                        "traceback": "secret",
                        "exception_message": "unsupported MiniMaxH3Model._forward version",
                    }
                    return self.reply(
                        {
                            name: {
                                "status": {
                                    "status_str": "error",
                                    "completed": False,
                                    "messages": [["execution_error", failure]],
                                },
                                "outputs": {},
                            }
                        }
                    )
                if name != "done":
                    return self.reply({})
                output = {"filename": "测试 1.mp4", "subfolder": "Agent", "type": "output"}
                return self.reply(
                    {
                        name: {
                            "prompt": [1, "done", "secret", {"create_time": 1000}],
                            "status": {"status_str": "success", "completed": True, "messages": [
                                ["execution_start", {"timestamp": 5500}], ["execution_success", {"timestamp": 595500}]
                            ]},
                            "outputs": {
                                "9": {
                                    "images": [
                                        output,
                                        {"filename": "../private.png"},
                                        {"filename": "bad", "type": "input"},
                                    ],
                                    "videos": [output],
                                }
                            },
                        }
                    }
                )
            return self.reply({}, 404)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            writes.append((self.path, body))
            self.reply(
                {"prompt_id": "mock-" + str(len(writes))} if self.path == "/prompt" else {},
                200 if self.path == "/prompt" else 405,
            )

    with ThreadingHTTPServer((HOST, 0), Handler) as http:
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        try:
            yield http.server_port, writes
        finally:
            http.shutdown()
            thread.join()


@contextmanager
def workstation(comfy_port):
    with tempfile.TemporaryDirectory(prefix="h3-mcp-") as folder:
        target = Path(folder)
        subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
             str(ROOT / "tests" / "new-fixture.ps1"), "-Destination", folder,
             "-MockComfyPort", str(comfy_port)],
            check=True, creationflags=subprocess.CREATE_NO_WINDOW,
        )
        with socket.socket() as probe:
            probe.bind((HOST, 0))
            port = probe.getsockname()[1]
        env = dict(
            os.environ,
            WORKSTATION_PORT=str(port),
            WORKSTATION_LOCAL_ONLY="1",
            WORKSTATION_AI_CONFIG=str(target / "fixture.json"),
            WORKSTATION_LORA_DATA=str(target / "library"),
        )
        process = subprocess.Popen(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "server.ps1"],
            cwd=folder,
            env=env,
            stdout=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        try:
            with httpx.Client(trust_env=False, timeout=2) as client:
                for _ in range(100):
                    if process.poll() is not None:
                        raise RuntimeError("test server exited")
                    try:
                        if client.get(f"http://{HOST}:{port}/").is_success:
                            break
                    except httpx.RequestError:
                        pass
                    time.sleep(0.1)
                else:
                    raise RuntimeError("test server timeout")
            yield port, target
        finally:
            process.terminate()
            process.wait(timeout=10)


@asynccontextmanager
async def session(comfy_port, station_port, write):
    assert comfy_port != 8188 and station_port != 8000
    args = [
        "-I",
        "-B",
        "-X",
        "utf8",
        str(ROOT / "agent" / "workstation_mcp.py"),
        "--comfy-port",
        str(comfy_port),
        "--workstation-port",
        str(station_port),
    ]
    if write:
        args.append("--enable-submit")
    params = StdioServerParameters(command=sys.executable, args=args)
    async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as mcp:
        await mcp.initialize()
        actual = {item.name: item.annotations.read_only_hint for item in (await mcp.list_tools()).tools}
        assert actual == {key: True for key in READ} | ({"h3_submit": False} if write else {})
        yield mcp


async def call(mcp, tool, bad=False, **arguments):
    result = await mcp.call_tool(tool, arguments)
    text = result.content[0].text
    if bool(result.is_error) != bad:
        raise AssertionError(f"{tool} expected error={bad}, received {text[:380]}")
    if bad:
        return text
    assert "secret" not in text
    return result.structured_content or json.loads(text)


async def check(comfy, station, target, writes):
    sys.path.insert(0, str(ROOT / "agent"))
    from workstation_mcp import Bridge

    # Also exercise the internal guard independently of tool discovery.
    for enabled in (False, True):
        bridge = Bridge(station, comfy, enabled)
        async with bridge.client:
            plan = bridge.remember("image", {}, {})
            if enabled:
                key = plan["planId"]
                _, kind, body = bridge.plans[key]
                bridge.plans[key] = (0, kind, body)
            else:
                assert "planId" not in plan and not bridge.plans
                key = "no-plan"
            try:
                await bridge.submit(key)
            except ToolError as exc:
                assert ("过期" if enabled else "只读") in str(exc)
            else:
                raise AssertionError("Unexpected submission")
            assert not writes
    print("PASS read-only and expired-plan guards")
    base = {"prompt": "静态预检", "steps": 8, "seed": 123}
    ref = dict(
        base,
        mode="ref2va",
        referenceImages=["first.png"],
        referenceVideos=["ref.mp4"],
        referenceAudios=["ref.wav"],
        loraLoader="official",
        loras=[{"name": TURBO, "strength": 1.0}, {"name": "off.safetensors", "active": False}],
    )
    async with session(comfy, station, False) as mcp:
        status = await call(mcp, "h3_status")
        assert (
            status["comfy"]["connected"]
            and status["workstation"]["connected"]
            and not status["submitEnabled"]
        )
        assert "beta57" in (await call(mcp, "h3_catalog", kind="schedulers", search="beta57"))["items"]
        assert (await call(mcp, "h3_queue")) == {"running": ["running-id"], "pending": []}
        assert (await call(mcp, "h3_result", prompt_id="running-id"))["state"] == "running"
        assert "teEnabled=false" in (await call(mcp, "h3_result", prompt_id="te-error"))["error"]["hint"]
        done = await call(mcp, "h3_result", prompt_id="done")
        assert done["executionMs"] == 590000 and done["queueMs"] == 4500
        files = done["files"]
        assert len(files) == 1 and "%E6%B5%8B" in files[0]["url"]
        assert "任务编号" in await call(mcp, "h3_result", bad=True, prompt_id="../bad")
        await call(mcp, "h3_submit", bad=True, plan_id="invalid")
        for extra in [
            {"mode": "i2v"},
            {"mode": "t2v", "steps": 0},
            {"mode": "t2v", "workflowFile": "other.json"},
            {"mode": "t2v", "samplerName": "missing"},
            {"mode": "t2v", "unet": "missing.safetensors"},
            {"mode": "t2v", "comfyUrl": "https://invalid.invalid"},
            {"mode": "ref2va", "referenceImages": ["../first.png"]},
            {"mode": "i2v", "firstFrame": "missing.png"},
            {"mode": "director", "directorSegments": []},
            {
                "mode": "director",
                "directorSegments": [{"duration": 5}],
                "referenceVideos": ["minimax_h3_timeline_director/ref.mp4"],
            },
        ]:
            await call(mcp, VIDEO, bad=True, config=base | extra)
        await call(mcp, IMAGE, bad=True, config={"prompt": "x", "width": 33})
        await call(mcp, IMAGE, bad=True, config={"prompt": "x", "unet": "missing.safetensors"})
        await call(mcp, IMAGE, bad=True, config={"prompt": "x", "images": [r"C:\first.png"]})
        for extra in [
            {"mode": "t2v", "steps": 7},
            {"mode": "i2v", "firstFrame": "first.png"},
            {"mode": "flf2v", "firstFrame": "first.png", "lastFrame": "last.png", "steps": 11},
            ref,
            {
                "mode": "director",
                "directorSegments": [{"duration": 4}, {"duration": 6}],
                "referenceImages": ["minimax_h3_timeline_director/first.png"],
                "directorSecondPass": True,
                "referenceVideos": ["minimax_h3_timeline_director/ref.mp4"],
                "directorVideoDurations": [6.25],
                "referenceAudios": ["minimax_h3_timeline_director/ref.wav"],
                "directorAudioDurations": [3.0],
            },
        ]:
            config = base | extra
            result = await call(mcp, VIDEO, config=config)
            assert result["mode"] == config["mode"] and result["steps"] == config["steps"]
            assert not result["teEnabled"] and result["preflightOnly"] and "planId" not in result
            assert result["frames"] > 0 and abs(result["estimatedSeconds"] - result["frames"] / 24) < 0.001
            assert "workflowFingerprint" not in result
            assert result["baseWidth"] == (1144 if config["mode"] == "director" else 1152)
            assert result["baseHeight"] == 640 and result["seed"] == 123
            if result["mode"] == "ref2va":
                assert result["scheduler"] == "simple" and result["loraLoader"] == "LoraLoaderModelOnly"
            print("PASS", result["mode"], result["nodeCount"], "nodes", result["steps"], "steps")
        for refs in ([], ["first.png", "last.png"]):
            result = await call(mcp, IMAGE, config=dict(base, images=refs))
            assert result["referenceCount"] == len(refs) and "planId" not in result
            print("PASS", result["mode"], result["nodeCount"], "nodes")
        assert "qwen-edit" in status["imageModes"]
        qloras = (await call(mcp, "h3_catalog", kind="loras", search="qwen"))["items"]
        edit = dict(base, images=["first.png", "last.png"], seed=0,
                    negativePrompt="水印", cacheDevice="cpu", cacheDtype="int8",
                    loraLoader="official", loras=[{"name": qloras[0], "strength": 0.5, "clipStrength": 0.25},
                                                  {"name": "off.safetensors", "active": False}])
        for cfg in ({"prompt": "静态预检"}, edit, dict(edit, sizeMode="custom", aspectRatio="9:16")):
            plan = await call(mcp, QWEN, config=cfg)
            assert plan["preflightOnly"] and "planId" not in plan and "workflowFingerprint" not in plan
            assert plan["mode"] == ("qwen-edit" if cfg.get("images") else "qwen-t2i")
            assert plan["steps"] == cfg.get("steps", 12) and plan["imageCount"] == len(cfg.get("images", []))
            assert plan["loraCount"] == (1 if cfg.get("loras") else 0)
            assert plan["sizeMode"] == cfg.get("sizeMode", "reference" if cfg.get("images") else "custom")
            if cfg.get("images"):
                assert plan["seed"] == 0 and plan["loraLoader"] == "LoraLoader"
        for invalid in ({"sizeMode": "reference"}, {"images": ["../first.png"]}, {"images": ["missing.png"]},
                        {"images": ["first.png"] * 17}, {"resolution": 33}, {"steps": 0}, {"images": ["ref.wav"]},
                        {"loras": [{"name": "missing.safetensors"}]}, {"loras": [{"name": "x", "clipStrength": 5}]},
                        {"unet": "missing.safetensors"}, {"workflowFile": "other.json"}, {"cleanVram": True}):
            await call(mcp, QWEN, config=base | invalid, bad=True)
        print("PASS Qwen text, edit, sizing, LoRA, missing models and input validation")
        assert not writes
        print("PASS read-only discovery, queries, validation failures, zero ComfyUI writes")
    async with session(comfy, station, True) as mcp:
        assert "重新预检" in await call(mcp, "h3_submit", bad=True, plan_id="not-a-plan")
        # Replace a test template only. A changed graph requires a new preflight.
        template = next((target / "workflows").glob("minimax*全能参考*.json"))
        saved = template.read_bytes()
        changed = json.loads(saved.decode("utf-8-sig"))
        changed["124"]["inputs"]["denoise"] = 0.67
        original = await call(mcp, VIDEO, config=ref)
        template.write_text(json.dumps(changed), encoding="utf-8-sig")
        assert "预检" in await call(mcp, "h3_submit", bad=True, plan_id=original["planId"])
        assert not writes
        template.write_bytes(saved)
        print("PASS graph change prevented submission")
        q_file = target / "workflows" / Q_TEMPLATE.name
        q_raw = q_file.read_bytes()
        original = await call(mcp, QWEN, config=edit)
        changed_q = json.loads(q_raw.decode("utf-8-sig"))
        changed_q["459:458"]["inputs"]["denoise"] = 0.75
        q_file.write_text(json.dumps(changed_q), encoding="utf-8-sig")
        assert "预检" in await call(mcp, "h3_submit", bad=True, plan_id=original["planId"])
        assert not writes
        q_file.write_bytes(q_raw)
        for tool, config in ((VIDEO, ref), (IMAGE, dict(base, images=["first.png"])), (QWEN, edit)):
            summary = await call(mcp, tool, config=config)
            assert (
                summary["expiresInSeconds"] == 600 and summary["submitEnabled"] and not summary["submitted"]
            )
            key = summary["planId"]
            assert (await call(mcp, "h3_submit", plan_id=key))["promptId"].startswith("mock-")
            await call(mcp, "h3_submit", bad=True, plan_id=key)
        assert [p for p, _ in writes] == ["/prompt"] * 3
        assert all(b["client_id"].startswith("h3ws-") for _, b in writes)
        video, image, q = [b["prompt"] for _, b in writes]
        assert q["459:458"]["inputs"]["steps"] == 8 and q["459:458"]["inputs"]["seed"] == 0
        assert q["470"]["inputs"]["image"] == "first.png" and q["470_2"]["inputs"]["image"] == "last.png"
        assert q["459:479"]["inputs"]["strength_model"] == 0.5
        assert q["459:479"]["inputs"]["strength_clip"] == 0.25
        assert q["459:474"]["inputs"]["clip"] == ["459:479", 1]
        assert "168" not in video and video["124"]["inputs"]["model"] == video["126"]["inputs"]["model"] == [
            "167",
            0,
        ]
        assert (
            video["124"]["inputs"]["steps"] == 8 and video["123"]["inputs"]["sampler_name"] == "res_multistep"
        )
        assert video["167"]["inputs"]["lora_name"] == TURBO and video["167"]["inputs"]["strength_model"] == 1
        assert image["5"]["inputs"]["images.image_1"] == ["11", 0] and image["7"]["inputs"]["seed"] == 123
        print("PASS opted-in mock video, H3 image and Qwen, single use, no replay, no cleanup/upload")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--local-definitions", action="store_true")
    with (
        fake_comfy(parser.parse_args().local_definitions) as (comfy, writes),
        workstation(comfy) as (station, target),
    ):
        asyncio.run(check(comfy, station, target, writes))
