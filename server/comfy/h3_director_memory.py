"""Optional ComfyUI node for the H3 workstation's disk-backed director."""

import ctypes
import inspect
import logging
import sys

from comfy import memory_management, model_management, system_memory
from comfy_api.latest import ComfyExtension, io


GIB = 1024**3


class _MemoryStatus(ctypes.Structure):
    _fields_ = [
        ("length", ctypes.c_uint32),
        ("load", ctypes.c_uint32),
        ("total_phys", ctypes.c_uint64),
        ("avail_phys", ctypes.c_uint64),
        ("total_pagefile", ctypes.c_uint64),
        ("avail_pagefile", ctypes.c_uint64),
        ("total_virtual", ctypes.c_uint64),
        ("avail_virtual", ctypes.c_uint64),
        ("avail_extended_virtual", ctypes.c_uint64),
    ]


def _commit_available():
    if sys.platform != "win32":
        return None
    status = _MemoryStatus()
    status.length = ctypes.sizeof(status)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        return status.avail_pagefile
    return None


def _release_batches():
    # ComfyUI keeps live graph inputs in ExecutionList. Evict only large CPU
    # intermediates from its RAM cache, leaving model and small entries alone.
    release = getattr(memory_management, "extra_ram_release_callback", None)
    if release is None or "min_entry_size" not in inspect.signature(release).parameters:
        return 0
    return release(system_memory.virtual_memory_total() + 1, free_active=True, min_entry_size=128 * 1024**2)


def _prepare_memory(shot, batch_bytes):
    evicted = _release_batches()
    available = _commit_available()
    if available is None:
        return

    # A full VAE decode and the cloned, trimmed RGB batch can coexist. Keep
    # extra room for the text encoder without forcing a reload on healthy runs.
    minimum = max(4 * GIB, 2 * batch_bytes)
    target = max(12 * GIB, minimum + 4 * GIB)
    if available < target:
        model_management.free_pins(target - available, evict_active=True)
        remaining = _commit_available()
        if remaining is not None:
            available = remaining
    logging.info("H3 director shot %d: retired %.2f GiB of CPU cache, commit headroom %.2f GiB",
                 shot, evicted / GIB, available / GIB)
    if available < minimum:
        raise RuntimeError(
            f"第 {shot} 镜开始前已停止，Windows 可提交内存只剩 {available / GIB:.1f} GiB，"
            f"本镜预留至少 {minimum / GIB:.1f} GiB。请关闭占用内存的程序后从已保存的分镜续做。"
        )


class H3DirectorShotMemory(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3DirectorShotMemory",
            display_name="H3 Director • Shot Memory Check",
            category="video/H3 Director",
            description="Validate the saved shot, reclaim large CPU batches and calculate the next duration at 24 fps.",
            inputs=[
                io.Int.Input("shot", default=1, min=1, max=12),
                io.Int.Input("sample_frames", default=192, min=5, max=360),
                io.Int.Input("overlap", default=0, min=0, max=56),
                io.Video.Input("previous", optional=True),
                io.Int.Input("previous_frames", default=0, min=0, max=288, optional=True),
                io.Image.Input("tail", optional=True),
            ],
            outputs=[io.Float.Output(display_name="generation_seconds")],
        )

    @classmethod
    def fingerprint_inputs(cls, **kwargs):
        # The commit budget must be read again even for an identical request.
        return float("nan")

    @classmethod
    def execute(cls, shot, sample_frames, overlap, previous=None, previous_frames=0, tail=None):
        batch_bytes = 0
        if previous is not None:
            if previous.get_frame_rate() != 24 or previous.get_frame_count() != previous_frames:
                raise ValueError(f"第 {shot} 镜前的分镜文件帧率或帧数不符，请核对已保存分镜。")
            width, height = previous.get_dimensions()
            batch_bytes = width * height * sample_frames * 3 * 4
        if overlap and (tail is None or tail.shape[0] != overlap):
            raise ValueError(f"第 {shot} 镜所需的 {overlap} 帧续接画面不完整。")
        _prepare_memory(shot, batch_bytes)
        return io.NodeOutput(round(sample_frames / 24, 6))


class H3DirectorMemoryExtension(ComfyExtension):
    async def get_node_list(self):
        return [H3DirectorShotMemory]


async def comfy_entrypoint():
    return H3DirectorMemoryExtension()
