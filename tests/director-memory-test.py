"""Use the local ComfyUI executor on CPU. No model, server or output files."""

import asyncio
import logging
import math
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch
import weakref

project = Path(__file__).resolve().parents[1]
comfy_root = Path(sys.argv[1]).resolve()
compare = "--compare" in sys.argv
os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
sys.path[:0] = [str(comfy_root), str(project / "server" / "comfy")]
sys.argv = [sys.executable, "--cpu", "--disable-api-nodes", "--disable-all-custom-nodes"]
import comfy.options
comfy.options.enable_args_parsing()

import execution
import nodes
import torch
from comfy_extras.nodes_images import ImageFromBatch
import h3_director_memory as memory

guard = memory.H3DirectorShotMemory
assert not torch.cuda.is_available()
extension = asyncio.run(memory.comfy_entrypoint())
assert guard in asyncio.run(extension.get_node_list())
assert math.isnan(guard.fingerprint_inputs())
assert guard.execute(1, 192, 0).result == (8.0,)
assert guard.execute(1, 243, 0).result == (10.125,)
assert guard.execute(1, 294, 0).result == (12.25,)


def rejects(call, text):
    try:
        call()
    except (ValueError, RuntimeError) as exc:
        assert text in str(exc), str(exc)
    else:
        raise AssertionError("Expected rejection")


clip = SimpleNamespace(get_frame_rate=lambda: 24, get_frame_count=lambda: 192, get_dimensions=lambda: (736, 992))
rejects(lambda: guard.execute(2, 243, 0, clip, 191), "帧数")
rejects(lambda: guard.execute(2, 243, 39, clip, 192, torch.empty(38)), "续接")
with patch.object(memory.model_management, "free_pins") as free, patch.object(
    memory, "_commit_available", side_effect=[2 * memory.GIB, 15 * memory.GIB]
):
    assert guard.execute(2, 243, 0, clip, 192).result == (10.125,)
    free.assert_called_once_with(10 * memory.GIB, evict_active=True)
with patch.object(memory.model_management, "free_pins"), patch.object(memory, "_commit_available", return_value=197 * 1024**2):
    rejects(lambda: guard.execute(7, 294, 0, clip, 192), "第 7 镜")
print("PASS memory pressure, controlled stop, invalid checkpoint and short tail")


# A 192 x 256 x 256 RGB float batch is 144 MiB. Keep only weak references,
# checking actual lifetimes inside ComfyUI's ExecutionList and RAMPressureCache.
saved = []
batches = []
retained_mib = []


class Decode:
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE",)

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"shot": ("INT",), "seconds": ("FLOAT",)}, "optional": {"tail": ("IMAGE",)}}

    def run(self, shot, seconds, tail=None):
        assert saved == list(range(1, shot))
        retained_mib.append(sum(t.untyped_storage().nbytes() for ref in batches if (t := ref()) is not None) // 1024**2)
        if tail is not None:
            assert len(tail) == 39 and tail[0, 0, 0, 0].item() == shot - 1
        frames = torch.empty((round(seconds * 24), 256, 256, 3))
        frames[:, 0, 0, 0] = shot
        batches.append(weakref.ref(frames))
        return (frames,)


class Checkpoint:
    FUNCTION = "run"
    RETURN_TYPES = ("VIDEO",)
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"images": ("IMAGE",), "shot": ("INT",)}}

    def run(self, images, shot):
        assert images.shape[0] == 192
        batches.append(weakref.ref(images))
        saved.append(shot)
        return {"ui": {"completed": [shot]}, "result": (clip,)}


nodes.NODE_CLASS_MAPPINGS.update(
    H3DirectorShotMemory=guard, MemoryTestDecode=Decode,
    MemoryTestCheckpoint=Checkpoint, ImageFromBatch=ImageFromBatch,
)
graph = {}
outputs = []
for i in range(1, 8):
    overlap = 39 if i in (2, 3, 5, 6, 7) else 0
    gate = dict(shot=i, sample_frames=243 if overlap else 192, overlap=overlap)
    decode = dict(shot=i, seconds=[f"guard{i}", 0])
    if i > 1:
        gate.update(previous=[f"save{i - 1}", 0], previous_frames=192)
    if overlap:
        graph[f"tail{i}"] = dict(class_type="ImageFromBatch", inputs=dict(
            image=[f"crop{i - 1}", 0], batch_index=192 - overlap, length=overlap))
        gate["tail"] = decode["tail"] = [f"tail{i}", 0]
    graph[f"guard{i}"] = dict(class_type="H3DirectorShotMemory", inputs=gate)
    graph[f"decode{i}"] = dict(class_type="MemoryTestDecode", inputs=decode)
    graph[f"crop{i}"] = dict(class_type="ImageFromBatch", inputs=dict(
        image=[f"decode{i}", 0], batch_index=overlap, length=192))
    graph[f"save{i}"] = dict(class_type="MemoryTestCheckpoint", inputs=dict(images=[f"crop{i}", 0], shot=i))
    outputs.append(f"save{i}")

result = asyncio.run(execution.validate_prompt("cpu-test", graph, None))
assert result[0] and not result[3], result
server = SimpleNamespace(client_id=None, send_sync=lambda *args: None)
runner = execution.PromptExecutor(server, cache_type=execution.CacheType.RAM_PRESSURE,
                                  cache_args={"ram": 0, "ram_inactive": 0})


def run_graph(case):
    runner.reset()
    saved.clear()
    batches.clear()
    retained_mib.clear()
    runner.execute(graph, case, execute_outputs=outputs[::-1])
    print(f"{case}: previous full batches still live at each shot (MiB): {retained_mib}")


if compare:
    with patch.object(memory, "_release_batches", return_value=0):
        run_graph("no eviction")
        assert runner.success and retained_mib[-1] > 1500

run_graph("with eviction")
assert runner.success and saved == list(range(1, 8)), runner.status_messages[-1]
assert retained_mib == [0] * 7
assert sum(ref() is not None for ref in batches) == 2
print("PASS actual ComfyUI CPU execution, seven ordered checkpoints, all six prior full batches and copies released, tails preserved")

with patch.object(memory.model_management, "free_pins"), patch.object(
    memory, "_commit_available", side_effect=[32 * memory.GIB] * 6 + [197 * 1024**2] * 2
), patch.object(logging, "error"):
    run_graph("critical pressure")
assert not runner.success and saved == list(range(1, 7))
assert set(runner.history_result["outputs"]) == set(outputs[:6])
assert any(event == "execution_error" and data["node_id"] == "guard7" and "第 7 镜" in data["exception_message"]
           for event, data in runner.status_messages)
print("PASS seventh shot stopped before decode, six previous outputs still present in task history")
