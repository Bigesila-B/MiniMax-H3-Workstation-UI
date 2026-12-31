"""Run ComfyUI's own image prompt validator on CPU. No queue or inference."""

import asyncio
import base64
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def validate_in_comfy(root, folder):
    sys.path.insert(0, str(root))
    os.chdir(root)
    sys.argv = [
        str(root / "main.py"),
        "--cpu",
        "--offline",
        "--disable-auto-launch",
        "--user-directory",
        str(folder),
        "--database-url",
        "sqlite:///:memory:",
    ]

    def offline(event, args):
        if event == "socket.connect" and isinstance(args[1], tuple):
            if args[1][0] in ("127.0.0.1", "::1") and sys._getframe(1).f_code.co_name == "socketpair":
                return
            raise RuntimeError("No network access during validation")

    sys.addaudithook(offline)
    import comfy.options

    comfy.options.enable_args_parsing()
    import execution
    import folder_paths
    import nodes
    import server
    from app.assets.manager import default_asset_manager

    folder_paths.set_input_directory(str(folder))
    # A fixed 1px input fixture is sufficient for LoadImage's existence check.
    (folder / "fixture.png").write_bytes(
        base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )
    )

    async def run():
        server.PromptServer(asyncio.get_running_loop(), default_asset_manager())
        await nodes.init_extra_nodes(init_custom_nodes=False, init_api_nodes=False)
        for name, graph in json.load(sys.stdin).items():
            ok, error, outputs, errors = await execution.validate_prompt("h3-offline", graph, None)
            if not ok or errors:
                raise AssertionError(
                    (name, error, {k: [e["type"] for e in v["errors"]] for k, v in errors.items()})
                )
            assert "9" in outputs
            print("PASS offline ComfyUI validate_prompt", name, len(graph), "nodes")

    asyncio.run(run())


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--child":
        validate_in_comfy(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        if len(sys.argv) != 3:
            raise SystemExit("Usage: mcp-image-validate.py <ComfyUI directory> <ComfyUI python.exe>")
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent"))
        from workstation_mcp import Picture, image_graph

        graphs = {
            name: image_graph(Picture(prompt="offline", images=images), 123)
            for name, images in [("t2i", []), ("image_edit", ["fixture.png", "fixture.png"])]
        }
        with tempfile.TemporaryDirectory(prefix="h3-image-test-") as folder:
            subprocess.run(
                [
                    str(Path(sys.argv[2]).resolve()),
                    "-B",
                    "-X",
                    "utf8",
                    str(Path(__file__).resolve()),
                    "--child",
                    str(Path(sys.argv[1]).resolve()),
                    folder,
                ],
                input=json.dumps(graphs),
                text=True,
                check=True,
                timeout=120,
            )
